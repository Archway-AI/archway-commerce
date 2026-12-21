// Adyen settlement reconciliation (ADR docs/multi-provider-payments-adr.md §2 Finance, §8): the Settlement details report of one batch, staged by
// its SHA-256 checksum. The same report again is a no-op; a different report for a batch already staged is refused, never merged. Each line keeps
// its source identity (batch, PSP and modification references, journal type) and its own currencies: the presentment amount stays in the gross
// currency, gross, fee and net are in the settlement currency, and the exchange rate is kept as Adyen wrote it. Presentment is never netted
// against settlement. A line links to an order only through the route's own scoped PSP reference; anything else stays open for reconciliation.
import { createHash } from "node:crypto";
import { and, asc, eq, gte, sql } from "drizzle-orm";
import type { CallOptions } from "../checkout/stripe.ts";
import type { Db, Tx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { orders, paymentAccounts, paymentMerchantAccounts, providerBalanceTransactions, providerFinanceState, providerPayouts } from "../db/schema.ts";
import { adyenCurrency } from "../money/currencies.ts";
import { adyenDecimalMinor, sumMinor, subtractMinor } from "../money/money.ts";
import type { Amount, Cursor, Failure, Movement, Page, Payout, ProviderFinancePort, Result, Route } from "./port.ts";

export type SettlementRow = {
  account: string; merchantAccount: string; batchNumber: number; journalType: string; pspReference: string; modificationReference: string;
  grossCurrency: string; grossDebit: string; grossCredit: string; netCurrency: string; netDebit: string; netCredit: string;
  commission: string; markup: string; schemeFees: string; interchange: string; exchangeRate: string; bookingDate: string;
};

/** Adyen's CSV column names, and the camelCase fields the JSON form uses. */
const COLUMNS: Readonly<Record<string, keyof SettlementRow>> = {
  "Company Account": "account", "Merchant Account": "merchantAccount", "Batch Number": "batchNumber", Type: "journalType",
  "Psp Reference": "pspReference", "Modification Reference": "modificationReference", "Gross Currency": "grossCurrency",
  "Gross Debit (GC)": "grossDebit", "Gross Credit (GC)": "grossCredit", "Net Currency": "netCurrency", "Net Debit (NC)": "netDebit",
  "Net Credit (NC)": "netCredit", "Commission (NC)": "commission", "Markup (NC)": "markup", "Scheme Fees (NC)": "schemeFees",
  "Interchange (NC)": "interchange", "Exchange Rate": "exchangeRate", "Booking Date": "bookingDate", "Creation Date": "bookingDate",
};
const FIELDS = new Set<string>(Object.values(COLUMNS));

export class SettlementReportError extends Error {}

/** RFC 4180 rows: quoted fields may hold commas, quotes ("") and newlines. */
function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((cell) => cell !== "")) rows.push(row);
      row = [];
    } else field += ch;
  }
  if (quoted) throw new SettlementReportError("Unterminated quoted field");
  row.push(field);
  if (row.some((cell) => cell !== "")) rows.push(row);
  return rows;
}

/** The report's rows from its CSV (official headers) or JSON (an array of camelCase rows). Unknown columns are ignored; missing ones are empty. */
export function parseSettlementReport(bytes: Uint8Array): SettlementRow[] {
  const text = Buffer.from(bytes).toString("utf8").replace(/^﻿/, "");
  let records: Record<string, unknown>[];
  if (text.trimStart().startsWith("[")) {
    try { records = JSON.parse(text); } catch { throw new SettlementReportError("Unreadable JSON report"); }
    if (!Array.isArray(records)) throw new SettlementReportError("A JSON report is an array of rows");
  } else {
    const [header, ...lines] = csvRows(text);
    if (!header) throw new SettlementReportError("Empty report");
    const names = header.map((h) => COLUMNS[h.trim()] ?? (FIELDS.has(h.trim()) ? h.trim() : null));
    records = lines.map((cells) => Object.fromEntries(names.flatMap((name, i) => (name ? [[name, cells[i] ?? ""]] : []))));
  }
  return records.map((r) => {
    const get = (name: keyof SettlementRow) => (r[name] === undefined || r[name] === null ? "" : String(r[name]).trim());
    const batch = get("batchNumber");
    if (!/^[1-9]\d{0,9}$/.test(batch)) throw new SettlementReportError("Each line needs a batch number");
    return {
      account: get("account"), merchantAccount: get("merchantAccount"), batchNumber: Number(batch), journalType: get("journalType"),
      pspReference: get("pspReference"), modificationReference: get("modificationReference"), grossCurrency: get("grossCurrency").toUpperCase(),
      grossDebit: get("grossDebit"), grossCredit: get("grossCredit"), netCurrency: get("netCurrency").toUpperCase(), netDebit: get("netDebit"),
      netCredit: get("netCredit"), commission: get("commission"), markup: get("markup"), schemeFees: get("schemeFees"),
      interchange: get("interchange"), exchangeRate: get("exchangeRate"), bookingDate: get("bookingDate"),
    };
  });
}

