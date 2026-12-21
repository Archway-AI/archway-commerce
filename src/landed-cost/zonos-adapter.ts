// Zonos DDP landed cost through LandedCostPort (payments Wave 2 ADR §2.5). Native fetch against one GraphQL endpoint, a `credentialToken`
// header, an AbortSignal deadline on every call, and a response validated field by field. Amounts are parsed from the exact JSON token with
// toMinor, so a decimal the currency cannot hold refuses the whole response and nothing partial is returned. Writes are never retried: a
// commit whose response is lost returns `retryable/timeout/unknown`, and reconciliation looks the order up by our order reference.
//
// Vendor facts (ADR §6 V-Z1): the endpoint, the `credentialToken` header and `landedCostCalculate` are docs-confirmed. The order-create,
// cancel, lookup and drawback operation names and inputs below are placeholders that FakeZonos encodes; they must be pinned from a recorded
// Zonos sandbox trace before this adapter is wired to a shop. No webhook is accepted until V-Z2 is pinned.
import { createHash } from "node:crypto";
import { InvalidResponseBody, readBoundedUtf8 } from "../http/bounded-utf8.ts";
import type { CallOptions } from "../checkout/stripe.ts";
import { currency } from "../money/currencies.ts";
import { fromMinor, sumMinor, toMinor } from "../money/money.ts";
import { isLivePaymentsAllowed, type Failure } from "../payments/port.ts";
import {
  landedCostFingerprint, landedCostLineSnapshot, type BoundLandedCostQuote, type LandedCostCommitRequest, type LandedCostDrawbackReceipt,
  type LandedCostLineDuty, type LandedCostPort, type LandedCostQuoteInput, type LandedCostReceipt, type LandedCostResult,
} from "./port.ts";

export const ZONOS_ENDPOINT = "https://api.zonos.com/graphql";
export type ZonosEnvironment = "sandbox" | "production";
/** The fetch shape the adapter calls. Tests pass FakeZonos.transport; production uses the global fetch. */
export type Transport = (url: string, init: RequestInit) => Promise<Response>;
export type ZonosOptions = {
  credentialToken: string;
  environment: ZonosEnvironment;
  /** Let Zonos classify a line with no HS code or origin (`landedCost.allowProviderClassification`). Off by default: such a cart is refused. */
  allowProviderClassification?: boolean;
  transport?: Transport;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
};

type Json = Record<string, unknown>;
type Outcome<T> = Awaited<LandedCostResult<T>>;

const fail = (error: Failure) => ({ ok: false as const, error });
const invalid = fail({ kind: "provider", code: "invalid", unknown: false });
const configuration = fail({ kind: "provider", code: "configuration", unknown: false });
const malformed = fail({ kind: "provider", code: "malformed", unknown: true });

export const ZONOS_OPERATIONS = {
  // Docs-confirmed name (V-Z1). Selection set pinned by FakeZonos until the sandbox trace.
  quote: { name: "LandedCostCalculate", write: false, query: "mutation LandedCostCalculate($input: LandedCostCalculateInput!) { landedCostCalculate(input: $input) { id expiresAt currencyCode landedCostGuarantee amountSubtotals { duties taxes fees } duties { amount item { id } } taxes { amount item { id } } fees { amount } } }" },
  commit: { name: "OrderCreate", write: true, query: "mutation OrderCreate($input: OrderCreateInput!) { orderCreate(input: $input) { id status accountOrderNumber landedCostId landedCostGuarantee } }" },
  find: { name: "OrderFind", write: false, query: "query OrderFind($accountOrderNumber: String!) { orders(filter: { accountOrderNumber: $accountOrderNumber }) { id status accountOrderNumber landedCostId landedCostGuarantee } }" },
  cancel: { name: "OrderCancel", write: true, query: "mutation OrderCancel($input: OrderCancelInput!) { orderCancel(input: $input) { id status } }" },
  drawback: { name: "OrderDrawbackRequest", write: true, query: "mutation OrderDrawbackRequest($input: OrderDrawbackRequestInput!) { orderDrawbackRequest(input: $input) { id status } }" },
  status: { name: "Status", write: false, query: "query Status { organization { id } }" },
} as const;
type Operation = (typeof ZONOS_OPERATIONS)[keyof typeof ZONOS_OPERATIONS];

