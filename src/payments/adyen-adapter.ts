// The Adyen gateway (ADR docs/multi-provider-payments-adr.md §2, §4, §8 P3B): a thin, version-pinned Checkout v71 and DisputeService v30 REST client on Node's fetch.
// Each instance binds one immutable route and its regional merchant account. Every write is a durable operation in cm__provider_operations:
// prepared, then sent before the request leaves, then confirmed, refused or unknown. The same key with other facts is a conflict; an unknown
// write is resent only as the identical request inside Adyen's idempotency window, never replaced.
//
// The endpoint comes from adapter constants only: the test host, or the live host built from a validated prefix. A loopback test endpoint
// exists for the in-process fake and is refused for a live route. Logs carry a correlation ID, the operation, latency and an allowlisted code.
import { createHash, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { CheckoutPaymentSelection } from "../checkout/payment-methods.ts";
import type { CallOptions } from "../checkout/stripe.ts";
import type { Db } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { checkouts, paymentAccounts, paymentConsents, paymentMerchantAccounts, providerEvents, providerOperations } from "../db/schema.ts";
import { CHECKOUT_CURRENCIES, CurrencyError } from "../money/currencies.ts";
import { fromAdyenAmount, money, subtractMinor, toAdyenAmount } from "../money/money.ts";
import { textPdf } from "../pdf.ts";
import { evidenceFields, type Attachment, type Evidence } from "./evidence.ts";
import { logger } from "../ops/log.ts";
import { adyenAuthorizationDeadline, normalizeAdyenEvent, type AdyenStoredEvent } from "./adyen-webhooks.ts";
import { isLivePaymentsAllowed } from "./port.ts";
import type { Amount, Capability, Failure, Payment, PaymentGatewayPort, PaymentState, Purchase, Refund, Result, Route, Session, Vault } from "./port.ts";

export const ADYEN_TEST_ENDPOINT = "https://checkout-test.adyen.com/v71";
export const ADYEN_LIVE_PREFIX = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** Adyen keeps an idempotency key for at least seven days; an identical resend is safe only inside it. */
const IDEMPOTENCY_WINDOW_MS = 7 * 86_400_000;

export type AdyenCredentials = Readonly<{ apiKey: string; merchantAccount: string; environment: "test" | "live"; livePrefix?: string }>;
export type AdyenGatewayOptions = Readonly<{
  env?: NodeJS.ProcessEnv;
  /** Tests only: a loopback origin (the in-process fake). Refused for a live route. */
  testEndpoint?: string;
  /** Return URL sent on ContAuth /payments requests (required by Adyen Checkout v71). */
  mitReturnUrl?: string;
  singlePartialCapture?: boolean;
  fetch?: typeof fetch;
  clock?: () => Date;
}>;

export class AdyenConfigError extends Error {}

/**
 * The session request of one checkout revision. Its key and every fact are fixed by the checkout row, so the start of the checkout and each later
 * grant send identical bytes under one Idempotency-Key, and Adyen answers each with the same session and session data.
 */
export function adyenCheckoutPurchase(c: { id: string; version: number; currency: string; totalMinor: bigint; giftCardMinor: bigint;
  taxQuoteSnapshotId: string | null; captureMethod?: string; paymentSelection?: CheckoutPaymentSelection | null }, returnUrl: string): Purchase {
  const types = { card: "scheme", apple_pay: "applepay", google_pay: "googlepay", paypal: "paypal" };
  const methods = c.paymentSelection?.paymentCatalog === "provider" ? c.paymentSelection.paymentMethods : undefined;
  const blockedPaymentMethods = methods ? Object.entries(types)
    .filter(([key]) => !methods.some(method => method.key === key))
    .map(([, type]) => type) : [];
  return { key: `adyen-session-${c.id}-${c.version}`, checkoutId: c.id, amount: { minor: subtractMinor(c.totalMinor, c.giftCardMinor), currency: c.currency },
    // Manual capture already requires a card. Never send a block list together with that allow list.
    ...(blockedPaymentMethods.length > 0 && blockedPaymentMethods.length < Object.keys(types).length &&
      (!c.captureMethod || c.captureMethod === "automatic") && { blockedPaymentMethods }),
    method: "adyen", capture: c.captureMethod && c.captureMethod !== "automatic" ? "manual" : "auto", returnUrl, snapshotId: c.taxQuoteSnapshotId ?? c.id };
}
class InvalidAdyenResponse extends Error {}

const SAFE_REFERENCE = /^[A-Za-z0-9._-]{1,80}$/;
/**
 * The `reference` Commerce sends Adyen for an operation key. Adyen signs a webhook's merchantReference inside eight fields joined with `:` and
 * nothing escaped (adyen-webhooks.ts), so a reference never holds `:` or `\`: a key of letters, digits, `.`, `_` and `-` is sent as it is, any
 * other key as `cm-` and its SHA-256 hex. Deterministic, so the reference of a resent request is the same, and settlement can match it
 * (adyen-settlement.ts mitClaimOf).
 */
export function adyenReference(key: string): string {
  return SAFE_REFERENCE.test(key) ? key : `cm-${createHash("sha256").update(key, "utf8").digest("hex")}`;
}

/**
 * The opaque shopperReference of a customer of an org: SHA-256 of the two ids, never an email, a name or an address. The same customer always
 * has the same one on this org, so every stored method of theirs is under one Adyen shopper.
 */
export function adyenShopperReference(orgId: string, customerId: string): string {
  return `cm-shopper-${createHash("sha256").update(`${orgId}\u0000${customerId}`, "utf8").digest("hex").slice(0, 48)}`;
}

/** Adyen's sessionResult is opaque: printable ASCII without spaces, bounded. It is only ever forwarded, URL-encoded, never parsed. */
const SESSION_RESULT = /^[\x21-\x7e]{1,4096}$/;
const SESSION_REF = /^([A-Za-z0-9_-]{1,64})(?:\?sessionResult=(.+))?$/s;

/**
 * The retrieveSessionStatus reference of a session with the sessionResult its return carried (Adyen v71 needs it on GET /sessions/{id}).
 * Throws on a malformed id or result, so nothing malformed is ever sent.
 */
export function adyenSessionStatusRef(sessionId: string, sessionResult: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(sessionId) || typeof sessionResult !== "string" || !SESSION_RESULT.test(sessionResult)) throw new TypeError("Invalid Adyen session result");
  return `${sessionId}?sessionResult=${sessionResult}`;
}

