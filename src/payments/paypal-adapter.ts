import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { sumMinor } from "../money/money.ts";
import { createHash } from "node:crypto";
import { releaseCheckout } from "../checkout/release.ts";
import type { CallOptions } from "../checkout/stripe.ts";
import type { Db, Queryable, Tx } from "../db/client.ts";
import { orgInScope, withOrg } from "../db/org-scope.ts";
import { checkouts, orders as orderRows, paymentSnapshots as snapshots, providerOperations as ops, refunds as refundRows } from "../db/schema.ts";
import { logger } from "../ops/log.ts";
import { editFlag, withSegment } from "../orders/attention.ts";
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
import {
  extractPayPalParentCaptureId,
  verifyPayPalRefundParentCapture,
  type PayPalParentCaptureEvidence,
  type PayPalParentCaptureResource,
} from "./paypal-webhooks.ts";
import type { Amount, Capability, Cursor, Failure, Movement, Page, Payment, PaymentGatewayPort, PaymentState,
  Payout, ProviderFinancePort, Refund, RefundCandidate, Result, Route, Session, ShippingAddressInput } from "./port.ts";

export { extractPayPalParentCaptureId, verifyPayPalRefundParentCapture };
export type { PayPalParentCaptureEvidence, PayPalParentCaptureResource };

export type PayPalRoute = Omit<Route, "paymentProvider"> & { readonly paymentProvider: "paypal" };
export type PayPalGatewayOptions = {
  db?: Db;
  now?: () => number;
  pageSize?: number;
};
export type ResolveAmbiguousPayPalRefundInput = {
  operationKey: string;
  refundId: string;
  actor: string;
  reason?: string;
};
export type RetrievedPayPalRefund = Refund & {
  readonly correlationTag: string | null;
};
export type PayPalGateway = Omit<PaymentGatewayPort, "route" | "finance"> & {
  readonly route: PayPalRoute;
  readonly finance: ProviderFinancePort;
  retrieveRefund(refundId: string, captureId: string, expectedAmount: Amount, o: CallOptions): Result<RetrievedPayPalRefund | null>;
  resolveAmbiguousRefund(input: ResolveAmbiguousPayPalRefundInput, o: CallOptions): Result<Refund>;
};
export function isPayPalGateway(g: PaymentGatewayPort): g is PayPalGateway {
  return g.route.paymentProvider === "paypal" && "retrieveRefund" in g && typeof g.retrieveRefund === "function";
}
export function resolveAmbiguousPayPalRefund(
  gateway: PayPalGateway,
  input: ResolveAmbiguousPayPalRefundInput,
  o: CallOptions = { timeoutMs: 10_000, retries: 0 },
): Result<Refund> {
  return gateway.resolveAmbiguousRefund(input, o);
}
export const PAYPAL_POST_CAPTURE_MISMATCH_RECONCILING = "shipping_address_mismatch_reconciling";
export const PAYPAL_POST_CAPTURE_MISMATCH_ERROR = "shipping_address_mismatch_after_capture";
export const PAYPAL_CAPTURE_PENDING_ERROR = "paypal_capture_pending";
export const PAYPAL_AMBIGUOUS_REFUND_ERROR = "ambiguous_refund_manual_review";
export const PAYPAL_REFUND_FAILED_ERROR = "paypal_refund_failed";
export const RECONCILED_REFUND_PENDING_ERROR = "reconciled_refund_pending";
export const RECONCILED_VOID_PENDING_ERROR = "reconciled_void_pending";
export const RECONCILED_REFUND_FAILED_ERROR = "reconciled_refund_failed";
export const CHECKOUT_RELEASE_FAILED_ERROR = "checkout_release_failed";
export const REVERSAL_CLAIM_OPERATION = "reconciliation_reversal_claim";
export function isPayPalPostCaptureMismatchCode(code: string | null | undefined): boolean {
  return code === PAYPAL_POST_CAPTURE_MISMATCH_RECONCILING
    || code === PAYPAL_POST_CAPTURE_MISMATCH_ERROR
    || code === "provider:conflict:shipping_address_mismatch";
}
const verifiedPayPalPayments = new WeakSet<Payment>();
function markPayPalShippingVerified(payment: Payment): Payment {
  verifiedPayPalPayments.add(payment);
  return payment;
}
export function isPayPalShippingVerified(payment: Payment): boolean {
  return verifiedPayPalPayments.has(payment);
}
const REFUND_CLOCK_SKEW_BEFORE_MS = 5 * 60_000;
const MAX_PAYPAL_REFUND_ATTEMPTS = 20;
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
const paypalRefundAttemptStartSnapshotId = (requestDigest: string, attempt: number) =>
  digest(["paypal:refund:attempt_start", requestDigest, attempt]).slice(0, 32);
const paypalRefundAttemptResponseSnapshotId = (requestDigest: string, attempt: number) =>
  attempt <= 1 ? paypalResponseSnapshotId(requestDigest) : digest(["paypal:response", requestDigest, attempt]).slice(0, 32);
const paypalRefundAttemptSettlementSnapshotId = (requestDigest: string, attempt: number, status: "succeeded" | "failed") =>
  attempt <= 1 ? paypalSettlementSnapshotId(requestDigest, status) : digest(["paypal:settlement", requestDigest, attempt, status]).slice(0, 32);
export type ParsedReversalKey =
  | { kind: "base"; attempt: 1 }
  | { kind: "numbered"; attempt: number }
  | { kind: "legacy"; suffix: string };

export type ReversalHistoryDecision<T> =
  | { kind: "empty"; nextAttempt: 1 }
  | { kind: "latest"; row: T; parsed: ParsedReversalKey; attemptNumber: number; nextAttempt: number }
  | { kind: "ambiguous"; reason: string; rows: T[] };

export function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

export function reversalClaimKey(reversalKey: string): string {
  return `recon_claim_${reversalKey}`;
}

export function parseReversalClaimKey(
  prefix: "recon_refund" | "recon_void",
  parentOperationKey: string,
  claimOperationKey: string,
): { claimedKey: string; parsed: ParsedReversalKey } | null {
  if (!claimOperationKey.startsWith("recon_claim_")) return null;
  const claimedKey = claimOperationKey.slice("recon_claim_".length);
  const parsed = parseReversalAttemptKey(prefix, parentOperationKey, claimedKey);
  if (!parsed) return null;
  return { claimedKey, parsed };
}

export function parseReversalAttemptKey(
  prefix: "recon_refund" | "recon_void",
  parentOperationKey: string,
  operationKey: string,
): ParsedReversalKey | null {
  const base = `${prefix}_${parentOperationKey}`;
  if (operationKey === base) return { kind: "base", attempt: 1 };
  if (!operationKey.startsWith(`${base}_`)) return null;
  const suffix = operationKey.slice(base.length + 1);
  if (/^[0-9a-f]{8}$/i.test(suffix)) {
    return { kind: "legacy", suffix: suffix.toLowerCase() };
  }
  const match = /^a([1-9]\d*)$/.exec(suffix);
  if (match) {
    const attempt = Number(match[1]);
    if (Number.isSafeInteger(attempt) && attempt >= 1) {
      return { kind: "numbered", attempt };
    }
  }
  return null;
}

export function analyzeReversalHistory<T extends { operationKey: string; state: string; createdAt: Date; remoteId?: string | null }>(
  prefix: "recon_refund" | "recon_void",
  parentOperationKey: string,
  rows: readonly T[],
): ReversalHistoryDecision<T> {
  const matched = rows
    .map((row) => ({ row, parsed: parseReversalAttemptKey(prefix, parentOperationKey, row.operationKey) }))
    .filter((entry): entry is { row: T; parsed: ParsedReversalKey } => entry.parsed !== null);

  if (matched.length === 0) {
    return { kind: "empty", nextAttempt: 1 };
  }

  const maxNumeric = matched.reduce(
    (max, entry) => (entry.parsed.kind === "legacy" ? max : Math.max(max, entry.parsed.attempt)),
    0,
  );
  const nextAttempt = Math.max(maxNumeric, matched.length) + 1;

  const active = matched.filter((entry) => entry.row.state !== "refused");
  if (active.length > 1) {
    return {
      kind: "ambiguous",
      reason: "multiple_non_refused_reversals",
      rows: active.map((entry) => entry.row),
    };
  }

  const orderedAll = [...matched].sort((a, b) => {
    const timeDiff = a.row.createdAt.getTime() - b.row.createdAt.getTime();
    if (timeDiff !== 0) return timeDiff;
    const rankA = a.parsed.kind === "base" ? 0 : a.parsed.kind === "legacy" ? 1 : 2;
    const rankB = b.parsed.kind === "base" ? 0 : b.parsed.kind === "legacy" ? 1 : 2;
    if (rankA !== rankB) return rankA - rankB;
    if (a.parsed.kind === "numbered" && b.parsed.kind === "numbered") {
      return a.parsed.attempt - b.parsed.attempt;
    }
    return a.row.operationKey.localeCompare(b.row.operationKey);
  });

  if (active.length === 1) {
    const act = active[0];
    const actTime = act.row.createdAt.getTime();
    const others = matched.filter((entry) => entry.row.operationKey !== act.row.operationKey);
    if (act.parsed.kind === "base") {
      if (others.length > 0) {
        return { kind: "ambiguous", reason: "non_refused_base_with_retries", rows: matched.map((entry) => entry.row) };
      }
      return { kind: "latest", row: act.row, parsed: act.parsed, attemptNumber: 1, nextAttempt };
    }
    if (act.parsed.kind === "legacy") {
      for (const other of others) {
        if (other.parsed.kind === "numbered") {
          return { kind: "ambiguous", reason: "legacy_active_with_numbered_retry", rows: matched.map((entry) => entry.row) };
        }
        const otherTime = other.row.createdAt.getTime();
        if (other.parsed.kind === "legacy" && otherTime >= actTime) {
          return { kind: "ambiguous", reason: "unprovable_legacy_order", rows: matched.map((entry) => entry.row) };
        }
        if (other.parsed.kind === "base" && otherTime > actTime) {
          return { kind: "ambiguous", reason: "legacy_predates_base", rows: matched.map((entry) => entry.row) };
        }
      }
      const idx = orderedAll.findIndex((entry) => entry.row.operationKey === act.row.operationKey);
      return { kind: "latest", row: act.row, parsed: act.parsed, attemptNumber: Math.max(2, idx + 1), nextAttempt };
    }
    for (const other of others) {
      if (other.parsed.kind === "numbered" && other.parsed.attempt > act.parsed.attempt) {
        return { kind: "ambiguous", reason: "lower_numbered_active_with_higher_retry", rows: matched.map((entry) => entry.row) };
      }
      if (other.parsed.kind === "legacy" && other.row.createdAt.getTime() >= actTime) {
        return { kind: "ambiguous", reason: "numbered_not_after_legacy", rows: matched.map((entry) => entry.row) };
      }
    }
    return { kind: "latest", row: act.row, parsed: act.parsed, attemptNumber: act.parsed.attempt, nextAttempt };
  }

  const hasLegacy = matched.some((entry) => entry.parsed.kind === "legacy");
  const latest = hasLegacy
    ? orderedAll.at(-1)!
    : [...matched].sort((a, b) => {
      const numA = a.parsed.kind === "legacy" ? 0 : a.parsed.attempt;
      const numB = b.parsed.kind === "legacy" ? 0 : b.parsed.attempt;
      return numB - numA || b.row.createdAt.getTime() - a.row.createdAt.getTime() || b.row.operationKey.localeCompare(a.row.operationKey);
    })[0];
  const attemptNumber = latest.parsed.kind === "legacy"
    ? Math.max(2, matched.length)
    : latest.parsed.attempt;
  return { kind: "latest", row: latest.row, parsed: latest.parsed, attemptNumber, nextAttempt };
}
export function paypalRefundAttemptWireKey(operationKey: string, attempt: number): string {
  if (attempt <= 1) return operationKey;
  const suffix = `_a${attempt}`;
  if (operationKey.length + suffix.length <= 108) return `${operationKey}${suffix}`;
  return `rf_${digest(["paypal:refund:attempt", operationKey, attempt]).slice(0, 48)}${suffix}`;
}
export const paypalPostCaptureObservationSnapshotId = (requestDigest: string) =>
  digest(["paypal:post_capture_mismatch", requestDigest]).slice(0, 32);