const minorOf = (text: string, currency: string) => (text ? adyenDecimalMinor(text, currency) : 0n);
const SOURCE_KIND: Readonly<Record<string, string>> = {
  Settled: "charge", SentForSettle: "charge", Captured: "charge", Refunded: "refund", RefundedExternally: "refund",
  Chargeback: "dispute", SecondChargeback: "dispute", ChargebackReversed: "dispute", ChargebackExternally: "dispute",
};

/** One report line in the settlement currency, with its presentment beside it, and its stable source identity. */
export function settlementMovement(row: SettlementRow, occurrence: number) {
  if (!row.pspReference || !row.journalType || !row.netCurrency) throw new SettlementReportError("A line needs its PSP reference, type and net currency");
  adyenCurrency(row.netCurrency);
  const net = subtractMinor(minorOf(row.netCredit, row.netCurrency), minorOf(row.netDebit, row.netCurrency));
  const fee = sumMinor([row.commission, row.markup, row.schemeFees, row.interchange].map((v) => minorOf(v, row.netCurrency)));
  const presentment: Amount | null = row.grossCurrency && (row.grossCredit || row.grossDebit)
    ? { minor: subtractMinor(minorOf(row.grossCredit, row.grossCurrency), minorOf(row.grossDebit, row.grossCurrency)), currency: row.grossCurrency }
    : null;
  if (presentment && presentment.currency !== row.netCurrency && !/^\d+(?:\.\d+)?$/.test(row.exchangeRate)) {
    throw new SettlementReportError("A cross-currency line needs its exchange rate");
  }
  const id = [row.batchNumber, row.pspReference, row.modificationReference || "-", row.journalType, occurrence].join(":");
  return {
    id, presentment, currency: row.netCurrency, net,
    // Fees are costs as Adyen reports them; gross in the settlement currency is what the fees came out of.
    fee, gross: sumMinor([net, fee]), fx: row.exchangeRate || null, kind: SOURCE_KIND[row.journalType] ?? "other",
  };
}

const at = (text: string) => {
  const parsed = Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text) ? `${text.replace(" ", "T")}Z` : text);
  if (!Number.isFinite(parsed)) throw new SettlementReportError("A line needs a booking date");
  return new Date(parsed);
};

export type IngestResult =
  | { status: "ingested"; batchNumber: number; checksum: string; movements: number; unmatched: number; payouts: { currency: string; netMinor: bigint }[] }
  | { status: "duplicate"; batchNumber: number; checksum: string }
  | { status: "conflict"; batchNumber: number; checksum: string };

async function binding(tx: Tx, route: Route) {
  const [row] = await tx.select({ live: paymentAccounts.live, provider: paymentAccounts.paymentProvider, ref: paymentMerchantAccounts.externalRef })
    .from(paymentMerchantAccounts)
    .innerJoin(paymentAccounts, and(eq(paymentAccounts.orgId, paymentMerchantAccounts.orgId), eq(paymentAccounts.id, paymentMerchantAccounts.providerAccountId)))
    .where(and(eq(paymentMerchantAccounts.orgId, route.orgId), eq(paymentMerchantAccounts.id, route.merchantAccountId), eq(paymentAccounts.id, route.accountId)));
  if (!row || row.provider !== "adyen" || row.live !== route.live) throw new SettlementReportError("Not this route's Adyen account");
  return row.ref;
}

/**
 * Stage and promote one batch's report in a single transaction. Throws SettlementReportError for a report that cannot be read, names another
 * merchant account, mixes batches or lacks a cross-currency rate.
 */
