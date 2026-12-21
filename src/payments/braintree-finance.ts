import type { CallOptions } from "../checkout/stripe.ts";
import { currency as lookupCurrency } from "../money/currencies.ts";
import { money, negateMinor, sumMinor, toMinor } from "../money/money.ts";
import { braintreeCall, sdkGateway, type BraintreeCredentials } from "./braintree-sdk.ts";
import { isLivePaymentsAllowed, type Cursor, type Movement, type Payout, type ProviderFinancePort, type Result, type Route } from "./port.ts";

type Report = { success: boolean; settlementBatchSummary?: { records: Record<string, unknown>[] } };
export type FinanceGateway = {
  merchantAccountId: string;
  environment: BraintreeCredentials["environment"];
  currency?: string;
  settlementBatchSummary: {
    generate(p: { settlementDate: string }, timeoutMs: number, signal: AbortSignal): Promise<Report>;
  };
};

export function braintreeReportGateway(credentials: BraintreeCredentials, currency: string): FinanceGateway {
  const config = Object.freeze({ ...credentials });
  const { merchantAccountId, environment } = config;
  return {
    merchantAccountId, environment, currency,
    settlementBatchSummary: {
      // The SDK returns a validated response. @types declares only its nested summary.
      generate: (p, ms, signal) => sdkGateway(config, ms, signal).settlementBatchSummary.generate(p) as unknown as Promise<Report>,
    },
  };
}

function reportingDay(value: string): string {
  const day = value.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || new Date(day).toISOString().slice(0, 10) !== day ||
      (value !== day && (!value.startsWith(day + "T") || !Number.isFinite(Date.parse(value))))) throw new Error("Invalid date");
  return new Date(value).toISOString().slice(0, 10);
}

function batches(report: Report, day: string, merchant: string, fallbackCurrency?: string) {
  const records = report.settlementBatchSummary?.records;
  if (report.success !== true || !Array.isArray(records)) throw new Error("Invalid summary");
  const movements = new Map<string, Movement>();
  const payouts = new Map<string, Payout>();
  const created = new Date(day).toISOString();
  for (const row of records) {
    if (typeof row.merchantAccountId !== "string" || !row.merchantAccountId) throw new Error("Missing merchant");
    if (row.merchantAccountId !== merchant) continue;
    const { cardType, kind, amountSettled } = row;
    const code = row.currencyIsoCode ?? fallbackCurrency;
    if (typeof code !== "string" || typeof amountSettled !== "string" || (kind !== "sale" && kind !== "credit") ||
        (cardType != null && typeof cardType !== "string")) throw new Error("Invalid summary row");
    const currency = lookupCurrency(code).code;
    const minor = toMinor(amountSettled, currency);
    const signed = kind === "credit" && minor > 0n ? negateMinor(minor) : minor;
    const payoutId = JSON.stringify([day, merchant, currency]);
    const id = JSON.stringify([day, merchant, currency, cardType ?? null, kind]);
    const gross = money(sumMinor([movements.get(id)?.gross.minor ?? 0n, signed]), currency);
    movements.set(id, { id, payoutId, paymentId: null, type: kind, created, presentment: null, gross, fee: null, net: null, fx: null });
    const amount = money(sumMinor([payouts.get(payoutId)?.amount.minor ?? 0n, signed]), currency);
    payouts.set(payoutId, { id: payoutId, created, amount, state: "settled", kind: "batch" });
  }
  return { movements: [...movements.values()], payouts: [...payouts.values()] };
}

// Each page is one UTC settlement date, including empty days between reports.
export function braintreeFinance(route: Route, gateway: FinanceGateway, env: NodeJS.ProcessEnv = process.env): ProviderFinancePort {
  const { merchantAccountId, environment, currency } = gateway;
  if (route.paymentProvider !== "braintree" || !merchantAccountId || environment !== (route.live ? "production" : "sandbox") ||
      (route.live && !isLivePaymentsAllowed("braintree", env))) throw new Error("Invalid Braintree finance route");

  const live = route.live;
  async function read(p: Cursor, o: CallOptions): Result<ReturnType<typeof batches> & { next: string | null }> {
    if (live && !isLivePaymentsAllowed("braintree", env)) return {ok:false,error:{kind:"provider",code:"configuration",unknown:false}};
    let settlementDate: string;
    const today = new Date().toISOString().slice(0, 10);
    try {
      const since = reportingDay(p.since);
      settlementDate = p.cursor === null ? since : reportingDay(p.cursor);
      if (settlementDate < since || settlementDate > today) throw new Error("Invalid cursor");
    } catch {
      return { ok: false, error: { kind: "provider", code: "invalid", unknown: false } };
    }
    const report = await braintreeCall(o, false, (ms, signal) => gateway.settlementBatchSummary.generate({ settlementDate }, ms, signal));
    if (!report.ok) return report;
    try {
      const date = new Date(settlementDate);
      date.setUTCDate(date.getUTCDate() + 1);
      const next = settlementDate === today ? null : date.toISOString().slice(0, 10);
      return { ok: true, value: { ...batches(report.value, settlementDate, merchantAccountId, currency), next } };
    } catch {
      return { ok: false, error: { kind: "provider", code: "malformed", unknown: false } };
    }
  }
  return {
    async getBalance() { return { ok: true, value: null }; },
    async listPayouts(p, o) {
      const r = await read(p, o);
      return r.ok ? { ok: true, value: { rows: r.value.payouts, next: r.value.next } } : r;
    },
    async listBalanceTransactions(p, o) {
      const r = await read(p, o);
      if (!r.ok) return r;
      const rows = r.value.movements.filter((row) => p.payoutId === undefined || p.payoutId === row.payoutId);
      return { ok: true, value: { rows, next: r.value.next } };
    },
  };
}