export const paypalAmbiguousCandidatesSnapshotId = (requestDigest: string, attempt = 1) =>
  attempt <= 1
    ? digest(["paypal:refund:ambiguous_candidates", requestDigest]).slice(0, 32)
    : digest(["paypal:refund:ambiguous_candidates", requestDigest, attempt]).slice(0, 32);
export const paypalManualResolutionSnapshotId = (requestDigest: string) =>
  digest(["paypal:manual_resolution", requestDigest]).slice(0, 32);
export const paypalExternalRefundSnapshotId = (
  route: Pick<Route, "orgId" | "accountId" | "merchantAccountId">,
  refundId: string,
  status: Refund["status"],
) => digest(["paypal:external_refund", route.orgId, route.accountId, route.merchantAccountId, refundId, status]).slice(0, 32);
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
export const paypalRefundAttemptCustomId = (operationKey: string, attempt: number) =>
  paypalRefundCustomId(paypalRefundAttemptWireKey(operationKey, attempt));
export function expectedPayPalRefundAttemptCustomId(
  operationKey: string,
  attempt: number,
  req?: Record<string, unknown>,
): string {
  if (attempt > 1) return paypalRefundAttemptCustomId(operationKey, attempt);
  return typeof req?.customId === "string" && req.customId.trim()
    ? req.customId.trim()
    : paypalRefundAttemptCustomId(operationKey, 1);
}
export function isPayPalRefundCorrelationTagForAttempt(
  tag: string,
  operationKey: string,
  attempt: number,
  req?: Record<string, unknown>,
): boolean {
  const normalized = tag.trim();
  if (
    !normalized
    || !operationKey.trim()
    || !Number.isInteger(attempt)
    || attempt < 1
    || attempt > MAX_PAYPAL_REFUND_ATTEMPTS
  ) {
    return false;
  }
  return normalized === expectedPayPalRefundAttemptCustomId(operationKey, attempt, req);
}
export function isPayPalRefundCorrelationTagForKey(tag: string, operationKey: string): boolean {
  const normalized = tag.trim();
  if (!normalized || !operationKey.trim()) return false;
  for (let attempt = 1; attempt <= MAX_PAYPAL_REFUND_ATTEMPTS; attempt++) {
    if (paypalRefundAttemptCustomId(operationKey, attempt) === normalized) return true;
  }
  return false;
}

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
  const parent = verifyPayPalRefundParentCapture(resource, captureId);
  if (!parent.ok) return null;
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
    paymentId: parent.captureId,
    amount,
    status: resource.status === "COMPLETED" ? "succeeded" : resource.status === "PENDING" ? "pending" : "failed",
  };
}

export async function readPayPalRefundAttemptInfo(
  q: Queryable,
  orgId: string,
  requestDigest: string,
): Promise<{ attempt: number; priorFailedRefundIds: string[] }> {
  const startEntries: { attempt: number; id: string }[] = [];
  for (let attempt = 2; attempt <= MAX_PAYPAL_REFUND_ATTEMPTS; attempt++) {
    startEntries.push({ attempt, id: paypalRefundAttemptStartSnapshotId(requestDigest, attempt) });
  }
  const rows = await q.select({ id: snapshots.id, money: snapshots.money }).from(snapshots)
    .where(and(eq(snapshots.orgId, orgId), inArray(snapshots.id, startEntries.map(s => s.id))));
  const byId = new Map(rows.map(r => [normUuid(r.id), r.money as Record<string, unknown> | null]));
  let current = 1;
  const priorFailedRefundIds: string[] = [];
  for (const entry of startEntries) {
    const meta = byId.get(entry.id);
    if (!meta) continue;
    current = entry.attempt;
    if (typeof meta.priorFailedRefundId === "string" && meta.priorFailedRefundId) {
      priorFailedRefundIds.push(meta.priorFailedRefundId);
    }
  }
  return { attempt: current, priorFailedRefundIds };
}

const readRefundAttemptInfo = readPayPalRefundAttemptInfo;

export async function readPayPalRefundCurrentAttempts(
  q: Queryable,
  orgId: string,
  requestDigests: readonly string[],
): Promise<Map<string, number>> {
  const unique = [...new Set(requestDigests)];
  const result = new Map<string, number>();
  if (unique.length === 0) return result;
  const idToEntry = new Map<string, { requestDigest: string; attempt: number }>();
  for (const requestDigest of unique) {
    result.set(requestDigest, 1);
    for (let attempt = 2; attempt <= MAX_PAYPAL_REFUND_ATTEMPTS; attempt++) {
      idToEntry.set(paypalRefundAttemptStartSnapshotId(requestDigest, attempt), { requestDigest, attempt });
    }
  }
  const rows = await q.select({ id: snapshots.id }).from(snapshots)
    .where(and(eq(snapshots.orgId, orgId), inArray(snapshots.id, [...idToEntry.keys()])));
  for (const row of rows) {
    const entry = idToEntry.get(normUuid(row.id));
    if (!entry) continue;
    const prev = result.get(entry.requestDigest) ?? 1;
    if (entry.attempt > prev) result.set(entry.requestDigest, entry.attempt);
  }
  return result;
}

export async function verifyPayPalRefundCandidateForCurrentAttempt(
  q: Queryable,
  orgId: string,
  op: Pick<typeof ops.$inferSelect, "operationKey" | "requestDigest">,
  req: Record<string, unknown> | undefined,
  candidate: { id: string; correlationTag: string | null },
): Promise<{ ok: true; attempt: number } | { ok: false; message: string }> {
  const attemptInfo = await readRefundAttemptInfo(q, orgId, op.requestDigest);
  if (attemptInfo.priorFailedRefundIds.includes(candidate.id)) {
    return {
      ok: false,
      message: `PayPal refund ${candidate.id} belongs to a prior failed attempt and cannot bind attempt ${attemptInfo.attempt}`,
    };
  }
  const normalizedTag = typeof candidate.correlationTag === "string" && candidate.correlationTag.trim()
    ? candidate.correlationTag.trim()
    : null;
  if (normalizedTag !== null) {
    if (!isPayPalRefundCorrelationTagForAttempt(normalizedTag, op.operationKey, attemptInfo.attempt, req)) {
      return {
        ok: false,
        message: `PayPal refund correlation tag does not match current attempt ${attemptInfo.attempt} for ${op.operationKey}`,
      };
    }
  }
  return { ok: true, attempt: attemptInfo.attempt };
}

async function readLatestPayPalSnapshot(
  q: Queryable,
  orgId: string,
  requestDigest: string,
  attempt = 1,
): Promise<Record<string, unknown> | null> {
  const resId = paypalRefundAttemptResponseSnapshotId(requestDigest, attempt);
  const succeededId = paypalRefundAttemptSettlementSnapshotId(requestDigest, attempt, "succeeded");
  const failedId = paypalRefundAttemptSettlementSnapshotId(requestDigest, attempt, "failed");
  const rows = await q.select({ id: snapshots.id, money: snapshots.money }).from(snapshots)
    .where(and(eq(snapshots.orgId, orgId), inArray(snapshots.id, [resId, succeededId, failedId])));
  const byId = new Map(rows.map(r => [normUuid(r.id), r.money]));
  const chosen = byId.get(failedId) ?? byId.get(succeededId) ?? byId.get(resId);
  return chosen && typeof chosen === "object" ? chosen as Record<string, unknown> : null;
}

async function readLatestPayPalRefundSnapshot(
  q: Queryable,
  orgId: string,
  requestDigest: string,
  attempt?: number,
): Promise<Record<string, unknown> | null> {
  const activeAttempt = attempt ?? (await readRefundAttemptInfo(q, orgId, requestDigest)).attempt;
  return readLatestPayPalSnapshot(q, orgId, requestDigest, activeAttempt);
}