export async function ingestAdyenSettlementReport(db: Db, route: Route, reportBytes: Uint8Array, now = new Date()): Promise<IngestResult> {
  if (route.paymentProvider !== "adyen") throw new SettlementReportError("Expected an Adyen route");
  const checksum = createHash("sha256").update(reportBytes).digest("hex");
  const rows = parseSettlementReport(reportBytes);
  const batches = new Set(rows.map((r) => r.batchNumber));
  if (batches.size !== 1) throw new SettlementReportError("A report holds exactly one settlement batch");
  const [batchNumber] = batches;
  const scope = { orgId: route.orgId, paymentProvider: "adyen" as const, providerAccountId: route.accountId, merchantAccountId: route.merchantAccountId };
  return withOrg(route.orgId, () => db.transaction(async (tx): Promise<IngestResult> => {
    const merchantAccount = await binding(tx, route);
    if (rows.some((r) => r.merchantAccount !== merchantAccount)) throw new SettlementReportError("The report names another merchant account");
    const feed = `adyen-settlement:${batchNumber}`;
    const stateKey = and(eq(providerFinanceState.orgId, route.orgId), eq(providerFinanceState.paymentProvider, "adyen"),
      eq(providerFinanceState.providerAccountId, route.accountId), eq(providerFinanceState.merchantAccountId, route.merchantAccountId), eq(providerFinanceState.feed, feed));
    const inserted = await tx.insert(providerFinanceState).values({ ...scope, feed, cursor: checksum, watermark: now, syncedAt: now, attemptedAt: now, updatedAt: now })
      .onConflictDoNothing().returning({ feed: providerFinanceState.feed });
    if (!inserted.length) {
      const [staged] = await tx.select({ cursor: providerFinanceState.cursor }).from(providerFinanceState).where(stateKey).for("update");
      return { status: staged?.cursor === checksum ? "duplicate" : "conflict", batchNumber, checksum };
    }
    const seen = new Map<string, number>();
    const movements = rows.map((row) => {
      const base = [row.batchNumber, row.pspReference, row.modificationReference, row.journalType].join(":");
      const occurrence = seen.get(base) ?? 0;
      seen.set(base, occurrence + 1);
      return { row, m: settlementMovement(row, occurrence) };
    });
    // One batch payout per settlement currency: its amount sums only that currency's net.
    const currencies = [...new Set(movements.map(({ m }) => m.currency))].sort();
    const payouts = currencies.map((currency) => ({ currency, netMinor: sumMinor(movements.filter(({ m }) => m.currency === currency).map(({ m }) => m.net)) }));
    const created = movements.reduce((latest, { row }) => (at(row.bookingDate) > latest ? at(row.bookingDate) : latest), new Date(0));
    await tx.insert(providerPayouts).values(payouts.map((p) => ({
      ...scope, providerPayoutId: `${batchNumber}:${p.currency}`, kind: "batch", status: "settled", amountMinor: p.netMinor, currency: p.currency,
      providerCreatedAt: created, transactionsSyncedAt: now, livemode: route.live, createdAt: now, updatedAt: now,
    })));
    const psps = [...new Set(movements.map(({ row }) => row.pspReference))];
    const linked = await tx.select({ id: orders.id, psp: orders.providerPaymentId }).from(orders).where(and(eq(orders.orgId, route.orgId),
      eq(orders.paymentProvider, "adyen"), eq(orders.providerAccountId, route.accountId), eq(orders.merchantAccountId, route.merchantAccountId),
      sql`${orders.providerPaymentId} = any(${sql.param(psps)}::text[])`));
    const orderOf = new Map(linked.map((o) => [o.psp!, o.id]));
    await tx.insert(providerBalanceTransactions).values(movements.map(({ row, m }) => ({
      ...scope, providerBalanceTxnId: m.id, providerPayoutId: `${batchNumber}:${m.currency}`, orderId: orderOf.get(row.pspReference) ?? null,
      sourceId: row.modificationReference || row.pspReference, sourceKind: m.kind, providerType: row.journalType, type: row.journalType.toLowerCase(),
      reportingCategory: m.kind, presentmentMinor: m.presentment?.minor ?? null, presentmentCurrency: m.presentment?.currency ?? null,
      grossMinor: m.gross, feeMinor: m.fee, netMinor: m.net, currency: m.currency, fxRate: m.fx, status: "settled",
      providerCreatedAt: at(row.bookingDate), providerPaymentId: row.pspReference,
      providerRefundId: m.kind === "refund" ? row.modificationReference || null : null,
      providerDisputeId: m.kind === "dispute" ? row.modificationReference || row.pspReference : null,
      providerChargeId: m.kind === "charge" ? row.modificationReference || null : null, livemode: route.live, createdAt: now, updatedAt: now,
    })));
    return { status: "ingested", batchNumber, checksum, movements: movements.length, unmatched: movements.filter(({ row }) => !orderOf.has(row.pspReference)).length, payouts };
  }));
}

