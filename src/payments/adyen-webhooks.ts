// Adyen Standard webhooks (ADR docs/multi-provider-payments-adr.md §6): one JSON batch of NotificationRequestItems, each signed by its own
// HMAC-SHA256 over eight fields. The whole batch is checked before anything is written (Resolved Decision #3): one malformed item is a 400, one
// bad signature, foreign merchant account or other mode is a 401, and either way no row is stored and `[accepted]` is never sent. A valid batch
// stores one minimized receipt per distinct item in a single transaction and answers `[accepted]`.
//
// Only the eight signed fields are authenticated. `eventDate` and every other field ride outside the signature, so the receipt identity is a
// digest of the signed tuple, and an implausible `eventDate` only flags the receipt for an authoritative reread; it never authorizes an effect.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Db } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { providerEvents } from "../db/schema.ts";
import { fromAdyenAmount, money } from "../money/money.ts";
import type { NormalizedPaymentEvent, PaymentWebhookVerifier, WebhookVerificationResult } from "./events.ts";
import { authorizationDeadline, type Amount, type Payment, type PaymentState, type Route } from "./port.ts";

export function adyenAuthorizationDeadline(eventDate: string | null, now: Date) {
  if (!eventDate || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)$/.test(eventDate)) return;
  const timestamp = Date.parse(eventDate);
  if (!Number.isFinite(timestamp) || new Date(eventDate.slice(0, 10)).toISOString().slice(0, 10) !== eventDate.slice(0, 10)) return;
  return authorizationDeadline(new Date(Math.min(timestamp, now.getTime())));
}

export const ADYEN_MAX_BODY_BYTES = 1024 * 1024;
const FUTURE_SKEW_MS = 5 * 60_000;
const STALE_MS = 7 * 86_400_000;

export type AdyenNotificationItem = {
  pspReference: string;
  originalReference?: string | null;
  merchantAccountCode: string;
  merchantReference?: string | null;
  amount?: { value?: number; currency?: string } | null;
  eventCode: string;
  success: "true" | "false";
  eventDate?: string;
  additionalData?: Record<string, unknown> | null;
};

/** The signed tuple in Adyen's order. Missing values are empty strings. */
export function adyenSignedFields(item: AdyenNotificationItem): string[] {
  const text = (value: unknown) => (value === undefined || value === null ? "" : String(value));
  return [item.pspReference, item.originalReference, item.merchantAccountCode, item.merchantReference,
    item.amount?.value, item.amount?.currency, item.eventCode, item.success].map(text);
}

/**
 * The bytes the HMAC covers: the eight fields joined with `:` and nothing escaped, exactly as Adyen's own HmacValidator.getDataToSign does for a
 * NotificationRequestItem (adyen-node-api-library src/utils/hmacValidator.ts). Escaping `\` and `:` belongs to the legacy HPP key-value map only.
 * A field holding a `:` makes the joined string ambiguous, so every reference Commerce sends Adyen has neither `:` nor `\` (adyenReference).
 */
export function adyenSigningPayload(item: AdyenNotificationItem): string {
  return adyenSignedFields(item).join(":");
}

/** The HMAC key from its hex form, checked as Adyen's keyFromHex does: whole bytes of hex only. Throws otherwise, so a bad key never verifies. */
export function adyenHmacKey(hex: string): Buffer {
  if (typeof hex !== "string" || !/^(?:[0-9a-fA-F]{2})+$/.test(hex)) throw new TypeError("Invalid Adyen HMAC key");
  return Buffer.from(hex, "hex");
}

/** Base64 HMAC-SHA256 of the item's signing payload, as `additionalData.hmacSignature` carries it. */
export function adyenItemSignature(key: Buffer, item: AdyenNotificationItem): string {
  return createHmac("sha256", key).update(adyenSigningPayload(item), "utf8").digest("base64");
}