export async function hasTerminalPayPalRefundSnapshot(q: Queryable, orgId: string, requestDigest: string): Promise<boolean> {
  const latest = await readLatestPayPalRefundSnapshot(q, orgId, requestDigest);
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
  if (op.remoteId && op.remoteId !== refund.id) return;
  const { attempt } = await readRefundAttemptInfo(tx, route.orgId, op.requestDigest);
  const payload = { value: serializeOperation(refund) };
  await tx.insert(snapshots).values({
    orgId: route.orgId,
    id: paypalRefundAttemptResponseSnapshotId(op.requestDigest, attempt),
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
  const existingLatest = await readLatestPayPalSnapshot(tx, route.orgId, op.requestDigest, attempt);
  const existingParsed = existingLatest ? deserializeOperation(existingLatest.value) : null;
  const existingRank = existingParsed && "status" in existingParsed ? REFUND_STATUS_RANK[existingParsed.status] : -1;
  if (refund.status === "succeeded" || refund.status === "failed") {
    if (REFUND_STATUS_RANK[refund.status] < existingRank) return;
    await tx.insert(snapshots).values({
      orgId: route.orgId,
      id: paypalRefundAttemptSettlementSnapshotId(op.requestDigest, attempt, refund.status),
      money: payload,
      currency: refund.amount.currency,
      lines: [],
      tax: {},
      createdAt: at,
    }).onConflictDoNothing();
    await tx.update(ops).set({
      state: refund.status === "failed" ? "refused" : "confirmed",
      remoteId: refund.id,
      lastErrorCode: refund.status === "failed" ? PAYPAL_REFUND_FAILED_ERROR : null,
      leaseUntil: null,
      nextDueAt: null,
      updatedAt: at,
    }).where(opWhere);
    if (op.operationKey.startsWith("recon_refund_")) {
      await tx.update(ops).set({
        state: refund.status === "failed" ? "refused" : "confirmed",
        lastErrorCode: refund.status === "failed" ? "reconciled_failed" : null,
        leaseUntil: null,
        nextDueAt: null,
        updatedAt: at,
      }).where(and(
        eq(ops.orgId, route.orgId),
        eq(ops.paymentProvider, "paypal"),
        eq(ops.providerAccountId, route.accountId),
        eq(ops.merchantAccountId, route.merchantAccountId),
        eq(ops.operation, REVERSAL_CLAIM_OPERATION),
        eq(ops.operationKey, reversalClaimKey(op.operationKey)),
      ));
    }
    return;
  }
  if (existingRank >= REFUND_STATUS_RANK.succeeded) return;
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
): PayPalGateway {
  if (route.paymentProvider !== "paypal" || route.live !== client.live) throw new TypeError("PayPal route mismatch");
  const opts: PayPalGatewayOptions = typeof nowOrOpts === "function"
    ? { now: nowOrOpts, pageSize: pageSizeArg, db: dbArg }
    : nowOrOpts;
  const now = opts.now ?? Date.now;
  const pageSize = opts.pageSize ?? 100;
  const db = opts.db;
  const operations = new Map<string, Payment | Refund>();
  const failedRefundAttempts = new Map<string, number>();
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
    saveOpts?: {
      keepNextDueAt?: boolean;
      operation?: "createSession" | "confirm" | "capture" | "void" | "refund";
      refundAttempt?: number;
    },
  ) {
    if (!db) return;
    const finishAt = new Date(now());
    const payload = {
      value: serializeOperation(operationResult),
      ...(sessionResult ? { session: sessionResult } : {}),
    };
    await withOrg(route.orgId, () => db.transaction(async tx => {
      const claimKeyToRetire =
        ("status" in operationResult && operationResult.status !== "pending" && key.startsWith("recon_refund_"))
        || ("state" in operationResult && operationResult.state === "voided" && key.startsWith("recon_void_"))
          ? reversalClaimKey(key)
          : null;
      if (claimKeyToRetire) {
        await tx.select({ key: ops.operationKey }).from(ops).where(and(
          eq(ops.orgId, route.orgId),
          eq(ops.paymentProvider, "paypal"),
          eq(ops.providerAccountId, route.accountId),
          eq(ops.merchantAccountId, route.merchantAccountId),
          inArray(ops.operationKey, [key, claimKeyToRetire].sort()),
        )).orderBy(asc(ops.operationKey)).for("update");
      }
      if ("status" in operationResult) {
        const attempt = saveOpts?.refundAttempt ?? (await readRefundAttemptInfo(tx, route.orgId, requestDigest)).attempt;
        await tx.insert(snapshots).values({
          orgId: route.orgId,
          id: paypalRefundAttemptResponseSnapshotId(requestDigest, attempt),
          money: payload,
          currency: operationResult.amount.currency,
          lines: [],
          tax: {},
          createdAt: finishAt,
        }).onConflictDoNothing();

        const existingLatest = await readLatestPayPalSnapshot(tx, route.orgId, requestDigest, attempt);
        const existingParsed = existingLatest ? deserializeOperation(existingLatest.value) : null;
        const existingStatus = existingParsed && "status" in existingParsed ? existingParsed.status : null;
        const existingRank = existingStatus ? REFUND_STATUS_RANK[existingStatus] : -1;
        if (operationResult.status === "succeeded" || operationResult.status === "failed") {
          if (REFUND_STATUS_RANK[operationResult.status] < existingRank) return;
          await tx.insert(snapshots).values({
            orgId: route.orgId,
            id: paypalRefundAttemptSettlementSnapshotId(requestDigest, attempt, operationResult.status),
            money: payload,
            currency: operationResult.amount.currency,
            lines: [],
            tax: {},
            createdAt: finishAt,
          }).onConflictDoNothing();
          const wasTerminal = existingStatus !== null && existingStatus !== "pending";
          if (operationResult.status === "failed") {
            await tx.update(ops).set({
              state: "refused",
              remoteId,
              lastErrorCode: PAYPAL_REFUND_FAILED_ERROR,
              leaseUntil: null,
              nextDueAt: null,
              updatedAt: finishAt,
            }).where(and(opKey(key), eq(ops.attemptFence, fence)));
            if (claimKeyToRetire) {
              await tx.update(ops).set({
                state: "refused",
                lastErrorCode: "reconciled_failed",
                leaseUntil: null,
                nextDueAt: null,
                updatedAt: finishAt,
              }).where(and(opKey(claimKeyToRetire), eq(ops.operation, REVERSAL_CLAIM_OPERATION)));
            }
            return;
          }
          await tx.update(ops).set({
            state: "confirmed",
            remoteId,
            lastErrorCode: null,
            leaseUntil: null,
            ...(wasTerminal ? {} : { nextDueAt: saveOpts?.keepNextDueAt ? finishAt : null }),
            updatedAt: finishAt,
          }).where(and(opKey(key), eq(ops.attemptFence, fence)));
          if (claimKeyToRetire) {
            await tx.update(ops).set({
              state: "confirmed",
              lastErrorCode: null,
              leaseUntil: null,
              nextDueAt: null,
              updatedAt: finishAt,
            }).where(and(opKey(claimKeyToRetire), eq(ops.operation, REVERSAL_CLAIM_OPERATION)));
          }
          return;
        }
        if (existingStatus !== null && existingStatus !== "pending") return;
        await tx.update(ops).set({
          state: "confirmed",
          remoteId,
          lastErrorCode: null,
          leaseUntil: null,
          nextDueAt: finishAt,
          updatedAt: finishAt,
        }).where(and(opKey(key), eq(ops.attemptFence, fence)));
        return;
      }

      await tx.insert(snapshots).values({
        orgId: route.orgId,
        id: responseSnapshotId(requestDigest),
        money: payload,
        currency: operationResult.amount.currency,
        lines: [],
        tax: {},
        createdAt: finishAt,
      }).onConflictDoNothing();

      if (operationResult.state === "processing") {
        await tx.update(ops).set({
          state: "unknown",
          remoteId,
          lastErrorCode: PAYPAL_CAPTURE_PENDING_ERROR,
          leaseUntil: null,
          nextDueAt: finishAt,
          updatedAt: finishAt,
        }).where(and(opKey(key), eq(ops.attemptFence, fence)));
        return;
      }

      let nextDueAt: Date | null = null;
      if (saveOpts?.operation === "confirm") {
        const checkoutId = UUID_RE.test(operationResult.checkoutId) ? operationResult.checkoutId : null;
        const sessionId = operationResult.sessionId;
        if (checkoutId || sessionId) {
          const [unsettled] = await tx.select({ id: checkouts.id })
            .from(checkouts)
            .where(and(
              eq(checkouts.orgId, route.orgId),
              eq(checkouts.paymentProvider, "paypal"),
              eq(checkouts.providerAccountId, route.accountId),
              eq(checkouts.merchantAccountId, route.merchantAccountId),
              or(
                ...(checkoutId ? [eq(checkouts.id, checkoutId)] : []),
                ...(sessionId ? [eq(checkouts.providerSessionId, sessionId)] : []),
              ),
              operationResult.state === "paid" || operationResult.state === "authorized"
                ? or(
                  eq(checkouts.status, "open"),
                  sql`not exists (select 1 from base.cm__orders ord where ord.org_id = ${checkouts.orgId} and ord.checkout_id = ${checkouts.id})`,
                )
                : eq(checkouts.status, "open"),
            ))
            .limit(1);
          if (unsettled) nextDueAt = finishAt;
        }
      }

      await tx.update(ops).set({
        state: "confirmed",
        remoteId,
        lastErrorCode: null,
        leaseUntil: null,
        nextDueAt,
        updatedAt: finishAt,
      }).where(and(opKey(key), eq(ops.attemptFence, fence)));
      if (claimKeyToRetire) {
        await tx.update(ops).set({
          state: "confirmed",
          lastErrorCode: null,
          leaseUntil: null,
          nextDueAt: null,
          updatedAt: finishAt,
        }).where(and(opKey(claimKeyToRetire), eq(ops.operation, REVERSAL_CLAIM_OPERATION)));
      }
    }));
  }

  async function recordPostCaptureObservation(
    tx: Tx,
    requestDigest: string,
    currency: string,
    money: Record<string, unknown>,
    at: Date,
    binding?: { remoteId?: string | null; checkoutId?: string; sessionId?: string },
  ) {
    await tx.insert(snapshots).values({
      orgId: route.orgId,
      id: paypalPostCaptureObservationSnapshotId(requestDigest),
      money,
      currency,
      lines: [],
      tax: {},
      createdAt: at,
    }).onConflictDoNothing();
    if (binding?.remoteId && binding.checkoutId && binding.sessionId && UUID_RE.test(binding.checkoutId)) {
      await tx.update(checkouts).set({ providerPaymentId: binding.remoteId }).where(and(
        eq(checkouts.orgId, route.orgId),
        eq(checkouts.paymentProvider, "paypal"),
        eq(checkouts.providerAccountId, route.accountId),
        eq(checkouts.merchantAccountId, route.merchantAccountId),
        eq(checkouts.id, binding.checkoutId),
        eq(checkouts.providerSessionId, binding.sessionId),
        isNull(checkouts.providerPaymentId),
      ));
    }
  }

  type PersistObservation = {
    currency: string;
    checkoutId?: string;
    sessionId?: string;
    money: Record<string, unknown>;
  };
  type PersistExecuteOutcome<T, R extends Payment | Refund> =
    | { ok: true; value: { value: T; operationResult: R; remoteId: string | null; sessionResult?: Session } }
    | { ok: false; error: Failure; remoteId?: string | null; lastErrorCode?: string; observation?: PersistObservation };

  async function persistWrite<T, R extends Payment | Refund>(
    operation: "createSession" | "confirm" | "capture" | "void" | "refund",
    key: string,
    requestFacts: Record<string, unknown>,
    currency: string,
    o: CallOptions,
    execute: (attempt: number) => Promise<PersistExecuteOutcome<T, R>>,
    replayFromSnapshot: (snap: Record<string, unknown>) => T | null,
    snapshotMeta?: Record<string, unknown>,
  ): Result<T> {
    if (!db) {
      const attempt = operation === "refund" ? (failedRefundAttempts.get(key) ?? 0) + 1 : 1;
      const response = await execute(attempt);
      if (!response.ok) return { ok: false, error: response.error };
      operations.set(key, structuredClone(response.value.operationResult));
      if (operation === "refund" && "status" in response.value.operationResult && response.value.operationResult.status === "failed") {
        failedRefundAttempts.set(key, attempt);
      }
      return ok(response.value.value);
    }
    if (!validKey(key)) return fail("invalid");
    if (orgInScope() && orgInScope() !== route.orgId) return fail("configuration");
    const requestDigest = paypalOperationDigest(route, operation, key, requestFacts);
    const leaseMs = Number.isSafeInteger(o?.timeoutMs) && o.timeoutMs > 0 ? o.timeoutMs : 10_000;
    const at = new Date(now());
    const leaseUntil = new Date(at.getTime() + leaseMs);

    type BeginDecision =
      | { kind: "send"; fence: number; attempt: number }
      | { kind: "replay"; value: T }
      | { kind: "conflict" }
      | { kind: "busy" }
      | { kind: "post_capture_reconciling" }
      | { kind: "ambiguous_refund" };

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
            money: { operation, ...requestFacts, ...(snapshotMeta ?? {}) },
            currency,
            lines: [],
            tax: {},
            createdAt: at,
          }).onConflictDoNothing();
          await tx.update(ops).set({ state: "sent", leaseUntil, updatedAt: at }).where(and(opKey(key), eq(ops.attemptFence, 1)));
          return { kind: "send" as const, fence: 1, attempt: 1 };
        }
      }
      if (!existing) return { kind: "busy" as const };
      if (existing.requestDigest !== requestDigest || existing.operation !== operation) {
        return { kind: "conflict" as const };
      }
      if (existing.state === "confirmed") {
        const snap = operation === "refund"
          ? await readLatestPayPalRefundSnapshot(tx, route.orgId, requestDigest)
          : await readLatestPayPalSnapshot(tx, route.orgId, requestDigest);
        const replayed = snap ? replayFromSnapshot(snap) : null;
        if (replayed !== null) return { kind: "replay" as const, value: replayed };
        return { kind: "conflict" as const };
      }
      if (existing.operation === "confirm" && existing.state === "unknown" && existing.remoteId && isPayPalPostCaptureMismatchCode(existing.lastErrorCode)) {
        return { kind: "post_capture_reconciling" as const };
      }
      if (existing.operation === "confirm" && existing.state === "unknown" &&
          (existing.lastErrorCode === RECONCILED_REFUND_PENDING_ERROR
            || existing.lastErrorCode === RECONCILED_VOID_PENDING_ERROR
            || existing.lastErrorCode === RECONCILED_REFUND_FAILED_ERROR
            || existing.lastErrorCode === CHECKOUT_RELEASE_FAILED_ERROR
            || existing.lastErrorCode === PAYPAL_AMBIGUOUS_REFUND_ERROR)) {
        return { kind: "conflict" as const };
      }
      if (existing.operation === "confirm" && existing.state === "unknown" && existing.remoteId && existing.lastErrorCode === PAYPAL_CAPTURE_PENDING_ERROR) {
        const snap = await readLatestPayPalSnapshot(tx, route.orgId, requestDigest);
        const replayed = snap ? replayFromSnapshot(snap) : null;
        if (replayed !== null) return { kind: "replay" as const, value: replayed };
      }
      if (existing.operation === "refund" && existing.state === "unknown" && existing.lastErrorCode === PAYPAL_AMBIGUOUS_REFUND_ERROR) {
        return { kind: "ambiguous_refund" as const };
      }
      if ((existing.state === "sent" || existing.state === "prepared") && existing.leaseUntil && existing.leaseUntil > at) {
        return { kind: "busy" as const };
      }
      if (existing.state === "refused") {
        if (existing.operation === "refund" && existing.lastErrorCode === PAYPAL_REFUND_FAILED_ERROR) {
          const { attempt: priorAttempt } = await readRefundAttemptInfo(tx, route.orgId, requestDigest);
          if (priorAttempt >= MAX_PAYPAL_REFUND_ATTEMPTS) return { kind: "conflict" as const };
          const nextAttempt = priorAttempt + 1;
          const next = existing.attemptFence + 1;
          await tx.insert(snapshots).values({
            orgId: route.orgId,
            id: paypalRefundAttemptStartSnapshotId(requestDigest, nextAttempt),
            money: {
              kind: "paypal_refund_attempt",
              operationKey: key,
              attempt: nextAttempt,
              wireKey: paypalRefundAttemptWireKey(key, nextAttempt),
              customId: paypalRefundAttemptCustomId(key, nextAttempt),
              priorFailedRefundId: existing.remoteId ?? null,
              startedAt: at.toISOString(),
            },
            currency,
            lines: [],
            tax: {},
            createdAt: at,
          }).onConflictDoNothing();
          await tx.update(ops).set({
            state: "sent",
            remoteId: null,
            attemptFence: next,
            leaseUntil,
            lastErrorCode: null,
            nextDueAt: null,
            updatedAt: at,
          }).where(and(opKey(key), eq(ops.attemptFence, existing.attemptFence)));
          return { kind: "send" as const, fence: next, attempt: nextAttempt };
        }
        if (!existing.lastErrorCode?.startsWith("retryable:")) {
          return { kind: "conflict" as const };
        }
      }
      const activeAttempt = operation === "refund"
        ? (await readRefundAttemptInfo(tx, route.orgId, requestDigest)).attempt
        : 1;
      const next = existing.attemptFence + 1;
      await tx.update(ops).set({
        state: "sent",
        attemptFence: next,
        leaseUntil,
        lastErrorCode: null,
        nextDueAt: null,
        updatedAt: at,
      }).where(and(opKey(key), eq(ops.attemptFence, existing.attemptFence)));
      return { kind: "send" as const, fence: next, attempt: activeAttempt };
    }));

    if (decision.kind === "conflict") return fail("conflict", false);
    if (decision.kind === "busy") return { ok: false, error: { kind: "retryable", code: "unavailable", outcome: "unknown" } };
    if (decision.kind === "post_capture_reconciling") return fail("conflict", true, "shipping_address_mismatch_after_capture");
    if (decision.kind === "ambiguous_refund") return fail("conflict", true, "ambiguous_refund");
    if (decision.kind === "replay") return ok(decision.value);

    const response = await execute(decision.attempt);
    if (response.ok) {
      await saveConfirmed(
        key,
        requestDigest,
        decision.fence,
        response.value.remoteId,
        response.value.operationResult,
        response.value.sessionResult,
        { operation, refundAttempt: decision.attempt },
      );
      return ok(response.value.value);
    }
    const { error } = response;
    const unknown = error.kind === "provider" ? error.unknown : error.kind === "retryable" ? error.outcome === "unknown" : false;
    const state = unknown ? "unknown" : "refused";
    const reason = error.kind === "provider" && error.reason ? `:${error.reason}` : "";
    const code = response.lastErrorCode ?? `${error.kind}:${error.code}${reason}`;
    const finishedAt = new Date(now());
    await withOrg(route.orgId, () => db.transaction(async tx => {
      // Global lock order: provider_operations -> checkouts.
      await tx.update(ops).set({
        state,
        ...(response.remoteId ? { remoteId: response.remoteId } : {}),
        lastErrorCode: code,
        leaseUntil: null,
        nextDueAt: unknown ? finishedAt : null,
        updatedAt: finishedAt,
      }).where(and(opKey(key), eq(ops.attemptFence, decision.fence), eq(ops.state, "sent")));
      if (response.observation) {
        await recordPostCaptureObservation(
          tx,
          requestDigest,
          response.observation.currency,
          response.observation.money,
          finishedAt,
          {
            remoteId: response.remoteId,
            checkoutId: response.observation.checkoutId,
            sessionId: response.observation.sessionId,
          },
        );
      }
    }));
    return { ok: false, error };
  }

  async function retrieveRefundImpl(refundId: string, captureId: string, expectedAmount: Amount, o: CallOptions): Result<RetrievedPayPalRefund | null> {
    if (!refundId.trim() || !captureId.trim() || !valid(expectedAmount)) return fail("invalid");
    let matched: PaymentResource | undefined;
    const direct = await client.getRefund(refundId, o);
    if (direct.ok) {
      const parent = verifyPayPalRefundParentCapture(direct.value, captureId);
      if (!parent.ok) return fail("conflict", true);
      if (!["COMPLETED", "PENDING", "FAILED", "CANCELLED"].includes(direct.value.status)) return fail("malformed", true);
      matched = direct.value;
    } else if (direct.error.kind === "provider" && direct.error.code === "invalid") {
      const cap = await client.getCapture(captureId, o);
      if (!cap.ok) return cap;
      const orderId = cap.value.supplementary_data?.related_ids?.order_id;
      if (!orderId) return ok(null);
      const order = await client.getOrder(orderId, o);
      if (!order.ok) return order;
      const candidate = (order.value.purchase_units[0]?.payments?.refunds ?? []).find(r => r.id === refundId);
      if (candidate) {
        const parent = verifyPayPalRefundParentCapture(candidate, captureId);
        if (!parent.ok) return fail("conflict", true);
        if (!["COMPLETED", "PENDING", "FAILED", "CANCELLED"].includes(candidate.status)) return fail("malformed", true);
        matched = candidate;
      }
    } else {
      return direct;
    }
    if (!matched) return ok(null);
    const mapped = mapRefundResource(matched, captureId, expectedAmount);
    if (!mapped) return fail("conflict", true);
    const correlationTag = typeof matched.custom_id === "string" && matched.custom_id.trim()
      ? matched.custom_id.trim()
      : null;
    return ok({ ...mapped, correlationTag });
  }

  const gateway: PayPalGateway = {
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
          let paid: Payment;
          try {
            const value = response.value;
            if (value.intent !== order.value.intent || value.purchase_units[0].custom_id !== order.value.purchase_units[0].custom_id)
              throw new TypeError();
            paid = session(value);
            if (!paid.paymentId || (value.intent === "CAPTURE") !== !!paid.chargeId || !same(paid.amount, fromMoney(order.value.purchase_units[0].amount))) throw new TypeError();
          } catch {
            return fail("malformed", true);
          }
          const capturedAddress = response.value.purchase_units[0]?.shipping?.address;
          if (frozenShipping && (!capturedAddress || !paypalShippingAddressesMatch(frozenShipping, capturedAddress))) {
            if (["paid", "authorized", "processing"].includes(paid.state)) {
              const checkoutId = paid.checkoutId || order.value.purchase_units[0]?.custom_id || "";
              return {
                ok: false as const,
                error: { kind: "provider" as const, code: "conflict" as const, unknown: true, reason: "shipping_address_mismatch_after_capture" as const },
                remoteId: paid.paymentId,
                lastErrorCode: PAYPAL_POST_CAPTURE_MISMATCH_RECONCILING,
                observation: {
                  currency: paid.amount.currency,
                  checkoutId: checkoutId && UUID_RE.test(checkoutId) ? checkoutId : undefined,
                  sessionId: p.sessionId,
                  money: {
                    kind: "paypal_post_capture_mismatch",
                    reason: PAYPAL_POST_CAPTURE_MISMATCH_ERROR,
                    sessionId: p.sessionId,
                    checkoutId: checkoutId || null,
                    remoteId: paid.paymentId,
                    payment: serializeOperation(paid),
                    expectedShippingAddress: frozenShipping,
                    observedShippingAddress: capturedAddress ?? null,
                    observedAt: new Date(now()).toISOString(),
                  },
                },
              };
            }
          }
          return ok({ value: markPayPalShippingVerified(paid), operationResult: paid, remoteId: paid.paymentId });
        },
        snap => {
          const parsed = deserializeOperation(snap.value);
          return parsed && "state" in parsed ? markPayPalShippingVerified(parsed) : null;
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
      const customId = paypalRefundAttemptCustomId(p.key, 1);
      return persistWrite(
        "refund",
        p.key,
        { paymentId: p.paymentId, amount: { currency: p.amount.currency, minor: String(p.amount.minor) } },
        p.amount.currency,
        o,
        (attempt) => {
          const wireKey = paypalRefundAttemptWireKey(p.key, attempt);
          const attemptCustomId = paypalRefundAttemptCustomId(p.key, attempt);
          return project(client.refundCapture(p.paymentId, { amount: toMoney(p.amount), custom_id: attemptCustomId }, wireKey, o), resource => {
            const parent = verifyPayPalRefundParentCapture(resource, p.paymentId);
            if (!parent.ok && parent.reason !== "missing") throw new TypeError();
            const amount = fromMoney(resource.amount);
            if (!same(p.amount, amount) || !["COMPLETED", "PENDING", "FAILED", "CANCELLED"].includes(resource.status)) throw new TypeError();
            const refund: Refund = {
              id: resource.id,
              paymentId: p.paymentId,
              amount,
              status: resource.status === "COMPLETED" ? "succeeded" : resource.status === "PENDING" ? "pending" : "failed",
            };
            return { value: refund, operationResult: refund, remoteId: refund.id };
          }, true);
        },
        snap => {
          const parsed = deserializeOperation(snap.value);
          return parsed && !("state" in parsed) ? parsed : null;
        },
        { customId },
      );
    },
    retrieveRefund(refundId, captureId, expectedAmount, o) {
      return retrieveRefundImpl(refundId, captureId, expectedAmount, o);
    },
    async resolveAmbiguousRefund(input, o) {
      if (!db) return fail("unsupported");
      if (orgInScope() && orgInScope() !== route.orgId) return fail("configuration");
      const operationKey = input.operationKey?.trim();
      const refundId = input.refundId?.trim();
      const actor = input.actor?.trim();
      const reason = input.reason?.trim() || undefined;
      if (!operationKey || !refundId || !actor) return fail("invalid");
      const loaded = await withOrg(route.orgId, async () => {
        const [op] = await db.select().from(ops).where(opKey(operationKey));
        if (!op) return null;
        const [reqSnap] = await db.select({ money: snapshots.money }).from(snapshots)
          .where(and(eq(snapshots.orgId, route.orgId), eq(snapshots.id, requestSnapshotId(op.requestDigest))));
        const attemptInfo = await readRefundAttemptInfo(db, route.orgId, op.requestDigest);
        return { op, req: reqSnap?.money as Record<string, unknown> | undefined, attemptInfo };
      });
      if (!loaded || loaded.op.operation !== "refund" || loaded.op.state === "refused") return fail("invalid");
      if (loaded.op.remoteId && loaded.op.remoteId !== refundId) return fail("conflict");
      if (loaded.attemptInfo.priorFailedRefundIds.includes(refundId)) return fail("conflict");
      const captureId = typeof loaded.req?.paymentId === "string" ? loaded.req.paymentId : null;
      const expectedAmount = parseReqAmount(loaded.req?.amount);
      if (!captureId || !expectedAmount) return fail("conflict");
      const fetched = await retrieveRefundImpl(refundId, captureId, expectedAmount, o);
      if (!fetched.ok) return fetched;
      if (!fetched.value) return fail("conflict");
      const refund = fetched.value;
      if (loaded.attemptInfo.priorFailedRefundIds.includes(refund.id)) return fail("conflict");
      const expectedCustomId = expectedPayPalRefundAttemptCustomId(operationKey, loaded.attemptInfo.attempt, loaded.req);
      if (refund.correlationTag !== null && refund.correlationTag !== expectedCustomId) {
        return fail("conflict");
      }
      const resolvedAt = new Date(now());
      const { settleDirectRefund } = await import("./braintree-settlement.ts");
      let conflict = false;
      await withOrg(route.orgId, () => db.transaction(async tx => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${digest([route.orgId, route.merchantAccountId, "paypal:capture:" + captureId])},0))`);
        // Global lock order: orders -> refunds -> provider_operations.
        const [order] = await tx.select().from(orderRows).where(and(
          eq(orderRows.orgId, route.orgId),
          eq(orderRows.paymentProvider, "paypal"),
          eq(orderRows.providerAccountId, route.accountId),
          eq(orderRows.merchantAccountId, route.merchantAccountId),
          or(eq(orderRows.providerChargeId, captureId), eq(orderRows.providerPaymentId, captureId)),
        )).for("update");
        if (order?.providerPaymentId) {
          await tx.select({ id: refundRows.id }).from(refundRows).where(and(
            eq(refundRows.orgId, route.orgId),
            eq(refundRows.orderId, order.id),
            eq(refundRows.providerPaymentId, order.providerPaymentId),
            UUID_RE.test(operationKey)
              ? or(eq(refundRows.id, operationKey), eq(refundRows.providerRefundId, refund.id))
              : eq(refundRows.providerRefundId, refund.id),
          )).orderBy(refundRows.id).for("update");
        }
        const [lockedOp] = await tx.select().from(ops).where(opKey(operationKey)).for("update");
        if (
          !lockedOp
          || lockedOp.operation !== "refund"
          || lockedOp.state === "refused"
          || (lockedOp.remoteId && lockedOp.remoteId !== refund.id)
          || lockedOp.attemptFence !== loaded.op.attemptFence
          || (lockedOp.state !== "confirmed" && lockedOp.leaseUntil !== null && lockedOp.leaseUntil > resolvedAt)
        ) {
          conflict = true;
          return;
        }
        const lockedAttemptInfo = await readRefundAttemptInfo(tx, route.orgId, lockedOp.requestDigest);
        const lockedExpectedCustomId = expectedPayPalRefundAttemptCustomId(operationKey, lockedAttemptInfo.attempt, loaded.req);
        if (
          lockedAttemptInfo.attempt !== loaded.attemptInfo.attempt
          || lockedAttemptInfo.priorFailedRefundIds.includes(refund.id)
          || (refund.correlationTag !== null && refund.correlationTag !== lockedExpectedCustomId)
        ) {
          conflict = true;
          return;
        }
        const [claimedOp, claimedRefund] = await Promise.all([
          tx.select({ key: ops.operationKey }).from(ops).where(and(
            eq(ops.orgId, route.orgId),
            eq(ops.paymentProvider, "paypal"),
            eq(ops.providerAccountId, route.accountId),
            eq(ops.merchantAccountId, route.merchantAccountId),
            eq(ops.operation, "refund"),
            ne(ops.operationKey, operationKey),
            eq(ops.remoteId, refund.id),
          )).limit(1),
          tx.select({ id: refundRows.id }).from(refundRows).where(and(
            eq(refundRows.orgId, route.orgId),
            eq(refundRows.paymentProvider, "paypal"),
            eq(refundRows.providerAccountId, route.accountId),
            eq(refundRows.merchantAccountId, route.merchantAccountId),
            ...(UUID_RE.test(operationKey) ? [ne(refundRows.id, operationKey)] : []),
            eq(refundRows.providerRefundId, refund.id),
          )).limit(1),
        ]);
        if (claimedOp.length > 0 || claimedRefund.length > 0) {
          conflict = true;
          return;
        }
        const manualSnapshotId = lockedAttemptInfo.attempt <= 1
          ? paypalManualResolutionSnapshotId(lockedOp.requestDigest)
          : digest(["paypal:manual_resolution", lockedOp.requestDigest, lockedAttemptInfo.attempt]).slice(0, 32);
        await tx.insert(snapshots).values({
          orgId: route.orgId,
          id: manualSnapshotId,
          money: {
            kind: "paypal_manual_refund_resolution",
            operationKey,
            attempt: lockedAttemptInfo.attempt,
            captureId,
            refundId: refund.id,
            actor,
            reason: reason ?? null,
            resolvedAt: resolvedAt.toISOString(),
            status: refund.status,
            amount: { currency: refund.amount.currency, minor: String(refund.amount.minor) },
          },
          currency: refund.amount.currency,
          lines: [],
          tax: {},
          createdAt: resolvedAt,
        }).onConflictDoNothing();
        await recordPayPalRefundSettlement(tx, route, lockedOp, refund, resolvedAt);
        if (order?.providerPaymentId) {
          if (UUID_RE.test(operationKey)) {
            await tx.update(refundRows).set({ providerRefundId: refund.id }).where(and(
              eq(refundRows.orgId, route.orgId),
              eq(refundRows.orderId, order.id),
              eq(refundRows.id, operationKey),
              eq(refundRows.providerPaymentId, order.providerPaymentId),
              isNull(refundRows.providerRefundId),
            ));
          }
          if (refund.status === "succeeded" || refund.status === "failed") {
            await settleDirectRefund(tx, {
              kind: "refund",
              route,
              version: 1,
              eventId: operationKey,
              occurredAt: resolvedAt.toISOString(),
              providerPaymentId: order.providerPaymentId,
              providerChargeId: captureId,
              providerRefundId: refund.id,
              refund: { ...refund, paymentId: order.providerPaymentId },
            }, resolvedAt);
          }
        }
      }));
      if (conflict) return fail("conflict");
      return ok(refund);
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
          ? (op.operation === "refund"
            ? await readLatestPayPalRefundSnapshot(db, route.orgId, op.requestDigest)
            : await readLatestPayPalSnapshot(db, route.orgId, op.requestDigest))
          : op.state === "refused" && op.operation === "refund"
            ? await readLatestPayPalRefundSnapshot(db, route.orgId, op.requestDigest)
            : null;
        return { op, req: reqSnap?.money as Record<string, unknown> | undefined, res: res ?? undefined };
      });
      if (!loaded) return ok(null);
      const { op, req, res } = loaded;
      if (op.state === "refused") {
        if (op.operation === "refund" && res) {
          const parsed = deserializeOperation(res.value);
          if (parsed && "status" in parsed && parsed.status === "failed") return ok(parsed);
        }
        return ok(null);
      }

      const recoverRefund = async (): Result<Refund | null> => {
        const captureId = typeof req?.paymentId === "string" ? req.paymentId : null;
        const expectedAmount = parseReqAmount(req?.amount);
        if (!captureId || !expectedAmount) return ok(null);
        const attemptInfo = await withOrg(route.orgId, () => readRefundAttemptInfo(db, route.orgId, op.requestDigest));
        let refund: Refund | null = null;
        if (op.remoteId) {
          const retrieved = await retrieveRefundImpl(op.remoteId, captureId, expectedAmount, o);
          if (!retrieved.ok) return retrieved;
          if (!retrieved.value) return ok(null);
          refund = retrieved.value;
        } else {
          const cap = await client.getCapture(captureId, o);
          if (!cap.ok) return cap;
          const orderId = cap.value.supplementary_data?.related_ids?.order_id;
          if (!orderId) return ok(null);
          const order = await client.getOrder(orderId, o);
          if (!order.ok) return order;
          const candidates = (order.value.purchase_units[0]?.payments?.refunds ?? []).filter(r =>
            verifyPayPalRefundParentCapture(r, captureId).ok &&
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
            ...attemptInfo.priorFailedRefundIds,
          ]);
          const matching = candidates.filter(r => {
            if (claimedIds.has(r.id)) return false;
            try {
              if (!same(fromMoney(r.amount), expectedAmount)) return false;
            } catch {
              return false;
            }
            const createdMs = r.create_time ? Date.parse(r.create_time) : Number.NaN;
            if (Number.isFinite(createdMs) && createdMs < op.createdAt.getTime() - REFUND_CLOCK_SKEW_BEFORE_MS) return false;
            return true;
          });
          if (!matching.length) return ok(null);
          const toCandidate = (r: PaymentResource): RefundCandidate => ({
            id: r.id,
            status: r.status,
            amountMinor: String(fromMoney(r.amount).minor),
            currency: r.amount.currency_code,
            createdAt: r.create_time ?? null,
            correlationTag: r.custom_id ?? r.invoice_id ?? null,
          });
          const parkAmbiguous = async (list: PaymentResource[]) => {
            const at = new Date(now());
            const preserved = list.map(toCandidate);
            await withOrg(route.orgId, () => db.transaction(async tx => {
              if (preserved.length > 0) {
                await tx.insert(snapshots).values({
                  orgId: route.orgId,
                  id: paypalAmbiguousCandidatesSnapshotId(op.requestDigest, attemptInfo.attempt),
                  money: {
                    kind: "paypal_ambiguous_refund_candidates",
                    operationKey: key,
                    attempt: attemptInfo.attempt,
                    captureId,
                    candidates: preserved,
                    recordedAt: at.toISOString(),
                  },
                  currency: expectedAmount.currency,
                  lines: [],
                  tax: {},
                  createdAt: at,
                }).onConflictDoNothing();
              }
              await tx.update(ops).set({
                state: "unknown",
                lastErrorCode: PAYPAL_AMBIGUOUS_REFUND_ERROR,
                leaseUntil: null,
                nextDueAt: null,
                updatedAt: at,
              }).where(and(opKey(key), eq(ops.attemptFence, op.attemptFence), inArray(ops.state, ["sent", "unknown"])));
            }));
            return fail("conflict", true, "ambiguous_refund");
          };
          const expectedCustomId = expectedPayPalRefundAttemptCustomId(key, attemptInfo.attempt, req);
          const correlated = matching.filter(r => r.custom_id === expectedCustomId);
          let matched: PaymentResource | undefined;
          if (correlated.length === 1) {
            matched = correlated[0];
          } else if (correlated.length > 1) {
            return await parkAmbiguous(correlated);
          } else {
            const untagged = matching.filter(r => !r.custom_id?.startsWith("rf_"));
            if (!untagged.length) return ok(null);
            return await parkAmbiguous(untagged);
          }
          if (!matched) return ok(null);
          refund = mapRefundResource(matched, captureId, expectedAmount);
          if (!refund) return fail("conflict", true);
        }
        await saveConfirmed(key, op.requestDigest, op.attemptFence, refund.id, refund, undefined, {
          keepNextDueAt: true,
          operation: "refund",
          refundAttempt: attemptInfo.attempt,
        });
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
          if (op.operation === "confirm" && "state" in parsed) {
            return ok(markPayPalShippingVerified(parsed));
          }
          return ok(parsed);
        }
        if (op.operation === "refund") return recoverRefund();
        if (op.remoteId) {
          if (op.operation === "createSession") return gateway.retrieveSessionStatus(op.remoteId, o);
          if (op.operation === "confirm") {
            const retrieved = await gateway.retrievePayment(op.remoteId, o);
            return retrieved.ok ? ok(markPayPalShippingVerified(retrieved.value)) : retrieved;
          }
          if (op.operation === "capture" || op.operation === "void") {
            return gateway.retrievePayment(op.remoteId, o);
          }
        }
        return ok(null);
      }
      if (op.operation === REVERSAL_CLAIM_OPERATION) {
        return ok(null);
      }
      if (op.operation === "confirm" && op.lastErrorCode === CHECKOUT_RELEASE_FAILED_ERROR) {
        return ok(null);
      }
      if (op.operation === "confirm" && (op.lastErrorCode === RECONCILED_REFUND_FAILED_ERROR || op.lastErrorCode === PAYPAL_AMBIGUOUS_REFUND_ERROR)) {
        await withOrg(route.orgId, () => db.update(ops).set({
          attemptFence: op.attemptFence + 1,
          leaseUntil: null,
          nextDueAt: null,
          updatedAt: new Date(now()),
        }).where(and(opKey(key), eq(ops.attemptFence, op.attemptFence), eq(ops.state, "unknown"))));
        return ok(null);
      }
      if (op.operation === "confirm" && op.lastErrorCode === RECONCILED_REFUND_PENDING_ERROR) {
        const refundBase = `recon_refund_${op.operationKey}`;
        const childOps = await withOrg(route.orgId, () => db.select().from(ops).where(and(
          eq(ops.orgId, route.orgId),
          eq(ops.paymentProvider, "paypal"),
          eq(ops.providerAccountId, route.accountId),
          eq(ops.merchantAccountId, route.merchantAccountId),
          eq(ops.operation, "refund"),
          or(
            eq(ops.operationKey, refundBase),
            sql`${ops.operationKey} LIKE ${escapeSqlLike(refundBase) + "\\_%"} ESCAPE '\\'`,
          ),
        )).orderBy(desc(ops.createdAt)));
        const history = analyzeReversalHistory("recon_refund", op.operationKey, childOps);
        const at = new Date(now());
        if (history.kind === "ambiguous") {
          logger.warn("paypal.reconciled_refund_ambiguous", {
            orgId: route.orgId,
            provider: "paypal",
            operationKey: op.operationKey,
            reason: history.reason,
            childKeys: history.rows.map((r) => r.operationKey),
          });
          await withOrg(route.orgId, () => db.update(ops).set({
            state: "unknown",
            attemptFence: op.attemptFence + 1,
            lastErrorCode: PAYPAL_AMBIGUOUS_REFUND_ERROR,
            leaseUntil: null,
            nextDueAt: null,
            updatedAt: at,
          }).where(and(opKey(key), eq(ops.attemptFence, op.attemptFence), eq(ops.state, "unknown"))));
          return ok(null);
        }
        const refundOp = history.kind === "latest" ? history.row : undefined;
        const refundReq = refundOp
          ? (await withOrg(route.orgId, () => db.select({ money: snapshots.money }).from(snapshots).where(and(
            eq(snapshots.orgId, route.orgId),
            eq(snapshots.id, requestSnapshotId(refundOp.requestDigest)),
          )).limit(1)))[0]?.money as Record<string, unknown> | undefined
          : undefined;
        const captureId = typeof refundReq?.paymentId === "string" ? refundReq.paymentId : op.remoteId;
        const expectedAmount = parseReqAmount(refundReq?.amount);
        let outcome: "pending" | "succeeded" | "failed" | "ambiguous" = "pending";
        let resolvedRefund: Refund | null = null;
        if (refundOp) {
          if (refundOp.remoteId && captureId && expectedAmount) {
            const live = await retrieveRefundImpl(refundOp.remoteId, captureId, expectedAmount, o);
            if (live.ok && live.value) {
              resolvedRefund = live.value;
              outcome = live.value.status;
            } else {
              logger.warn("paypal.reconciled_refund_lookup_uncertain", {
                orgId: route.orgId,
                provider: "paypal",
                operationKey: op.operationKey,
                refundOperationKey: refundOp.operationKey,
                refundId: refundOp.remoteId,
                reason: live.ok ? "missing" : `${live.error.kind}:${live.error.code}`,
              });
            }
          } else if (refundOp.state === "refused" && !refundOp.remoteId) {
            outcome = "failed";
          } else if (!refundOp.remoteId) {
            const foundChild = await gateway.findOperation(refundOp.operationKey, o);
            if (foundChild.ok && foundChild.value && "status" in foundChild.value) {
              resolvedRefund = foundChild.value;
              outcome = foundChild.value.status;
            } else if (!foundChild.ok && foundChild.error.kind === "provider" && foundChild.error.reason === "ambiguous_refund") {
              outcome = "ambiguous";
            } else {
              logger.warn("paypal.reconciled_refund_lookup_uncertain", {
                orgId: route.orgId,
                provider: "paypal",
                operationKey: op.operationKey,
                refundOperationKey: refundOp.operationKey,
                refundId: null,
                reason: foundChild.ok ? "missing" : `${foundChild.error.kind}:${foundChild.error.code}`,
              });
            }
          }
        }
        if (outcome === "ambiguous") {
          logger.warn("paypal.reconciled_refund_ambiguous", {
            orgId: route.orgId,
            provider: "paypal",
            operationKey: op.operationKey,
            refundOperationKey: refundOp?.operationKey ?? null,
          });
          await withOrg(route.orgId, () => db.update(ops).set({
            state: "unknown",
            attemptFence: op.attemptFence + 1,
            lastErrorCode: PAYPAL_AMBIGUOUS_REFUND_ERROR,
            leaseUntil: null,
            nextDueAt: null,
            updatedAt: at,
          }).where(and(opKey(key), eq(ops.attemptFence, op.attemptFence), eq(ops.state, "unknown"))));
          return ok(null);
        }
        const ORDER_PLACED_RETRY = Symbol("order_placed_retry");
        const runCompletionTx = () => withOrg(route.orgId, () => db.transaction(async tx => {
          const sessionId = typeof req?.sessionId === "string" ? req.sessionId : null;
          const keyCheckoutId = op.operationKey.startsWith("paypal_confirm_")
            ? op.operationKey.slice("paypal_confirm_".length)
            : "";
          const reqCheckoutId = typeof req?.checkoutId === "string" && UUID_RE.test(req.checkoutId) ? req.checkoutId : null;
          const matchPredicates = [
            ...(UUID_RE.test(keyCheckoutId) ? [eq(checkouts.id, keyCheckoutId)] : []),
            ...(reqCheckoutId ? [eq(checkouts.id, reqCheckoutId)] : []),
            ...(sessionId ? [eq(checkouts.providerSessionId, sessionId)] : []),
            ...(op.remoteId ? [eq(checkouts.providerPaymentId, op.remoteId)] : []),
          ];
          const [chk] = outcome === "succeeded" && matchPredicates.length > 0
            ? await tx.select({
              id: checkouts.id,
              providerSessionId: checkouts.providerSessionId,
              providerPaymentId: checkouts.providerPaymentId,
            }).from(checkouts).where(and(
              eq(checkouts.orgId, route.orgId),
              eq(checkouts.paymentProvider, "paypal"),
              eq(checkouts.providerAccountId, route.accountId),
              eq(checkouts.merchantAccountId, route.merchantAccountId),
              or(...matchPredicates),
            )).limit(1)
            : [];
          // Global lock order: orders -> provider_operations sorted by operationKey -> (customers -> carts ->) checkouts.
          const [placedOrder] = chk
            ? await tx.select().from(orderRows)
              .where(and(eq(orderRows.orgId, route.orgId), eq(orderRows.checkoutId, chk.id))).for("update")
            : [];
          const claimKey = refundOp ? reversalClaimKey(refundOp.operationKey) : null;
          const opKeysToLock = [
            op.operationKey,
            ...(refundOp ? [refundOp.operationKey] : []),
            ...(claimKey ? [claimKey] : []),
          ].sort();
          await tx.select({ key: ops.operationKey }).from(ops).where(and(
            eq(ops.orgId, route.orgId),
            eq(ops.paymentProvider, "paypal"),
            eq(ops.providerAccountId, route.accountId),
            eq(ops.merchantAccountId, route.merchantAccountId),
            inArray(ops.operationKey, opKeysToLock),
          )).orderBy(asc(ops.operationKey)).for("update");
          if (refundOp && resolvedRefund) {
            await recordPayPalRefundSettlement(tx, route, refundOp, resolvedRefund, at);
          }
          if (outcome === "succeeded") {
            if (claimKey) {
              await tx.update(ops).set({
                state: "confirmed",
                lastErrorCode: null,
                leaseUntil: null,
                nextDueAt: null,
                updatedAt: at,
              }).where(and(opKey(claimKey), eq(ops.operation, REVERSAL_CLAIM_OPERATION)));
            }
            let releaseFailed = false;
            if (chk) {
              const releaseSessionId = sessionId ?? chk.providerSessionId;
              const releaseExpect = !chk.providerPaymentId
                ? {
                  stripeSessionId: releaseSessionId,
                  route: {
                    paymentProvider: "paypal" as const,
                    providerAccountId: route.accountId,
                    merchantAccountId: route.merchantAccountId,
                  },
                  paypalRefused: true,
                }
                : undefined;
              const released = await releaseCheckout(tx, route.orgId, chk.id, releaseExpect, undefined, op.remoteId ?? undefined);
              if (!released) {
                const [currentChk] = await tx.select({ status: checkouts.status }).from(checkouts)
                  .where(and(eq(checkouts.orgId, route.orgId), eq(checkouts.id, chk.id))).limit(1);
                if (currentChk?.status === "open") {
                  releaseFailed = true;
                  logger.warn("paypal.checkout_release_failed", {
                    orgId: route.orgId,
                    provider: "paypal",
                    operationKey: op.operationKey,
                    checkoutId: chk.id,
                    remoteId: op.remoteId,
                  });
                } else if (currentChk?.status === "completed") {
                  if (!placedOrder) throw ORDER_PLACED_RETRY;
                  const prefix = "PayPal payment reversed after order placement";
                  await editFlag(tx, placedOrder, (current) => withSegment(current, prefix, `${prefix}. Review manually.`), at);
                }
              }
            }
            if (releaseFailed) {
              await tx.update(ops).set({
                state: "unknown",
                attemptFence: op.attemptFence + 1,
                lastErrorCode: CHECKOUT_RELEASE_FAILED_ERROR,
                leaseUntil: null,
                nextDueAt: new Date(at.getTime() + 5 * 60_000),
                updatedAt: at,
              }).where(and(opKey(key), eq(ops.attemptFence, op.attemptFence), eq(ops.state, "unknown")));
            } else {
              await tx.update(ops).set({
                state: "refused",
                attemptFence: op.attemptFence + 1,
                lastErrorCode: "reconciled_refunded",
                leaseUntil: null,
                nextDueAt: null,
                updatedAt: at,
              }).where(and(opKey(key), eq(ops.attemptFence, op.attemptFence), eq(ops.state, "unknown")));
            }
          } else if (outcome === "failed") {
            logger.warn("paypal.reconciled_refund_failed", {
              orgId: route.orgId,
              provider: "paypal",
              operationKey: op.operationKey,
              remoteId: op.remoteId,
              refundId: refundOp?.remoteId ?? null,
            });
            if (refundOp && !resolvedRefund && refundOp.state !== "refused") {
              await tx.update(ops).set({
                state: "refused",
                lastErrorCode: "reconciled_failed",
                leaseUntil: null,
                nextDueAt: null,
                updatedAt: at,
              }).where(opKey(refundOp.operationKey));
            }
            if (claimKey) {
              await tx.update(ops).set({
                state: "refused",
                lastErrorCode: "reconciled_failed",
                leaseUntil: null,
                nextDueAt: null,
                updatedAt: at,
              }).where(and(opKey(claimKey), eq(ops.operation, REVERSAL_CLAIM_OPERATION)));
            }
            await tx.update(ops).set({
              state: "unknown",
              attemptFence: op.attemptFence + 1,
              lastErrorCode: RECONCILED_REFUND_FAILED_ERROR,
              leaseUntil: null,
              nextDueAt: null,
              updatedAt: at,
            }).where(and(opKey(key), eq(ops.attemptFence, op.attemptFence), eq(ops.state, "unknown")));
          } else {
            await tx.update(ops).set({
              attemptFence: op.attemptFence + 1,
              lastErrorCode: RECONCILED_REFUND_PENDING_ERROR,
              leaseUntil: null,
              nextDueAt: new Date(at.getTime() + 5 * 60_000),
              updatedAt: at,
            }).where(and(opKey(key), eq(ops.attemptFence, op.attemptFence), eq(ops.state, "unknown")));
          }
        }));
        try {
          await runCompletionTx();
        } catch (err) {
          if (err !== ORDER_PLACED_RETRY) throw err;
          await runCompletionTx();
        }
        return ok(null);
      }
      if (op.operation === "confirm" && op.lastErrorCode === RECONCILED_VOID_PENDING_ERROR) {
        const voidBase = `recon_void_${op.operationKey}`;
        const claimBase = `recon_claim_${voidBase}`;
        const [childOps, claimOps] = await withOrg(route.orgId, () => Promise.all([
          db.select().from(ops).where(and(
            eq(ops.orgId, route.orgId),
            eq(ops.paymentProvider, "paypal"),
            eq(ops.providerAccountId, route.accountId),
            eq(ops.merchantAccountId, route.merchantAccountId),
            eq(ops.operation, "void"),
            or(
              eq(ops.operationKey, voidBase),
              sql`${ops.operationKey} LIKE ${escapeSqlLike(voidBase) + "\\_%"} ESCAPE '\\'`,
            ),
          )).orderBy(desc(ops.createdAt)),
          db.select().from(ops).where(and(
            eq(ops.orgId, route.orgId),
            eq(ops.paymentProvider, "paypal"),
            eq(ops.providerAccountId, route.accountId),
            eq(ops.merchantAccountId, route.merchantAccountId),
            eq(ops.operation, REVERSAL_CLAIM_OPERATION),
            or(
              eq(ops.operationKey, claimBase),
              sql`${ops.operationKey} LIKE ${escapeSqlLike(claimBase) + "\\_%"} ESCAPE '\\'`,
            ),
          )),
        ]));
        const matchedClaimKeys = claimOps
          .filter((row) => parseReversalClaimKey("recon_void", op.operationKey, row.operationKey) !== null)
          .map((row) => row.operationKey);
        const history = analyzeReversalHistory("recon_void", op.operationKey, childOps);
        const at = new Date(now());
        if (history.kind === "ambiguous") {
          logger.warn("paypal.reconciled_void_ambiguous", {
            orgId: route.orgId,
            provider: "paypal",
            operationKey: op.operationKey,
            reason: history.reason,
            childKeys: history.rows.map((r) => r.operationKey),
          });
          await withOrg(route.orgId, () => db.update(ops).set({
            state: "unknown",
            attemptFence: op.attemptFence + 1,
            lastErrorCode: PAYPAL_AMBIGUOUS_REFUND_ERROR,
            leaseUntil: null,
            nextDueAt: null,
            updatedAt: at,
          }).where(and(opKey(key), eq(ops.attemptFence, op.attemptFence), eq(ops.state, "unknown"))));
          return ok(null);
        }
        const voidOp = history.kind === "latest" ? history.row : undefined;
        let outcome: "pending" | "voided" | "failed" = "pending";
        if (voidOp) {
          if (voidOp.state === "confirmed") {
            outcome = "voided";
          } else if (voidOp.state === "refused" && !voidOp.remoteId) {
            outcome = "failed";
          } else {
            const foundChild = await gateway.findOperation(voidOp.operationKey, o);
            if (foundChild.ok && foundChild.value && "state" in foundChild.value && foundChild.value.state === "voided") {
              outcome = "voided";
            }
          }
        }
        if (outcome === "pending" && op.remoteId) {
          const live = await gateway.retrievePayment(op.remoteId, o);
          if (live.ok && live.value.state === "voided") {
            outcome = "voided";
          }
        }
        const ORDER_PLACED_RETRY = Symbol("order_placed_retry");
        const runVoidCompletionTx = () => withOrg(route.orgId, () => db.transaction(async tx => {
          const sessionId = typeof req?.sessionId === "string" ? req.sessionId : null;
          const keyCheckoutId = op.operationKey.startsWith("paypal_confirm_")
            ? op.operationKey.slice("paypal_confirm_".length)
            : "";
          const reqCheckoutId = typeof req?.checkoutId === "string" && UUID_RE.test(req.checkoutId) ? req.checkoutId : null;
          const matchPredicates = [
            ...(UUID_RE.test(keyCheckoutId) ? [eq(checkouts.id, keyCheckoutId)] : []),
            ...(reqCheckoutId ? [eq(checkouts.id, reqCheckoutId)] : []),
            ...(sessionId ? [eq(checkouts.providerSessionId, sessionId)] : []),
            ...(op.remoteId ? [eq(checkouts.providerPaymentId, op.remoteId)] : []),
          ];
          const [chk] = outcome === "voided" && matchPredicates.length > 0
            ? await tx.select({
              id: checkouts.id,
              providerSessionId: checkouts.providerSessionId,
              providerPaymentId: checkouts.providerPaymentId,
            }).from(checkouts).where(and(
              eq(checkouts.orgId, route.orgId),
              eq(checkouts.paymentProvider, "paypal"),
              eq(checkouts.providerAccountId, route.accountId),
              eq(checkouts.merchantAccountId, route.merchantAccountId),
              or(...matchPredicates),
            )).limit(1)
            : [];
          // Global lock order: orders -> provider_operations sorted by operationKey -> (customers -> carts ->) checkouts.
          const [placedOrder] = chk
            ? await tx.select().from(orderRows)
              .where(and(eq(orderRows.orgId, route.orgId), eq(orderRows.checkoutId, chk.id))).for("update")
            : [];
          const claimKeysToLock = [
            ...new Set([
              ...matchedClaimKeys,
              ...(voidOp ? [reversalClaimKey(voidOp.operationKey)] : []),
            ]),
          ];
          const opKeysToLock = [
            op.operationKey,
            ...(voidOp ? [voidOp.operationKey] : []),
            ...claimKeysToLock,
          ].sort();
          await tx.select({ key: ops.operationKey }).from(ops).where(and(
            eq(ops.orgId, route.orgId),
            eq(ops.paymentProvider, "paypal"),
            eq(ops.providerAccountId, route.accountId),
            eq(ops.merchantAccountId, route.merchantAccountId),
            inArray(ops.operationKey, opKeysToLock),
          )).orderBy(asc(ops.operationKey)).for("update");
          if (outcome === "voided") {
            if (claimKeysToLock.length > 0) {
              await tx.update(ops).set({
                state: "confirmed",
                lastErrorCode: null,
                leaseUntil: null,
                nextDueAt: null,
                updatedAt: at,
              }).where(and(
                eq(ops.orgId, route.orgId),
                eq(ops.paymentProvider, "paypal"),
                eq(ops.providerAccountId, route.accountId),
                eq(ops.merchantAccountId, route.merchantAccountId),
                eq(ops.operation, REVERSAL_CLAIM_OPERATION),
                inArray(ops.operationKey, claimKeysToLock),
              ));
            }
            let releaseFailed = false;
            if (chk) {
              const releaseSessionId = sessionId ?? chk.providerSessionId;
              const releaseExpect = !chk.providerPaymentId
                ? {
                  stripeSessionId: releaseSessionId,
                  route: {
                    paymentProvider: "paypal" as const,
                    providerAccountId: route.accountId,
                    merchantAccountId: route.merchantAccountId,
                  },
                  paypalRefused: true,
                }
                : undefined;
              const released = await releaseCheckout(tx, route.orgId, chk.id, releaseExpect, undefined, op.remoteId ?? undefined);
              if (!released) {
                const [currentChk] = await tx.select({ status: checkouts.status }).from(checkouts)
                  .where(and(eq(checkouts.orgId, route.orgId), eq(checkouts.id, chk.id))).limit(1);
                if (currentChk?.status === "open") {
                  releaseFailed = true;
                  logger.warn("paypal.checkout_release_failed", {
                    orgId: route.orgId,
                    provider: "paypal",
                    operationKey: op.operationKey,
                    checkoutId: chk.id,
                    remoteId: op.remoteId,
                  });
                } else if (currentChk?.status === "completed") {
                  if (!placedOrder) throw ORDER_PLACED_RETRY;
                  const prefix = "PayPal payment reversed after order placement";
                  await editFlag(tx, placedOrder, (current) => withSegment(current, prefix, `${prefix}. Review manually.`), at);
                }
              }
            }
            if (releaseFailed) {
              await tx.update(ops).set({
                state: "unknown",
                attemptFence: op.attemptFence + 1,
                lastErrorCode: CHECKOUT_RELEASE_FAILED_ERROR,
                leaseUntil: null,
                nextDueAt: new Date(at.getTime() + 5 * 60_000),
                updatedAt: at,
              }).where(and(opKey(key), eq(ops.attemptFence, op.attemptFence), eq(ops.state, "unknown")));
            } else {
              await tx.update(ops).set({
                state: "refused",
                attemptFence: op.attemptFence + 1,
                lastErrorCode: "reconciled_voided",
                leaseUntil: null,
                nextDueAt: null,
                updatedAt: at,
              }).where(and(opKey(key), eq(ops.attemptFence, op.attemptFence), eq(ops.state, "unknown")));
            }
          } else if (outcome === "failed") {
            if (claimKeysToLock.length > 0) {
              await tx.update(ops).set({
                state: "refused",
                lastErrorCode: "reconciled_failed",
                leaseUntil: null,
                nextDueAt: null,
                updatedAt: at,
              }).where(and(
                eq(ops.orgId, route.orgId),
                eq(ops.paymentProvider, "paypal"),
                eq(ops.providerAccountId, route.accountId),
                eq(ops.merchantAccountId, route.merchantAccountId),
                eq(ops.operation, REVERSAL_CLAIM_OPERATION),
                inArray(ops.operationKey, claimKeysToLock),
              ));
            }
            await tx.update(ops).set({
              state: "unknown",
              attemptFence: op.attemptFence + 1,
              lastErrorCode: RECONCILED_REFUND_FAILED_ERROR,
              leaseUntil: null,
              nextDueAt: null,
              updatedAt: at,
            }).where(and(opKey(key), eq(ops.attemptFence, op.attemptFence), eq(ops.state, "unknown")));
          } else {
            await tx.update(ops).set({
              attemptFence: op.attemptFence + 1,
              lastErrorCode: RECONCILED_VOID_PENDING_ERROR,
              leaseUntil: null,
              nextDueAt: new Date(at.getTime() + 5 * 60_000),
              updatedAt: at,
            }).where(and(opKey(key), eq(ops.attemptFence, op.attemptFence), eq(ops.state, "unknown")));
          }
        }));
        try {
          await runVoidCompletionTx();
        } catch (err) {
          if (err !== ORDER_PLACED_RETRY) throw err;
          await runVoidCompletionTx();
        }
        return ok(null);
      }
      if (op.operation === "confirm" && typeof req?.sessionId === "string") {
        const sessionId = req.sessionId;
        const orderRes = await client.getOrder(sessionId, o);
        if (!orderRes.ok) return orderRes;
        let current: Payment;
        try { current = session(orderRes.value); }
        catch { return fail("malformed", Boolean(op.remoteId)); }
        const frozenShipping = await loadFrozenShippingAddress(sessionId, orderRes.value.purchase_units[0]?.custom_id);
        const actualAddress = orderRes.value.purchase_units[0]?.shipping?.address;
        const addressMatches = !frozenShipping || (actualAddress != null && paypalShippingAddressesMatch(frozenShipping, actualAddress));
        if (!addressMatches) {
          const capturedId = current.paymentId ?? op.remoteId;
          const holdsFunds = Boolean((current.paymentId && ["paid", "authorized", "processing"].includes(current.state)) || op.remoteId);
          if (holdsFunds) {
            const observedAt = new Date(now());
            const checkoutId = current.checkoutId || orderRes.value.purchase_units[0]?.custom_id || "";
            await withOrg(route.orgId, () => db.transaction(async tx => {
              // Global lock order: provider_operations -> checkouts.
              await tx.update(ops).set({
                state: "unknown",
                ...(capturedId ? { remoteId: capturedId } : {}),
                lastErrorCode: PAYPAL_POST_CAPTURE_MISMATCH_ERROR,
                leaseUntil: null,
                nextDueAt: null,
                updatedAt: observedAt,
              }).where(and(opKey(key), eq(ops.attemptFence, op.attemptFence), inArray(ops.state, ["sent", "unknown"])));
              await recordPostCaptureObservation(
                tx,
                op.requestDigest,
                current.amount.currency,
                {
                  kind: "paypal_post_capture_mismatch",
                  reason: PAYPAL_POST_CAPTURE_MISMATCH_ERROR,
                  sessionId,
                  checkoutId: checkoutId || null,
                  remoteId: capturedId,
                  payment: serializeOperation(current),
                  expectedShippingAddress: frozenShipping,
                  observedShippingAddress: actualAddress ?? null,
                  observedAt: observedAt.toISOString(),
                },
                observedAt,
                { remoteId: capturedId, checkoutId: checkoutId || undefined, sessionId },
              );
            }));
            return fail("conflict", true, "shipping_address_mismatch_after_capture");
          }
          return fail("conflict", false, "shipping_address_mismatch");
        }
        if (current.paymentId && op.remoteId && current.paymentId !== op.remoteId) {
          return fail("conflict", true);
        }
        if (current.paymentId && ["paid", "authorized", "processing", "declined", "voided"].includes(current.state)) {
          await saveConfirmed(key, op.requestDigest, op.attemptFence, current.paymentId, current, undefined, { operation: "confirm" });
          return ok(markPayPalShippingVerified(current));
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
