// FakeZonos: an offline, stateful GraphQL transport double for the Zonos adapter (ADR §5.1 wire contracts). It enforces the credential
// header, the JSON body shape, customs-data formats, quote expiry, one order per account order number and per landed-cost quote, idempotent
// cancel, drawback caps per order, and can inject timeouts (before or after the write), lost responses, HTTP and GraphQL failures, and
// malformed decimals. Rates are deterministic by destination country and HS code prefix. No socket is opened.
import { fromMinor, multiplyMinor, shareMinorRounded, sumMinor, toMinor } from "../money/money.ts";
import { currency } from "../money/currencies.ts";
import type { Transport } from "./zonos-adapter.ts";
import { ZONOS_ENDPOINT } from "./zonos-adapter.ts";

type Json = Record<string, unknown>;
type Rates = { importTaxBps: bigint; dutyBps: Record<string, bigint>; defaultDutyBps: bigint; customsFeeMinor: bigint };

/** Destination country → import VAT/GST rate, duty rate by HS heading (first four digits), and a flat customs/brokerage fee in minor units. */
export const FAKE_ZONOS_RATES: Readonly<Record<string, Rates>> = {
  GB: { importTaxBps: 2000n, dutyBps: { "6109": 1200n, "8517": 0n }, defaultDutyBps: 400n, customsFeeMinor: 250n },
  DE: { importTaxBps: 1900n, dutyBps: { "6109": 1200n, "8517": 0n }, defaultDutyBps: 450n, customsFeeMinor: 250n },
  CA: { importTaxBps: 500n, dutyBps: { "6109": 1800n }, defaultDutyBps: 650n, customsFeeMinor: 300n },
  AU: { importTaxBps: 1000n, dutyBps: {}, defaultDutyBps: 500n, customsFeeMinor: 0n },
  JP: { importTaxBps: 1000n, dutyBps: { "6109": 1090n }, defaultDutyBps: 300n, customsFeeMinor: 200n },
};

export type FakeZonosFault =
  | number
  | "timeout" // hang before doing anything
  | "lose_response" // perform the operation, then hang: the caller sees a timeout with the write applied
  | "malformed_decimal" // an amount with more decimals than the currency has
  | "graphql_internal";

type Quote = { id: string; currency: string; expiresAt: number; dutyMinor: bigint; importTaxMinor: bigint; customsFeeMinor: bigint; guaranteed: boolean; orderNumber: string | null };
type Order = { id: string; accountOrderNumber: string; landedCostId: string; status: "OPEN" | "CANCELED"; guaranteed: boolean };
type Drawback = { id: string; orderId: string; referenceId: string; dutyMinor: bigint; importTaxMinor: bigint; status: "REQUESTED" | "CONFIRMED" };

const NUM = "\u0000num:";
const num = (minor: bigint, code: string) => NUM + fromMinor(minor, code);
const gqlError = (code: string, message = code) => ({ errors: [{ message, extensions: { code } }], data: null });
const HS_CODE = /^\d{4}(?:\.?\d{2}){0,4}$/;
const COUNTRY = /^[A-Z]{2}$/;