/** The receipt identity: SHA-256 hex of the signed tuple. Unsigned fields (eventDate, additionalData) never change it. */
export const adyenReceiptId = (item: AdyenNotificationItem) => createHash("sha256").update(JSON.stringify(adyenSignedFields(item))).digest("hex");

export type VerifiedAdyenItem = { eventId: string; item: AdyenNotificationItem; live: boolean; requiresReread: boolean };

const isText = (value: unknown): value is string => typeof value === "string";
const optionalText = (value: unknown) => value === undefined || value === null || typeof value === "string";

function parseItem(entry: unknown): AdyenNotificationItem | null {
  const item = (entry as { NotificationRequestItem?: unknown } | null)?.NotificationRequestItem as Record<string, unknown> | undefined;
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const amount = item.amount as { value?: unknown; currency?: unknown } | undefined | null;
  if (!isText(item.pspReference) || !item.pspReference || !isText(item.merchantAccountCode) || !item.merchantAccountCode ||
    !isText(item.eventCode) || !item.eventCode || (item.success !== "true" && item.success !== "false") ||
    !optionalText(item.originalReference) || !optionalText(item.merchantReference) || !optionalText(item.eventDate) ||
    (amount !== undefined && amount !== null && (typeof amount !== "object" || !Number.isSafeInteger(amount.value) || !isText(amount.currency))) ||
    (item.additionalData !== undefined && item.additionalData !== null && (typeof item.additionalData !== "object" || Array.isArray(item.additionalData)))) return null;
  return item as unknown as AdyenNotificationItem;
}

/** Constant-time comparison of the UTF-8 bytes of the two Base64 strings, length first (Adyen's secureCompare); never of decoded bytes. */
function signatureMatches(key: Buffer, item: AdyenNotificationItem): boolean {
  const given = item.additionalData?.hmacSignature;
  if (!isText(given) || !given) return false;
  const expected = Buffer.from(adyenItemSignature(key, item), "utf8");
  const actual = Buffer.from(given, "utf8");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** An `eventDate` more than five minutes ahead, more than seven days old, or unreadable: reread the payment before trusting the event's order. */
export function eventDateNeedsReread(eventDate: string | undefined, now: Date): boolean {
  if (!eventDate) return true;
  const at = Date.parse(eventDate);
  return !Number.isFinite(at) || at > now.getTime() + FUTURE_SKEW_MS || at < now.getTime() - STALE_MS;
}

/**
 * The verifier for one Adyen merchant account and mode. Throws on an invalid key (configuration, never a request problem). The batch is checked
 * whole: shape first (400), then every item's signature, merchant account and mode (401). Distinct items come back once each.
 */
export function adyenVerifier(hmacKeyHex: string, expectedMerchantAccount: string, expectedLive: boolean,
  clock: () => Date = () => new Date()): PaymentWebhookVerifier<VerifiedAdyenItem> {
  const key = adyenHmacKey(hmacKeyHex);
  if (!expectedMerchantAccount) throw new TypeError("Missing Adyen merchant account");
  return {
    provider: "adyen",
    async verify(body, headers): Promise<WebhookVerificationResult<VerifiedAdyenItem>> {
      // Header-signed feeds (Balance Platform, Management) have their own scheme and endpoint.
      if (headers.has("hmacsignature") || body.length > ADYEN_MAX_BODY_BYTES) return { ok: false, status: 400 };
      let parsed: { live?: unknown; notificationItems?: unknown };
      try { parsed = JSON.parse(body.toString("utf8")); } catch { return { ok: false, status: 400 }; }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.notificationItems) ||
        parsed.notificationItems.length === 0 || (parsed.live !== "true" && parsed.live !== "false")) return { ok: false, status: 400 };
      const items = parsed.notificationItems.map(parseItem);
      if (items.some((item) => item === null)) return { ok: false, status: 400 };
      const live = parsed.live === "true";
      if (live !== expectedLive) return { ok: false, status: 401 };
      for (const item of items as AdyenNotificationItem[]) {
        if (!signatureMatches(key, item) || item.merchantAccountCode !== expectedMerchantAccount) return { ok: false, status: 401 };
      }
      const now = clock();
      const distinct = new Map<string, VerifiedAdyenItem>();
      for (const item of items as AdyenNotificationItem[]) {
        const eventId = adyenReceiptId(item);
        if (!distinct.has(eventId)) distinct.set(eventId, { eventId, item, live, requiresReread: eventDateNeedsReread(item.eventDate, now) });
      }
      const events = [...distinct.values()];
      return { ok: true, events: events as [VerifiedAdyenItem, ...VerifiedAdyenItem[]] };
    },
  };
}

