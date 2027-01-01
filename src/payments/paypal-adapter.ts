import { and, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { sumMinor } from "../money/money.ts";
import { createHash } from "node:crypto";
import type { CallOptions } from "../checkout/stripe.ts";
import type { Db, Queryable, Tx } from "../db/client.ts";
import { orgInScope, withOrg } from "../db/org-scope.ts";
import { checkouts, orders as orderRows, paymentSnapshots as snapshots, providerOperations as ops, refunds as refundRows } from "../db/schema.ts";
import { digest } from "./braintree-operations.ts";
import { evidenceFields, type EvidenceWrite } from "./evidence.ts";
import {
  fromMoney,
  toMoney,
  type Authorization,
  type Capture,
  type Order,
  type PayPalAddress,
  type PayPalClient,
  type PayPalShipping,
  type PaymentResource,
  type Transaction,
} from "./paypal-client.ts";
import type { Amount, Capability, Cursor, Failure, Movement, Page, Payment, PaymentGatewayPort, PaymentState,
  Payout, ProviderFinancePort, Refund, Result, Route, Session, ShippingAddressInput } from "./port.ts";

export type PayPalRoute = Omit<Route, "paymentProvider"> & { readonly paymentProvider: "paypal" };
export type PayPalGatewayOptions = {
  db?: Db;
  now?: () => number;
  pageSize?: number;
};
type Gateway = Omit<PaymentGatewayPort, "route" | "finance"> & { readonly route: PayPalRoute; readonly finance: ProviderFinancePort };
export const paypalCapabilities: Capability = {
  supportsHostedCheckout: true, supportsEmbeddedElements: true, supportsVaultMit: false, supportsAsyncMethods: false,
  supportsManualCapture: true, supportsFinalPartialCapture: true, supportsDisputeEvidence: true,
  supportsPayoutSync: true, supportsPartialRefunds: true,
  supportedCurrencies: "AUD BRL CAD CNY CZK DKK EUR HKD ILS JPY MXN MYR NOK NZD PHP PLN GBP SGD SEK CHF THB USD".split(" "),
};

const ok = <T>(value: T) => ({ ok: true, value } as const);
const fail = (
  code: "configuration" | "invalid" | "malformed" | "unsupported" | "conflict",
  unknown = false,
  reason?: Extract<Failure, { kind: "provider" }>["reason"],
) => ({ ok: false, error: { kind: "provider", code, unknown, ...(reason ? { reason } : {}) } } as const);
const valid = (amount: Amount) => typeof amount.minor === "bigint" && amount.minor > 0n && paypalCapabilities.supportedCurrencies.includes(amount.currency);
const same = (a: Amount, b: Amount) => a.currency === b.currency && a.minor === b.minor;
const validKey = (key: string) => typeof key === "string" && /^[!-~]{1,108}$/.test(key);
const COUNTRY_RE = /^[A-Za-z]{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const normUuid = (id: string) => id.replaceAll("-", "").toLowerCase();
const REFUND_STATUS_RANK: Record<Refund["status"], number> = { pending: 0, succeeded: 1, failed: 2 };
export const paypalRequestSnapshotId = (requestDigest: string) => requestDigest.slice(0, 32);
export const paypalResponseSnapshotId = (requestDigest: string) => digest(["paypal:response", requestDigest]).slice(0, 32);
export const paypalSettlementSnapshotId = (requestDigest: string, status: "succeeded" | "failed") =>
  digest(["paypal:settlement", requestDigest, status]).slice(0, 32);
export function paypalOperationDigest(
  route: Route,
  operation: string,
  key: string,
  requestFacts: Record<string, unknown>,
): string {
  const canonicalRoute = {
    orgId: route.orgId,
    paymentProvider: route.paymentProvider,
    accountId: route.accountId,
    merchantAccountId: route.merchantAccountId,
    live: route.live,
  };
  return digest([canonicalRoute, operation, key, requestFacts]);
}
const requestSnapshotId = paypalRequestSnapshotId;
const responseSnapshotId = paypalResponseSnapshotId;

type SerializedOperation =
  | {
    kind: "payment";
    state: PaymentState;
    amount: { currency: string; minor: string };
    sessionId: string | null;
    paymentId: string | null;
    chargeId: string | null;
    checkoutId: string;
    authorizationExpiresAt?: string;
  }
  | {
    kind: "refund";
    id: string;
    paymentId: string;
    amount: { currency: string; minor: string };
    status: Refund["status"];
  };

export function serializePayPalOperation(value: Payment | Refund): SerializedOperation {
  if ("state" in value) {
    return {
      kind: "payment",
      state: value.state,
      amount: { currency: value.amount.currency, minor: String(value.amount.minor) },
      sessionId: value.sessionId,
      paymentId: value.paymentId,
      chargeId: value.chargeId,
      checkoutId: value.checkoutId,
      ...(value.authorizationExpiresAt ? { authorizationExpiresAt: value.authorizationExpiresAt.toISOString() } : {}),
    };
  }
  return {
    kind: "refund",
    id: value.id,
    paymentId: value.paymentId,
    amount: { currency: value.amount.currency, minor: String(value.amount.minor) },
    status: value.status,
  };
}
const serializeOperation = serializePayPalOperation;

function parseReqAmount(raw: unknown): Amount | null {
  if (!raw || typeof raw !== "object") return null;
  const amt = raw as { currency?: unknown; minor?: unknown };
  if (typeof amt.currency !== "string" || typeof amt.minor !== "string" || !/^\d+$/.test(amt.minor)) return null;
  return { currency: amt.currency, minor: BigInt(amt.minor) };
}

function deserializeOperation(raw: unknown): Payment | Refund | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const amt = r.amount as { currency?: unknown; minor?: unknown } | undefined;
  if (!amt || typeof amt.currency !== "string" || typeof amt.minor !== "string" || !/^\d+$/.test(amt.minor)) return null;
  const amount: Amount = { currency: amt.currency, minor: BigInt(amt.minor) };
  if (r.kind === "payment" && typeof r.state === "string" && typeof r.checkoutId === "string") {
    const expiry = typeof r.authorizationExpiresAt === "string" ? new Date(r.authorizationExpiresAt) : undefined;
    if (expiry && !Number.isFinite(expiry.getTime())) return null;
    return {
      state: r.state as PaymentState,
      amount,
      sessionId: typeof r.sessionId === "string" ? r.sessionId : null,
      paymentId: typeof r.paymentId === "string" ? r.paymentId : null,
      chargeId: typeof r.chargeId === "string" ? r.chargeId : null,
      checkoutId: r.checkoutId,
      ...(expiry ? { authorizationExpiresAt: expiry } : {}),
    };
  }
  if (r.kind === "refund" && typeof r.id === "string" && typeof r.paymentId === "string" &&
      (r.status === "pending" || r.status === "succeeded" || r.status === "failed")) {
    return { id: r.id, paymentId: r.paymentId, amount, status: r.status };
  }
  return null;
}

function deserializeSession(raw: unknown): Session | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Record<string, unknown>;
  if (typeof s.id !== "string" || typeof s.clientRef !== "string") return null;
  return { id: s.id, clientRef: s.clientRef, ...(typeof s.redirectUrl === "string" ? { redirectUrl: s.redirectUrl } : {}) };
}