export function zonosAccountRef(credentialToken: string): string {
  return "zonos-token-sha256:" + createHash("sha256").update("archway:zonos:account-ref:v1:").update(credentialToken).digest("hex").slice(0, 24);
}

function object(value: unknown): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid object");
  return value as Json;
}
function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("Invalid list");
  return value;
}
function text(value: unknown): string {
  if (typeof value !== "string" || !value) throw new Error("Invalid string");
  return value;
}
/** One non-negative amount from its exact JSON token (number source text or string). Exponents, signs and excess decimals are refused. */
function amount(value: unknown, code: string): bigint {
  if (typeof value !== "string") throw new Error("Invalid amount");
  const minor = toMinor(value, code);
  if (minor < 0n || value.trim() !== value) throw new Error("Invalid amount");
  return minor;
}

const definiteRefusals = new Set(["UNAUTHENTICATED", "FORBIDDEN", "BAD_REQUEST", "BAD_USER_INPUT", "NOT_FOUND", "LANDED_COST_EXPIRED"]);

function graphqlFailure(errors: unknown[], write: boolean): Failure {
  const codes = errors.map(e => {
    try { return text(object(object(e).extensions).code); } catch { return ""; }
  });
  if (codes.includes("CONFLICT")) return { kind: "provider", code: "conflict", unknown: write };
  if (codes.includes("INTERNAL_SERVER_ERROR")) return { kind: "retryable", code: "unavailable", outcome: write ? "unknown" : "unsent" };
  if (write && codes.some(c => !definiteRefusals.has(c))) return { kind: "provider", code: "invalid", unknown: true };
  if (codes.some(c => c === "UNAUTHENTICATED" || c === "FORBIDDEN")) return { kind: "provider", code: "configuration", unknown: false };
  return { kind: "provider", code: "invalid", unknown: false };
}

function httpFailure(status: number): Failure {
  if (status === 401 || status === 403) return { kind: "provider", code: "configuration", unknown: false };
  if (status === 409) return { kind: "provider", code: "conflict", unknown: true };
  if (status === 429) return { kind: "retryable", code: "rate", outcome: "unknown" };
  if (status === 408) return { kind: "retryable", code: "timeout", outcome: "unknown" };
  if (status >= 500) return { kind: "retryable", code: "unavailable", outcome: "unknown" };
  return { kind: "provider", code: "invalid", unknown: false };
}

const HS_CODE = /^\d{4}(?:\.?\d{2}){0,4}$/;
const COUNTRY = /^[A-Z]{2}$/;

/** The Zonos port: quotes come back bound to their cart, drawback is supported, and reconciliation can look an order up by our reference. */
export type ZonosLandedCostPort = Omit<LandedCostPort, "quote" | "requestDrawback"> & {
  quote(p: LandedCostQuoteInput, o: CallOptions): LandedCostResult<BoundLandedCostQuote>;
  requestDrawback: NonNullable<LandedCostPort["requestDrawback"]>;
  findOrder(p: { orderId: string }, o: CallOptions): LandedCostResult<(LandedCostReceipt & { landedCostId: string | null; status: string }) | null>;
};

