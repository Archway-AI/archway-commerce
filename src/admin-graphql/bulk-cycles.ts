import { setTimeout as wait } from "node:timers/promises";
import { and, eq, gte, inArray, isNotNull, isNull, lte, ne, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { userError } from "../admin/input.ts";
import { satisfies } from "../apps/scopes.ts";
import {
  govRequests, subscriptionCycleBatches as batches, subscriptionBillingAttempts as attempts,
  subscriptionContracts as contracts, subscriptionCycleCharges as claims, type BulkCycleItem,
} from "../db/schema.ts";
import { paramsDigest } from "../governance/canonical.ts";
import { validateIdempotencyKey } from "../governance/http.ts";
import { refusesSubscriptionActor, SUBSCRIPTION_PERSON_ONLY_REASON } from "../governance/person-only.ts";
import { cycleRequestKey } from "../subscriptions/billing-batch.ts";
import { SKIP_RESUME_AFTER_MS } from "../subscriptions/contracts.ts";
import { mapWriteError, runGoverned, type GenericUserError } from "./mutations.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { adminGid } from "./gids.ts";

type Batch = typeof batches.$inferSelect;
const action = "cm.subscription.billing_attempt_create";
const record = "cm.subscription.billing_cycle_batch";

async function jobNode(ctx: AdminGraphqlCtx, batch: Batch, poll = false) {
  const keys = batch.items.map(item => cycleRequestKey(batch.id, item));
  const requests = keys.length ? await ctx.db.select({ id: govRequests.id, key: govRequests.idempotencyKey, status: govRequests.status }).from(govRequests).where(and(
    eq(govRequests.orgId, ctx.orgId), eq(govRequests.requesterId, ctx.credential.actor.id), eq(govRequests.action, action),
    inArray(govRequests.idempotencyKey, keys),
  )) : [];
  // An observe-only policy can refuse all items before any request exists.
  if (keys.length && !requests.length) return null;
  const statuses = new Map(requests.map(row => [row.key, row]));
  let done = true;
  for (const key of keys) {
    const request = statuses.get(key);
    if (!request) {
      if (batch.refusedKeys.includes(key)) continue;
      done = false;
      break;
    }
    // The port observes approval expiry and decisions made in Base. A poll never submits billing work.
    const status = poll && request.status === "pending"
      ? (await ctx.runtime.gov.get(ctx.orgId, request.id)).status
      : request.status;
    if (!["executed", "failed", "rejected", "closed", "expired"].includes(status)) {
      done = false;
      break;
    }
  }
  return { id: adminGid("Job", batch.id), done };
}

export async function bulkCycleJob(ctx: AdminGraphqlCtx, id: string) {
  if (ctx.credential.app && !satisfies(ctx.credential.app.scopes, ["read_own_subscription_contracts"])) return null;
  const [batch] = await ctx.db.select().from(batches).where(and(eq(batches.orgId, ctx.orgId),
    eq(batches.requesterId, ctx.credential.actor.id), eq(batches.id, id)));
  return batch ? jobNode(ctx, batch, true) : null;
}

export const bulkCycleMutationResolvers = {
  subscriptionBillingCycleBulkCharge: async (_parent: unknown, args: BulkChargeArgs, ctx: AdminGraphqlCtx) => chargeBatch(ctx, args),
};

type BulkChargeArgs = {
  billingAttemptExpectedDateRange: { startDate: string; endDate: string };
  filters?: {
    contractStatus?: ("ACTIVE" | "PAUSED" | "CANCELLED" | "EXPIRED" | "FAILED")[] | null;
    billingCycleStatus?: ("BILLED" | "UNBILLED")[] | null;
    billingAttemptStatus?: "HAS_ATTEMPT" | "NO_ATTEMPT" | "ANY" | null;
  } | null;
  actor?: "MERCHANT" | "CUSTOMER" | "PARTNER" | null;
  inventoryPolicy?: "ALLOW_OVERSELLING" | "PRODUCT_VARIANT_INVENTORY_POLICY" | null;
  paymentProcessingPolicy?: "SKIP_PAYMENT_AND_CREATE_UNPAID_ORDER" | "FAIL_UNLESS_VALID_PAYMENT_METHOD" | null;
};

const errorCodes = new Set(["INVALID", "BLANK", "INVALID_DATE_RANGE", "START_DATE_BEFORE_END_DATE", "END_DATE_IN_THE_FUTURE", "PENDING_APPROVAL", "GOVERNANCE_DENIED"]);
const rangeField = "billingAttemptExpectedDateRange";
const maxCycles = 100;

function instant(value: string) {
  const format = /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/;
  const date = typeof value === "string" && format.exec(value)?.[1];
  // Date.parse alone silently moves impossible dates such as February 30 into the next month.
  if (!date || !Number.isFinite(Date.parse(value)) || new Date(date).toISOString().slice(0, 10) !== date) {
    throw userError(422, [rangeField], "Use a valid date and time with a time zone.", "INVALID_DATE_RANGE");
  }
  return new Date(value);
}

function validate(args: BulkChargeArgs, now: Date) {
  const start = instant(args.billingAttemptExpectedDateRange.startDate);
  const end = instant(args.billingAttemptExpectedDateRange.endDate);
  if (start >= end) throw userError(422, [rangeField, "startDate"], "The start must precede the end.", "START_DATE_BEFORE_END_DATE");
  if (end > now) throw userError(422, [rangeField, "endDate"], "The end cannot be in the future.", "END_DATE_IN_THE_FUTURE");
  if (args.inventoryPolicy === "ALLOW_OVERSELLING") throw userError(422, ["inventoryPolicy"], "Renewals enforce the product inventory policy.", "INVALID");
  if (args.paymentProcessingPolicy === "SKIP_PAYMENT_AND_CREATE_UNPAID_ORDER") {
    throw userError(422, ["paymentProcessingPolicy"], "A renewal requires payment.", "INVALID");
  }
  for (const name of ["contractStatus", "billingCycleStatus"] as const) {
    if (args.filters?.[name]?.length === 0) throw userError(422, ["filters", name], "Give at least one status.", "BLANK");
  }
  return { start, end };
}

// One due, unclaimed cycle per active contract. A failed or challenged renewal can have an
// outstanding invoice without a claim. Resolved attempts from older cycles do not count.
async function selectItems(ctx: AdminGraphqlCtx, filters: BulkChargeArgs["filters"], start: Date, end: Date, now: Date): Promise<BulkCycleItem[]> {
  if ((filters?.contractStatus && !filters.contractStatus.includes("ACTIVE"))
    || (filters?.billingCycleStatus && !filters.billingCycleStatus.includes("UNBILLED"))) return [];
  const { app } = ctx.credential;
  const paid = alias(attempts, "paid");
  const outstanding = ctx.db.select({ invoice: attempts.stripeInvoiceId }).from(attempts).where(and(
    eq(attempts.orgId, contracts.orgId), eq(attempts.contractId, contracts.id), ne(attempts.status, "success"),
    isNotNull(attempts.stripeInvoiceId), notExists(ctx.db.select({ id: paid.id }).from(paid).where(and(
      eq(paid.orgId, attempts.orgId), eq(paid.contractId, attempts.contractId),
      eq(paid.stripeInvoiceId, attempts.stripeInvoiceId), eq(paid.status, "success"),
    ))),
  )).orderBy(attempts.id).limit(1).as("outstanding");
  const attempt = filters?.billingAttemptStatus;
  const rows = await ctx.db.select({
    contractId: contracts.id, cycleIndex: contracts.cyclesBilled, expected: contracts.nextBillingAt,
    version: contracts.version, engine: contracts.billingEngine, invoice: outstanding.invoice,
  }).from(contracts).leftJoin(claims, and(eq(claims.orgId, contracts.orgId), eq(claims.contractId, contracts.id),
    eq(claims.cycleIndex, contracts.cyclesBilled))).leftJoinLateral(outstanding, sql`true`)
    .where(and(eq(contracts.orgId, ctx.orgId), app ? eq(contracts.appId, app.appId) : undefined, eq(contracts.status, "active"),
      gte(contracts.nextBillingAt, start), lte(contracts.nextBillingAt, end), isNull(claims.id),
      sql`not exists (select 1 from unnest(${contracts.skippedDates}) as skip(at_date)
        where skip.at_date > ${new Date(now.getTime() - SKIP_RESUME_AFTER_MS).toISOString()}::timestamptz or skip.at_date = ${contracts.nextBillingAt})`,
      attempt === "HAS_ATTEMPT" ? isNotNull(outstanding.invoice) : attempt === "NO_ATTEMPT" ? isNull(outstanding.invoice) : undefined,
    )).orderBy(contracts.nextBillingAt, contracts.id).limit(maxCycles + 1);
  if (rows.length > maxCycles) throw userError(422, [rangeField], `Select at most ${maxCycles} cycles. Narrow the date range.`, "INVALID_DATE_RANGE");
  return rows.map(row => ({
    contractId: row.contractId, cycleIndex: row.cycleIndex,
    bulkTarget: { expectedAt: row.expected!.toISOString(), version: row.version, engine: row.engine, invoiceId: row.invoice },
  }));
}

async function snapshot(ctx: AdminGraphqlCtx, args: BulkChargeArgs): Promise<Batch | GenericUserError[]> {
  const now = new Date();
  const { start, end } = validate(args, now);
  const { actor, app } = ctx.credential;
  if (refusesSubscriptionActor(action, actor)) throw userError(403, [], SUBSCRIPTION_PERSON_ONLY_REASON, "GOVERNANCE_DENIED");
  if (args.actor != null && args.actor !== (app ? "PARTNER" : "MERCHANT")) {
    throw userError(422, ["actor"], "The actor must match the authenticated merchant or partner.", "INVALID");
  }
  const intentDigest = paramsDigest(args);
  const key = ctx.hono.req.header("idempotency-key");
  // The reference client sends no header. Repeating its exact filters must not pick up a new cycle.
  const keyDigest = paramsDigest(key === undefined ? { intentDigest } : { key: validateIdempotencyKey(key) });
  const read = async () => (await ctx.db.select().from(batches).where(and(eq(batches.orgId, ctx.orgId),
    eq(batches.requesterId, actor.id), eq(batches.keyDigest, keyDigest))))[0];
  let batch = await read();
  if (!batch) {
    const items = await selectItems(ctx, args.filters, start, end, now);
    const directiveKey = "batch:" + paramsDigest({ actor: actor.id, keyDigest });
    const saved = await runGoverned({ ...ctx, directiveKey }, record, { keyDigest, intentDigest, items },
      { field: [rangeField], allowedCodes: errorCodes });
    batch = await read();
    // Concurrent deliveries can observe the winning request just before its insertion commits.
    if (!batch && !saved.ok && saved.userErrors.some(e => e.message.includes("already being run"))) {
      for (const ms of [10, 30, 100]) {
        await wait(ms);
        batch = await read();
        if (batch) break;
      }
    }
    if (!batch) {
      if (!saved.ok) return saved.userErrors;
      throw userError(409, [], "The cycle selection could not be loaded.", "INVALID");
    }
  }
  if (batch.intentDigest !== intentDigest) throw userError(409, [], "This idempotency key names a different batch.", "INVALID");
  return batch;
}

async function chargeBatch(ctx: AdminGraphqlCtx, args: BulkChargeArgs) {
  let batch: Batch;
  try {
    const selection = await snapshot(ctx, args);
    if (Array.isArray(selection)) return { job: null, userErrors: selection };
    batch = selection;
  } catch (error) {
    const userErrors = mapWriteError(error, [rangeField], errorCodes);
    if (!userErrors) throw error;
    return { job: null, userErrors };
  }
  const userErrors: GenericUserError[] = [];
  for (const item of batch.items) {
    const key = cycleRequestKey(batch.id, item);
    if (batch.refusedKeys.includes(key)) {
      userErrors.push({ code: "INVALID", message: "This cycle was refused before billing.", field: [rangeField] });
      continue;
    }
    const result = await runGoverned({ ...ctx, directiveKey: key }, action, {
      ...item, idempotencyKey: key, originTime: null, cycleDate: null, actor: args.actor ?? null,
    }, { field: [rangeField], allowedCodes: errorCodes });
    if (!result.ok) {
      // An app can lose a contract after selection. Only a failure without a governed charge
      // needs a separate receipt, since the job reads every other outcome from governance.
      if (!result.userErrors.some(e => e.code === "PENDING_APPROVAL")) {
        const [request] = await ctx.db.select({ id: govRequests.id }).from(govRequests).where(and(
          eq(govRequests.orgId, ctx.orgId), eq(govRequests.requesterId, batch.requesterId),
          eq(govRequests.action, action), eq(govRequests.idempotencyKey, key),
        ));
        if (!request) {
          const saved = await runGoverned({ ...ctx, directiveKey: "refused:" + paramsDigest({ key }) }, record,
            { batchId: batch.id, refusedKey: key }, { field: [rangeField], allowedCodes: errorCodes });
          if (saved.ok) batch.refusedKeys.push(key);
          else userErrors.push(...saved.userErrors);
        }
      }
      // Single-attempt error paths name fields that do not exist on this mutation.
      userErrors.push(...result.userErrors.map(error => ({ ...error, field: [rangeField] })));
    }
  }
  ctx.memo.clear();
  return { job: await jobNode(ctx, batch), userErrors };
}