function normalizeShippingAddress(raw: unknown): ShippingAddressInput | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const input = raw as Record<string, unknown>;
  const address1 = typeof input.address1 === "string" ? input.address1.trim() : "";
  const city = typeof input.city === "string" ? input.city.trim() : "";
  const countryCode = typeof input.countryCode === "string" ? input.countryCode.trim().toUpperCase() : "";
  if (!address1 || !city || !COUNTRY_RE.test(countryCode)) return null;
  const name = typeof input.name === "string" && input.name.trim() ? input.name.trim() : undefined;
  const address2 = typeof input.address2 === "string" && input.address2.trim() ? input.address2.trim() : undefined;
  const provinceCode = typeof input.provinceCode === "string" && input.provinceCode.trim() ? input.provinceCode.trim() : undefined;
  const zip = typeof input.zip === "string" && input.zip.trim() ? input.zip.trim() : undefined;
  return {
    ...(name ? { name } : {}),
    address1,
    ...(address2 ? { address2 } : {}),
    city,
    ...(provinceCode ? { provinceCode } : {}),
    ...(zip ? { zip } : {}),
    countryCode,
  };
}

function toPayPalShipping(address: ShippingAddressInput): PayPalShipping {
  return {
    ...(address.name ? { name: { full_name: address.name } } : {}),
    address: {
      address_line_1: address.address1,
      ...(address.address2 ? { address_line_2: address.address2 } : {}),
      admin_area_2: address.city,
      ...(address.provinceCode ? { admin_area_1: address.provinceCode } : {}),
      ...(address.zip ? { postal_code: address.zip } : {}),
      country_code: address.countryCode.toUpperCase(),
    },
  };
}

function buildCreateOrderBody(input: {
  checkoutId: string;
  capture: "auto" | "manual";
  amount: Amount;
  returnUrl: string;
  shippingRequired?: boolean;
  shippingAddress?: ShippingAddressInput | null;
}) {
  const shippingPreference = input.shippingRequired === false
    ? "NO_SHIPPING"
    : input.shippingAddress
      ? "SET_PROVIDED_ADDRESS"
      : undefined;
  return {
    intent: (input.capture === "manual" ? "AUTHORIZE" : "CAPTURE") as "AUTHORIZE" | "CAPTURE",
    purchase_units: [{
      custom_id: input.checkoutId,
      amount: toMoney(input.amount),
      ...(input.shippingRequired !== false && input.shippingAddress
        ? { shipping: toPayPalShipping(input.shippingAddress) }
        : {}),
    }],
    payment_source: {
      paypal: {
        experience_context: {
          return_url: input.returnUrl,
          user_action: "PAY_NOW",
          ...(shippingPreference ? { shipping_preference: shippingPreference } : {}),
        },
      },
    },
  };
}

const normAddrText = (v?: string | null) => v ? v.trim().replace(/\s+/g, " ").toUpperCase() : "";
const normAddrPostal = (v?: string | null) => v ? v.trim().replace(/[\s-]+/g, "").toUpperCase() : "";

const paypalRefundCustomId = (operationKey: string) =>
  `rf_${digest(["paypal:refund", operationKey]).slice(0, 32)}`;

function paypalShippingAddressesMatch(expected: ShippingAddressInput, actual: PayPalAddress): boolean {
  if (!actual.country_code || normAddrText(actual.country_code) !== normAddrText(expected.countryCode)) return false;
  if (!actual.address_line_1 || normAddrText(actual.address_line_1) !== normAddrText(expected.address1)) return false;
  if (expected.address2?.trim() && normAddrText(actual.address_line_2) !== normAddrText(expected.address2)) return false;
  if (!actual.admin_area_2 || normAddrText(actual.admin_area_2) !== normAddrText(expected.city)) return false;
  if (expected.zip?.trim() && normAddrPostal(actual.postal_code) !== normAddrPostal(expected.zip)) return false;
  if (expected.provinceCode?.trim() && normAddrText(actual.admin_area_1) !== normAddrText(expected.provinceCode)) return false;
  return true;
}

function mapRefundResource(resource: PaymentResource, captureId: string, expectedAmount: Amount): Refund | null {
  if (!["COMPLETED", "PENDING", "FAILED", "CANCELLED"].includes(resource.status)) return null;
  let amount: Amount;
  try {
    amount = fromMoney(resource.amount);
  } catch {
    return null;
  }
  if (!same(amount, expectedAmount)) return null;
  return {
    id: resource.id,
    paymentId: captureId,
    amount,
    status: resource.status === "COMPLETED" ? "succeeded" : resource.status === "PENDING" ? "pending" : "failed",
  };
}

async function readLatestPayPalSnapshot(
  q: Queryable,
  orgId: string,
  requestDigest: string,
): Promise<Record<string, unknown> | null> {
  const resId = responseSnapshotId(requestDigest);
  const succeededId = paypalSettlementSnapshotId(requestDigest, "succeeded");
  const failedId = paypalSettlementSnapshotId(requestDigest, "failed");
  const rows = await q.select({ id: snapshots.id, money: snapshots.money }).from(snapshots)
    .where(and(eq(snapshots.orgId, orgId), inArray(snapshots.id, [resId, succeededId, failedId])));
  const byId = new Map(rows.map(r => [normUuid(r.id), r.money]));
  const chosen = byId.get(failedId) ?? byId.get(succeededId) ?? byId.get(resId);
  return chosen && typeof chosen === "object" ? chosen as Record<string, unknown> : null;
}

export async function hasTerminalPayPalRefundSnapshot(q: Queryable, orgId: string, requestDigest: string): Promise<boolean> {
  const latest = await readLatestPayPalSnapshot(q, orgId, requestDigest);
  const parsed = latest ? deserializeOperation(latest.value) : null;
  return Boolean(parsed && "status" in parsed && parsed.status !== "pending");
}