const LOOPBACK = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}(?:\/[A-Za-z0-9/_-]*)?$/;

/** The Checkout API base for a route: adapter constants and a validated prefix only, never a URL from settings. */
export function adyenCheckoutEndpoint(route: Route, credentials: AdyenCredentials, env: NodeJS.ProcessEnv, testEndpoint?: string): string {
  if (route.paymentProvider !== "adyen") throw new AdyenConfigError("Expected an Adyen route");
  if (credentials.environment !== (route.live ? "live" : "test")) throw new AdyenConfigError("Adyen credentials are for the other environment");
  if (!credentials.apiKey || !credentials.merchantAccount) throw new AdyenConfigError("Missing Adyen credentials");
  if (!route.live) {
    if (testEndpoint === undefined) return ADYEN_TEST_ENDPOINT;
    if (!LOOPBACK.test(testEndpoint)) throw new AdyenConfigError("A test endpoint override must be a loopback origin");
    return testEndpoint.replace(/\/+$/, "");
  }
  if (testEndpoint !== undefined) throw new AdyenConfigError("A live route never takes an endpoint override");
  if (!isLivePaymentsAllowed("adyen", env)) throw new AdyenConfigError("Live payments are off for this deployment");
  const prefix = credentials.livePrefix;
  if (typeof prefix !== "string" || !ADYEN_LIVE_PREFIX.test(prefix)) throw new AdyenConfigError("A live Adyen route needs a valid live endpoint prefix");
  return `https://${prefix}-checkout-live.adyenpayments.com/checkout/v71`;
}

type Http = { status: number; json: unknown };
type Interpreted<T> = { value: T; state: "confirmed" | "refused"; remoteId: string | null } | { failure: Failure; state: "refused" | "unknown" };

const fail = (error: Failure) => ({ ok: false as const, error });
const invalid: Failure = { kind: "provider", code: "invalid", unknown: false };
const unsupported = async (): Result<never> => fail({ kind: "provider", code: "unsupported", unknown: false });
const unsupportedCurrency: Failure = { kind: "provider", code: "unsupported", unknown: false };
/**
 * The wire amount of an outbound write, checked before any operation is recorded: a currency outside the checkout set (an ISO three-decimal one
 * such as KWD included) or an amount Adyen cannot take exactly is a terminal refusal, never an unknown write whose answer cannot be read.
 */
function outboundAmount(a: Amount): { value: number; currency: string } | null {
  try {
    const wire = toAdyenAmount(a.minor, a.currency);
    money(a.minor, wire.currency);
    return CHECKOUT_CURRENCIES.includes(wire.currency) ? wire : null;
  } catch { return null; }
}
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const errorCode = (f: Failure) => `${f.kind}:${f.code}`;

/** What an HTTP answer or a transport error means. Writes never learn "unsent" from a transport error: the bytes may have left. */
function httpFailure(status: number): Failure {
  if (status === 401 || status === 403) return { kind: "provider", code: "configuration", unknown: false };
  if (status === 409) return { kind: "provider", code: "conflict", unknown: true };
  if (status === 400 || status === 422 || status === 404) return invalid;
  if (status === 429) return { kind: "retryable", code: "rate", outcome: "unknown" };
  return { kind: "retryable", code: "unavailable", outcome: "unknown" };
}
function transportFailure(error: unknown): Failure {
  const name = (error as { name?: string } | null)?.name;
  if (error instanceof InvalidAdyenResponse) return { kind: "provider", code: "malformed", unknown: true };
  if (error instanceof CurrencyError) return invalid;
  return { kind: "retryable", code: name === "TimeoutError" || name === "AbortError" ? "timeout" : "unavailable", outcome: "unknown" };
}

const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new InvalidAdyenResponse();
  return value as Record<string, unknown>;
};
function wireAmount(value: unknown): Amount {
  const a = object(value);
  if (typeof a.value !== "number" || typeof a.currency !== "string") throw new InvalidAdyenResponse();
  return money(fromAdyenAmount(a.value, a.currency), a.currency);
}
const sameAmount = (a: Amount, b: Amount) => a.minor === b.minor && a.currency.toUpperCase() === b.currency.toUpperCase();