/** The minimized, versioned fact kept for a verified item: references and outcome only. No card data, no `reason`, no signature. */
export type AdyenStoredEvent = {
  version: 1; eventCode: string; success: boolean; pspReference: string; originalReference: string | null;
  merchantAccountCode: string; merchantReference: string | null; amount: { value: string; currency: string } | null;
  eventDate: string | null; live: boolean; requiresReread: boolean; sessionId: string | null; shopperReference: string | null;
  storedPaymentMethodId: string | null; networkTxReference: string | null; refusalReasonCode: string | null;
};

const data = (item: AdyenNotificationItem, name: string): string | null => {
  const value = item.additionalData?.[name];
  return isText(value) && value ? value : null;
};

export function storedAdyenEvent({ item, live, requiresReread }: VerifiedAdyenItem): AdyenStoredEvent {
  return {
    version: 1, eventCode: item.eventCode, success: item.success === "true", pspReference: item.pspReference,
    originalReference: item.originalReference || null, merchantAccountCode: item.merchantAccountCode, merchantReference: item.merchantReference || null,
    amount: item.amount?.currency ? { value: String(item.amount.value), currency: item.amount.currency } : null,
    eventDate: item.eventDate ?? null, live, requiresReread,
    sessionId: data(item, "checkoutSessionId"),
    shopperReference: data(item, "shopperReference") ?? data(item, "recurring.shopperReference"),
    storedPaymentMethodId: data(item, "tokenization.storedPaymentMethodId") ?? data(item, "recurring.recurringDetailReference"),
    networkTxReference: data(item, "networkTxReference"),
    refusalReasonCode: data(item, "refusalReasonCode"),
  };
}

const MODIFICATIONS = new Set(["CAPTURE", "CAPTURE_FAILED", "CANCELLATION", "REFUND", "REFUND_FAILED", "CANCEL_OR_REFUND", "REFUNDED_REVERSED"]);
const DISPUTES = new Set(["NOTIFICATION_OF_CHARGEBACK", "CHARGEBACK", "CHARGEBACK_REVERSED", "SECOND_CHARGEBACK", "PREARBITRATION_WON", "PREARBITRATION_LOST"]);

/** The scoped references a receipt is indexed by: the payment's PSP reference, and the modification's own one where it has one. */
export function adyenReferences(e: Pick<AdyenStoredEvent, "eventCode" | "pspReference" | "originalReference">) {
  const modification = MODIFICATIONS.has(e.eventCode);
  const paymentId = modification ? e.originalReference ?? null : DISPUTES.has(e.eventCode) ? e.originalReference ?? e.pspReference : e.pspReference;
  return {
    providerPaymentId: paymentId,
    providerChargeId: e.eventCode.startsWith("CAPTURE") ? e.pspReference : null,
    providerRefundId: e.eventCode.startsWith("REFUND") ? e.pspReference : null,
    providerDisputeId: DISPUTES.has(e.eventCode) ? e.pspReference : null,
  };
}