export async function recordPayPalRefundSettlement(
  tx: Tx,
  route: Route,
  op: typeof ops.$inferSelect,
  refund: Refund,
  at: Date,
): Promise<void> {
  const payload = { value: serializeOperation(refund) };
  await tx.insert(snapshots).values({
    orgId: route.orgId,
    id: responseSnapshotId(op.requestDigest),
    money: payload,
    currency: refund.amount.currency,
    lines: [],
    tax: {},
    createdAt: at,
  }).onConflictDoNothing();
  const opWhere = and(
    eq(ops.orgId, route.orgId),
    eq(ops.paymentProvider, "paypal"),
    eq(ops.providerAccountId, route.accountId),
    eq(ops.merchantAccountId, route.merchantAccountId),
    eq(ops.operationKey, op.operationKey),
  );
  if (refund.status === "succeeded" || refund.status === "failed") {
    const existingLatest = await readLatestPayPalSnapshot(tx, route.orgId, op.requestDigest);
    const existingParsed = existingLatest ? deserializeOperation(existingLatest.value) : null;
    const existingRank = existingParsed && "status" in existingParsed ? REFUND_STATUS_RANK[existingParsed.status] : -1;
    if (REFUND_STATUS_RANK[refund.status] >= existingRank) {
      await tx.insert(snapshots).values({
        orgId: route.orgId,
        id: paypalSettlementSnapshotId(op.requestDigest, refund.status),
        money: payload,
        currency: refund.amount.currency,
        lines: [],
        tax: {},
        createdAt: at,
      }).onConflictDoNothing();
    }
    await tx.update(ops).set({
      state: "confirmed",
      remoteId: refund.id,
      lastErrorCode: null,
      leaseUntil: null,
      nextDueAt: null,
      updatedAt: at,
    }).where(opWhere);
    return;
  }
  if (await hasTerminalPayPalRefundSnapshot(tx, route.orgId, op.requestDigest)) return;
  await tx.update(ops).set({
    state: "confirmed",
    remoteId: refund.id,
    lastErrorCode: null,
    leaseUntil: null,
    nextDueAt: op.nextDueAt ?? at,
    updatedAt: at,
  }).where(opWhere);
}

async function project<T, U>(result: Result<T>, map: (value: T) => U, write = false): Result<U> {
  const response = await result;
  if (!response.ok) return response;
  try { return ok(map(response.value)); }
  catch { return fail("malformed", write); }
}

const states: Record<string, PaymentState> = {
  COMPLETED: "paid", REFUNDED: "paid", PARTIALLY_REFUNDED: "paid", DENIED: "declined", DECLINED: "declined",
  FAILED: "declined", VOIDED: "voided", EXPIRED: "expired", PENDING: "processing", CREATED: "authorized",
  CAPTURED: "paid", PARTIALLY_CAPTURED: "paid",
};

function payment(resource: Authorization | Capture, kind: "authorization" | "capture", order?: Order): Payment {
  const state = states[resource.status];
  if (kind === "capture" && state === "authorized") throw new TypeError();
  if (!resource.id || !Object.hasOwn(states, resource.status)) throw new TypeError();
  const expiry = "expiration_time" in resource && resource.expiration_time ? new Date(resource.expiration_time) : undefined;
  if (expiry && !Number.isFinite(expiry.getTime())) throw new TypeError();
  return { state, paymentId: resource.id, chargeId: kind === "capture" ? resource.id : null,
    amount: fromMoney(resource.amount), checkoutId: resource.custom_id ?? order?.purchase_units[0].custom_id ?? "",
    sessionId: order?.id ?? resource.supplementary_data?.related_ids?.order_id ?? null,
    ...(expiry && state === "authorized" ? { authorizationExpiresAt: expiry } : {}) };
}

function session(order: Order): Payment {
  const unit = order.purchase_units[0];
  const capture = unit.payments?.captures?.[0];
  const auth = unit.payments?.authorizations?.[0];
  if (capture) return payment(capture, "capture", order);
  if (auth) return payment(auth, "authorization", order);
  const state = { CREATED: "open", SAVED: "open", PAYER_ACTION_REQUIRED: "action", APPROVED: "processing",
    VOIDED: "voided", EXPIRED: "expired" } as const;
  if (!Object.hasOwn(state, order.status)) throw new TypeError();
  return { state: state[order.status as keyof typeof state], sessionId: order.id, checkoutId: unit.custom_id ?? "",
    amount: fromMoney(unit.amount), paymentId: null, chargeId: null };
}

function evidence(p: EvidenceWrite) {
  // Shared validation already limits documents to 4.5 MiB total.
  const fields = evidenceFields(p);
  const notes = Object.entries(fields).map(([name, value]) => name + " = " + value).join("\n");
  const chunks = notes.match(/[\s\S]{1,2000}/gu) ?? [""];
  if (chunks.length > 10) throw new RangeError("Too many PayPal evidence entries");
  const files = new Map<string, NonNullable<EvidenceWrite["attachments"]>[number]>();
  for (const file of p.attachments ?? []) files.set(createHash("sha256").update(file.bytes).digest("hex"), file);
  const tracking = fields.shipping_tracking_number;
  const form = new FormData();
  const documents = [...files].map(([digest, file], i) => {
    const name = digest + "." + file.mimeType.split("/")[1];
    form.append("file" + (i + 1), new Blob([Uint8Array.from(file.bytes)], { type: file.mimeType }), name);
    return { name };
  });
  const evidences = chunks.map((part, i) => ({
    evidence_type: tracking && !i ? "PROOF_OF_FULFILLMENT" : "OTHER",
    notes: part || undefined,
    evidence_info: tracking && !i ? { tracking_info: [{ carrier_name: fields.shipping_carrier?.toUpperCase() ?? "OTHER",
      tracking_number: tracking }] } : undefined,
    documents: !i && documents.length ? documents : undefined,
  }));
  form.set("input", new Blob([JSON.stringify({ evidences })], { type: "application/json" }), "input.json");
  return { form, evidences };
}