/** Where new reports come from (a download job, a stored file); each is ingested before the port lists. */
export type SettlementReportSource = { pending(o: CallOptions): Promise<readonly Uint8Array[]> };

const PAGE = 100;
const failure = (error: Failure) => ({ ok: false as const, error });

/**
 * The FinancePort over staged settlement batches. Adyen has no balance read here, so the balance is unavailable (null), never zero. A report
 * that conflicts with a staged batch stops the listing with a conflict until someone resolves it.
 */
export function adyenFinance(db: Db, route: Route, reportSource: SettlementReportSource): ProviderFinancePort {
  if (route.paymentProvider !== "adyen") throw new TypeError("Expected an Adyen route");
  const scope = (t: typeof providerPayouts | typeof providerBalanceTransactions) => and(eq(t.orgId, route.orgId), eq(t.paymentProvider, "adyen"),
    eq(t.providerAccountId, route.accountId), eq(t.merchantAccountId, route.merchantAccountId));
  const offset = (cursor: string | null) => (cursor && /^\d+$/.test(cursor) ? Number(cursor) : 0);
  async function pull(o: CallOptions): Promise<Failure | null> {
    let reports: readonly Uint8Array[];
    try { reports = await reportSource.pending(o); } catch { return { kind: "retryable", code: "unavailable", outcome: "unsent" }; }
    for (const report of reports) {
      try {
        const result = await ingestAdyenSettlementReport(db, route, report);
        if (result.status === "conflict") return { kind: "provider", code: "conflict", unknown: false };
      } catch (error) {
        if (error instanceof SettlementReportError) return { kind: "provider", code: "malformed", unknown: false };
        throw error;
      }
    }
    return null;
  }
  return {
    getBalance: async () => ({ ok: true, value: null }),
    async listPayouts(p: Cursor, o: CallOptions): Result<Page<Payout>> {
      const problem = await pull(o);
      if (problem) return failure(problem);
      const start = offset(p.cursor);
      const rows = await withOrg(route.orgId, () => db.select().from(providerPayouts)
        .where(and(scope(providerPayouts), gte(providerPayouts.providerCreatedAt, new Date(p.since))))
        .orderBy(asc(providerPayouts.providerCreatedAt), asc(providerPayouts.providerPayoutId)).limit(PAGE + 1).offset(start));
      return { ok: true, value: { rows: rows.slice(0, PAGE).map((r) => ({ id: r.providerPayoutId, created: r.providerCreatedAt.toISOString(),
        amount: { minor: r.amountMinor, currency: r.currency }, state: r.status, kind: r.kind as "batch" })), next: rows.length > PAGE ? String(start + PAGE) : null } };
    },
    async listBalanceTransactions(p: Cursor & { payoutId?: string }, o: CallOptions): Result<Page<Movement>> {
      const problem = await pull(o);
      if (problem) return failure(problem);
      const start = offset(p.cursor);
      const rows = await withOrg(route.orgId, () => db.select().from(providerBalanceTransactions)
        .where(and(scope(providerBalanceTransactions), gte(providerBalanceTransactions.providerCreatedAt, new Date(p.since)),
          p.payoutId ? eq(providerBalanceTransactions.providerPayoutId, p.payoutId) : undefined))
        .orderBy(asc(providerBalanceTransactions.providerCreatedAt), asc(providerBalanceTransactions.providerBalanceTxnId)).limit(PAGE + 1).offset(start));
      return { ok: true, value: { rows: rows.slice(0, PAGE).map((r) => ({
        id: r.providerBalanceTxnId, payoutId: r.providerPayoutId, paymentId: r.providerPaymentId, type: r.providerType, created: r.providerCreatedAt.toISOString(),
        presentment: r.presentmentMinor !== null && r.presentmentCurrency ? { minor: r.presentmentMinor, currency: r.presentmentCurrency } : null,
        gross: { minor: r.grossMinor, currency: r.currency }, fee: { minor: r.feeMinor, currency: r.currency }, net: { minor: r.netMinor, currency: r.currency }, fx: r.fxRate,
      })), next: rows.length > PAGE ? String(start + PAGE) : null } };
    },
  };
}
