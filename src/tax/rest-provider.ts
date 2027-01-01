import type { CallOptions } from "../checkout/stripe.ts";
import { currency } from "../money/currencies.ts";
import { negateMinor, subtractMinor, sumMinor } from "../money/money.ts";
import type { Failure, Result } from "../payments/port.ts";
import { noneTaxProvider, type TaxProviderPort } from "./port.ts";
import { isNonTaxableLine } from "./product-tax-code.ts";
import type { TaxQuoteInput, TaxLine } from "./quote.ts";

export type Environment = "sandbox" | "production";
export type RestOptions = { env?: NodeJS.ProcessEnv; baseUrl?: string };
export type Document = {
  key: string;
  kind: "quote" | "sale" | "credit";
  parent?: string;
  date: string;
  refundDate?: string;
  recovering?: boolean;
  currency: string;
  address: NonNullable<TaxQuoteInput["address"]>;
  inclusive: boolean;
  lines: (TaxLine & { creditTax?: bigint })[];
  expectedTax?: bigint;
};
type Request = { path: string; body?: object };
type Json = Record<string, unknown>;
type Protocol = {
  id: "avalara" | "anrok";
  hosts: Record<Environment, string>;
  accountRef: string;
  authorization: string;
  lookup?: (code: string) => Request;
  duplicate?: (value: unknown) => boolean;
  status: { request: Request; ready: (data: Json) => boolean }[];
  request: (doc: Document) => Request;
  parse: (data: Json, doc: Document) => { id: string; total: bigint; lines: [string, bigint][] };
};

export function object(value: unknown): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid object");
  return value as Json;
}

const conflict = { ok: false, error: { kind: "provider", code: "conflict", unknown: false } } as const;
const invalid = { ok: false, error: { kind: "provider", code: "invalid", unknown: false } } as const;
const malformed = { ok: false, error: { kind: "provider", code: "malformed", unknown: true } } as const;

function failure(status: number): Failure {
  if (status === 401 || status === 403) return { kind: "provider", code: "configuration", unknown: false };
  if (status === 409) return { kind: "provider", code: "conflict", unknown: true };
  if (status === 429 || status === 408 || status >= 500) {
    return { kind: "retryable", code: status === 429 ? "rate" : status === 408 ? "timeout" : "unavailable", outcome: "unknown" };
  }
  return invalid.error;
}