export function createPayPalGateway(
  route: PayPalRoute,
  client: PayPalClient,
  nowOrOpts: (() => number) | PayPalGatewayOptions = Date.now,
  pageSizeArg = 100,
  dbArg?: Db,
): Gateway {
  if (route.paymentProvider !== "paypal" || route.live !== client.live) throw new TypeError("PayPal route mismatch");
  const opts: PayPalGatewayOptions = typeof nowOrOpts === "function"
    ? { now: nowOrOpts, pageSize: pageSizeArg, db: dbArg }
    : nowOrOpts;
  const now = opts.now ?? Date.now;
  const pageSize = opts.pageSize ?? 100;
  const db = opts.db;
  const operations = new Map<string, Payment | Refund>();
  const sessionShipping = new Map<string, ShippingAddressInput>();

  const opKey = (key: string) => and(
    eq(ops.orgId, route.orgId),
    eq(ops.paymentProvider, "paypal"),
    eq(ops.providerAccountId, route.accountId),
    eq(ops.merchantAccountId, route.merchantAccountId),
    eq(ops.operationKey, key),
  );

  async function loadFrozenShippingAddress(sessionId: string, checkoutId?: string): Promise<ShippingAddressInput | null> {
    const cached = sessionShipping.get(sessionId);
    if (cached) return cached;
    if (!db) return null;
    return withOrg(route.orgId, async () => {
      const [createOp] = await db.select({ requestDigest: ops.requestDigest }).from(ops).where(and(
        eq(ops.orgId, route.orgId),
        eq(ops.paymentProvider, "paypal"),
        eq(ops.providerAccountId, route.accountId),
        eq(ops.merchantAccountId, route.merchantAccountId),
        eq(ops.operation, "createSession"),
        eq(ops.remoteId, sessionId),
      )).limit(1);
      if (createOp) {
        const [reqSnap] = await db.select({ money: snapshots.money }).from(snapshots)
          .where(and(eq(snapshots.orgId, route.orgId), eq(snapshots.id, requestSnapshotId(createOp.requestDigest))));
        const req = reqSnap?.money as Record<string, unknown> | undefined;
        if (req?.shippingRequired === false) return null;
        return normalizeShippingAddress(req?.shippingAddress);
      }
      if (checkoutId && UUID_RE.test(checkoutId)) {
        const [row] = await db.select({ delivery: checkouts.giftDeliveryAddress }).from(checkouts).where(and(
          eq(checkouts.orgId, route.orgId),
          eq(checkouts.id, checkoutId),
          eq(checkouts.paymentProvider, "paypal"),
          eq(checkouts.providerAccountId, route.accountId),
          eq(checkouts.merchantAccountId, route.merchantAccountId),
          eq(checkouts.providerSessionId, sessionId),
        )).limit(1);
        if (row?.delivery) {
          const name = [row.delivery.firstName?.trim(), row.delivery.lastName?.trim()].filter(Boolean).join(" ").trim() || undefined;
          return normalizeShippingAddress({
            name,
            address1: row.delivery.address1,
            address2: row.delivery.address2,
            city: row.delivery.city,
            provinceCode: row.delivery.provinceCode,
            zip: row.delivery.zip,
            countryCode: row.delivery.countryCode,
          });
        }
      }
      return null;
    });
  }

  async function saveConfirmed(
    key: string,
    requestDigest: string,
    fence: number,
    remoteId: string | null,
    operationResult: Payment | Refund,
    sessionResult?: Session,
    saveOpts?: { keepNextDueAt?: boolean },
  ) {
    if (!db) return;
    const finishAt = new Date(now());
    const payload = {
      value: serializeOperation(operationResult),
      ...(sessionResult ? { session: sessionResult } : {}),
    };
    await withOrg(route.orgId, () => db.transaction(async tx => {
      await tx.insert(snapshots).values({
        orgId: route.orgId,
        id: responseSnapshotId(requestDigest),
        money: payload,
        currency: operationResult.amount.currency,
        lines: [],
        tax: {},
        createdAt: finishAt,
      }).onConflictDoNothing();

      if ("status" in operationResult) {
        const existingLatest = await readLatestPayPalSnapshot(tx, route.orgId, requestDigest);
        const existingParsed = existingLatest ? deserializeOperation(existingLatest.value) : null;
        const existingStatus = existingParsed && "status" in existingParsed ? existingParsed.status : null;
        const existingRank = existingStatus ? REFUND_STATUS_RANK[existingStatus] : -1;
        if ((operationResult.status === "succeeded" || operationResult.status === "failed") &&
            REFUND_STATUS_RANK[operationResult.status] >= existingRank) {
          await tx.insert(snapshots).values({
            orgId: route.orgId,
            id: paypalSettlementSnapshotId(requestDigest, operationResult.status),
            money: payload,
            currency: operationResult.amount.currency,
            lines: [],
            tax: {},
            createdAt: finishAt,
          }).onConflictDoNothing();
        }
        const wasTerminal = existingStatus !== null && existingStatus !== "pending";
        const nowTerminal = operationResult.status !== "pending" || wasTerminal;
        await tx.update(ops).set({
          state: "confirmed",
          remoteId,
          lastErrorCode: null,
          leaseUntil: null,
          ...(nowTerminal
            ? (wasTerminal ? {} : { nextDueAt: saveOpts?.keepNextDueAt ? finishAt : null })
            : { nextDueAt: finishAt }),
          updatedAt: finishAt,
        }).where(and(opKey(key), eq(ops.attemptFence, fence)));
        return;
      }

      await tx.update(ops).set({
        state: "confirmed",
        remoteId,
        lastErrorCode: null,
        leaseUntil: null,
        nextDueAt: null,
        updatedAt: finishAt,
      }).where(and(opKey(key), eq(ops.attemptFence, fence)));
    }));
  }

  async function persistWrite<T, R extends Payment | Refund>(
    operation: "createSession" | "confirm" | "capture" | "void" | "refund",
    key: string,
    requestFacts: Record<string, unknown>,
    currency: string,
    o: CallOptions,
    execute: () => Result<{ value: T; operationResult: R; remoteId: string | null; sessionResult?: Session }>,
    replayFromSnapshot: (snap: Record<string, unknown>) => T | null,
  ): Result<T> {
    if (!db) {
      const response = await execute();
      if (!response.ok) return response;
      operations.set(key, structuredClone(response.value.operationResult));
      return ok(response.value.value);
    }
    if (!validKey(key)) return fail("invalid");
    if (orgInScope() && orgInScope() !== route.orgId) return fail("configuration");
    const requestDigest = paypalOperationDigest(route, operation, key, requestFacts);
    const leaseMs = Number.isSafeInteger(o?.timeoutMs) && o.timeoutMs > 0 ? o.timeoutMs : 10_000;
    const at = new Date(now());
    const leaseUntil = new Date(at.getTime() + leaseMs);

    type BeginDecision =
      | { kind: "send"; fence: number }
      | { kind: "replay"; value: T }
      | { kind: "conflict" }
      | { kind: "busy" };

    const decision: BeginDecision = await withOrg(route.orgId, () => db.transaction(async tx => {
      let existing: typeof ops.$inferSelect | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        [existing] = await tx.select().from(ops).where(opKey(key)).for("update");
        if (existing) break;
        const [inserted] = await tx.insert(ops).values({
          orgId: route.orgId,
          paymentProvider: "paypal",
          providerAccountId: route.accountId,
          merchantAccountId: route.merchantAccountId,
          operationKey: key,
          operation,
          requestDigest,
          state: "prepared",
          attemptFence: 1,
          createdAt: at,
          updatedAt: at,
        }).onConflictDoNothing().returning();
        if (inserted) {
          await tx.insert(snapshots).values({
            orgId: route.orgId,
            id: requestSnapshotId(requestDigest),
            money: { operation, ...requestFacts },
            currency,
            lines: [],
            tax: {},
            createdAt: at,
          }).onConflictDoNothing();
          await tx.update(ops).set({ state: "sent", leaseUntil, updatedAt: at }).where(and(opKey(key), eq(ops.attemptFence, 1)));
          return { kind: "send" as const, fence: 1 };
        }
      }
      if (!existing) return { kind: "busy" as const };
      if (existing.requestDigest !== requestDigest || existing.operation !== operation) {
        return { kind: "conflict" as const };
      }
      if (existing.state === "confirmed") {
        const snap = await readLatestPayPalSnapshot(tx, route.orgId, requestDigest);
        const replayed = snap ? replayFromSnapshot(snap) : null;
        if (replayed !== null) return { kind: "replay" as const, value: replayed };
        return { kind: "conflict" as const };
      }
      if ((existing.state === "sent" || existing.state === "prepared") && existing.leaseUntil && existing.leaseUntil > at) {
        return { kind: "busy" as const };
      }
      if (existing.state === "refused" && !existing.lastErrorCode?.startsWith("retryable:")) {
        return { kind: "conflict" as const };
      }
      const next = existing.attemptFence + 1;
      await tx.update(ops).set({
        state: "sent",
        attemptFence: next,
        leaseUntil,
        lastErrorCode: null,
        nextDueAt: null,
        updatedAt: at,
      }).where(and(opKey(key), eq(ops.attemptFence, existing.attemptFence)));
      return { kind: "send" as const, fence: next };
    }));

    if (decision.kind === "conflict") return fail("conflict", false);
    if (decision.kind === "busy") return { ok: false, error: { kind: "retryable", code: "unavailable", outcome: "unknown" } };
    if (decision.kind === "replay") return ok(decision.value);

    const response = await execute();
    if (response.ok) {
      await saveConfirmed(
        key,
        requestDigest,
        decision.fence,
        response.value.remoteId,
        response.value.operationResult,
        response.value.sessionResult,
      );
      return ok(response.value.value);
    }
    const { error } = response;
    const unknown = error.kind === "provider" ? error.unknown : error.kind === "retryable" ? error.outcome === "unknown" : false;
    const state = unknown ? "unknown" : "refused";
    const reason = error.kind === "provider" && error.reason ? `:${error.reason}` : "";
    const code = `${error.kind}:${error.code}${reason}`;
    const finishedAt = new Date(now());
    await withOrg(route.orgId, () => db.update(ops).set({
      state,
      lastErrorCode: code,
      leaseUntil: null,
      nextDueAt: unknown ? finishedAt : null,
      updatedAt: finishedAt,
    }).where(and(opKey(key), eq(ops.attemptFence, decision.fence), eq(ops.state, "sent"))));
    return response;
  }

  const gateway: Gateway = {
    route, capabilities: paypalCapabilities, finance: finance(client, now, pageSize),
    minimum(currency) { return paypalCapabilities.supportedCurrencies.includes(currency) ? 1n : null; },
    async createSession(p, o) {
      if (!valid(p.amount) || !p.checkoutId || !["manual", "auto"].includes(p.capture)) return fail("invalid");
      const shippingAddress = p.shippingRequired === false
        ? null
        : p.shippingAddress !== undefined
          ? normalizeShippingAddress(p.shippingAddress)
          : null;
      if ((p.shippingRequired === true || (p.shippingRequired !== false && p.shippingAddress !== undefined)) && !shippingAddress) {
        return fail("invalid");
      }
      const requestFacts: Record<string, unknown> = {
        checkoutId: p.checkoutId,
        capture: p.capture,
        amount: { currency: p.amount.currency, minor: String(p.amount.minor) },
        returnUrl: p.returnUrl,
        ...(p.shippingRequired !== undefined ? { shippingRequired: p.shippingRequired } : {}),
        ...(shippingAddress ? { shippingAddress } : {}),
      };
      const orderBody = buildCreateOrderBody({
        checkoutId: p.checkoutId,
        capture: p.capture,
        amount: p.amount,
        returnUrl: p.returnUrl,
        shippingRequired: p.shippingRequired,
        shippingAddress,
      });
      return persistWrite(
        "createSession",
        p.key,
        requestFacts,
        p.amount.currency,
        o,
        () => project(client.createOrder(orderBody, p.key, o), order => {
          const redirectUrl = order.links?.find(l => l.rel === "approve" || l.rel === "payer-action")?.href;
          const expected = client.live ? "https://www.paypal.com/" : "https://www.sandbox.paypal.com/";
          if (redirectUrl && !redirectUrl.startsWith(expected)) throw new TypeError();
          const created = session(order);
          if (!same(created.amount, p.amount) || created.checkoutId !== p.checkoutId ||
            order.intent !== (p.capture === "manual" ? "AUTHORIZE" : "CAPTURE")) throw new TypeError();
          if (shippingAddress) sessionShipping.set(order.id, shippingAddress);
          const sessionResult: Session = { id: order.id, clientRef: order.id, redirectUrl };
          return { value: sessionResult, operationResult: created, remoteId: order.id, sessionResult };
        }, true),
        snap => deserializeSession(snap.session),
      );
    },
    retrieveSessionStatus(id, o) { return project(client.getOrder(id, o), session); },
    async confirm(p, o) {
      return persistWrite(
        "confirm",
        p.key,
        { sessionId: p.sessionId },
        "",
        o,
        async () => {
          const order = await client.getOrder(p.sessionId, o);
          if (!order.ok) return order;
          const frozenShipping = await loadFrozenShippingAddress(p.sessionId, order.value.purchase_units[0]?.custom_id);
          const approvedAddress = order.value.purchase_units[0]?.shipping?.address;
          if (frozenShipping && (!approvedAddress || !paypalShippingAddressesMatch(frozenShipping, approvedAddress))) {
            return fail("conflict", false, "shipping_address_mismatch");
          }
          const result = order.value.intent === "AUTHORIZE" ? client.authorizeOrder(p.sessionId, p.key, o)
            : client.captureOrder(p.sessionId, p.key, o);
          const response = await result;
          if (!response.ok) return response;
          const capturedAddress = response.value.purchase_units[0]?.shipping?.address;
          if (frozenShipping && (!capturedAddress || !paypalShippingAddressesMatch(frozenShipping, capturedAddress))) {
            return fail("conflict", false, "shipping_address_mismatch");
          }
          try {
            const value = response.value;
            if (value.intent !== order.value.intent || value.purchase_units[0].custom_id !== order.value.purchase_units[0].custom_id)
              throw new TypeError();
            const paid = session(value);
            if (!paid.paymentId || (value.intent === "CAPTURE") !== !!paid.chargeId || !same(paid.amount, fromMoney(order.value.purchase_units[0].amount))) throw new TypeError();
            return ok({ value: paid, operationResult: paid, remoteId: paid.paymentId });
          } catch {
            return fail("malformed", true);
          }
        },
        snap => {
          const parsed = deserializeOperation(snap.value);
          return parsed && "state" in parsed ? parsed : null;
        },
      );
    },
    async capture(p, o) {
      if (!valid(p.amount)) return fail("invalid");
      return persistWrite(
        "capture",
        p.key,
        { paymentId: p.paymentId, amount: { currency: p.amount.currency, minor: String(p.amount.minor) } },
        p.amount.currency,
        o,
        () => project(client.captureAuthorization(p.paymentId, {
          amount: toMoney(p.amount), final_capture: true,
        }, p.key, o), resource => {
          const result = payment(resource, "capture");
          if (!same(p.amount, result.amount)) throw new TypeError();
          return { value: result, operationResult: result, remoteId: result.chargeId ?? result.paymentId };
        }, true),
        snap => {
          const parsed = deserializeOperation(snap.value);
          return parsed && "state" in parsed ? parsed : null;
        },
      );
    },
    async void(p, o) {
      return persistWrite(
        "void",
        p.key,
        { paymentId: p.paymentId },
        "",
        o,
        async () => {
          const auth = await client.getAuthorization(p.paymentId, o);
          if (!auth.ok) return auth;
          return project(client.voidAuthorization(p.paymentId, p.key, o), () => {
            const voided = payment({ ...auth.value, status: "VOIDED" }, "authorization");
            return { value: voided, operationResult: voided, remoteId: voided.paymentId };
          }, true);
        },
        snap => {
          const parsed = deserializeOperation(snap.value);
          return parsed && "state" in parsed ? parsed : null;
        },
      );
    },
    async refund(p, o) {
      if (!valid(p.amount)) return fail("invalid");
      const customId = paypalRefundCustomId(p.key);
      return persistWrite(
        "refund",
        p.key,
        { paymentId: p.paymentId, amount: { currency: p.amount.currency, minor: String(p.amount.minor) } },
        p.amount.currency,
        o,
        () => project(client.refundCapture(p.paymentId, { amount: toMoney(p.amount), custom_id: customId }, p.key, o), resource => {
          const amount = fromMoney(resource.amount);
          if (!same(p.amount, amount) || !["COMPLETED", "PENDING", "FAILED", "CANCELLED"].includes(resource.status)) throw new TypeError();
          const refund: Refund = {
            id: resource.id,
            paymentId: p.paymentId,
            amount,
            status: resource.status === "COMPLETED" ? "succeeded" : resource.status === "PENDING" ? "pending" : "failed",
          };
          return { value: refund, operationResult: refund, remoteId: refund.id };
        }, true),
        snap => {
          const parsed = deserializeOperation(snap.value);
          return parsed && !("state" in parsed) ? parsed : null;
        },
      );
    },
    async retrievePayment(id, o) {
      const capture = await client.getCapture(id, o);
      if (!capture.ok && capture.error.kind === "provider" && capture.error.code === "invalid") {
        const auth = await client.getAuthorization(id, o);
        if (!auth.ok) return auth;
        const orderId = auth.value.supplementary_data?.related_ids?.order_id;
        if (orderId && (auth.value.status === "CAPTURED" || auth.value.status === "PARTIALLY_CAPTURED")) {
          return project(client.getOrder(orderId, o), order => {
            const captures = order.purchase_units[0]?.payments?.captures ?? [];
            const matched = captures.find(c => c.supplementary_data?.related_ids?.authorization_id === id) ?? captures.at(-1);
            return matched ? payment(matched, "capture", order) : session(order);
          });
        }
        return project(Promise.resolve(auth), value => payment(value, "authorization"));
      }
      return project(Promise.resolve(capture), value => payment(value, "capture"));
    },
    async findOperation(key, o) {
      if (!db) {
        const existing = operations.get(key) ?? null;
        if (existing && "status" in existing && existing.status === "pending") {
          const live = await client.getRefund(existing.id, o);
          if (live.ok) {
            const mapped = mapRefundResource(live.value, existing.paymentId, existing.amount);
            if (mapped) {
              operations.set(key, structuredClone(mapped));
              return ok(mapped);
            }
          }
        }
        return ok(structuredClone(existing));
      }
      if (!validKey(key)) return ok(null);
      if (orgInScope() && orgInScope() !== route.orgId) return fail("configuration");
      const loaded = await withOrg(route.orgId, async () => {
        const [op] = await db.select().from(ops).where(opKey(key));
        if (!op) return null;
        const [reqSnap] = await db.select({ money: snapshots.money }).from(snapshots)
          .where(and(eq(snapshots.orgId, route.orgId), eq(snapshots.id, requestSnapshotId(op.requestDigest))));
        const res = op.state === "confirmed"
          ? await readLatestPayPalSnapshot(db, route.orgId, op.requestDigest)
          : null;
        return { op, req: reqSnap?.money as Record<string, unknown> | undefined, res: res ?? undefined };
      });
      if (!loaded || loaded.op.state === "refused") return ok(null);
      const { op, req, res } = loaded;

      const recoverRefund = async (): Result<Refund | null> => {
        const captureId = typeof req?.paymentId === "string" ? req.paymentId : null;
        const expectedAmount = parseReqAmount(req?.amount);
        if (!captureId || !expectedAmount) return ok(null);
        let matched: PaymentResource | undefined;
        if (op.remoteId) {
          const direct = await client.getRefund(op.remoteId, o);
          if (direct.ok) {
            const relatedCap = direct.value.supplementary_data?.related_ids?.capture_id;
            if (relatedCap && relatedCap !== captureId) return fail("conflict", true);
            if (!["COMPLETED", "PENDING", "FAILED", "CANCELLED"].includes(direct.value.status)) return fail("malformed", true);
            matched = direct.value;
          } else if (direct.error.kind === "provider" && direct.error.code === "invalid") {
            const cap = await client.getCapture(captureId, o);
            if (!cap.ok) return cap;
            const orderId = cap.value.supplementary_data?.related_ids?.order_id;
            if (!orderId) return ok(null);
            const order = await client.getOrder(orderId, o);
            if (!order.ok) return order;
            matched = (order.value.purchase_units[0]?.payments?.refunds ?? []).find(r =>
              r.id === op.remoteId &&
              (!r.supplementary_data?.related_ids?.capture_id || r.supplementary_data.related_ids.capture_id === captureId) &&
              ["COMPLETED", "PENDING", "FAILED", "CANCELLED"].includes(r.status),
            );
          } else {
            return direct;
          }
        } else {
          const cap = await client.getCapture(captureId, o);
          if (!cap.ok) return cap;
          const orderId = cap.value.supplementary_data?.related_ids?.order_id;
          if (!orderId) return ok(null);
          const order = await client.getOrder(orderId, o);
          if (!order.ok) return order;
          const candidates = (order.value.purchase_units[0]?.payments?.refunds ?? []).filter(r =>
            (!r.supplementary_data?.related_ids?.capture_id || r.supplementary_data.related_ids.capture_id === captureId) &&
            ["COMPLETED", "PENDING", "FAILED", "CANCELLED"].includes(r.status),
          );
          const [claimedOps, claimedRefunds] = await withOrg(route.orgId, () => Promise.all([
            db.select({ remoteId: ops.remoteId }).from(ops).where(and(
              eq(ops.orgId, route.orgId),
              eq(ops.paymentProvider, "paypal"),
              eq(ops.providerAccountId, route.accountId),
              eq(ops.merchantAccountId, route.merchantAccountId),
              eq(ops.operation, "refund"),
              ne(ops.operationKey, key),
              isNotNull(ops.remoteId),
            )),
            db.select({ providerRefundId: refundRows.providerRefundId }).from(refundRows).where(and(
              eq(refundRows.orgId, route.orgId),
              eq(refundRows.paymentProvider, "paypal"),
              eq(refundRows.providerAccountId, route.accountId),
              eq(refundRows.merchantAccountId, route.merchantAccountId),
              ...(UUID_RE.test(key) ? [ne(refundRows.id, key)] : []),
              isNotNull(refundRows.providerRefundId),
            )),
          ]));
          const claimedIds = new Set([
            ...claimedOps.map(row => row.remoteId!),
            ...claimedRefunds.map(row => row.providerRefundId!),
          ]);
          const matching = candidates.filter(r => {
            if (claimedIds.has(r.id)) return false;
            try {
              if (!same(fromMoney(r.amount), expectedAmount)) return false;
            } catch {
              return false;
            }
            const createdMs = r.create_time ? Date.parse(r.create_time) : Number.NaN;
            if (Number.isFinite(createdMs) && createdMs < op.createdAt.getTime() - 300_000) return false;
            return true;
          });
          if (!matching.length) return ok(null);
          const expectedCustomId = paypalRefundCustomId(key);
          const correlated = matching.filter(r => r.custom_id === expectedCustomId);
          if (correlated.length === 1) {
            matched = correlated[0];
          } else if (correlated.length > 1) {
            return fail("conflict", true, "ambiguous_refund");
          } else {
            const untagged = matching.filter(r => !r.custom_id?.startsWith("rf_"));
            if (untagged.length === 1) {
              const hasOtherUnbound = await withOrg(route.orgId, async () => {
                const [otherOps, otherRefunds] = await Promise.all([
                  db.select({ key: ops.operationKey })
                    .from(ops)
                    .innerJoin(snapshots, and(eq(snapshots.orgId, ops.orgId), sql`${snapshots.id} = left(${ops.requestDigest},32)::uuid`))
                    .where(and(
                      eq(ops.orgId, route.orgId),
                      eq(ops.paymentProvider, "paypal"),
                      eq(ops.providerAccountId, route.accountId),
                      eq(ops.merchantAccountId, route.merchantAccountId),
                      eq(ops.operation, "refund"),
                      ne(ops.operationKey, key),
                      inArray(ops.state, ["prepared", "sent", "unknown"]),
                      isNull(ops.remoteId),
                      sql`${snapshots.money}->>'paymentId' = ${captureId}`,
                    ))
                    .limit(1),
                  db.select({ id: refundRows.id })
                    .from(refundRows)
                    .leftJoin(orderRows, and(eq(orderRows.orgId, refundRows.orgId), eq(orderRows.id, refundRows.orderId)))
                    .where(and(
                      eq(refundRows.orgId, route.orgId),
                      eq(refundRows.paymentProvider, "paypal"),
                      eq(refundRows.providerAccountId, route.accountId),
                      eq(refundRows.merchantAccountId, route.merchantAccountId),
                      eq(refundRows.status, "pending"),
                      isNull(refundRows.providerRefundId),
                      or(
                        eq(refundRows.providerPaymentId, captureId),
                        eq(orderRows.providerChargeId, captureId),
                      ),
                      ...(UUID_RE.test(key) ? [ne(refundRows.id, key)] : []),
                    ))
                    .limit(1),
                ]);
                return otherOps.length > 0 || otherRefunds.length > 0;
              });
              if (hasOtherUnbound) return fail("conflict", true, "ambiguous_refund");
              matched = untagged[0];
            } else if (untagged.length > 1) {
              return fail("conflict", true, "ambiguous_refund");
            } else {
              return ok(null);
            }
          }
        }
        if (!matched) return ok(null);
        let amount: Amount;
        try {
          amount = fromMoney(matched.amount);
        } catch {
          return fail("malformed", true);
        }
        if (!same(amount, expectedAmount)) return fail("conflict", true);
        const refund: Refund = {
          id: matched.id,
          paymentId: captureId,
          amount,
          status: matched.status === "COMPLETED" ? "succeeded" : matched.status === "PENDING" ? "pending" : "failed",
        };
        await saveConfirmed(key, op.requestDigest, op.attemptFence, refund.id, refund, undefined, { keepNextDueAt: true });
        return ok(refund);
      };

      const recoverCreateSession = async (): Result<Payment | null> => {
        if (op.remoteId) {
          const current = await gateway.retrieveSessionStatus(op.remoteId, o);
          if (!current.ok) return current;
          await saveConfirmed(key, op.requestDigest, op.attemptFence, op.remoteId, current.value);
          return ok(current.value);
        }
        const checkoutId = typeof req?.checkoutId === "string" ? req.checkoutId : null;
        const capture = req?.capture === "auto" || req?.capture === "manual" ? req.capture : null;
        const returnUrl = typeof req?.returnUrl === "string" ? req.returnUrl : null;
        const expectedAmount = parseReqAmount(req?.amount);
        if (!checkoutId || !capture || !returnUrl || !expectedAmount || !valid(expectedAmount)) return ok(null);
        const shippingRequired = typeof req?.shippingRequired === "boolean" ? req.shippingRequired : undefined;
        const shippingAddress = shippingRequired === false ? null : normalizeShippingAddress(req?.shippingAddress);
        if (shippingRequired === true && !shippingAddress) return ok(null);
        const orderRes = await client.createOrder(buildCreateOrderBody({
          checkoutId,
          capture,
          amount: expectedAmount,
          returnUrl,
          shippingRequired,
          shippingAddress,
        }), key, o);
        if (!orderRes.ok) return orderRes;
        const order = orderRes.value;
        const redirectUrl = order.links?.find(l => l.rel === "approve" || l.rel === "payer-action")?.href;
        const expectedOrigin = client.live ? "https://www.paypal.com/" : "https://www.sandbox.paypal.com/";
        if (redirectUrl && !redirectUrl.startsWith(expectedOrigin)) return fail("malformed", true);
        let created: Payment;
        try {
          created = session(order);
        } catch {
          return fail("malformed", true);
        }
        if (!same(created.amount, expectedAmount) || created.checkoutId !== checkoutId ||
            order.intent !== (capture === "manual" ? "AUTHORIZE" : "CAPTURE")) {
          return fail("conflict", true);
        }
        if (shippingAddress) sessionShipping.set(order.id, shippingAddress);
        const sessionResult: Session = { id: order.id, clientRef: order.id, redirectUrl };
        await saveConfirmed(key, op.requestDigest, op.attemptFence, order.id, created, sessionResult);
        return ok(created);
      };

      if (op.state === "confirmed") {
        const parsed = res ? deserializeOperation(res.value) : null;
        if (parsed) {
          if (op.operation === "refund" && "status" in parsed && parsed.status === "pending" && op.remoteId) {
            const refreshed = await recoverRefund();
            if (!refreshed.ok) return refreshed.error.kind === "retryable" ? ok(parsed) : refreshed;
            return refreshed.value ? ok(refreshed.value) : ok(parsed);
          }
          return ok(parsed);
        }
        if (op.operation === "refund") return recoverRefund();
        if (op.remoteId) {
          if (op.operation === "createSession") return gateway.retrieveSessionStatus(op.remoteId, o);
          if (op.operation === "confirm" || op.operation === "capture" || op.operation === "void") {
            return gateway.retrievePayment(op.remoteId, o);
          }
        }
        return ok(null);
      }
      if (op.operation === "confirm" && typeof req?.sessionId === "string") {
        const orderRes = await client.getOrder(req.sessionId, o);
        if (!orderRes.ok) return orderRes;
        const frozenShipping = await loadFrozenShippingAddress(req.sessionId, orderRes.value.purchase_units[0]?.custom_id);
        const actualAddress = orderRes.value.purchase_units[0]?.shipping?.address;
        if (frozenShipping && (!actualAddress || !paypalShippingAddressesMatch(frozenShipping, actualAddress))) {
          return fail("conflict", false, "shipping_address_mismatch");
        }
        let current: Payment;
        try { current = session(orderRes.value); }
        catch { return fail("malformed", false); }
        if (current.paymentId && ["paid", "authorized", "declined", "voided"].includes(current.state)) {
          await saveConfirmed(key, op.requestDigest, op.attemptFence, current.paymentId, current);
          return ok(current);
        }
      }
      if (op.operation === "void" && typeof req?.paymentId === "string") {
        const current = await gateway.retrievePayment(req.paymentId, o);
        if (!current.ok) return current;
        if (current.value.state === "voided") {
          await saveConfirmed(key, op.requestDigest, op.attemptFence, current.value.paymentId, current.value);
          return ok(current.value);
        }
      }
      if (op.operation === "capture" && typeof req?.paymentId === "string") {
        const expectedAmount = parseReqAmount(req?.amount);
        const auth = await client.getAuthorization(req.paymentId, o);
        if (!auth.ok) return auth;
        const orderId = auth.value.supplementary_data?.related_ids?.order_id;
        if (orderId && (auth.value.status === "CAPTURED" || auth.value.status === "PARTIALLY_CAPTURED")) {
          const orderRes = await client.getOrder(orderId, o);
          if (!orderRes.ok) return orderRes;
          const captures = (orderRes.value.purchase_units[0]?.payments?.captures ?? []).filter(c =>
            !c.supplementary_data?.related_ids?.authorization_id ||
            c.supplementary_data.related_ids.authorization_id === req.paymentId,
          );
          const matched = expectedAmount
            ? captures.find(c => {
              try { return same(fromMoney(c.amount), expectedAmount); } catch { return false; }
            })
            : captures.at(-1);
          if (matched) {
            let captured: Payment;
            try { captured = payment(matched, "capture", orderRes.value); }
            catch { return fail("malformed", true); }
            if (captured.state === "paid" && captured.chargeId) {
              await saveConfirmed(key, op.requestDigest, op.attemptFence, captured.chargeId, captured);
              return ok(captured);
            }
          }
        }
      }
      if (op.operation === "refund") return recoverRefund();
      if (op.operation === "createSession") return recoverCreateSession();
      return ok(null);
    },
    async submitEvidence(p, o) {
      if (p.fileRefs?.length) return fail("unsupported");
      let payload;
      try { payload = evidence(p); } catch { return fail("invalid"); }
      if (p.reconcile || p.reconcileOnly) {
        const dispute = await client.getDispute(p.disputeId, o);
        if (!dispute.ok) return dispute;
        const submitted = dispute.value.evidences ?? [];
        if (payload.evidences.every(item => submitted.some(e => e.source === "SELLER" && e.evidence_type === item.evidence_type &&
          e.notes === item.notes && item.documents?.every(d => e.documents?.some(doc => doc.name === d.name)) !== false)))
          return ok(undefined);
        if (p.reconcileOnly || dispute.value.status !== "WAITING_FOR_SELLER_RESPONSE") return fail("conflict", true);
      }
      if (p.dueBy && p.dueBy.getTime() <= now()) return fail("invalid");
      return client.provideDisputeEvidence(p.disputeId, payload.form, p.key, o);
    },
    async expireSession() { return fail("unsupported"); },
    async vault() { return fail("unsupported"); },
    async chargeMit() { return fail("unsupported"); },
  };
  return gateway;
}