const SESSION_STATES: Readonly<Record<string, PaymentState>> = {
  completed: "paid", paymentPending: "processing", active: "open", refused: "declined", canceled: "voided", expired: "expired",
};
const ACTIONS = new Set(["RedirectShopper", "IdentifyShopper", "ChallengeShopper", "PresentToShopper"]);
const PROCESSING = new Set(["Pending", "Received", "AuthenticationFinished", "AuthenticationNotRequired", "Success"]);
/** Adyen Checkout v71 resultCode mapping. Never treats Pending/Success/3DS-auth-only as authorized, and refuses PartiallyAuthorised. */
function resultState(resultCode: string): PaymentState | null {
  if (resultCode === "Authorised") return "authorized";
  if (PROCESSING.has(resultCode)) return "processing";
  if (ACTIONS.has(resultCode)) return "action";
  if (resultCode === "Refused" || resultCode === "Error" || resultCode === "PartiallyAuthorised") return "declined";
  if (resultCode === "Cancelled") return "voided";
  return null;
}
/** A refused MIT by Adyen's refusalReasonCode: 12 not enough balance, 6 expired card, 38 authentication required; 5, 8, 25, 26 never recover. */
function mitDecline(code: string | null): Failure {
  if (code === "38") return { kind: "decline", code: "authentication", final: false };
  if (code === "12") return { kind: "decline", code: "funds", final: false };
  if (code === "6") return { kind: "decline", code: "expired", final: true };
  return { kind: "decline", code: "other", final: code === "5" || code === "8" || code === "25" || code === "26" };
}

// Adyen accepts JPEG and PDF from the common evidence types. Plain text needs a PDF envelope.
const documentCodes: Record<Attachment["field"], string> = {
  receipt: "TIDorInvoice", shipping_documentation: "ProofOfGoodsOrServicesProvided", service_documentation: "ProofOfGoodsOrServicesProvided",
  customer_communication: "CompellingEvidence", customer_signature: "CompellingEvidence",
  cancellation_policy: "DisclosureAtPointOfInteraction", refund_policy: "DisclosureAtPointOfInteraction", uncategorized_file: "DefenseMaterial",
};
function defenseFiles(p: Evidence) {
  const fields = evidenceFields(p);
  const files = [...(p.attachments ?? [])];
  const summary = Object.entries(fields).map(([field, value]) => `${field.replaceAll("_", " ")}: ${value}`);
  if (summary.length) files.push({ field: "uncategorized_file", filename: "summary.pdf", mimeType: "application/pdf",
    bytes: textPdf([summary]) });
  const unique = new Map<string, Attachment>();
  for (const file of files) {
    if (file.mimeType === "image/png" || (file.mimeType === "application/pdf" && file.bytes.length > 2_000_000)) throw new TypeError();
    const sha = createHash("sha256").update(file.bytes).digest("hex");
    if (!unique.has(sha)) unique.set(sha, file);
  }
  return [...unique];
}

// Only choose an offered reason supported by these documents. "satisfied" means enough files, never finalization.
function defensePlan(reasons: unknown, files: ReturnType<typeof defenseFiles>, reconcile: boolean) {
  if (!Array.isArray(reasons)) throw new InvalidAdyenResponse();
  const choices = ["SupplyDefenseMaterial", "CompellingEvidence"];
  if (files.some(([, f]) => documentCodes[f.field] === "ProofOfGoodsOrServicesProvided")) choices.push("GoodsOrServicesProvided");
  for (const defenseReasonCode of choices) {
    const reason = reasons.find(r => object(r).defenseReasonCode === defenseReasonCode);
    if (!reason) continue;
    if (!Array.isArray(reason.defenseDocumentTypes)) throw new InvalidAdyenResponse();
    const types = new Map<string, string>();
    for (const type of reason.defenseDocumentTypes) {
      const { defenseDocumentTypeCode, requirementLevel, available } = object(type);
      if (typeof defenseDocumentTypeCode !== "string" || typeof requirementLevel !== "string" || typeof available !== "boolean") throw new InvalidAdyenResponse();
      if (available && !reconcile) throw new DisputeFailure({ kind: "provider", code: "saved_draft", unknown: false });
      types.set(defenseDocumentTypeCode, requirementLevel);
    }
    const used = new Set<string>();
    const documents = [];
    for (const [sha, file] of files) {
      const code = [documentCodes[file.field], "DefenseMaterial", "CompellingEvidence", "AlternativeDefenseMaterial"]
        .find(c => types.has(c) && (!used.has(c) || types.get(c) === "OneOrMore"));
      if (!code) break;
      used.add(code);
      documents.push({ sha, code, file });
    }
    if (documents.length !== files.length) continue;
    if (used.has("AlternativeDefenseMaterial")) {
      if (documents.length !== 1) continue;
    } else {
      if ([...types].some(([code, level]) => level === "Required" && !used.has(code))) continue;
      if ([...types.values()].includes("OneOrMore") && ![...used].some(c => types.get(c) === "OneOrMore")) continue;
    }
    return { defenseReasonCode, documents };
  }
}

class AlreadyDefended extends Error {}
class DisputeFailure extends Error {
  failure: Failure;
  constructor(failure: Failure) { super(); this.failure = failure; }
}

export const ADYEN_CAPABILITIES: Capability = Object.freeze({
  supportsHostedCheckout: true, supportsEmbeddedElements: true, supportsVaultMit: true, supportsAsyncMethods: true,
  supportsManualCapture: true, supportsDisputeEvidence: true, supportsPayoutSync: true, supportsPartialRefunds: true,
  supportedCurrencies: Object.freeze([...CHECKOUT_CURRENCIES]),
});

