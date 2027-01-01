import { and, desc, eq, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import type { Context } from "hono";
import { Hono } from "hono";
import { assertKnownKeys, object, UserError, uuid, WriteError } from "../admin/input.ts";
import { releaseCheckout } from "../checkout/release.ts";
import { withReadOnlyOrgTx, withTx, type Db, type Tx } from "../db/client.ts";
import {
  orders,
  paymentAccounts,
  paymentSnapshots as snapshots,
  providerOperations as ops,
  refundLines,
  refunds,
} from "../db/schema.ts";
import { canonicalJson } from "../governance/canonical.ts";
import type { ExecutorDeps } from "../governance/executors.ts";
import { actorFor, governedRoute, respond, validateIdempotencyKey } from "../governance/http.ts";
import { priorByKey, storeExecutionResult } from "../governance/ledger.ts";
import { personOnly, requirePerson } from "../governance/person-only.ts";
import { type Params, principalIdOf } from "../governance/port.ts";
import type { Executors, GovRuntime } from "../governance/run.ts";
import { respondError } from "../http/errors.ts";
import { MAX_ADMIN_BODY_BYTES, readBounded } from "../http/query-budget.ts";
import { refreshFulfillmentState } from "../orders/state.ts";
import { resolveAmbiguousBraintreeRefund } from "./braintree-adapter.ts";
import {
  BRAINTREE_AMBIGUOUS_REFUND_ERROR,
  braintreeAmbiguousCandidatesSnapshotId,
  digest,
} from "./braintree-operations.ts";
import { isBraintreeGateway } from "./braintree-poller.ts";
import { settleDirectRefund } from "./braintree-settlement.ts";
import { applyGatewayCheckout } from "./gateway-settlement.ts";
import {
  isPayPalGateway,
  PAYPAL_AMBIGUOUS_REFUND_ERROR,
  PAYPAL_CAPTURE_PENDING_ERROR,
  PAYPAL_POST_CAPTURE_MISMATCH_ERROR,
  PAYPAL_POST_CAPTURE_MISMATCH_RECONCILING,
  paypalAmbiguousCandidatesSnapshotId,
  paypalExternalRefundSnapshotId,
  paypalPostCaptureObservationSnapshotId,
  paypalRequestSnapshotId,
  RECONCILED_REFUND_FAILED_ERROR,
  RECONCILED_REFUND_PENDING_ERROR,
  recordPayPalRefundSettlement,
  resolveAmbiguousPayPalRefund,
  serializePayPalOperation,
} from "./paypal-adapter.ts";
import type { PaymentGatewayPort, PaymentProviderId, RefundCandidate, Route } from "./port.ts";

export type ReconciliationState = "reconciling" | "needs_manual_resolution" | "unknown";
export type ReconciliationResolution = "confirm" | "refund_or_void" | "bind_candidate" | "mark_failed";

export type ReconciliationItem = {
  operationId: string;
  provider: PaymentProviderId;
  kind: string;
  state: ReconciliationState;
  reason: string;
  orderId: string | null;
  orderNumber: number | null;
  checkoutId: string | null;
  providerOperationId: string | null;
  amountMinor: string | null;
  currency: string | null;
  candidates: RefundCandidate[];
  createdAt: string;
  updatedAt: string;
};

export type ReconciliationListResponse = {
  items: ReconciliationItem[];
  counts: {
    total: number;
    reconciling: number;
    needsManualResolution: number;
    unknown: number;
  };
};

type EncodedOpRef =
  | { kind: "op"; provider: PaymentProviderId; providerAccountId: string; merchantAccountId: string; operationKey: string }
  | { kind: "refund"; refundId: string };

const PROVIDERS: readonly PaymentProviderId[] = ["stripe", "braintree", "adyen", "nmi", "authorizenet", "paypal"];
const STATES: readonly ReconciliationState[] = ["reconciling", "needs_manual_resolution", "unknown"];
const RESOLUTIONS: readonly ReconciliationResolution[] = ["confirm", "refund_or_void", "bind_candidate", "mark_failed"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const normUuid = (id: string) => id.replaceAll("-", "").toLowerCase();
const callOpts = { timeoutMs: 10_000, retries: 0 } as const;

const MANUAL_ERROR_CODES = new Set([
  BRAINTREE_AMBIGUOUS_REFUND_ERROR,
  PAYPAL_AMBIGUOUS_REFUND_ERROR,
  PAYPAL_POST_CAPTURE_MISMATCH_ERROR,
  RECONCILED_REFUND_FAILED_ERROR,
  "provider:conflict:shipping_address_mismatch",
  "manual_review",
  "conflict",
  "unresolved",
]);

const STATE_RANK: Record<ReconciliationState, number> = {
  needs_manual_resolution: 0,
  reconciling: 1,
  unknown: 2,
};

export function encodeOperationId(ref: EncodedOpRef): string {
  if (ref.kind === "op") {
    return "op_" + Buffer.from(JSON.stringify({
      p: ref.provider,
      a: ref.providerAccountId,
      m: ref.merchantAccountId,
      k: ref.operationKey,
    })).toString("base64url");
  }
  return "rf_" + Buffer.from(JSON.stringify({ r: ref.refundId })).toString("base64url");
}

export function decodeOperationId(raw: string): EncodedOpRef | null {
  if (raw.startsWith("op_")) {
    try {
      const parsed = JSON.parse(Buffer.from(raw.slice(3), "base64url").toString("utf8")) as Record<string, unknown>;
      if (
        typeof parsed.p === "string" && (PROVIDERS as readonly string[]).includes(parsed.p) &&
        typeof parsed.a === "string" && UUID_RE.test(parsed.a) &&
        typeof parsed.m === "string" && UUID_RE.test(parsed.m) &&
        typeof parsed.k === "string" && parsed.k.length > 0 && parsed.k.length <= 255
      ) {
        return {
          kind: "op",
          provider: parsed.p as PaymentProviderId,
          providerAccountId: parsed.a,
          merchantAccountId: parsed.m,
          operationKey: parsed.k,
        };
      }
    } catch {
      return null;
    }
    return null;
  }
  if (raw.startsWith("rf_")) {
    try {
      const parsed = JSON.parse(Buffer.from(raw.slice(3), "base64url").toString("utf8")) as Record<string, unknown>;
      if (typeof parsed.r === "string" && UUID_RE.test(parsed.r)) {
        return { kind: "refund", refundId: parsed.r };
      }
    } catch {
      return null;
    }
    return null;
  }
  return null;
}

export const reconciliationAuditSnapshotId = (requestId: string, operationId: string) =>
  digest(["payment:reconciliation_resolve", requestId, operationId]).slice(0, 32);

function classifyOp(op: typeof ops.$inferSelect): { state: ReconciliationState; reason: string } {
  const code = op.lastErrorCode;
  if (code && MANUAL_ERROR_CODES.has(code)) {
    return { state: "needs_manual_resolution", reason: code };
  }
  if (code === PAYPAL_POST_CAPTURE_MISMATCH_RECONCILING) {
    return { state: "reconciling", reason: code };
  }
  if (code === PAYPAL_CAPTURE_PENDING_ERROR) {
    return { state: "reconciling", reason: code };
  }
  if (code === RECONCILED_REFUND_PENDING_ERROR) {
    return { state: "reconciling", reason: code };
  }
  if (op.state === "confirmed" && (op.operation === "refund" || op.operation === "refund_poll") && op.nextDueAt !== null) {
    return { state: "reconciling", reason: "pending_refund_settlement" };
  }
  if (op.state === "unknown" && op.nextDueAt === null) {
    return { state: "needs_manual_resolution", reason: code ?? "manual_review" };
  }
  if (op.state === "unknown" && op.nextDueAt !== null && code?.startsWith("search_")) {
    return { state: "reconciling", reason: code };
  }
  return { state: "unknown", reason: code ?? (op.state === "sent" ? "lease_expired" : "unknown_outcome") };
}

function extractAmountAndCurrency(req: Record<string, unknown> | undefined, obs: Record<string, unknown> | undefined): {
  amountMinor: string | null;
  currency: string | null;
} {
  const reqAmt = req?.amount as { minor?: unknown; currency?: unknown } | undefined;
  if (reqAmt && typeof reqAmt.minor === "string" && typeof reqAmt.currency === "string") {
    return { amountMinor: reqAmt.minor, currency: reqAmt.currency };
  }
  if (typeof req?.minor === "string" && typeof req?.currency === "string") {
    return { amountMinor: req.minor, currency: req.currency };
  }
  const obsPay = obs?.payment as { amount?: { minor?: unknown; currency?: unknown } } | undefined;
  if (obsPay?.amount && typeof obsPay.amount.minor === "string" && typeof obsPay.amount.currency === "string") {
    return { amountMinor: obsPay.amount.minor, currency: obsPay.amount.currency };
  }
  return { amountMinor: null, currency: null };
}

function extractCandidates(raw: Record<string, unknown> | undefined): RefundCandidate[] {
  if (!raw || !Array.isArray(raw.candidates)) return [];
  const out: RefundCandidate[] = [];
  for (const item of raw.candidates) {
    if (!item || typeof item !== "object") continue;
    const c = item as Record<string, unknown>;
    if (typeof c.id !== "string" || typeof c.status !== "string" || typeof c.amountMinor !== "string" || typeof c.currency !== "string") continue;
    out.push({
      id: c.id,
      status: c.status,
      amountMinor: c.amountMinor,
      currency: c.currency,
      createdAt: typeof c.createdAt === "string" ? c.createdAt : null,
      correlationTag: typeof c.correlationTag === "string" ? c.correlationTag : null,
    });
  }
  return out;
}

export async function listPaymentReconciliationItems(
  db: Db,
  orgId: string,
  filters?: { provider?: PaymentProviderId; state?: ReconciliationState },
): Promise<ReconciliationListResponse> {
  const now = new Date();
  const [unresolvedOps, pendingRefunds] = await Promise.all([
    db.select().from(ops).where(and(
      eq(ops.orgId, orgId),
      ...(filters?.provider ? [eq(ops.paymentProvider, filters.provider)] : []),
      or(
        eq(ops.state, "unknown"),
        and(eq(ops.state, "sent"), or(isNull(ops.leaseUntil), lte(ops.leaseUntil, now))),
        and(eq(ops.state, "confirmed"), inArray(ops.operation, ["refund", "refund_poll"]), isNotNull(ops.nextDueAt)),
      ),
    )).orderBy(desc(ops.updatedAt)).limit(200),
    db.select({
      refund: refunds,
      orderNumber: orders.number,
      orderCurrency: orders.currency,
      orderCheckoutId: orders.checkoutId,
    })
      .from(refunds)
      .innerJoin(orders, and(eq(orders.orgId, refunds.orgId), eq(orders.id, refunds.orderId)))
      .where(and(
        eq(refunds.orgId, orgId),
        eq(refunds.status, "pending"),
        isNotNull(refunds.paymentProvider),
        ...(filters?.provider ? [eq(refunds.paymentProvider, filters.provider)] : []),
      ))
      .orderBy(desc(refunds.createdAt))
      .limit(200),
  ]);

  const snapshotIds = new Set<string>();
  for (const op of unresolvedOps) {
    snapshotIds.add(paypalRequestSnapshotId(op.requestDigest));
    if (op.paymentProvider === "braintree") {
      snapshotIds.add(braintreeAmbiguousCandidatesSnapshotId(op.requestDigest));
    } else if (op.paymentProvider === "paypal") {
      snapshotIds.add(paypalAmbiguousCandidatesSnapshotId(op.requestDigest));
      snapshotIds.add(paypalPostCaptureObservationSnapshotId(op.requestDigest));
    }
  }
  const snapRows = snapshotIds.size > 0
    ? await db.select({ id: snapshots.id, money: snapshots.money }).from(snapshots)
      .where(and(eq(snapshots.orgId, orgId), inArray(snapshots.id, [...snapshotIds])))
    : [];
  const snapById = new Map(snapRows.map(s => [normUuid(s.id), s.money as Record<string, unknown>]));

  const pendingRefundByKey = new Map<string, (typeof pendingRefunds)[number]>();
  const pendingRefundByProviderRef = new Map<string, (typeof pendingRefunds)[number]>();
  for (const entry of pendingRefunds) {
    pendingRefundByKey.set(entry.refund.id, entry);
    if (entry.refund.providerRefundId) {
      pendingRefundByProviderRef.set(
        `${entry.refund.paymentProvider}:${entry.refund.providerAccountId}:${entry.refund.merchantAccountId}:${entry.refund.providerRefundId}`,
        entry,
      );
    }
  }

  const checkoutIds = new Set<string>();
  const providerRefs = new Set<string>();
  const sessionIds = new Set<string>();
  for (const op of unresolvedOps) {
    const req = snapById.get(paypalRequestSnapshotId(op.requestDigest));
    const obs = op.paymentProvider === "paypal" ? snapById.get(paypalPostCaptureObservationSnapshotId(op.requestDigest)) : undefined;
    const chkId = typeof req?.checkoutId === "string" ? req.checkoutId
      : typeof obs?.checkoutId === "string" ? obs.checkoutId : null;
    if (chkId && UUID_RE.test(chkId)) checkoutIds.add(chkId);
    if (typeof req?.sessionId === "string" && req.sessionId) sessionIds.add(req.sessionId);
    if (typeof req?.parentId === "string" && req.parentId) providerRefs.add(req.parentId);
    if (typeof req?.paymentId === "string" && req.paymentId) providerRefs.add(req.paymentId);
    if (op.remoteId) providerRefs.add(op.remoteId);
  }

  const orderPredicates = [];
  if (checkoutIds.size > 0) orderPredicates.push(inArray(orders.checkoutId, [...checkoutIds]));
  if (sessionIds.size > 0) orderPredicates.push(inArray(orders.providerSessionId, [...sessionIds]));
  if (providerRefs.size > 0) {
    orderPredicates.push(inArray(orders.providerPaymentId, [...providerRefs]));
    orderPredicates.push(inArray(orders.providerChargeId, [...providerRefs]));
  }
  const matchedOrders = orderPredicates.length > 0
    ? await db.select({
      id: orders.id,
      number: orders.number,
      checkoutId: orders.checkoutId,
      providerSessionId: orders.providerSessionId,
      providerPaymentId: orders.providerPaymentId,
      providerChargeId: orders.providerChargeId,
      totalMinor: orders.totalMinor,
      currency: orders.currency,
    }).from(orders).where(and(eq(orders.orgId, orgId), or(...orderPredicates)))
    : [];

  const orderByCheckout = new Map<string, (typeof matchedOrders)[number]>();
  const orderBySession = new Map<string, (typeof matchedOrders)[number]>();
  const orderByPayment = new Map<string, (typeof matchedOrders)[number]>();
  const orderByCharge = new Map<string, (typeof matchedOrders)[number]>();
  for (const o of matchedOrders) {
    if (o.checkoutId) orderByCheckout.set(o.checkoutId, o);
    if (o.providerSessionId) orderBySession.set(o.providerSessionId, o);
    if (o.providerPaymentId) orderByPayment.set(o.providerPaymentId, o);
    if (o.providerChargeId) orderByCharge.set(o.providerChargeId, o);
  }

  const representedRefundIds = new Set<string>();
  const pendingReversalParents = new Set(
    unresolvedOps
      .filter(o => o.operation === "confirm" && o.lastErrorCode === RECONCILED_REFUND_PENDING_ERROR)
      .map(o => `${o.paymentProvider}:${o.providerAccountId}:${o.merchantAccountId}:${o.operationKey}`),
  );
  const items: ReconciliationItem[] = [];

  for (const op of unresolvedOps) {
    if (op.operation === "refund" && op.operationKey.startsWith("recon_refund_")) {
      const rest = op.operationKey.slice("recon_refund_".length);
      const prefix = `${op.paymentProvider}:${op.providerAccountId}:${op.merchantAccountId}:`;
      let matchedParent = false;
      for (const parent of pendingReversalParents) {
        if (parent.startsWith(prefix)) {
          const parentKey = parent.slice(prefix.length);
          if (rest === parentKey || rest.startsWith(`${parentKey}_`)) {
            matchedParent = true;
            break;
          }
        }
      }
      if (matchedParent) continue;
    }
    const req = snapById.get(paypalRequestSnapshotId(op.requestDigest));
    const obs = op.paymentProvider === "paypal" ? snapById.get(paypalPostCaptureObservationSnapshotId(op.requestDigest)) : undefined;
    const candSnap = op.paymentProvider === "braintree"
      ? snapById.get(braintreeAmbiguousCandidatesSnapshotId(op.requestDigest))
      : op.paymentProvider === "paypal"
        ? snapById.get(paypalAmbiguousCandidatesSnapshotId(op.requestDigest))
        : undefined;

    const linkedPending = pendingRefundByKey.get(op.operationKey)
      ?? (op.remoteId
        ? pendingRefundByProviderRef.get(`${op.paymentProvider}:${op.providerAccountId}:${op.merchantAccountId}:${op.remoteId}`)
        : undefined);
    if (linkedPending) representedRefundIds.add(linkedPending.refund.id);

    const checkoutId = typeof req?.checkoutId === "string" && UUID_RE.test(req.checkoutId)
      ? req.checkoutId
      : typeof obs?.checkoutId === "string" && UUID_RE.test(obs.checkoutId)
        ? obs.checkoutId
        : linkedPending?.orderCheckoutId ?? null;
    const sessionId = typeof req?.sessionId === "string" ? req.sessionId : null;
    const parentRef = typeof req?.parentId === "string" ? req.parentId : typeof req?.paymentId === "string" ? req.paymentId : null;

    const matchedOrder = (checkoutId ? orderByCheckout.get(checkoutId) : undefined)
      ?? (sessionId ? orderBySession.get(sessionId) : undefined)
      ?? (parentRef ? orderByPayment.get(parentRef) ?? orderByCharge.get(parentRef) : undefined)
      ?? (op.remoteId ? orderByPayment.get(op.remoteId) ?? orderByCharge.get(op.remoteId) : undefined);

    const extracted = extractAmountAndCurrency(req, obs);
    const amountMinor = extracted.amountMinor
      ?? (linkedPending ? String(linkedPending.refund.amountMinor) : null)
      ?? (matchedOrder ? String(matchedOrder.totalMinor) : null);
    const currency = extracted.currency
      ?? linkedPending?.orderCurrency
      ?? matchedOrder?.currency
      ?? null;

    const { state, reason } = classifyOp(op);
    if (filters?.state && state !== filters.state) continue;

    items.push({
      operationId: encodeOperationId({
        kind: "op",
        provider: op.paymentProvider,
        providerAccountId: op.providerAccountId,
        merchantAccountId: op.merchantAccountId,
        operationKey: op.operationKey,
      }),
      provider: op.paymentProvider,
      kind: op.operation,
      state,
      reason,
      orderId: linkedPending?.refund.orderId ?? matchedOrder?.id ?? null,
      orderNumber: linkedPending?.orderNumber ?? matchedOrder?.number ?? null,
      checkoutId,
      providerOperationId: op.remoteId ?? linkedPending?.refund.providerRefundId ?? null,
      amountMinor,
      currency,
      candidates: extractCandidates(candSnap),
      createdAt: op.createdAt.toISOString(),
      updatedAt: op.updatedAt.toISOString(),
    });
  }

  for (const entry of pendingRefunds) {
    if (representedRefundIds.has(entry.refund.id)) continue;
    const provider = entry.refund.paymentProvider;
    if (!provider) continue;
    const state: ReconciliationState = "reconciling";
    if (filters?.state && state !== filters.state) continue;
    items.push({
      operationId: encodeOperationId({ kind: "refund", refundId: entry.refund.id }),
      provider,
      kind: "external_refund",
      state,
      reason: "pending_refund_settlement",
      orderId: entry.refund.orderId,
      orderNumber: entry.orderNumber,
      checkoutId: entry.orderCheckoutId,
      providerOperationId: entry.refund.providerRefundId ?? null,
      amountMinor: String(entry.refund.amountMinor),
      currency: entry.orderCurrency,
      candidates: [],
      createdAt: entry.refund.createdAt.toISOString(),
      updatedAt: entry.refund.createdAt.toISOString(),
    });
  }

  items.sort((a, b) =>
    STATE_RANK[a.state] - STATE_RANK[b.state]
    || b.updatedAt.localeCompare(a.updatedAt)
    || a.operationId.localeCompare(b.operationId),
  );

  let reconciling = 0;
  let needsManualResolution = 0;
  let unknown = 0;
  for (const item of items) {
    if (item.state === "reconciling") reconciling++;
    else if (item.state === "needs_manual_resolution") needsManualResolution++;
    else unknown++;
  }

  return {
    items,
    counts: {
      total: items.length,
      reconciling,
      needsManualResolution,
      unknown,
    },
  };
}

function parseResolveBody(body: Record<string, unknown>) {
  assertKnownKeys(body, ["resolution", "providerReferenceId", "reason"]);
  const resolution = typeof body.resolution === "string" && (RESOLUTIONS as readonly string[]).includes(body.resolution)
    ? body.resolution as ReconciliationResolution
    : null;
  if (!resolution) {
    throw new UserError(400, "resolution must be confirm, refund_or_void, bind_candidate, or mark_failed", { field: "resolution" });
  }
  const rawReason = body.reason;
  if (typeof rawReason !== "string" || !rawReason.trim() || rawReason.length > 1000 || rawReason.includes("\0")) {
    throw new UserError(400, "Enter a non-empty reason (up to 1000 characters)", { field: "reason" });
  }
  const reason = rawReason.trim();
  let providerReferenceId: string | undefined;
  if (body.providerReferenceId !== undefined && body.providerReferenceId !== null) {
    if (typeof body.providerReferenceId !== "string" || !body.providerReferenceId.trim() || body.providerReferenceId.length > 255 || body.providerReferenceId.includes("\0")) {
      throw new UserError(400, "providerReferenceId must be a non-empty string", { field: "providerReferenceId" });
    }
    providerReferenceId = body.providerReferenceId.trim();
  }
  if (resolution === "bind_candidate" && !providerReferenceId) {
    throw new UserError(400, "providerReferenceId is required for bind_candidate", { field: "providerReferenceId" });
  }
  return { resolution, providerReferenceId, reason };
}

async function resolveGateway(db: Db, deps: ExecutorDeps, route: Route): Promise<PaymentGatewayPort | undefined> {
  const fromRegistry = deps.checkout?.registry?.(route.orgId, { db, route })?.get(route.merchantAccountId);
  if (fromRegistry) return fromRegistry;
  const fromScheduled = (await deps.checkout?.scheduledRegistry?.(db, route.orgId))?.get(route.merchantAccountId);
  return fromScheduled;
}

async function loadOpTarget(db: Db, orgId: string, operationId: string) {
  const decoded = decodeOperationId(operationId);
  if (decoded?.kind === "op") {
    const [op] = await db.select().from(ops).where(and(
      eq(ops.orgId, orgId),
      eq(ops.paymentProvider, decoded.provider),
      eq(ops.providerAccountId, decoded.providerAccountId),
      eq(ops.merchantAccountId, decoded.merchantAccountId),
      eq(ops.operationKey, decoded.operationKey),
    )).limit(1);
    if (!op) return null;
    const [[account], [reqSnap], [obsSnap]] = await Promise.all([
      db.select({ live: paymentAccounts.live }).from(paymentAccounts).where(and(
        eq(paymentAccounts.orgId, orgId),
        eq(paymentAccounts.id, op.providerAccountId),
      )).limit(1),
      db.select({ money: snapshots.money }).from(snapshots).where(and(
        eq(snapshots.orgId, orgId),
        eq(snapshots.id, paypalRequestSnapshotId(op.requestDigest)),
      )).limit(1),
      op.paymentProvider === "paypal"
        ? db.select({ money: snapshots.money }).from(snapshots).where(and(
          eq(snapshots.orgId, orgId),
          eq(snapshots.id, paypalPostCaptureObservationSnapshotId(op.requestDigest)),
        )).limit(1)
        : Promise.resolve([]),
    ]);
    const route: Route = {
      orgId,
      paymentProvider: op.paymentProvider,
      accountId: op.providerAccountId,
      merchantAccountId: op.merchantAccountId,
      live: account?.live ?? false,
    };
    return {
      kind: "op" as const,
      op,
      route,
      req: reqSnap?.money as Record<string, unknown> | undefined,
      obs: obsSnap?.money as Record<string, unknown> | undefined,
    };
  }
  if (decoded?.kind === "refund") {
    const [row] = await db.select({ refund: refunds, order: orders })
      .from(refunds)
      .innerJoin(orders, and(eq(orders.orgId, refunds.orgId), eq(orders.id, refunds.orderId)))
      .where(and(eq(refunds.orgId, orgId), eq(refunds.id, decoded.refundId)))
      .limit(1);
    if (!row || !row.refund.paymentProvider || !row.refund.providerAccountId || !row.refund.merchantAccountId) return null;
    const [account] = await db.select({ live: paymentAccounts.live }).from(paymentAccounts).where(and(
      eq(paymentAccounts.orgId, orgId),
      eq(paymentAccounts.id, row.refund.providerAccountId),
    )).limit(1);
    const route: Route = {
      orgId,
      paymentProvider: row.refund.paymentProvider,
      accountId: row.refund.providerAccountId,
      merchantAccountId: row.refund.merchantAccountId,
      live: account?.live ?? false,
    };
    return { kind: "refund" as const, refund: row.refund, order: row.order, route };
  }
  const matches = await db.select().from(ops).where(and(
    eq(ops.orgId, orgId),
    eq(ops.operationKey, operationId),
  )).limit(2);
  if (matches.length !== 1) return null;
  const op = matches[0];
  const canonical = encodeOperationId({
    kind: "op",
    provider: op.paymentProvider,
    providerAccountId: op.providerAccountId,
    merchantAccountId: op.merchantAccountId,
    operationKey: op.operationKey,
  });
  return loadOpTarget(db, orgId, canonical);
}

export function paymentReconciliationExecutors(deps: ExecutorDeps): Executors {
  return {
    "cm.payment.reconciliation_resolve": personOnly("resolve a payment reconciliation item", async ({ db, orgId, requestId, requester }, params) => {
      const operationId = typeof params.operationId === "string" && params.operationId.trim() ? params.operationId.trim() : "";
      if (!operationId || operationId.length > 512) throw new UserError(400, "Invalid operationId", { field: "operationId" });
      const { resolution, providerReferenceId, reason } = parseResolveBody({
        resolution: params.resolution,
        ...(params.providerReferenceId !== undefined ? { providerReferenceId: params.providerReferenceId } : {}),
        reason: params.reason,
      });

      const target = await loadOpTarget(db, orgId, operationId);
      if (!target) throw new WriteError(404, "Payment reconciliation operation not found");

      const resolvedBy = principalIdOf(requester);
      const resolvedAt = new Date();
      const auditId = reconciliationAuditSnapshotId(requestId, operationId);
      const recordAuditSnapshot = (
        tx: Tx,
        currency: string,
        provider: PaymentProviderId,
        providerRef: string | null,
        extra: Record<string, unknown> = {},
      ) => tx.insert(snapshots).values({
        orgId,
        id: auditId,
        money: {
          kind: "payment_reconciliation_resolution",
          requestId,
          operationId,
          provider,
          resolution,
          providerReferenceId: providerRef,
          reason,
          resolvedBy,
          actorDisplay: requester.display,
          resolvedAt: resolvedAt.toISOString(),
          ...extra,
        },
        currency,
        lines: [],
        tax: {},
        createdAt: resolvedAt,
      }).onConflictDoNothing();

      if (target.kind === "refund") {
        const { refund, order, route } = target;
        if (refund.status !== "pending") {
          throw new WriteError(409, `Refund is already ${refund.status}`);
        }
        const captureId = order.providerChargeId ?? refund.providerPaymentId;
        if (resolution === "confirm") {
          const refId = providerReferenceId ?? refund.providerRefundId;
          const providerPaymentId = refund.providerPaymentId;
          if (!refId || !providerPaymentId || !captureId) {
            throw new WriteError(409, "Pending refund lacks provider reference identity");
          }
          const gateway = await resolveGateway(db, deps, route);
          if (route.paymentProvider === "paypal") {
            if (!gateway || !isPayPalGateway(gateway)) throw new WriteError(503, "PayPal gateway unavailable for reconciliation");
            const live = await gateway.retrieveRefund(refId, captureId, { currency: order.currency, minor: refund.amountMinor }, callOpts);
            if (!live.ok) throw new WriteError(live.error.kind === "retryable" ? 502 : 409, "Could not verify refund with PayPal");
            if (!live.value || live.value.status !== "succeeded") {
              throw new WriteError(409, `PayPal refund is ${live.value?.status ?? "missing"}, cannot confirm`);
            }
          }
          const body = {
            ok: true as const,
            operationId,
            provider: route.paymentProvider,
            resolution,
            state: "confirmed",
            providerReferenceId: refId,
            resolvedBy,
            resolvedAt: resolvedAt.toISOString(),
          };
          await withTx(db, async tx => {
            await recordAuditSnapshot(tx, order.currency, route.paymentProvider, refId);
            if (route.paymentProvider === "paypal") {
              await tx.insert(snapshots).values({
                orgId,
                id: paypalExternalRefundSnapshotId(route, refId, "succeeded"),
                money: {
                  kind: "paypal_external_refund_observation",
                  value: serializePayPalOperation({ id: refId, paymentId: captureId, amount: { currency: order.currency, minor: refund.amountMinor }, status: "succeeded" }),
                  observedAt: resolvedAt.toISOString(),
                },
                currency: order.currency,
                lines: [],
                tax: {},
                createdAt: resolvedAt,
              }).onConflictDoNothing();
            }
            await settleDirectRefund(tx, {
              kind: "refund",
              route,
              version: 1,
              eventId: `reconcile:${requestId}`,
              occurredAt: resolvedAt.toISOString(),
              providerPaymentId,
              providerChargeId: captureId,
              providerRefundId: refId,
              refund: { id: refId, paymentId: providerPaymentId, amount: { currency: order.currency, minor: refund.amountMinor }, status: "succeeded" },
            }, resolvedAt);
            await storeExecutionResult(tx, orgId, requestId, { status: 200, body });
          }, { orgId });
          return { status: 200, body };
        }
        if (resolution === "mark_failed") {
          const refId = providerReferenceId ?? refund.providerRefundId ?? null;
          const body = {
            ok: true as const,
            operationId,
            provider: route.paymentProvider,
            resolution,
            state: "refused",
            providerReferenceId: refId,
            resolvedBy,
            resolvedAt: resolvedAt.toISOString(),
          };
          await withTx(db, async tx => {
            await recordAuditSnapshot(tx, order.currency, route.paymentProvider, refId);
            if (refId && refund.providerPaymentId) {
              await settleDirectRefund(tx, {
                kind: "refund",
                route,
                version: 1,
                eventId: `reconcile:${requestId}`,
                occurredAt: resolvedAt.toISOString(),
                providerPaymentId: refund.providerPaymentId,
                providerChargeId: captureId ?? undefined,
                providerRefundId: refId,
                refund: { id: refId, paymentId: refund.providerPaymentId, amount: { currency: order.currency, minor: refund.amountMinor }, status: "failed" },
              }, resolvedAt);
            } else {
              await tx.update(refunds).set({ status: "failed", version: sql`${refunds.version} + 1` })
                .where(and(eq(refunds.orgId, orgId), eq(refunds.id, refund.id), eq(refunds.status, "pending")));
            }
            await storeExecutionResult(tx, orgId, requestId, { status: 200, body });
          }, { orgId });
          return { status: 200, body };
        }
        throw new WriteError(409, `${resolution} is not valid for a pending external refund`);
      }

      const { op, route, req, obs } = target;
      if (op.state === "refused") {
        throw new WriteError(409, "Operation is already refused");
      }
      if (op.state === "confirmed" && op.nextDueAt === null) {
        throw new WriteError(409, "Operation is already confirmed and settled");
      }
      const opWhere = and(
        eq(ops.orgId, orgId),
        eq(ops.paymentProvider, route.paymentProvider),
        eq(ops.providerAccountId, route.accountId),
        eq(ops.merchantAccountId, route.merchantAccountId),
        eq(ops.operationKey, op.operationKey),
      );
      const { currency } = extractAmountAndCurrency(req, obs);
      const auditCurrency = currency ?? "USD";

      if (resolution === "bind_candidate") {
        if (op.operation !== "refund" || (route.paymentProvider !== "braintree" && route.paymentProvider !== "paypal")) {
          throw new WriteError(409, "bind_candidate is only valid for Braintree or PayPal refund operations");
        }
        if (op.remoteId && op.remoteId !== providerReferenceId) {
          throw new WriteError(409, "Operation is already bound to a different provider reference");
        }
        const gateway = await resolveGateway(db, deps, route);
        let bound;
        if (route.paymentProvider === "braintree") {
          if (!gateway || !isBraintreeGateway(gateway)) throw new WriteError(503, "Braintree gateway unavailable for reconciliation");
          bound = await resolveAmbiguousBraintreeRefund(gateway, {
            operationKey: op.operationKey,
            refundTransactionId: providerReferenceId!,
            actor: resolvedBy,
            reason,
          }, callOpts);
        } else {
          if (!gateway || !isPayPalGateway(gateway)) throw new WriteError(503, "PayPal gateway unavailable for reconciliation");
          bound = await resolveAmbiguousPayPalRefund(gateway, {
            operationKey: op.operationKey,
            refundId: providerReferenceId!,
            actor: resolvedBy,
            reason,
          }, callOpts);
        }
        if (!bound.ok) {
          const status = bound.error.kind === "retryable" ? 502 : bound.error.code === "invalid" ? 400 : 409;
          throw new WriteError(status, `Could not bind ${route.paymentProvider === "braintree" ? "Braintree" : "PayPal"} refund candidate`);
        }
        const body = {
          ok: true as const,
          operationId,
          provider: route.paymentProvider,
          resolution,
          state: "confirmed",
          providerReferenceId: bound.value.id,
          resolvedBy,
          resolvedAt: resolvedAt.toISOString(),
        };
        await withTx(db, async tx => {
          await recordAuditSnapshot(tx, bound.value.amount.currency, route.paymentProvider, bound.value.id, {
            operationKey: op.operationKey,
            refundStatus: bound.value.status,
          });
          await storeExecutionResult(tx, orgId, requestId, { status: 200, body });
        }, { orgId });
        return { status: 200, body };
      }

      if (resolution === "confirm") {
        if (op.lastErrorCode === RECONCILED_REFUND_PENDING_ERROR) {
          throw new WriteError(409, "Reversal refund is already pending; wait for settlement before resolving");
        }
        if (route.paymentProvider === "paypal" && op.operation === "confirm") {
          const gateway = await resolveGateway(db, deps, route);
          if (!gateway || !isPayPalGateway(gateway)) throw new WriteError(503, "PayPal gateway unavailable for reconciliation");
          const sessionId = typeof req?.sessionId === "string" ? req.sessionId : null;
          if (!sessionId) throw new WriteError(409, "PayPal session identity missing on operation");
          const live = await gateway.retrieveSessionStatus(sessionId, callOpts);
          if (!live.ok) throw new WriteError(live.error.kind === "retryable" ? 502 : 409, "Could not retrieve PayPal order");
          const payment = live.value;
          if (!payment.paymentId || (payment.state !== "paid" && payment.state !== "authorized")) {
            throw new WriteError(409, `PayPal payment state is ${payment.state}, cannot confirm`);
          }
          if ((op.remoteId && payment.paymentId !== op.remoteId) || (providerReferenceId && payment.paymentId !== providerReferenceId)) {
            throw new WriteError(409, "PayPal payment reference does not match operation");
          }
          const body = {
            ok: true as const,
            operationId,
            provider: route.paymentProvider,
            resolution,
            state: "confirmed",
            providerReferenceId: payment.paymentId,
            resolvedBy,
            resolvedAt: resolvedAt.toISOString(),
          };
          await withTx(db, async tx => {
            await recordAuditSnapshot(tx, payment.amount.currency, route.paymentProvider, payment.paymentId, {
              operationKey: op.operationKey,
            });
            await tx.update(ops).set({
              state: "confirmed",
              remoteId: payment.paymentId,
              lastErrorCode: null,
              leaseUntil: null,
              nextDueAt: null,
              updatedAt: resolvedAt,
            }).where(opWhere);
            if (UUID_RE.test(payment.checkoutId)) {
              await applyGatewayCheckout(tx, route, payment, resolvedAt, { shippingVerified: true });
            }
            await storeExecutionResult(tx, orgId, requestId, { status: 200, body });
          }, { orgId });
          return { status: 200, body };
        }

        if (op.operation === "refund" && route.paymentProvider === "paypal") {
          const gateway = await resolveGateway(db, deps, route);
          if (!gateway || !isPayPalGateway(gateway)) throw new WriteError(503, "PayPal gateway unavailable for reconciliation");
          const refId = providerReferenceId ?? op.remoteId;
          const captureId = typeof req?.paymentId === "string" ? req.paymentId : null;
          const amt = extractAmountAndCurrency(req, obs);
          if (!refId || !captureId || !amt.amountMinor || !amt.currency) {
            throw new WriteError(409, "Refund identity missing; use bind_candidate with a valid providerReferenceId");
          }
          const live = await gateway.retrieveRefund(refId, captureId, { currency: amt.currency, minor: BigInt(amt.amountMinor) }, callOpts);
          if (!live.ok || !live.value) throw new WriteError(live.ok ? 409 : live.error.kind === "retryable" ? 502 : 409, "Could not verify PayPal refund");
          const refund = live.value;
          if (refund.status !== "succeeded") throw new WriteError(409, `PayPal refund status is ${refund.status}`);
          const body = {
            ok: true as const,
            operationId,
            provider: route.paymentProvider,
            resolution,
            state: "confirmed",
            providerReferenceId: refund.id,
            resolvedBy,
            resolvedAt: resolvedAt.toISOString(),
          };
          await withTx(db, async tx => {
            await recordAuditSnapshot(tx, refund.amount.currency, route.paymentProvider, refund.id, {
              operationKey: op.operationKey,
            });
            await recordPayPalRefundSettlement(tx, route, op, refund, resolvedAt);
            const [order] = await tx.select().from(orders).where(and(
              eq(orders.orgId, orgId),
              eq(orders.paymentProvider, "paypal"),
              eq(orders.providerAccountId, route.accountId),
              eq(orders.merchantAccountId, route.merchantAccountId),
              or(eq(orders.providerChargeId, captureId), eq(orders.providerPaymentId, captureId)),
            )).for("update");
            if (order?.providerPaymentId) {
              if (UUID_RE.test(op.operationKey)) {
                await tx.update(refunds).set({ providerRefundId: refund.id }).where(and(
                  eq(refunds.orgId, orgId),
                  eq(refunds.orderId, order.id),
                  eq(refunds.id, op.operationKey),
                  eq(refunds.providerPaymentId, order.providerPaymentId),
                  isNull(refunds.providerRefundId),
                ));
              }
              await settleDirectRefund(tx, {
                kind: "refund",
                route,
                version: 1,
                eventId: op.operationKey,
                occurredAt: resolvedAt.toISOString(),
                providerPaymentId: order.providerPaymentId,
                providerChargeId: captureId,
                providerRefundId: refund.id,
                refund: { ...refund, paymentId: order.providerPaymentId },
              }, resolvedAt);
            }
            await storeExecutionResult(tx, orgId, requestId, { status: 200, body });
          }, { orgId });
          return { status: 200, body };
        }

        if (op.operation === "refund" || op.operation === "refund_poll") {
          throw new WriteError(
            409,
            route.paymentProvider === "braintree"
              ? "Cannot generically confirm a Braintree refund operation; use bind_candidate to verify and settle the refund"
              : "Cannot generically confirm a refund operation without live provider verification and refund settlement",
          );
        }

        const refId = providerReferenceId ?? op.remoteId;
        if (!refId) throw new UserError(400, "providerReferenceId is required to confirm an operation without a remote ID", { field: "providerReferenceId" });
        const body = {
          ok: true as const,
          operationId,
          provider: route.paymentProvider,
          resolution,
          state: "confirmed",
          providerReferenceId: refId,
          resolvedBy,
          resolvedAt: resolvedAt.toISOString(),
        };
        await withTx(db, async tx => {
          await recordAuditSnapshot(tx, auditCurrency, route.paymentProvider, refId, {
            operationKey: op.operationKey,
          });
          await tx.update(ops).set({
            state: "confirmed",
            remoteId: refId,
            lastErrorCode: null,
            leaseUntil: null,
            nextDueAt: null,
            updatedAt: resolvedAt,
          }).where(opWhere);
          await storeExecutionResult(tx, orgId, requestId, { status: 200, body });
        }, { orgId });
        return { status: 200, body };
      }

      if (resolution === "refund_or_void") {
        if (op.operation !== "confirm") {
          throw new WriteError(409, "refund_or_void is only valid for payment confirm operations");
        }
        const paymentRef = op.remoteId ?? providerReferenceId;
        if (!paymentRef) throw new WriteError(409, "No provider payment reference is recorded on this operation");
        const gateway = await resolveGateway(db, deps, route);
        if (!gateway) throw new WriteError(503, `${route.paymentProvider} gateway unavailable for reconciliation`);

        const live = await gateway.retrievePayment(paymentRef, callOpts);
        if (!live.ok) throw new WriteError(live.error.kind === "retryable" ? 502 : 409, "Could not inspect provider payment");
        if (live.value.state === "processing") {
          throw new WriteError(409, "Payment capture is still pending; wait for settlement before refunding");
        }
        const refundOperationKey = op.lastErrorCode === RECONCILED_REFUND_FAILED_ERROR
          ? `recon_refund_${op.operationKey}_${requestId.replaceAll("-", "").slice(0, 8)}`
          : `recon_refund_${op.operationKey}`;
        let reversalRef: string = paymentRef;
        let reversalCode = "reconciled_voided";
        let reversalPending = false;
        if (live.value.state === "authorized") {
          const voided = await gateway.void({ key: `recon_void_${op.operationKey}`, paymentId: paymentRef }, callOpts);
          if (!voided.ok) throw new WriteError(voided.error.kind === "retryable" ? 502 : 409, "Provider void failed");
          reversalRef = voided.value.paymentId ?? paymentRef;
          reversalCode = "reconciled_voided";
        } else if (live.value.state === "paid") {
          const refunded = await gateway.refund({
            key: refundOperationKey,
            paymentId: paymentRef,
            amount: live.value.amount,
          }, callOpts);
          if (!refunded.ok) throw new WriteError(refunded.error.kind === "retryable" ? 502 : 409, "Provider refund failed");
          if (refunded.value.status === "failed") {
            throw new WriteError(409, "Provider refund failed");
          }
          reversalRef = refunded.value.id;
          if (refunded.value.status === "pending") {
            reversalPending = true;
            reversalCode = RECONCILED_REFUND_PENDING_ERROR;
          } else {
            reversalCode = "reconciled_refunded";
          }
        } else if (!["voided", "declined", "expired"].includes(live.value.state)) {
          throw new WriteError(409, `Cannot reverse payment in state ${live.value.state}`);
        }

        const checkoutId = (typeof live.value.checkoutId === "string" && UUID_RE.test(live.value.checkoutId) ? live.value.checkoutId : null)
          ?? (typeof obs?.checkoutId === "string" && UUID_RE.test(obs.checkoutId) ? obs.checkoutId : null)
          ?? (typeof req?.checkoutId === "string" && UUID_RE.test(req.checkoutId) ? req.checkoutId : null);

        if (reversalPending) {
          const body = {
            ok: true as const,
            operationId,
            provider: route.paymentProvider,
            resolution,
            state: "reconciling",
            providerReferenceId: reversalRef,
            resolvedBy,
            resolvedAt: resolvedAt.toISOString(),
          };
          await withTx(db, async tx => {
            await recordAuditSnapshot(tx, live.value.amount.currency, route.paymentProvider, reversalRef, {
              operationKey: op.operationKey,
              paymentReferenceId: paymentRef,
              reversalCode,
              refundOperationKey,
              refundStatus: "pending",
              checkoutId,
              pollNextDueAt: resolvedAt.toISOString(),
              alertOnFailure: true,
            });
            await tx.update(ops).set({
              state: "unknown",
              remoteId: op.remoteId ?? paymentRef,
              lastErrorCode: RECONCILED_REFUND_PENDING_ERROR,
              leaseUntil: null,
              nextDueAt: resolvedAt,
              updatedAt: resolvedAt,
            }).where(opWhere);
            await storeExecutionResult(tx, orgId, requestId, { status: 200, body });
          }, { orgId });
          return { status: 200, body };
        }

        const body = {
          ok: true as const,
          operationId,
          provider: route.paymentProvider,
          resolution,
          state: "refused",
          providerReferenceId: reversalRef,
          resolvedBy,
          resolvedAt: resolvedAt.toISOString(),
        };
        await withTx(db, async tx => {
          await recordAuditSnapshot(tx, live.value.amount.currency, route.paymentProvider, reversalRef, {
            operationKey: op.operationKey,
            paymentReferenceId: paymentRef,
            reversalCode,
          });
          if (checkoutId) {
            await releaseCheckout(tx, orgId, checkoutId, undefined, undefined, paymentRef);
          }
          await tx.update(ops).set({
            state: "refused",
            lastErrorCode: reversalCode,
            leaseUntil: null,
            nextDueAt: null,
            updatedAt: resolvedAt,
          }).where(opWhere);
          await storeExecutionResult(tx, orgId, requestId, { status: 200, body });
        }, { orgId });
        return { status: 200, body };
      }

      if (op.lastErrorCode === RECONCILED_REFUND_PENDING_ERROR) {
        throw new WriteError(409, "Reversal refund is already pending; wait for settlement before resolving");
      }
      if (["confirm", "capture", "authorize"].includes(op.operation) && op.remoteId) {
        const gateway = await resolveGateway(db, deps, route);
        if (!gateway) {
          throw new WriteError(503, `${route.paymentProvider} gateway unavailable to verify payment state before marking failed`);
        }
        const live = await gateway.retrievePayment(op.remoteId, callOpts);
        if (!live.ok) {
          throw new WriteError(
            live.error.kind === "retryable" ? 502 : 409,
            "Could not verify provider payment state before marking failed",
          );
        }
        if (!["declined", "voided", "expired"].includes(live.value.state)) {
          throw new WriteError(
            409,
            `Cannot mark payment failed while provider state is ${live.value.state}; use refund_or_void or confirm`,
          );
        }
      }
      const refId = providerReferenceId ?? op.remoteId ?? null;
      const body = {
        ok: true as const,
        operationId,
        provider: route.paymentProvider,
        resolution,
        state: "refused",
        providerReferenceId: refId,
        resolvedBy,
        resolvedAt: resolvedAt.toISOString(),
      };
      await withTx(db, async tx => {
        await recordAuditSnapshot(tx, auditCurrency, route.paymentProvider, refId, {
          operationKey: op.operationKey,
        });
        await tx.update(ops).set({
          state: "refused",
          lastErrorCode: "reconciled_failed",
          leaseUntil: null,
          nextDueAt: null,
          updatedAt: resolvedAt,
        }).where(opWhere);
        if (op.operation === "refund" && UUID_RE.test(op.operationKey)) {
          const [failedRefund] = await tx.update(refunds).set({
            status: "failed",
            version: sql`${refunds.version} + 1`,
          }).where(and(
            eq(refunds.orgId, orgId),
            eq(refunds.id, op.operationKey),
            eq(refunds.status, "pending"),
          )).returning();
          if (failedRefund) {
            const [hadCancel] = await tx.select({ id: refundLines.orderLineId }).from(refundLines).where(and(
              eq(refundLines.orgId, orgId),
              eq(refundLines.orderId, failedRefund.orderId),
              eq(refundLines.restockType, "CANCEL"),
              eq(refundLines.refundId, failedRefund.id),
            )).limit(1);
            if (hadCancel) {
              const [ord] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, failedRefund.orderId))).for("update");
              if (ord) await refreshFulfillmentState(tx, ord, resolvedAt);
            }
          }
        }
        await storeExecutionResult(tx, orgId, requestId, { status: 200, body });
      }, { orgId });
      return { status: 200, body };
    }),
  };
}