type Info = Transaction["transaction_info"];
const withdrawal = (t: Info) => t.transaction_event_code.startsWith("T04");

function movement(t: Info): Movement {
  const gross = fromMoney(t.transaction_amount);
  const fee = t.fee_amount ? fromMoney(t.fee_amount) : null;
  const net = fee?.currency === gross.currency ? { currency: gross.currency, minor: sumMinor([gross.minor, fee.minor]) } : null;
  return { id: t.transaction_id, state: t.transaction_status, created: t.transaction_initiation_date, gross, net, fee, fx: null, presentment: null,
    payoutId: withdrawal(t) ? t.transaction_id : null,
    paymentId: withdrawal(t) ? null : t.paypal_reference_id ?? t.transaction_id, type: t.transaction_event_code };
}

function finance(client: PayPalClient, now: () => number, size: number): ProviderFinancePort {
  async function search<T>(p: Cursor, o: CallOptions, map: (t: Info) => T[]): Result<Page<T>> {
    const since = Date.parse(p.since);
    const [start, until, page] = p.cursor ? p.cursor.split("/").map(Number) : [since, now(), 1];
    if (![start, since, until, page].every(Number.isSafeInteger) || start < since || until < start ||
      page < 1 || (p.cursor !== null && !/^\d+\/\d+\/\d+$/.test(p.cursor))) return fail("invalid");
    const end = Math.min(start + 30 * 86_400_000, until);
    if (!Number.isFinite(new Date(until).getTime())) return fail("invalid");
    return project(client.listTransactions({ start_date: new Date(start).toISOString(), end_date: new Date(end).toISOString(),
      page: String(page), page_size: String(size), fields: "all" }, o), result => ({
      rows: result.transaction_details.flatMap(t => map(t.transaction_info)),
      next: page < result.total_pages ? [start, until, page + 1].join("/") :
        end < until ? [end + 1, until, 1].join("/") : null,
    }));
  }
  return {
    getBalance(o) { return project(client.getBalances(o), result => result.balances.map(b => fromMoney(b.available_balance))); },
    listPayouts(p, o) {
      return search<Payout>(p, o, t => withdrawal(t) ? [{ id: t.transaction_id, kind: "payout",
        created: t.transaction_initiation_date, state: t.transaction_status, amount: fromMoney(t.transaction_amount) }] : []);
    },
    listBalanceTransactions(p, o) {
      return search(p, o, t => {
        const row = movement(t);
        return !p.payoutId || p.payoutId === row.payoutId ? [row] : [];
      });
    },
  };
}