export function zonosLandedCost(options: ZonosOptions): ZonosLandedCostPort {
  const { credentialToken, environment } = options;
  if (!credentialToken.trim() || /[\r\n]/.test(credentialToken)) throw new Error("Invalid Zonos configuration");
  if (environment !== "sandbox" && environment !== "production") throw new Error("Invalid Zonos configuration");
  // A production token reaches Zonos only with the explicit live-payments opt-in (ADR §2 and base ADR live gating).
  const allowed = () => environment === "sandbox" || isLivePaymentsAllowed("zonos", options.env ?? process.env);
  if (!allowed()) throw new Error("Zonos environment unavailable");
  const transport: Transport = options.transport ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now;

  // Never follow redirects with the credential, and never put the token, a party field or a provider payload into an error.
  async function call(operation: Operation, variables: Json, o: CallOptions): Promise<Outcome<Json>> {
    if (!Number.isSafeInteger(o.timeoutMs) || o.timeoutMs <= 0) return invalid;
    const signal = AbortSignal.timeout(Math.min(o.timeoutMs, 30000));
    for (let attempt = 0; ; attempt++) {
      if (!allowed()) return configuration;
      const retry = !operation.write && o.retries === 1 && attempt === 0;
      try {
        const response = await transport(ZONOS_ENDPOINT, {
          method: "POST", redirect: "error", signal,
          headers: { credentialToken, "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ operationName: operation.name, query: operation.query, variables }),
        });
        if (!response.ok) {
          await response.body?.cancel();
          const error = httpFailure(response.status);
          if (retry && error.kind === "retryable") continue;
          return fail(error);
        }
        const raw = await readBoundedUtf8(response);
        let body: Json;
        try {
          // Keep every JSON number as its source text so amounts never pass through a float.
          body = object(JSON.parse(raw, (_key, value, context?: { source?: string }) => (typeof value === "number" ? context?.source : value)));
        } catch { return malformed; }
        if (Array.isArray(body.errors) && body.errors.length) {
          const error = graphqlFailure(body.errors, operation.write);
          if (retry && error.kind === "retryable") continue;
          return fail(error);
        }
        try { return { ok: true, value: object(body.data) }; } catch { return malformed; }
      } catch (error) {
        if (error instanceof InvalidResponseBody) return malformed;
        if (retry && !signal.aborted) continue;
        return fail({ kind: "retryable", code: signal.aborted ? "timeout" : "unavailable", outcome: "unknown" });
      }
    }
  }

  function quoteRequest(p: LandedCostQuoteInput): Json | null {
    const ship = p.shipFromCountry.toUpperCase(), dest = p.destination.country.toUpperCase();
    if (!p.key || !COUNTRY.test(ship) || !COUNTRY.test(dest) || ship === dest || !p.lines.length) return null;
    if (p.shippingMinor < 0n || p.discountMinor < 0n) return null;
    const ids = new Set(p.lines.map(l => l.lineId));
    if (ids.size !== p.lines.length) return null;
    for (const l of p.lines) {
      if (!l.lineId || !Number.isSafeInteger(l.quantity) || l.quantity <= 0 || l.unitValueMinor < 0n) return null;
      if (l.weightGrams !== null && (!Number.isSafeInteger(l.weightGrams) || l.weightGrams <= 0)) return null;
      const classified = l.hsCode !== null && l.countryOfOrigin !== null;
      if (!classified && !options.allowProviderClassification) return null;
      if (l.hsCode !== null && !HS_CODE.test(l.hsCode)) return null;
      if (l.countryOfOrigin !== null && !COUNTRY.test(l.countryOfOrigin)) return null;
    }
    const code = currency(p.currency).code;
    return {
      currencyCode: code,
      calculationMethod: p.incoterm === "DDP" ? "DDP" : "DAP",
      shipFrom: { countryCode: ship },
      shipTo: { countryCode: dest, administrativeArea: p.destination.region, postalCode: p.destination.postalCode },
      shipmentRating: { amount: fromMinor(p.shippingMinor, code) },
      discount: { amount: fromMinor(p.discountMinor, code) },
      items: p.lines.map(l => ({
        id: l.lineId, amount: fromMinor(l.unitValueMinor, code), quantity: l.quantity, description: l.description,
        hsCode: l.hsCode, countryOfOrigin: l.countryOfOrigin,
        measurements: l.weightGrams === null ? [] : [{ type: "WEIGHT", value: l.weightGrams, unitOfMeasure: "GRAM" }],
      })),
    };
  }

  /** Parses the whole landed-cost result or nothing: any bad field throws and the caller returns `malformed`. */
  function parseQuote(data: Json, p: LandedCostQuoteInput, code: string): BoundLandedCostQuote {
    const lc = object(data.landedCostCalculate);
    if (text(lc.currencyCode) !== code) throw new Error("Currency mismatch");
    const expiresAt = text(lc.expiresAt);
    if (!Number.isFinite(Date.parse(expiresAt))) throw new Error("Invalid expiry");
    const lineIds = new Set(p.lines.map(l => l.lineId));
    const lineDuties: Record<string, LandedCostLineDuty> = Object.fromEntries(p.lines.map(l => [l.lineId, { dutyMinor: 0n, importTaxMinor: 0n }]));
    const perLine = (entries: unknown[], field: keyof LandedCostLineDuty) => entries.map(entry => {
      const e = object(entry), id = text(object(e.item).id), value = amount(e.amount, code);
      if (!lineIds.has(id)) throw new Error("Unknown line");
      lineDuties[id] = { ...lineDuties[id], [field]: sumMinor([lineDuties[id][field], value]) };
      return value;
    });
    const dutyMinor = sumMinor(perLine(list(lc.duties), "dutyMinor"));
    const importTaxMinor = sumMinor(perLine(list(lc.taxes), "importTaxMinor"));
    const customsFeeMinor = sumMinor(list(lc.fees).map(f => amount(object(f).amount, code)));
    const subtotals = object(lc.amountSubtotals);
    if (amount(subtotals.duties, code) !== dutyMinor || amount(subtotals.taxes, code) !== importTaxMinor ||
        amount(subtotals.fees, code) !== customsFeeMinor) throw new Error("Subtotal mismatch");
    if (typeof lc.landedCostGuarantee !== "boolean") throw new Error("Invalid guarantee");
    return {
      quoteId: text(lc.id), expiresAt, incoterm: p.incoterm, currency: code,
      dutyMinor, importTaxMinor, customsFeeMinor, lineDuties, guaranteed: lc.landedCostGuarantee,
      fingerprint: landedCostFingerprint(p), lineSnapshot: landedCostLineSnapshot(p.lines),
    };
  }

  function parseOrder(value: unknown) {
    const order = object(value);
    const guaranteed = order.landedCostGuarantee;
    if (typeof guaranteed !== "boolean") throw new Error("Invalid guarantee");
    return { orderRef: text(order.id), guaranteed, status: text(order.status),
      landedCostId: order.landedCostId === null || order.landedCostId === undefined ? null : text(order.landedCostId),
      accountOrderNumber: text(order.accountOrderNumber) };
  }

  async function findOrder(p: { orderId: string }, o: CallOptions) {
    if (!p.orderId) return invalid;
    const result = await call(ZONOS_OPERATIONS.find, { accountOrderNumber: p.orderId }, o);
    if (!result.ok) return result;
    try {
      const orders = list(result.value.orders).map(parseOrder).filter(order => order.accountOrderNumber === p.orderId && order.status !== "CANCELED");
      if (orders.length > 1) return fail({ kind: "provider", code: "conflict", unknown: true });
      const order = orders[0];
      return { ok: true as const, value: order ? { orderRef: order.orderRef, guaranteed: order.guaranteed, landedCostId: order.landedCostId, status: order.status } : null };
    } catch { return malformed; }
  }

  return {
    id: "zonos", accountRef: zonosAccountRef(credentialToken), live: environment === "production",
    async quote(p, o) {
      let request: Json | null, code: string;
      try { code = currency(p.currency).code; request = quoteRequest(p); } catch { return invalid; }
      if (!request) return invalid;
      const result = await call(ZONOS_OPERATIONS.quote, { input: request }, o);
      if (!result.ok) return result;
      try { return { ok: true, value: parseQuote(result.value, p, code) }; } catch { return malformed; }
    },
    async commit(p: LandedCostCommitRequest, o) {
      if (!p.key || !p.orderId || !p.quoteId || !p.snapshotId) return invalid;
      if (!p.quoteExpiresAt) return invalid;
      const expires = Date.parse(p.quoteExpiresAt);
      if (!Number.isFinite(expires) || expires <= now()) return invalid;
      // After an unknown outcome, the order may already exist: reconcile by our order reference before any create.
      if (p.recovering) {
        const found = await findOrder({ orderId: p.orderId }, o);
        if (!found.ok) return found;
        if (found.value) {
          if (found.value.landedCostId !== null && found.value.landedCostId !== p.quoteId) return fail({ kind: "provider", code: "conflict", unknown: false });
          return { ok: true, value: { orderRef: found.value.orderRef, guaranteed: found.value.guaranteed } };
        }
      }
      if (expires <= now()) return invalid;
      const result = await call(ZONOS_OPERATIONS.commit, { input: { landedCostId: p.quoteId, accountOrderNumber: p.orderId, references: [{ key: "snapshot", value: p.snapshotId }] } }, o);
      if (!result.ok) return result;
      try {
        const order = parseOrder(result.value.orderCreate);
        if (order.accountOrderNumber !== p.orderId || (order.landedCostId !== null && order.landedCostId !== p.quoteId)) {
          return fail({ kind: "provider", code: "conflict", unknown: true });
        }
        return { ok: true, value: { orderRef: order.orderRef, guaranteed: order.guaranteed } };
      } catch { return malformed; }
    },
    async cancel(p, o) {
      if (!p.key || !p.orderRef) return invalid;
      const result = await call(ZONOS_OPERATIONS.cancel, { input: { id: p.orderRef } }, o);
      if (!result.ok) return result;
      try {
        const order = object(result.value.orderCancel);
        if (text(order.id) !== p.orderRef || text(order.status) !== "CANCELED") return malformed;
        return { ok: true, value: undefined };
      } catch { return malformed; }
    },
    async requestDrawback(p, o) {
      let code: string;
      try { code = currency(p.currency).code; } catch { return invalid; }
      if (!p.key || !p.orderRef || !p.refundId || p.dutyMinor < 0n || p.importTaxMinor < 0n || sumMinor([p.dutyMinor, p.importTaxMinor]) === 0n) return invalid;
      const result = await call(ZONOS_OPERATIONS.drawback, { input: {
        orderId: p.orderRef, referenceId: p.refundId, currencyCode: code,
        duties: fromMinor(p.dutyMinor, code), taxes: fromMinor(p.importTaxMinor, code),
      } }, o);
      if (!result.ok) return result;
      try {
        const drawback = object(result.value.orderDrawbackRequest);
        const status = text(drawback.status);
        if (status !== "REQUESTED" && status !== "CONFIRMED") return malformed;
        const value: LandedCostDrawbackReceipt = { drawbackRef: text(drawback.id), state: status === "CONFIRMED" ? "confirmed" : "requested" };
        return { ok: true, value };
      } catch { return malformed; }
    },
    findOrder,
    async status(o) {
      const result = await call(ZONOS_OPERATIONS.status, {}, o);
      if (!result.ok) {
        if (result.error.kind === "provider" && result.error.code === "configuration") return { ok: true, value: { state: "blocked", reasonCode: "configuration" } };
        return result;
      }
      try { text(object(result.value.organization).id); } catch { return { ok: true, value: { state: "blocked", reasonCode: "settings_incomplete" } }; }
      return { ok: true, value: { state: "ready", reasonCode: null } };
    },
  };
}