async function readAdminBody(c: Context) {
  const text = await readBounded(c.req.raw, MAX_ADMIN_BODY_BYTES);
  if (text === null) throw new WriteError(413, `the request body is too large (the limit is ${MAX_ADMIN_BODY_BYTES} bytes)`);
  if (!text.trim()) return {};
  try {
    return object(JSON.parse(text), "body");
  } catch (error) {
    throw error instanceof WriteError ? error : new WriteError(400, "body must be JSON");
  }
}

function parseEnumFilter<T extends string>(raw: string | undefined, allowed: readonly T[], field: string): T | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  if (!(allowed as readonly string[]).includes(value)) {
    throw new UserError(400, `Invalid ${field} filter`, { field });
  }
  return value as T;
}

export function paymentReconciliationRoutes(db: Db, rt: GovRuntime): Hono {
  const app = new Hono();
  const basePath = "/admin/v1/orgs/:orgId/payments/reconciliation";

  app.get(basePath, async (c) => {
    try {
      const orgId = uuid(c.req.param("orgId"), "orgId");
      const provider = parseEnumFilter(c.req.query("provider"), PROVIDERS, "provider");
      const state = parseEnumFilter(c.req.query("state"), STATES, "state");
      const data = await withReadOnlyOrgTx(db, orgId, () => listPaymentReconciliationItems(db, orgId, { provider, state }));
      return c.json(data);
    } catch (error) {
      const refused = respondError(c, error);
      if (refused) return refused;
      throw error;
    }
  });

  app.post(`${basePath}/:operationId/resolve`, governedRoute(rt, ["cm.payment.reconciliation_resolve"], async (c, run) => {
    try {
      const orgId = uuid(c.req.param("orgId"), "orgId");
      const actor = { ...actorFor(rt, c), orgId };
      requirePerson(actor, "resolve a payment reconciliation item");
      const rawKey = c.req.header("idempotency-key");
      if (!rawKey || !rawKey.trim()) {
        throw new UserError(400, "Idempotency-Key header is required", { field: "Idempotency-Key" });
      }
      const idempotencyKey = validateIdempotencyKey(rawKey);
      const operationId = c.req.param("operationId")?.trim() ?? "";
      if (!operationId || operationId.length > 512) {
        throw new UserError(400, "Invalid operationId", { field: "operationId" });
      }
      const body = await readAdminBody(c);
      const parsed = parseResolveBody(body);
      const plannedParams: Params = {
        operationId,
        resolution: parsed.resolution,
        ...(parsed.providerReferenceId !== undefined ? { providerReferenceId: parsed.providerReferenceId } : {}),
        reason: parsed.reason,
      };
      const prior = await priorByKey(db, orgId, idempotencyKey);
      const params = prior && prior.action === "cm.payment.reconciliation_resolve"
        && canonicalJson(prior.params) === canonicalJson(plannedParams)
        ? prior.params
        : plannedParams;
      return respond(c, await run({ action: "cm.payment.reconciliation_resolve", params, actor, idempotencyKey }));
    } catch (error) {
      const refused = respondError(c, error);
      if (refused) return refused;
      throw error;
    }
  }));

  return app;
}