/** An Adyen gateway bound to one route. Throws AdyenConfigError for a mixed-mode, live-disabled or unprefixed live configuration. */
export function adyenGateway(db: Db, route: Route, credentials: AdyenCredentials, opts: AdyenGatewayOptions = {}): PaymentGatewayPort {
  const env = opts.env ?? process.env;
  const endpoint = adyenCheckoutEndpoint(route, credentials, env, opts.testEndpoint);
  const mitReturnUrl = opts.mitReturnUrl ?? "https://checkout.archway.invalid/checkout/adyen/return";
  if (!/^https?:\/\//.test(mitReturnUrl) || (route.live && !mitReturnUrl.startsWith("https://"))) throw new AdyenConfigError("Invalid Adyen MIT returnUrl");
  const doFetch = opts.fetch ?? fetch;
  const clock = opts.clock ?? (() => new Date());
  const bound = Object.freeze({ ...route });
  const scoped = <T>(run: () => Promise<T>) => withOrg(bound.orgId, run);
  const opKey = (key: string) => and(eq(providerOperations.orgId, bound.orgId), eq(providerOperations.paymentProvider, "adyen"),
    eq(providerOperations.providerAccountId, bound.accountId), eq(providerOperations.merchantAccountId, bound.merchantAccountId),
    eq(providerOperations.operationKey, key));

  /** The route's parent and child, re-read under the tenant binding: Adyen, this mode, this merchant account, still active. */
  async function assertBinding(q: Pick<Db, "select">) {
    const [row] = await q.select({ live: paymentAccounts.live, provider: paymentAccounts.paymentProvider, ref: paymentMerchantAccounts.externalRef, active: paymentMerchantAccounts.active })
      .from(paymentMerchantAccounts)
      .innerJoin(paymentAccounts, and(eq(paymentAccounts.orgId, paymentMerchantAccounts.orgId), eq(paymentAccounts.id, paymentMerchantAccounts.providerAccountId)))
      .where(and(eq(paymentMerchantAccounts.orgId, bound.orgId), eq(paymentMerchantAccounts.id, bound.merchantAccountId), eq(paymentAccounts.id, bound.accountId)));
    if (!row || row.provider !== "adyen" || row.live !== bound.live || row.ref !== credentials.merchantAccount || !row.active) throw new AdyenConfigError("Adyen route binding mismatch");
  }

  async function http(method: "GET" | "POST", path: string, body: unknown, key: string | null, timeoutMs: number, base = endpoint): Promise<Http> {
    const headers: Record<string, string> = { "X-API-Key": credentials.apiKey, "Content-Type": "application/json", Accept: "application/json" };
    if (key) headers["Idempotency-Key"] = key;
    const res = await doFetch(`${base}${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs), redirect: "error",
    });
    const raw = await res.text();
    let json: unknown = null;
    if (raw) { try { json = JSON.parse(raw); } catch { if (res.ok) throw new InvalidAdyenResponse(); } }
    return { status: res.status, json };
  }

  function validOptions(o: CallOptions, write: boolean): boolean {
    return Number.isSafeInteger(o?.timeoutMs) && o.timeoutMs > 0 && (o.retries === 0 || (!write && o.retries === 1));
  }

  function record(operation: string, correlationId: string, started: number, code: string | null) {
    logger.info("payments.adyen.call", { correlationId, provider: "adyen", operation, latencyMs: Math.round(performance.now() - started), code: code ?? "ok" });
  }

  /** A safe read: at most one bounded retry, all inside one deadline. */
  async function read<T>(operation: string, path: string, o: CallOptions, interpret: (r: Http) => Promise<T>): Result<T> {
    if (!validOptions(o, false)) return fail(invalid);
    const correlationId = randomUUID();
    const started = performance.now();
    const deadline = started + o.timeoutMs;
    for (let attempt = 0; ; attempt++) {
      let failure: Failure;
      try {
        const remaining = Math.ceil(deadline - performance.now());
        if (remaining <= 0) throw Object.assign(new Error(), { name: "TimeoutError" });
        const r = await http("GET", path, undefined, null, remaining);
        if (r.status >= 200 && r.status < 300) {
          const value = await interpret(r);
          record(operation, correlationId, started, null);
          return { ok: true, value };
        }
        failure = httpFailure(r.status);
      } catch (error) {
        failure = transportFailure(error);
      }
      if (attempt >= o.retries || failure.kind !== "retryable" || performance.now() >= deadline) {
        record(operation, correlationId, started, errorCode(failure));
        return fail(failure);
      }
    }
  }

  /**
   * A durable write. The operation row is prepared and marked sent before any byte leaves; the outcome is recorded after. A second call with
   * the same key and the same request resends the identical bytes (Adyen's idempotency answers with the first result) unless one is in flight
   * or the window has passed; other facts under the same key are a conflict.
   */
  async function write<T>(operation: string, key: string, path: string, body: Record<string, unknown>, o: CallOptions,
    interpret: (r: Http) => Promise<Interpreted<T>>): Result<T> {
    if (!validOptions(o, true) || typeof key !== "string" || !key.trim() || key.length > 64) return fail(invalid);
    const requestDigest = digest([operation, path, body]);
    const correlationId = randomUUID();
    const started = performance.now();
    let fence: number;
    try {
      fence = await scoped(() => db.transaction(async (tx) => {
        await assertBinding(tx);
        const now = clock();
        const [existing] = await tx.select().from(providerOperations).where(opKey(key)).for("update");
        const sentPatch = { state: "sent", leaseUntil: new Date(now.getTime() + o.timeoutMs), updatedAt: now, lastErrorCode: null };
        if (!existing) {
          await tx.insert(providerOperations).values({ orgId: bound.orgId, paymentProvider: "adyen", providerAccountId: bound.accountId,
            merchantAccountId: bound.merchantAccountId, operationKey: key, operation, requestDigest, state: "prepared", attemptFence: 1, createdAt: now, updatedAt: now });
          await tx.update(providerOperations).set(sentPatch).where(and(opKey(key), eq(providerOperations.attemptFence, 1)));
          return 1;
        }
        if (existing.requestDigest !== requestDigest || existing.operation !== operation) throw Object.assign(new Error(), { failure: { kind: "provider", code: "conflict", unknown: false } satisfies Failure });
        if ((existing.state === "sent" || existing.state === "prepared") && existing.leaseUntil && existing.leaseUntil > now) {
          throw Object.assign(new Error(), { failure: { kind: "retryable", code: "unavailable", outcome: "unknown" } satisfies Failure });
        }
        if (now.getTime() - existing.createdAt.getTime() > IDEMPOTENCY_WINDOW_MS) {
          throw Object.assign(new Error(), { failure: { kind: "provider", code: "conflict", unknown: existing.state !== "confirmed" && existing.state !== "refused" } satisfies Failure });
        }
        const next = existing.attemptFence + 1;
        await tx.update(providerOperations).set({ ...sentPatch, attemptFence: next }).where(and(opKey(key), eq(providerOperations.attemptFence, existing.attemptFence)));
        return next;
      }));
    } catch (error) {
      const failure = (error as { failure?: Failure }).failure ?? (error instanceof AdyenConfigError ? { kind: "provider", code: "configuration", unknown: false } as Failure : null);
      if (!failure) throw error;
      record(operation, correlationId, started, errorCode(failure));
      return fail(failure);
    }
    let outcome: Interpreted<T>;
    try {
      const r = await http("POST", path, body, key, o.timeoutMs);
      if (r.status >= 200 && r.status < 300) outcome = await interpret(r);
      else {
        const failure = httpFailure(r.status);
        outcome = { failure, state: failure.kind === "provider" && !failure.unknown ? "refused" : "unknown" };
      }
    } catch (error) {
      outcome = { failure: transportFailure(error), state: "unknown" };
    }
    const code = "failure" in outcome ? errorCode(outcome.failure) : null;
    await scoped(() => db.update(providerOperations).set({
      state: outcome.state, remoteId: "value" in outcome ? outcome.remoteId : undefined, lastErrorCode: code, leaseUntil: null, updatedAt: clock(),
    }).where(and(opKey(key), eq(providerOperations.attemptFence, fence), eq(providerOperations.state, "sent"))));
    record(operation, correlationId, started, code);
    return "failure" in outcome ? fail(outcome.failure) : { ok: true, value: outcome.value };
  }

  /** The checkout this route's session or payment belongs to, and what it charges. Null when it is not this route's. */
  async function checkoutOf(by: { sessionId: string } | { paymentId: string }) {
    const rows = await scoped(() => db.select({ id: checkouts.id, capture: checkouts.captureMethod, currency: checkouts.currency, total: checkouts.totalMinor, gift: checkouts.giftCardMinor })
      .from(checkouts).where(and(eq(checkouts.orgId, bound.orgId), eq(checkouts.paymentProvider, "adyen"),
        eq(checkouts.providerAccountId, bound.accountId), eq(checkouts.merchantAccountId, bound.merchantAccountId),
        "sessionId" in by ? eq(checkouts.providerSessionId, by.sessionId) : eq(checkouts.providerPaymentId, by.paymentId))).limit(2));
    // Exactly one checkout, as resumeAdyen requires: two would mean the session or payment is not this checkout's alone.
    if (rows.length !== 1) return null;
    const [row] = rows;
    if (row.total === null) return null;
    return { checkoutId: row.id, capture: row.capture, amount: money(subtractMinor(row.total, row.gift), row.currency) };
  }

  const pspPath = (psp: string) => `/payments/${encodeURIComponent(psp)}`;
  const validRef = (value: string) => typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);

  const gateway: PaymentGatewayPort = {
    route: bound,
    capabilities: Object.freeze({ ...ADYEN_CAPABILITIES, supportsFinalPartialCapture: opts.singlePartialCapture === true }),
    // No published minimum per method and currency: an unknown minimum needs explicit approval (ADR §2).
    minimum: () => null,

    async createSession(p, o) {
      if (typeof p.returnUrl !== "string" || (bound.live && !p.returnUrl.startsWith("https://"))) return fail(invalid);
      if (p.amount.minor <= 0n || !p.returnUrl) return fail(invalid);
      const amount = outboundAmount(p.amount);
      if (!amount) return fail(unsupportedCurrency);
      // A stored method belongs to a shopper: the consent's customer, as an opaque reference (Adyen refuses storePaymentMethodMode without one).
      let shopperReference: string | null = null;
      if (p.consentId) {
        const [consent] = await scoped(() => db.select({ customerId: paymentConsents.customerId }).from(paymentConsents)
          .where(and(eq(paymentConsents.orgId, bound.orgId), eq(paymentConsents.id, p.consentId!))).limit(1));
        if (!consent) return fail(invalid);
        shopperReference = adyenShopperReference(bound.orgId, consent.customerId);
      }
      const reference = adyenReference(p.key);
      // Auto capture is explicit (captureDelayHours 0), so a successful AUTHORISATION of a session this operation confirmed is authoritative
      // capture evidence (src/payments/adyen-settlement.ts). A manual-capture session is its own operation and settles only on CAPTURE.
      const body: Record<string, unknown> = {
        merchantAccount: credentials.merchantAccount, amount, reference, returnUrl: p.returnUrl,
        metadata: { checkoutId: p.checkoutId },
        ...(p.capture === "auto" && p.blockedPaymentMethods?.length && { blockedPaymentMethods: p.blockedPaymentMethods }),
        ...(p.capture === "manual" ? { allowedPaymentMethods: ["scheme"], additionalData: { manualCapture: "true" } } : { captureDelayHours: 0 }),
        ...(shopperReference ? { storePaymentMethodMode: "enabled", shopperReference, recurringProcessingModel: "Subscription", shopperInteraction: "Ecommerce" } : {}),
      };
      return write<Session>(p.capture === "manual" ? "create_session_manual" : "create_session", p.key, "/sessions", body, o, async (r) => {
        const s = object(r.json);
        const id = text(s.id), sessionData = text(s.sessionData);
        if (!id || !sessionData || (s.reference !== undefined && s.reference !== reference) ||
          (s.merchantAccount !== undefined && s.merchantAccount !== credentials.merchantAccount) ||
          (s.amount !== undefined && !sameAmount(wireAmount(s.amount), p.amount))) throw new InvalidAdyenResponse();
        return { value: { id, clientRef: sessionData }, state: "confirmed", remoteId: id };
      });
    },

    // `ref` must be adyenSessionStatusRef(id, sessionResult): Adyen Checkout v71 requires sessionResult on GET /sessions/{id}.
    retrieveSessionStatus(ref, o) {
      const parts = typeof ref === "string" ? SESSION_REF.exec(ref) : null;
      const id = parts?.[1] ?? "";
      const sessionResult = parts?.[2];
      if (!parts || !validRef(id) || !sessionResult || !SESSION_RESULT.test(sessionResult)) return Promise.resolve(fail(invalid));
      const query = `?sessionResult=${encodeURIComponent(sessionResult)}`;
      return read<Payment>("retrieve_session", `/sessions/${encodeURIComponent(id)}${query}`, o, async (r) => {
        const s = object(r.json);
        const state = typeof s.status === "string" ? SESSION_STATES[s.status] : undefined;
        if (s.id !== id || !state) throw new InvalidAdyenResponse();
        const owned = await checkoutOf({ sessionId: id });
        const amount = s.amount !== undefined ? wireAmount(s.amount) : owned?.amount;
        if (!amount || (owned && !sameAmount(amount, owned.amount))) throw new InvalidAdyenResponse();
        return { state: state === "paid" && owned && owned.capture !== "automatic" ? "processing" : state,
          amount, sessionId: id, paymentId: null, chargeId: null, checkoutId: owned?.checkoutId ?? "" };
      });
    },

    // Adyen sessions end on their own (expiresAt); there is no remote expiry call, and GET /sessions/{id} requires sessionResult.
    async expireSession(p, o) {
      const parts = typeof p.sessionId === "string" ? SESSION_REF.exec(p.sessionId) : null;
      if (!parts?.[2]) return fail({ kind: "provider", code: "unsupported", unknown: false });
      const current = await gateway.retrieveSessionStatus(p.sessionId, { ...o, retries: 0 });
      if (!current.ok || current.value.state !== "open") return current;
      return fail({ kind: "provider", code: "unsupported", unknown: false });
    },

    async confirm(p, o) {
      if (!validRef(p.sessionId) || typeof p.token !== "string" || !p.token || p.token.length > 20_000) return fail(invalid);
      let details: Record<string, unknown>;
      if (p.token.startsWith("{")) {
        try { details = object(JSON.parse(p.token)); } catch { return fail(invalid); }
      } else details = { redirectResult: p.token };
      const owned = await checkoutOf({ sessionId: p.sessionId });
      return write<Payment>("confirm", p.key, "/payments/details", { details }, o, async (r) => {
        const d = object(r.json);
        const resultCode = text(d.resultCode);
        const state = resultCode ? resultState(resultCode) : null;
        if (!state) throw new InvalidAdyenResponse();
        const amount = d.amount !== undefined ? wireAmount(d.amount) : owned?.amount;
        if (!amount || (owned && !sameAmount(amount, owned.amount))) throw new InvalidAdyenResponse();
        const psp = text(d.pspReference);
        const action = d.action && typeof d.action === "object" ? text((d.action as { type?: unknown }).type) : null;
        if (state === "authorized" && !psp) throw new InvalidAdyenResponse();
        const payment: Payment = { state: state === "authorized" && owned && owned.capture !== "automatic" ? "processing" : state,
          amount, sessionId: p.sessionId, paymentId: psp, chargeId: null, checkoutId: owned?.checkoutId ?? "",
          ...(state === "action" && action ? { actionRef: action } : {}) };
        return { value: payment, state: state === "declined" || state === "voided" ? "refused" : "confirmed", remoteId: psp };
      });
    },

    async capture(p, o) {
      if (!validRef(p.paymentId) || p.amount.minor <= 0n) return fail(invalid);
      const owned = await checkoutOf({ paymentId: p.paymentId });
      // One final capture per authorisation, never above it (ADR §8).
      const amount = outboundAmount(p.amount);
      if (!amount) return fail(unsupportedCurrency);
      if (!owned || owned.amount.currency !== amount.currency || p.amount.minor > owned.amount.minor) return fail(invalid);
      if (p.amount.minor < owned.amount.minor && !gateway.capabilities.supportsFinalPartialCapture) return fail(invalid);
      return write<Payment>("capture", p.key, `${pspPath(p.paymentId)}/captures`, { merchantAccount: credentials.merchantAccount, amount, reference: adyenReference(p.key) }, o, async (r) => {
        const c = object(r.json);
        const psp = text(c.pspReference);
        if (c.merchantAccount !== credentials.merchantAccount || c.reference !== adyenReference(p.key) ||
            c.status !== "received" || !psp || c.paymentPspReference !== p.paymentId || !sameAmount(wireAmount(c.amount), p.amount)) throw new InvalidAdyenResponse();
        return { value: { state: "processing", amount: p.amount, sessionId: null, paymentId: p.paymentId, chargeId: psp, checkoutId: owned.checkoutId },
          state: "confirmed", remoteId: psp };
      });
    },

    async void(p, o) {
      if (!validRef(p.paymentId)) return fail(invalid);
      const owned = await checkoutOf({ paymentId: p.paymentId });
      if (!owned) return fail(invalid);
      return write<Payment>("void", p.key, `${pspPath(p.paymentId)}/cancels`, { merchantAccount: credentials.merchantAccount, reference: adyenReference(p.key) }, o, async (r) => {
        const c = object(r.json);
        const psp = text(c.pspReference);
        if (c.merchantAccount !== credentials.merchantAccount || c.reference !== adyenReference(p.key) ||
            c.status !== "received" || !psp || c.paymentPspReference !== p.paymentId) throw new InvalidAdyenResponse();
        // CANCELLATION confirms the void; until then the authorisation still holds.
        return { value: { state: "processing", amount: owned.amount, sessionId: null, paymentId: p.paymentId, chargeId: null, checkoutId: owned.checkoutId },
          state: "confirmed", remoteId: psp };
      });
    },

    async refund(p, o) {
      if (!validRef(p.paymentId) || p.amount.minor <= 0n) return fail(invalid);
      const owned = await checkoutOf({ paymentId: p.paymentId });
      const amount = outboundAmount(p.amount);
      if (!amount) return fail(unsupportedCurrency);
      if (!owned || owned.amount.currency !== amount.currency || p.amount.minor > owned.amount.minor) return fail(invalid);
      return write<Refund>("refund", p.key, `${pspPath(p.paymentId)}/refunds`, { merchantAccount: credentials.merchantAccount, amount, reference: adyenReference(p.key) }, o, async (r) => {
        const c = object(r.json);
        const psp = text(c.pspReference);
        if (c.merchantAccount !== credentials.merchantAccount || c.reference !== adyenReference(p.key) ||
            c.status !== "received" || !psp || c.paymentPspReference !== p.paymentId || !sameAmount(wireAmount(c.amount), p.amount)) throw new InvalidAdyenResponse();
        // Adyen confirms a refund only through its REFUND webhook.
        return { value: { id: psp, paymentId: p.paymentId, amount: p.amount, status: "pending" }, state: "confirmed", remoteId: psp };
      });
    },

    /**
     * The stored method a verified AUTHORISATION receipt of this session carries: shopperReference, storedPaymentMethodId (or the legacy
     * recurringDetailReference) and networkTxReference. Opaque references only; no card number is ever read or kept.
     */
    async vault(p, o): Result<Vault> {
      if (!validRef(p.sessionId) || !p.consentId || !validOptions(o, false)) return fail(invalid);
      const rows = await scoped(() => db.select({ payload: providerEvents.payload }).from(providerEvents).where(and(
        eq(providerEvents.orgId, bound.orgId), eq(providerEvents.provider, "adyen"), eq(providerEvents.type, "AUTHORISATION"),
        eq(providerEvents.providerAccountId, bound.accountId), eq(providerEvents.merchantAccountId, bound.merchantAccountId),
        sql`${providerEvents.payload}->>'sessionId' = ${p.sessionId}`, sql`(${providerEvents.payload}->>'success')::boolean`)));
      const found = rows.map((r) => r.payload as { live?: boolean; shopperReference?: string | null; storedPaymentMethodId?: string | null; networkTxReference?: string | null })
        .filter((e) => e.live === bound.live && e.shopperReference && e.storedPaymentMethodId);
      const methods = new Set(found.map((e) => `${e.shopperReference}\u0000${e.storedPaymentMethodId}`));
      if (methods.size > 1) return fail({ kind: "provider", code: "conflict", unknown: false });
      const e = found[0];
      // Not verified yet: the AUTHORISATION webhook has not arrived. Nothing was sent, so the caller may ask again.
      if (!e) return fail({ kind: "retryable", code: "unavailable", outcome: "unsent" });
      return { ok: true, value: { customerId: e.shopperReference!, methodId: e.storedPaymentMethodId!, mandateRef: null,
        networkTxId: e.networkTxReference ?? null, schemeRef: null, consentId: p.consentId } };
    },

    /**
     * A merchant-initiated renewal on a stored method: ContAuth, Subscription, our key as reference and Idempotency-Key. captureDelayHours 0 asks
     * Adyen to capture at once, so an Authorised answer to this request is authoritative capture evidence and the cycle is paid.
     */
    async chargeMit(p, o) {
      if (!p.vault.customerId || !p.vault.methodId || p.amount.minor <= 0n) return fail(invalid);
      const amount = outboundAmount(p.amount);
      if (!amount) return fail(unsupportedCurrency);
      const reference = adyenReference(p.key);
      const body = {
        merchantAccount: credentials.merchantAccount, amount, reference, returnUrl: mitReturnUrl, shopperReference: p.vault.customerId,
        paymentMethod: { type: "scheme", storedPaymentMethodId: p.vault.methodId },
        shopperInteraction: "ContAuth", recurringProcessingModel: "Subscription", captureDelayHours: 0,
      };
      return write<Payment>("charge_mit", p.key, "/payments", body, o, async (r) => {
        const d = object(r.json);
        const resultCode = text(d.resultCode);
        const psp = text(d.pspReference);
        if (!resultCode || (d.merchantReference !== undefined && d.merchantReference !== reference)) throw new InvalidAdyenResponse();
        const additional = d.additionalData && typeof d.additionalData === "object" ? d.additionalData as Record<string, unknown> : {};
        const networkTx = text(additional.networkTxReference);
        const remoteId = psp ? JSON.stringify({ pspReference: psp, networkTxReference: networkTx }) : null;
        if (resultCode === "Refused") return { failure: mitDecline(text(additional.refusalReasonCode) ?? text(d.refusalReasonCode)), state: "refused" };
        if (resultCode === "PartiallyAuthorised") throw new InvalidAdyenResponse();
        const state = resultState(resultCode);
        if (!state) throw new InvalidAdyenResponse();
        if (state === "declined") return { failure: { kind: "decline", code: "other", final: false }, state: "refused" };
        const answered = d.amount !== undefined ? wireAmount(d.amount) : p.amount;
        if (!sameAmount(answered, p.amount) || (state !== "action" && !psp)) throw new InvalidAdyenResponse();
        const paid = state === "authorized" ? "paid" : state;
        return { value: { state: paid, amount: p.amount, sessionId: null, paymentId: psp, chargeId: null, checkoutId: p.checkoutId,
          ...(paid === "action" ? { actionRef: text((d.action as { type?: unknown } | undefined)?.type) ?? resultCode } : {}) }, state: "confirmed", remoteId };
      });
    },

    async retrievePayment(paymentId, o): Result<Payment> {
      if (!validRef(paymentId) || !validOptions(o, false)) return fail(invalid);
      const owned = await checkoutOf({ paymentId });
      if (!owned) return fail(invalid);
      const rows = await scoped(() => db.select().from(providerEvents).where(and(
        eq(providerEvents.orgId, bound.orgId), eq(providerEvents.provider, "adyen"),
        eq(providerEvents.providerAccountId, bound.accountId), eq(providerEvents.merchantAccountId, bound.merchantAccountId),
        eq(providerEvents.providerPaymentId, paymentId))));
      let result: Payment | undefined;
      for (const row of rows) {
        const item = row.payload as AdyenStoredEvent;
        if (!item.success || !["AUTHORISATION", "CAPTURE", "CANCELLATION"].includes(item.eventCode)) continue;
        const e = normalizeAdyenEvent(bound, row.eventId, item, { receivedAt: row.receivedAt });
        if (e.kind !== "payment" || e.payment.paymentId !== paymentId || e.payment.amount.currency !== owned.amount.currency ||
          e.payment.amount.minor > owned.amount.minor || e.payment.amount.minor <= 0n) return fail(invalid);
        if (result && e.payment.state === "authorized") continue;
        if (result && result.state !== "authorized") return fail(invalid);
        result = { ...e.payment, checkoutId: owned.checkoutId };
        if (e.payment.state === "authorized") {
          const deadline = adyenAuthorizationDeadline(item.eventDate, clock());
          if (!deadline && owned.capture !== "automatic") return fail(invalid);
          if (deadline) result.authorizationExpiresAt = deadline;
        }
      }
      return result ? { ok: true, value: result } : fail(invalid);
    },
    findOperation: unsupported,
    async submitEvidence(p, o) {
      if (!validOptions(o, true) || !validRef(p.disputeId) || !p.key?.trim() || p.fileRefs?.length) return fail(invalid);
      if (bound.live && !isLivePaymentsAllowed("adyen", env)) return fail({ kind: "provider", code: "configuration", unknown: false });
      const origin = opts.testEndpoint ? new URL(endpoint).origin : `https://ca-${bound.live ? "live" : "test"}.adyen.com`;
      const base = `${origin}/ca/services/DisputeService/v30`;
      const identity = { disputePspReference: p.disputeId, merchantAccountCode: credentials.merchantAccount };
      const deadline = performance.now() + o.timeoutMs;
      const success = { ok: true as const, value: undefined };
      const post = async (action: "retrieveApplicableDefenseReasons" | "supplyDefenseDocument" | "defendDispute", payload: object = {}, key?: string) => {
        if (key && (p.reconcileOnly || (p.dueBy && p.dueBy <= clock()))) throw new DisputeFailure(invalid);
        const remaining = Math.floor(deadline - performance.now());
        if (remaining < 1) throw new DOMException("Deadline", "TimeoutError");
        const r = await http("POST", "/" + action, { ...identity, ...payload }, key ? digest([identity, key]) : null, remaining, base);
        if (r.status === 422 && (r.json as { errorCode?: string } | null)?.errorCode === "704") {
          throw new DisputeFailure({ kind: "provider", code: "conflict", unknown: true });
        }
        if (r.status !== 200) throw new DisputeFailure(httpFailure(r.status));
        const json = object(r.json);
        const result = object(json.disputeServiceResult);
        if (result.success === false) {
          if (result.errorMessage === "Dispute already defended.") throw new AlreadyDefended();
          throw new DisputeFailure(invalid);
        }
        if (result.success !== true) throw new InvalidAdyenResponse();
        return json;
      };
      try {
        await scoped(() => assertBinding(db));
        const response = await post("retrieveApplicableDefenseReasons");
        if (p.reconcileOnly || (p.dueBy && p.dueBy <= clock())) return fail(invalid);
        let files;
        try { files = defenseFiles(p); } catch { return fail(invalid); }
        const plan = defensePlan(response.defenseReasons, files, p.reconcile === true);
        if (!plan) return fail(invalid);
        for (const [index, { sha, file, code }] of plan.documents.entries()) {
          const key = `${p.key.replace(/^evidence:/, "evidence_file:")}:${index}`;
          const upload = async () => {
            await post("supplyDefenseDocument", { defenseDocuments: [{
              defenseDocumentTypeCode: code, contentType: file.mimeType, content: Buffer.from(file.bytes).toString("base64"),
            }] }, key);
            // This endpoint returns no document ID. The document type identifies the upload on this dispute.
            return code;
          };
          const saved = p.persistFile ? await p.persistFile(key, sha, upload) : await upload();
          if (saved !== code) return fail(invalid);
        }
        await post("defendDispute", { defenseReasonCode: plan.defenseReasonCode }, p.key);
        return success;
      } catch (error) {
        if (error instanceof AlreadyDefended) return p.reconcile === true ? success : fail({ kind: "provider", code: "conflict", unknown: false });
        if (error instanceof AdyenConfigError) return fail({ kind: "provider", code: "configuration", unknown: false });
        return fail(error instanceof DisputeFailure ? error.failure : transportFailure(error));
      }
    },
  };
  return Object.freeze(gateway);
}