export function restProvider(protocol: Protocol, environment: Environment, options: RestOptions): TaxProviderPort {
  const allowed = () => environment === "sandbox" ||
    (environment === "production" && (options.env ?? process.env).ARCHWAY_ALLOW_LIVE_PAYMENTS === "1");
  if (!allowed()) throw new Error("Tax environment unavailable");
  const base = options.baseUrl ?? protocol.hosts[environment];
  if (options.baseUrl !== undefined && (environment !== "sandbox" ||
      !/^http:\/\/127\.0\.0\.1:[0-9]{1,5}(?:\/api\/v2|\/v1)?$/.test(base))) {
    throw new Error("Invalid tax test endpoint");
  }

  // Never follow redirects with seller credentials or expose provider payloads to logs.
  async function call({ path, body }: Request, o: CallOptions, read = false): Result<Json> {
    if (!allowed()) return { ok: false, error: { kind: "provider", code: "configuration", unknown: false } };
    if (!Number.isSafeInteger(o.timeoutMs) || o.timeoutMs <= 0) return invalid;
    const signal = AbortSignal.timeout(Math.min(o.timeoutMs, 30000));
    for (let attempt = 0; ; attempt++) {
      const retry = read && o.retries === 1 && attempt === 0;
      try {
        const response = await fetch(base + path, {
          method: body ? "POST" : "GET", redirect: "error", signal,
          headers: { Authorization: protocol.authorization, "Content-Type": "application/json" },
          body: body && JSON.stringify(body),
        });
        if (!response.ok) {
          const error = failure(response.status);
          if (response.status === 400 && protocol.duplicate) {
            const value: unknown = await response.json().catch(() => null);
            if (protocol.duplicate(value)) return { ok: false, error: failure(409) };
          } else await response.body?.cancel();
          if (retry && error.kind === "retryable") continue;
          return { ok: false, error };
        }
        const text = await response.text();
        try {
          // Use the original JSON decimal token for AvaTax instead of rounding through a JS number.
          const data = JSON.parse(text, (key, value, context?: { source?: string }) =>
            protocol.id === "avalara" && typeof value === "number" && ["totalTax", "tax", "id", "lineAmount"].includes(key)
              ? context?.source : value);
          return { ok: true, value: object(data) };
        }
        catch { return malformed; }
      } catch {
        if (retry && !signal.aborted) continue;
        return { ok: false, error: { kind: "retryable", code: signal.aborted ? "timeout" : "unavailable", outcome: "unknown" } };
      }
    }
  }

  async function transact(doc: Document, o: CallOptions): Result<{ transactionId: string; taxMinor: bigint; lineTaxes: Record<string, bigint>; needsReconciliation?: boolean }> {
    const remaining = new Map(doc.lines.map(line => [line.reference, line]));
    const credit = doc.kind === "credit";
    if (!doc.key || !doc.address.country || !doc.lines.length ||
        remaining.size !== doc.lines.length || doc.lines.some(l => !l.reference || !Number.isSafeInteger(l.quantity) ||
          l.quantity <= 0 || (credit ? l.amountMinor > 0n || l.creditTax! > 0n : l.amountMinor < 0n))) return invalid;
    let request;
    try { currency(doc.currency); request = protocol.request(doc); } catch { return invalid; }
    let response = await call(request, o);
    // A previous create may have committed before we lost the response. Never
    // adjust an existing invoice or accept a duplicate code as proof of success.
    if (protocol.lookup && doc.kind !== "quote" && (doc.recovering || (!response.ok && response.error.code === "conflict"))) {
      response = await call(protocol.lookup(doc.key), o, true);
      // A failed lookup cannot establish that the original write was refused.
      if (!response.ok && response.error.code === "invalid") return malformed;
    }
    if (!response.ok) return response;
    const mismatch = protocol.lookup && doc.kind !== "quote" ? conflict : malformed;
    let needsReconciliation = false;
    try {
      const { id, total, lines } = protocol.parse(response.value, doc);
      if (!id || sumMinor(lines.map(([, tax]) => tax)) !== total) return mismatch;
      for (const [ref, tax] of lines) {
        const line = remaining.get(ref);
        if (!line || (!credit && tax < 0n)) return mismatch;
        if (credit && line.creditTax !== tax) {
          if (protocol.id !== "anrok") return mismatch;
          // Anrok computes its own credit. Preserve its exact receipt even if
          // the variance exceeds one minor unit and requires a human review.
          const drift = subtractMinor(tax, line.creditTax!);
          if (tax > 0n || drift < -1n || drift > 1n) needsReconciliation = true;
        }
        remaining.delete(ref);
      }
      const taxMinor = credit ? negateMinor(total) : total;
      if (remaining.size || (doc.expectedTax !== undefined && doc.expectedTax !== taxMinor)) return mismatch;
      const lineTaxes = Object.fromEntries(lines.map(([ref, tax]) => [ref, credit ? negateMinor(tax) : tax]));
      return { ok: true, value: { transactionId: id, taxMinor, lineTaxes, ...(needsReconciliation && { needsReconciliation }) } };
    } catch { return mismatch; }
  }

  const skipLine = (l: Pick<TaxLine, "taxable" | "taxCode">) => protocol.id === "anrok" && isNonTaxableLine(l);

  function document(key: string, quote?: TaxQuoteInput): Document | undefined {
    if (!quote?.address || quote.exempt) return;
    const date = new Date(quote.taxDate === undefined ? Date.now() : quote.taxDate * 1000);
    if (!Number.isFinite(date.getTime())) return;
    const lines = quote.lines.filter(l => l.quantity !== 0 && !skipLine(l));
    if (quote.shippingMinor) lines.push({ reference: "shipping", quantity: 1, amountMinor: quote.shippingMinor });
    return { kind: "quote", key, date: date.toISOString().slice(0, 10), currency: quote.currency,
      address: quote.address, inclusive: quote.inclusive ?? false, lines };
  }

  async function book(doc: Document, o: CallOptions) {
    const result = await transact(doc, o);
    if (!result.ok) return result;
    if (protocol.id === "anrok" && doc.kind === "credit") return result;
    const { transactionId, taxMinor } = result.value;
    return { ok: true as const, value: { transactionId, taxMinor } };
  }

  return {
    id: protocol.id, accountRef: protocol.accountRef, live: environment === "production",
    async calculateTax(p, o) {
      const active = p.lines.filter(l => l.quantity > 0);
      if (p.exempt || (!p.shippingMinor && !active.length)) return noneTaxProvider.calculateTax(p, o);
      const skipped = active.filter(skipLine);
      const zeroTaxes = Object.fromEntries(skipped.map(l => [l.reference, 0n]));
      if (!p.shippingMinor && skipped.length === active.length) {
        return { ok: true, value: { calculationId: null, lineTaxes: zeroTaxes, taxMinor: 0n, expiresAt: null } };
      }
      const doc = document(p.key, p);
      if (!doc) return invalid;
      const result = await transact(doc, o);
      if (!result.ok) return result;
      const { lineTaxes, taxMinor, transactionId } = result.value;
      return { ok: true, value: { calculationId: transactionId, lineTaxes: { ...zeroTaxes, ...lineTaxes }, taxMinor, expiresAt: null } };
    },
    async commitSaleTax(p, o) {
      const doc = document(p.key, p.quote);
      if (!doc || p.taxMinor === undefined) return invalid;
      return book({ ...doc, kind: "sale", recovering: p.recovering, expectedTax: p.taxMinor }, o);
    },
    async reverseTax(p, o) {
      const doc = document(p.key, p.quote && { ...p.quote, inclusive: false });
      if (!doc || !p.transactionId || p.currency !== doc.currency) return invalid;
      const refundDate = new Date(p.refundDate === undefined ? Date.now() : p.refundDate * 1000);
      if (!Number.isFinite(refundDate.getTime())) return invalid;
      const skippedRefs = protocol.id === "anrok" && p.quote
        ? new Set(p.quote.lines.filter(skipLine).map(l => l.reference))
        : undefined;
      const creditLines = skippedRefs
        ? p.lines.filter(l => !(skippedRefs.has(l.lineId) && l.taxMinor === 0n))
        : p.lines;
      if (skippedRefs && !creditLines.length) {
        return { ok: true, value: { transactionId: p.key, taxMinor: 0n } };
      }
      return book({ ...doc, kind: "credit", recovering: p.recovering, parent: p.transactionId, refundDate: refundDate.toISOString().slice(0, 10),
        lines: creditLines.map(l => ({ reference: l.lineId, quantity: 1, amountMinor: negateMinor(l.netMinor), creditTax: negateMinor(l.taxMinor) })) }, o);
    },
    async getTaxStatus(o) {
      for (const check of protocol.status) {
        const result = await call(check.request, o, true);
        if (!result.ok && result.error.code !== "configuration") return result;
        if (!result.ok || !check.ready(result.value)) {
          return { ok: true, value: { state: "blocked", reasonCode: result.ok ? "settings_incomplete" : "configuration" } };
        }
      }
      return { ok: true, value: { state: "ready", reasonCode: null } };
    },
  };
}