/** Store every item of a verified batch in one transaction. A duplicate (same org, provider and receipt ID) is ignored; a failure stores none. */
export async function storeAdyenBatch(db: Db, route: Route, events: readonly VerifiedAdyenItem[], now = new Date()): Promise<{ inserted: number }> {
  if (route.paymentProvider !== "adyen") throw new TypeError("Expected an Adyen route");
  const rows = events.map((event) => {
    const payload = storedAdyenEvent(event);
    return {
      orgId: route.orgId, provider: "adyen", eventId: event.eventId, type: payload.eventCode, payload, receivedAt: now,
      providerAccountId: route.accountId, merchantAccountId: route.merchantAccountId, envelopeVersion: 1, ...adyenReferences(payload),
    };
  });
  const inserted = await withOrg(route.orgId, () => db.transaction((tx) =>
    tx.insert(providerEvents).values(rows).onConflictDoNothing().returning({ eventId: providerEvents.eventId })));
  return { inserted: inserted.length };
}

export type AdyenNormalizedEvent = NormalizedPaymentEvent & {
  /** The event needs a person or the authoritative report before anything settles: a failed capture, or a reversal after a booked fact. */
  review?: "capture_failed" | "chargeback_reversed";
  requiresReread?: boolean;
};

/**
 * The provider-neutral reading of one stored Adyen fact (ADR §6). `autoCaptured` is authoritative capture evidence the caller holds (an
 * immediate-capture request of ours, or the settlement report); without it an AUTHORISATION is never paid.
 */
export function normalizeAdyenEvent(route: Route, receiptId: string, e: AdyenStoredEvent, opts: { autoCaptured?: boolean; receivedAt?: Date } = {}): AdyenNormalizedEvent {
  const refs = adyenReferences(e);
  const at = e.eventDate && Number.isFinite(Date.parse(e.eventDate)) ? new Date(e.eventDate) : opts.receivedAt ?? new Date();
  const base = { route, eventId: receiptId, occurredAt: at.toISOString(), version: 1 as const, ...refs, requiresReread: e.requiresReread };
  const ignored = { ...base, kind: "ignored", reason: "unsupported" } as const;
  if (route.paymentProvider !== "adyen" || route.live !== e.live) return { ...ignored, reason: "foreign" };
  let amount: Amount | null = null;
  try { amount = e.amount ? money(fromAdyenAmount(Number(e.amount.value), e.amount.currency), e.amount.currency) : null; } catch { amount = null; }
  if (!amount) return ignored;
  const payment = (state: PaymentState): Payment => ({
    state, amount: amount!, sessionId: e.sessionId, paymentId: refs.providerPaymentId, chargeId: refs.providerChargeId, checkoutId: "",
  });
  switch (e.eventCode) {
    case "AUTHORISATION":
      return { ...base, kind: "payment", payment: payment(!e.success ? "declined" : opts.autoCaptured ? "paid" : "authorized") };
    case "CAPTURE":
      return e.success ? { ...base, kind: "payment", payment: payment("paid") }
        : { ...base, kind: "payment", payment: payment("authorized"), review: "capture_failed" };
    case "CAPTURE_FAILED":
      return { ...base, kind: "payment", payment: payment("authorized"), review: "capture_failed" };
    case "CANCELLATION":
      return e.success ? { ...base, kind: "payment", payment: payment("voided") } : { ...base, kind: "payment", payment: payment("authorized") };
    case "REFUND":
    case "REFUND_FAILED":
      if (!refs.providerPaymentId) return ignored;
      return { ...base, kind: "refund", refund: { id: e.pspReference, paymentId: refs.providerPaymentId, amount,
        status: e.eventCode === "REFUND" && e.success ? "succeeded" : "failed" } };
    case "NOTIFICATION_OF_CHARGEBACK":
    case "CHARGEBACK":
    case "CHARGEBACK_REVERSED":
      return { ...base, kind: "dispute", id: e.pspReference, paymentId: refs.providerPaymentId ?? e.pspReference, amount, dueAt: null,
        state: e.eventCode === "NOTIFICATION_OF_CHARGEBACK" ? "open" : e.eventCode === "CHARGEBACK" ? "lost" : "won",
        ...(e.eventCode === "CHARGEBACK_REVERSED" ? { review: "chargeback_reversed" as const } : {}) };
    default:
      return ignored;
  }
}