function hang(signal: AbortSignal | null | undefined): Promise<never> {
  return new Promise((_, reject) => {
    if (!signal) return;
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

export class FakeZonos {
  readonly credentialToken: string;
  /** Clock in epoch milliseconds; tests move it to expire quotes. */
  now = Date.UTC(2026, 11, 1, 12);
  quoteTtlMs = 30 * 60 * 1000;
  guarantee = true;
  failNext?: FakeZonosFault;
  readonly quotes = new Map<string, Quote>();
  readonly orders = new Map<string, Order>();
  readonly drawbacks = new Map<string, Drawback>();
  /** Every request as received (operation and variables). The adapter must never put the credential in a body. */
  readonly requests: { operationName: string; variables: Json; headers: Record<string, string> }[] = [];
  calls = 0;
  private seq = 0;

  constructor(credentialToken = "fake-zonos-credential") {
    this.credentialToken = credentialToken;
  }

  readonly transport: Transport = async (url, init) => {
    this.calls++;
    const fault = this.failNext;
    this.failNext = undefined;
    if (url !== ZONOS_ENDPOINT || init.method !== "POST" || init.redirect !== "error") return new Response(null, { status: 400 });
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    if (headers.credentialtoken !== this.credentialToken) return new Response(null, { status: 401 });
    if (headers["content-type"] !== "application/json") return new Response(null, { status: 415 });
    if (fault === "timeout") return hang(init.signal);
    if (typeof fault === "number") return new Response(null, { status: fault });
    let body: Json;
    try { body = JSON.parse(String(init.body)); } catch { return this.reply(gqlError("BAD_REQUEST")); }
    const operationName = String(body.operationName ?? "");
    const variables = (body.variables ?? {}) as Json;
    this.requests.push({ operationName, variables, headers });
    if (typeof body.query !== "string") return this.reply(gqlError("BAD_REQUEST"));
    if (fault === "graphql_internal") return this.reply(gqlError("INTERNAL_SERVER_ERROR"));
    const result = this.dispatch(operationName, body.query, variables, fault === "malformed_decimal");
    if (fault === "lose_response") return hang(init.signal);
    return this.reply(result);
  };

  /** Marks a requested drawback as confirmed by customs (the `refund_after_drawback` trigger). */
  confirmDrawback(id: string) {
    const drawback = this.drawbacks.get(id);
    if (!drawback) throw new Error("no such drawback");
    drawback.status = "CONFIRMED";
  }

  private reply(result: object): Response {
    // Amounts go out as bare JSON numbers, as Zonos' Decimal scalar does, so the adapter must read the exact token.
    const json = JSON.stringify(result).replace(/"\\u0000num:(-?[0-9.]+)"/g, "$1");
    return new Response(json, { status: 200, headers: { "Content-Type": "application/json" } });
  }

  private id(prefix: string) {
    return `${prefix}_${(++this.seq).toString().padStart(6, "0")}`;
  }

  private dispatch(name: string, query: string, v: Json, malformed: boolean): object {
    const input = (v.input ?? {}) as Json;
    if (name === "LandedCostCalculate" && query.includes("landedCostCalculate(")) return this.calculate(input, malformed);
    if (name === "OrderCreate" && query.includes("orderCreate(")) return this.createOrder(input, malformed);
    if (name === "OrderFind" && query.includes("orders(")) {
      const order = [...this.orders.values()].filter(o => o.accountOrderNumber === v.accountOrderNumber);
      return { data: { orders: order.map(o => this.orderNode(o)) } };
    }
    if (name === "OrderCancel" && query.includes("orderCancel(")) return this.cancelOrder(input);
    if (name === "OrderDrawbackRequest" && query.includes("orderDrawbackRequest(")) return this.requestDrawback(input);
    if (name === "Status" && query.includes("organization")) return { data: { organization: { id: "organization_fake" } } };
    return gqlError("BAD_REQUEST", "unknown operation");
  }

  private calculate(input: Json, malformed: boolean): object {
    let code: string;
    try { code = currency(String(input.currencyCode)).code; } catch { return gqlError("BAD_USER_INPUT", "currency"); }
    const shipFrom = (input.shipFrom ?? {}) as Json, shipTo = (input.shipTo ?? {}) as Json;
    const dest = String(shipTo.countryCode ?? "");
    if (!COUNTRY.test(String(shipFrom.countryCode ?? "")) || !COUNTRY.test(dest) || shipFrom.countryCode === dest) return gqlError("BAD_USER_INPUT", "parties");
    const rates = FAKE_ZONOS_RATES[dest];
    if (!rates) return gqlError("BAD_USER_INPUT", "destination not served");
    if (input.calculationMethod !== "DDP" && input.calculationMethod !== "DAP") return gqlError("BAD_USER_INPUT", "calculationMethod");
    const items = Array.isArray(input.items) ? (input.items as Json[]) : [];
    if (!items.length) return gqlError("BAD_USER_INPUT", "items");
    const duties: object[] = [], taxes: object[] = [];
    const dutyParts: bigint[] = [], taxParts: bigint[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      const id = String(item.id ?? "");
      if (!id || seen.has(id)) return gqlError("BAD_USER_INPUT", "item id");
      seen.add(id);
      if (!Number.isSafeInteger(item.quantity) || (item.quantity as number) <= 0) return gqlError("BAD_USER_INPUT", "quantity");
      const hs = item.hsCode === null ? "9999" : String(item.hsCode);
      if (!HS_CODE.test(hs)) return gqlError("BAD_USER_INPUT", "hsCode");
      if (item.countryOfOrigin !== null && !COUNTRY.test(String(item.countryOfOrigin))) return gqlError("BAD_USER_INPUT", "countryOfOrigin");
      const measurements = Array.isArray(item.measurements) ? (item.measurements as Json[]) : [];
      if (measurements.some(m => m.type !== "WEIGHT" || m.unitOfMeasure !== "GRAM" || !Number.isSafeInteger(m.value) || (m.value as number) <= 0)) {
        return gqlError("BAD_USER_INPUT", "measurements");
      }
      let unit: bigint;
      try { unit = toMinor(String(item.amount), code); } catch { return gqlError("BAD_USER_INPUT", "amount"); }
      if (unit < 0n) return gqlError("BAD_USER_INPUT", "amount");
      const value = multiplyMinor(unit, BigInt(item.quantity as number));
      const duty = shareMinorRounded(value, rates.dutyBps[hs.replace(/\./g, "").slice(0, 4)] ?? rates.defaultDutyBps, 10000n);
      const tax = shareMinorRounded(sumMinor([value, duty]), rates.importTaxBps, 10000n);
      dutyParts.push(duty);
      taxParts.push(tax);
      duties.push({ amount: num(duty, code), item: { id } });
      taxes.push({ amount: num(tax, code), item: { id } });
    }
    const dutyMinor = sumMinor(dutyParts), importTaxMinor = sumMinor(taxParts), customsFeeMinor = rates.customsFeeMinor;
    const id = this.id("landed_cost");
    const expiresAt = this.now + this.quoteTtlMs;
    this.quotes.set(id, { id, currency: code, expiresAt, dutyMinor, importTaxMinor, customsFeeMinor, guaranteed: this.guarantee, orderNumber: null });
    if (malformed && duties.length) {
      const exponent = currency(code).exponent;
      (duties[0] as Json).amount = NUM + (exponent === 0 ? "1.5" : "1.005");
    }
    return { data: { landedCostCalculate: {
      id, expiresAt: new Date(expiresAt).toISOString(), currencyCode: code, landedCostGuarantee: this.guarantee,
      amountSubtotals: { duties: num(dutyMinor, code), taxes: num(importTaxMinor, code), fees: num(customsFeeMinor, code) },
      duties, taxes, fees: customsFeeMinor === 0n ? [] : [{ amount: num(customsFeeMinor, code) }],
    } } };
  }

  private orderNode(o: Order) {
    return { id: o.id, status: o.status, accountOrderNumber: o.accountOrderNumber, landedCostId: o.landedCostId, landedCostGuarantee: o.guaranteed };
  }

  private createOrder(input: Json, malformed: boolean): object {
    const landedCostId = String(input.landedCostId ?? ""), accountOrderNumber = String(input.accountOrderNumber ?? "");
    if (!landedCostId || !accountOrderNumber) return gqlError("BAD_USER_INPUT", "order");
    const existing = [...this.orders.values()].find(o => o.accountOrderNumber === accountOrderNumber && o.status !== "CANCELED");
    if (existing) {
      // Duplicate-safe: the same order for the same quote is returned again; a different quote for the same order number is a conflict.
      return existing.landedCostId === landedCostId ? { data: { orderCreate: this.orderNode(existing) } } : gqlError("CONFLICT", "order exists");
    }
    const quote = this.quotes.get(landedCostId);
    if (!quote) return gqlError("NOT_FOUND", "landed cost");
    if (quote.expiresAt <= this.now) return gqlError("LANDED_COST_EXPIRED", "landed cost expired");
    if (quote.orderNumber !== null && quote.orderNumber !== accountOrderNumber) return gqlError("CONFLICT", "landed cost used");
    quote.orderNumber = accountOrderNumber;
    const order: Order = { id: this.id("order"), accountOrderNumber, landedCostId, status: "OPEN", guaranteed: quote.guaranteed };
    this.orders.set(order.id, order);
    const node: Json = this.orderNode(order);
    if (malformed) node.landedCostGuarantee = "yes";
    return { data: { orderCreate: node } };
  }

  private cancelOrder(input: Json): object {
    const order = this.orders.get(String(input.id ?? ""));
    if (!order) return gqlError("NOT_FOUND", "order");
    order.status = "CANCELED";
    return { data: { orderCancel: { id: order.id, status: order.status } } };
  }

  private requestDrawback(input: Json): object {
    const order = this.orders.get(String(input.orderId ?? ""));
    if (!order) return gqlError("NOT_FOUND", "order");
    if (order.status === "CANCELED") return gqlError("BAD_USER_INPUT", "order canceled");
    const quote = this.quotes.get(order.landedCostId)!;
    const referenceId = String(input.referenceId ?? "");
    if (!referenceId || input.currencyCode !== quote.currency) return gqlError("BAD_USER_INPUT", "drawback");
    const prior = [...this.drawbacks.values()].find(d => d.orderId === order.id && d.referenceId === referenceId);
    if (prior) return { data: { orderDrawbackRequest: { id: prior.id, status: prior.status } } };
    let dutyMinor: bigint, importTaxMinor: bigint;
    try { dutyMinor = toMinor(String(input.duties), quote.currency); importTaxMinor = toMinor(String(input.taxes), quote.currency); }
    catch { return gqlError("BAD_USER_INPUT", "amount"); }
    const earlier = [...this.drawbacks.values()].filter(d => d.orderId === order.id);
    if (dutyMinor < 0n || importTaxMinor < 0n ||
        sumMinor([dutyMinor, ...earlier.map(d => d.dutyMinor)]) > quote.dutyMinor ||
        sumMinor([importTaxMinor, ...earlier.map(d => d.importTaxMinor)]) > quote.importTaxMinor) return gqlError("BAD_USER_INPUT", "drawback exceeds collected");
    const drawback: Drawback = { id: this.id("drawback"), orderId: order.id, referenceId, dutyMinor, importTaxMinor, status: "REQUESTED" };
    this.drawbacks.set(drawback.id, drawback);
    return { data: { orderDrawbackRequest: { id: drawback.id, status: drawback.status } } };
  }
}
