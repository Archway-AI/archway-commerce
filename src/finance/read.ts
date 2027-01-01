// The Finance reads (docs/finance.md, "Admin JSON"): the cache in Shopify's ShopifyPaymentsPayout, ShopifyPaymentsBalanceTransaction and
// ShopifyPaymentsDispute shapes. Filters are parsed from the query string here, once; the queries below trust them. Every query carries org_id.
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, ne, notInArray, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { UserError, uuid, WriteError } from "../admin/input.ts";
import type { Query } from "../admin/list-filters.ts";
import type { Queryable } from "../db/client.ts";
import type { CsvRow } from "../importer/csv.ts";
import { providerBalanceTransactions as movements, providerFinanceState as feeds, balanceTransactions, disputes, fraudEvaluations, fraudOperations, fulfillments, orders, payouts as legacyPayouts } from "../db/schema.ts";
import { decimal, decodeCursor, encodeCursor, gid, iso, money, parseGid } from "../format.ts";
import { findOrder } from "../orders/common.ts";
import { displayOrderName } from "../orders/name.ts";
import {
  DISPUTE_STATUSES, DISPUTE_TYPE, DISPUTE_TYPES, MONEY_TYPES, PAYOUT_STATUS, SOURCE_TYPE, disputeStatus, isDisputeStatus, isTransactionType, stripeDisputeStatusesOf,
  stripePayoutStatusesOf, typesIn,
} from "./mapping.ts";
import type { ShopifyDisputeStatus, ShopifyTransactionType, StripePayoutStatus } from "./mapping.ts";
import { payoutRows as payouts, transactionRows as bt } from "./mirror.ts";
import type { SourceKind } from "./port.ts";

type Money = ReturnType<typeof money>;
type PayoutRow = typeof legacyPayouts.$inferSelect;

// ---- filters ------------------------------------------------------------------------------------

export type Page = { limit: number; after: bigint | null };
export type Period = { from: Date | null; to: Date | null };
/** A payout named by its gid number, its gid, or its Stripe id. */
export type PayoutRef = { legacyId: bigint } | { stripeId: string };
export type DisputeRef = { legacyId: bigint } | { providerId: string; numericId?: bigint } | { stripeId: string };

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** `from` and `to` as ISO dates or times; a date `to` takes in that whole day (UTC). */
export function periodOf(q: Query): Period {
  const at = (field: "from" | "to") => {
    const raw = q(field);
    if (raw === undefined || raw === "") return null;
    const parsed = new Date(DATE_ONLY.test(raw) ? `${raw}T00:00:00Z` : raw);
    if (Number.isNaN(parsed.getTime())) throw new UserError(400, `${field} must be an ISO date or time`, { field });
    return field === "to" && DATE_ONLY.test(raw) ? new Date(parsed.getTime() + 86_400_000) : parsed;
  };
  return { from: at("from"), to: at("to") };
}

export function pageOf(q: Query): Page {
  const raw = q("limit");
  const limit = raw === undefined || raw === "" ? 50 : Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 250) throw new UserError(400, "limit must be a whole number from 1 to 250", { field: "limit" });
  const cursor = q("cursor");
  if (!cursor) return { limit, after: null };
  const decoded = decodeCursor(cursor);
  if (!decoded) throw new UserError(400, "cursor is not one this API gave", { field: "cursor" });
  return { limit, after: BigInt(decoded.i) };
}

const refOf = (type: string, prefix: RegExp) => (value: string): { legacyId: bigint } | { stripeId: string } | null => {
  if (/^\d+$/.test(value)) return { legacyId: BigInt(value) };
  const parsed = parseGid(value);
  if (parsed?.type === type) return { legacyId: BigInt(parsed.id) };
  return prefix.test(value) ? { stripeId: value } : null;
};
export const payoutRefOf = refOf("ShopifyPaymentsPayout", /^po_\w+$/);
export function disputeRefOf(value: string): DisputeRef | null {
  if (value.length > 255) return null;
  const parsed = parseGid(value);
  const digits = parsed?.id ?? value;
  const numeric = /^\d+$/.test(digits) ? BigInt(digits) : null;
  const fits = numeric !== null && numeric <= 9_223_372_036_854_775_807n;
  if (parsed) return parsed.type === "ShopifyPaymentsDispute" && fits ? { legacyId: numeric } : null;
  if (/^(dp|du)_\w+$/.test(value)) return { stripeId: value };
  if (!/^[A-Za-z0-9_.:-]+$/.test(value)) return null;
  return fits ? { providerId: value, numericId: numeric } : { providerId: value };
}

export type PayoutFilters = Period & { statuses: StripePayoutStatus[] | null };
export function payoutFilters(q: Query): PayoutFilters {
  const status = q("status");
  const statuses = status ? stripePayoutStatusesOf(status.toUpperCase()) : null;
  if (statuses && !statuses.length) throw new UserError(400, "status must be SCHEDULED, IN_TRANSIT, PAID, FAILED or CANCELED", { field: "status" });
  return { ...periodOf(q), statuses };
}

/** `payout`: one payout's transactions, `"none"` those in no payout yet (the pending view), null every transaction. */
export type TransactionFilters = Period & { type: ShopifyTransactionType | null; payout: PayoutRef | "none" | null };
export function transactionFilters(q: Query): TransactionFilters {
  const type = q("type")?.toUpperCase() || null;
  if (type !== null && !isTransactionType(type)) throw new UserError(400, "type is not a ShopifyPaymentsTransactionType this API serves", { field: "type" });
  const payoutId = q("payoutId");
  const payout = !payoutId ? null : payoutId === "none" ? "none" : payoutRefOf(payoutId);
  if (payoutId && !payout) throw new UserError(400, "payoutId must be a payout's number, gid or Stripe id, or none", { field: "payoutId" });
  return { ...periodOf(q), type, payout };
}

export type DisputeFilters = { status: ShopifyDisputeStatus | null; orderId: string | null; orderRef: string | null };
export function disputeFilter(q: Query): DisputeFilters {
  const status = q("status")?.toUpperCase() || null;
  if (status !== null && !isDisputeStatus(status)) throw new UserError(400, "status is not a DisputeStatus", { field: "status" });
  const rawOrderId = q("orderId")?.trim();
  const orderId = rawOrderId ? uuid(rawOrderId, "orderId") : null;
  const orderRef = q("orderRef")?.trim() || null;
  return { status, orderId, orderRef };
}

// ---- views --------------------------------------------------------------------------------------

type OrderRef = { id: string; legacyId: bigint; number: number; displayName: string | null };
const orderView = (o: OrderRef | null) => (o ? { id: gid("Order", o.legacyId), orderId: o.id, name: displayOrderName(o) } : null);

type Summary = { chargesGross: bigint; chargesFee: bigint; refundsGross: bigint; refundsFee: bigint; adjustmentsGross: bigint; adjustmentsFee: bigint };
const NO_SUMMARY: Summary = { chargesGross: 0n, chargesFee: 0n, refundsGross: 0n, refundsFee: 0n, adjustmentsGross: 0n, adjustmentsFee: 0n };

export type PayoutView = {
  id: string; stripePayoutId: string; issuedAt: string; arrivalDate: string; status: string; transactionType: "DEPOSIT" | "WITHDRAWAL"; net: Money;
  summary: Record<keyof Summary, Money>;
};

function payoutView(row: PayoutRow, s: Summary = NO_SUMMARY): PayoutView {
  const m = (minor: bigint) => money(minor, row.currency);
  return {
    id: gid("ShopifyPaymentsPayout", row.legacyId), stripePayoutId: row.stripePayoutId, issuedAt: iso(row.stripeCreatedAt), arrivalDate: iso(row.arrivalDate),
    status: PAYOUT_STATUS[row.status].shopify, transactionType: row.amountMinor < 0n ? "WITHDRAWAL" : "DEPOSIT", net: m(row.amountMinor),
    summary: {
      chargesGross: m(s.chargesGross), chargesFee: m(s.chargesFee), refundsGross: m(s.refundsGross), refundsFee: m(s.refundsFee),
      adjustmentsGross: m(s.adjustmentsGross), adjustmentsFee: m(s.adjustmentsFee),
    },
  };
}

const sumWhere = (column: AnyPgColumn, types: ShopifyTransactionType[]) => sql<string>`coalesce(sum(${column}) filter (where ${inArray(bt.type, types)}), 0)`;

/** Each payout's charges, refunds and adjustments (gross and fees), from the transactions listed in it. */
async function summariesOf(q: Queryable, orgId: string, stripePayoutIds: string[]): Promise<Map<string, Summary>> {
  if (!stripePayoutIds.length) return new Map();
  const [charges, refunds, adjustments] = [typesIn("charges"), typesIn("refunds"), typesIn("adjustments")];
  const rows = await q.with(bt).select({
    payout: bt.stripePayoutId,
    chargesGross: sumWhere(bt.amountMinor, charges), chargesFee: sumWhere(bt.feeMinor, charges),
    refundsGross: sumWhere(bt.amountMinor, refunds), refundsFee: sumWhere(bt.feeMinor, refunds),
    adjustmentsGross: sumWhere(bt.amountMinor, adjustments), adjustmentsFee: sumWhere(bt.feeMinor, adjustments),
  }).from(bt).where(and(eq(bt.orgId, orgId), inArray(bt.stripePayoutId, stripePayoutIds))).groupBy(bt.stripePayoutId);
  return new Map(rows.map(({ payout, ...s }) => [payout!, Object.fromEntries(Object.entries(s).map(([k, v]) => [k, BigInt(v)])) as Summary]));
}

async function payoutViews(q: Queryable, orgId: string, rows: PayoutRow[]): Promise<PayoutView[]> {
  const summaries = await summariesOf(q, orgId, rows.map((r) => r.stripePayoutId));
  return rows.map((r) => payoutView(r, summaries.get(r.stripePayoutId)));
}

const txnColumns = {
  t: bt._.selectedFields,
  order: { id: orders.id, legacyId: orders.legacyId, number: orders.number, displayName: orders.displayName },
  payout: { legacyId: payouts.legacyId, status: payouts.status, arrivalDate: payouts.arrivalDate },
};
type TxnRow = { t: typeof balanceTransactions.$inferSelect; order: OrderRef | null; payout: { legacyId: bigint; status: StripePayoutStatus; arrivalDate: Date } | null };

const txnQuery = (q: Queryable) => q.with(bt, payouts).select(txnColumns).from(bt)
  .leftJoin(orders, and(eq(orders.orgId, bt.orgId), eq(orders.id, bt.orderId)))
  .leftJoin(payouts, and(eq(payouts.orgId, bt.orgId), eq(payouts.stripePayoutId, bt.stripePayoutId)));

export type TransactionView = ReturnType<typeof transactionView>;

function transactionView({ t, order, payout }: TxnRow, now: Date) {
  const m = (minor: bigint) => money(minor, t.currency);
  return {
    id: gid("ShopifyPaymentsBalanceTransaction", t.legacyId), stripeBalanceTransactionId: t.stripeBalanceTransactionId, type: t.type as ShopifyTransactionType,
    transactionDate: iso(t.stripeCreatedAt), availableOn: iso(t.availableOn),
    // Stripe makes a pending transaction available on its date; the stored status is only as new as the listing that stored it.
    status: t.status === "available" || t.availableOn <= now ? "available" : "pending",
    test: !t.livemode, amount: m(t.amountMinor), fee: m(t.feeMinor), net: m(t.netMinor),
    sourceId: t.sourceId, sourceType: t.sourceKind ? SOURCE_TYPE[t.sourceKind as SourceKind] : null,
    associatedOrder: orderView(order),
    associatedPayout: payout ? { id: gid("ShopifyPaymentsPayout", payout.legacyId), status: PAYOUT_STATUS[payout.status].shopify, arrivalDate: iso(payout.arrivalDate) } : null,
  };
}

function disputeQuery(q: Queryable) {
  const e = fraudEvaluations;
  const op = fraudOperations;
  const ownClaim = eq(op.operationKey, sql`'claim:' || coalesce(${disputes.providerDisputeId}, ${disputes.stripeDisputeId})`);
  const matchingClaims = sql`count(*) filter (where ${ownClaim})`;
  const guarantee = q.select({
    provider: e.fraudProvider, guaranteeStatus: e.guarantee,
    claimId: sql<string | null>`max(${op.remoteId}) filter (where ${ownClaim})`.as("claim_id"),
  }).from(e).leftJoin(op, and(eq(op.orgId, e.orgId), eq(op.fraudAccountId, e.fraudAccountId),
      eq(op.fraudProvider, e.fraudProvider), eq(op.evaluationId, e.id), eq(op.operation, "claim")))
    .where(and(eq(e.orgId, disputes.orgId), eq(e.orderId, disputes.orderId), isNotNull(e.guarantee)))
    .groupBy(e.orgId, e.id)
    .orderBy(desc(matchingClaims), desc(e.createdAt), desc(e.id)).limit(1).as("guarantee");
  return q.select({
    d: disputes, order: { id: orders.id, legacyId: orders.legacyId, number: orders.number, displayName: orders.displayName },
    fraudGuarantee: { provider: guarantee.provider, guaranteeStatus: guarantee.guaranteeStatus, claimId: guarantee.claimId },
  }).from(disputes).innerJoin(orders, and(eq(orders.orgId, disputes.orgId), eq(orders.id, disputes.orderId)))
    .leftJoinLateral(guarantee, sql`true`);
}
type DisputeRow = Awaited<ReturnType<typeof disputeQuery>>[number];

type Dispute = typeof disputes.$inferSelect;
type EvidenceAccess = (d: Dispute) => Promise<boolean>;

export function awaitsEvidence(d: Dispute, now = new Date()) {
  return Boolean(d.providerDisputeId ?? d.stripeDisputeId)
    && disputeStatus(d.status, d.outcome) === "NEEDS_RESPONSE" && d.evidenceSentOn === null
    && (d.evidenceDueBy === null || d.evidenceDueBy > now);
}

/** `dashboard`: Stripe's dashboard of the account's mode (`https://dashboard.stripe.com` or `…/test`). */
async function disputeView({ d, order, fraudGuarantee }: DisputeRow, dashboard: string, accessible?: EvidenceAccess) {
  const paymentProvider = d.paymentProvider ?? "stripe";
  const providerDisputeId = d.providerDisputeId ?? d.stripeDisputeId ?? null;
  const stripeDashboardUrl = paymentProvider === "stripe" && d.stripeDisputeId ? `${dashboard}/disputes/${d.stripeDisputeId}` : null;
  return {
    id: gid("ShopifyPaymentsDispute", d.legacyId), stripeDisputeId: d.stripeDisputeId, amount: money(d.amountMinor, d.currency), type: DISPUTE_TYPE[d.kind],
    status: disputeStatus(d.status, d.outcome), reasonDetails: { reason: d.reason, networkReasonCode: null }, evidenceDueBy: d.evidenceDueBy ? iso(d.evidenceDueBy) : null,
    evidenceSentOn: d.evidenceSentOn?.toISOString() ?? null, evidenceSubmissionCount: d.evidenceSubmissionCount,
    finalizedOn: d.closedAt ? iso(d.closedAt) : null, initiatedAt: iso(d.openedAt), order: orderView(order),
    stripeDashboardUrl, paymentProvider, providerDisputeId, providerDashboardUrl: stripeDashboardUrl, fraudGuarantee,
    canSubmitEvidence: awaitsEvidence(d) && Boolean(await accessible?.(d)),
  };
}

// ---- queries ------------------------------------------------------------------------------------

/** Rows past the cursor in (sort column desc, legacy_id desc) order. The cursor names the last row's legacy_id; the subquery finds its sort value. */
const pastCursor = (table: string, sort: AnyPgColumn, legacy: AnyPgColumn, orgId: string, after: bigint | null) => after === null ? undefined
  : sql`(${sort}, ${legacy}) < (select c.${sql.raw(sort.name)}, c.legacy_id from ${sql.raw(table)} c where c.org_id = ${orgId} and c.legacy_id = ${after})`;

const nextCursorOf = <R>(rows: R[], page: Page, key: (r: R) => [string, Date, bigint]) => {
  if (rows.length <= page.limit) return null;
  const [name, value, legacyId] = key(rows[page.limit - 1]);
  return encodeCursor(name, iso(value), legacyId);
};

const inPeriod = (column: AnyPgColumn, p: Period) => [p.from ? gte(column, p.from) : undefined, p.to ? lt(column, p.to) : undefined];

async function payoutRows(q: Queryable, orgId: string, f: PayoutFilters, page: Page): Promise<PayoutRow[]> {
  return q.with(payouts).select().from(payouts).where(and(
    eq(payouts.orgId, orgId), f.statuses ? inArray(payouts.status, f.statuses) : undefined, ...inPeriod(payouts.arrivalDate, f),
    pastCursor("stripe_payouts", payouts.arrivalDate, payouts.legacyId, orgId, page.after),
  )).orderBy(desc(payouts.arrivalDate), desc(payouts.legacyId)).limit(page.limit + 1);
}

/** Payouts newest first (by payout date, the day the money arrives). */
export async function listPayouts(q: Queryable, orgId: string, f: PayoutFilters, page: Page) {
  const rows = await payoutRows(q, orgId, f, page);
  return { payouts: await payoutViews(q, orgId, rows.slice(0, page.limit)), nextCursor: nextCursorOf(rows, page, (r) => ["arrivalDate", r.arrivalDate, r.legacyId]) };
}

const day = (d: Date) => d.toISOString().slice(0, 10);

/** Shopify's payouts export. Fees are what Stripe took (positive), so Charges + Refunds + Adjustments - Fees = Total. */
export const PAYOUT_CSV_HEADERS = ["Payout Date", "Status", "Charges", "Refunds", "Adjustments", "Fees", "Total", "Currency"];

/** Every payout the filters take in (at most 10,000), as rows of Shopify's payouts export. */
export async function payoutsCsv(q: Queryable, orgId: string, f: PayoutFilters): Promise<CsvRow[]> {
  const rows = (await payoutRows(q, orgId, f, { limit: 10_000, after: null })).slice(0, 10_000);
  const summaries = await summariesOf(q, orgId, rows.map((r) => r.stripePayoutId));
  return rows.map((r) => {
    const s = summaries.get(r.stripePayoutId) ?? NO_SUMMARY;
    const d = (minor: bigint) => decimal(minor, r.currency);
    return [day(r.arrivalDate), PAYOUT_STATUS[r.status].shopify.toLowerCase(), d(s.chargesGross), d(s.refundsGross), d(s.adjustmentsGross),
      d(s.chargesFee + s.refundsFee + s.adjustmentsFee), d(r.amountMinor), r.currency];
  });
}

/** Shopify's payout transactions export. Net = Amount - Fee. */
export const TRANSACTION_CSV_HEADERS = ["Transaction Date", "Type", "Order", "Payout Status", "Payout Date", "Payout ID", "Available On", "Amount", "Fee", "Net", "Currency"];

export const transactionCsvRow = (t: TransactionView): CsvRow => [
  t.transactionDate, t.type.toLowerCase(), t.associatedOrder?.name ?? "", t.associatedPayout?.status.toLowerCase() ?? "", t.associatedPayout?.arrivalDate.slice(0, 10) ?? "",
  t.associatedPayout ? parseGid(t.associatedPayout.id)!.id : "", t.availableOn.slice(0, 10), t.amount.amount, t.fee.amount, t.net.amount, t.amount.currencyCode,
];

export async function findPayout(q: Queryable, orgId: string, ref: PayoutRef): Promise<PayoutRow | undefined> {
  const by = "legacyId" in ref ? eq(payouts.legacyId, ref.legacyId) : eq(payouts.stripePayoutId, ref.stripeId);
  return (await q.with(payouts).select().from(payouts).where(and(eq(payouts.orgId, orgId), by)))[0];
}

export async function payoutDetail(q: Queryable, orgId: string, row: PayoutRow, now = new Date()) {
  const [payout] = await payoutViews(q, orgId, [row]);
  const rows = await txnQuery(q).where(and(eq(bt.orgId, orgId), eq(bt.stripePayoutId, row.stripePayoutId))).orderBy(desc(bt.stripeCreatedAt), desc(bt.legacyId));
  return { payout, transactions: (rows as TxnRow[]).map((r) => transactionView(r, now)) };
}

/** Transactions newest first. A payoutId that names no payout of this shop matches nothing. */
export async function listTransactions(q: Queryable, orgId: string, f: TransactionFilters, page: Page, now = new Date()) {
  let inPayout;
  if (f.payout === "none") inPayout = isNull(bt.stripePayoutId);
  else if (f.payout) {
    const payout = await findPayout(q, orgId, f.payout);
    if (!payout) return { transactions: [], nextCursor: null };
    inPayout = eq(bt.stripePayoutId, payout.stripePayoutId);
  }
  const rows = await txnQuery(q).where(and(
    eq(bt.orgId, orgId), f.type ? eq(bt.type, f.type) : undefined, inPayout, ...inPeriod(bt.stripeCreatedAt, f),
    pastCursor("stripe_transactions", bt.stripeCreatedAt, bt.legacyId, orgId, page.after),
  )).orderBy(desc(bt.stripeCreatedAt), desc(bt.legacyId)).limit(page.limit + 1) as TxnRow[];
  return {
    transactions: rows.slice(0, page.limit).map((r) => transactionView(r, now)),
    nextCursor: nextCursorOf(rows, page, (r) => ["transactionDate", r.t.stripeCreatedAt, r.t.legacyId]),
  };
}

const effectiveStatus = sql<string>`case when ${disputes.status} = 'closed' then coalesce(${disputes.outcome}, 'closed') else ${disputes.status} end`;
function matchesStatus(status: ShopifyDisputeStatus) {
  if (status === "UNDER_REVIEW") {
    const other = DISPUTE_STATUSES.filter((s) => s !== status).flatMap(stripeDisputeStatusesOf);
    return notInArray(effectiveStatus, other);
  }
  return inArray(effectiveStatus, stripeDisputeStatusesOf(status));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function listDisputes(q: Queryable, orgId: string, f: DisputeFilters, page: Page, dashboard: string, accessible?: EvidenceAccess) {
  let orderId = f.orderId;
  if (f.orderRef) {
    let refOrderId: string;
    if (UUID.test(f.orderRef)) {
      refOrderId = f.orderRef.toLowerCase();
    } else {
      try {
        refOrderId = (await findOrder(q, orgId, f.orderRef)).id;
      } catch (error) {
        if (error instanceof WriteError && error.status === 404) return { disputes: [], nextCursor: null };
        throw error;
      }
    }
    if (orderId && orderId !== refOrderId) return { disputes: [], nextCursor: null };
    orderId = refOrderId;
  }
  const rows = await disputeQuery(q).where(and(
    eq(disputes.orgId, orgId),
    f.status ? matchesStatus(f.status) : undefined,
    orderId ? eq(disputes.orderId, orderId) : undefined,
    pastCursor("base.cm__disputes", disputes.openedAt, disputes.legacyId, orgId, page.after),
  )).orderBy(desc(disputes.openedAt), desc(disputes.legacyId)).limit(page.limit + 1);
  return { disputes: await Promise.all(rows.slice(0, page.limit).map((r) => disputeView(r, dashboard, accessible))), nextCursor: nextCursorOf(rows, page, (r) => ["initiatedAt", r.d.openedAt, r.d.legacyId]) };
}

export function disputePredicate(orgId: string, ref: DisputeRef) {
  const by = "legacyId" in ref ? eq(disputes.legacyId, ref.legacyId)
    : "stripeId" in ref ? or(eq(disputes.stripeDisputeId, ref.stripeId), eq(disputes.providerDisputeId, ref.stripeId))
    : or(eq(disputes.providerDisputeId, ref.providerId), ref.numericId === undefined ? undefined : eq(disputes.legacyId, ref.numericId));
  return and(eq(disputes.orgId, orgId), by);
}

export async function getDispute(q: Queryable, orgId: string, ref: DisputeRef, dashboard: string, accessible?: EvidenceAccess) {
  const [row, collision] = await disputeQuery(q).where(disputePredicate(orgId, ref)).limit(2);
  if (collision) throw new UserError(409, "Ambiguous dispute identifier; pass the dispute GID.", { code: "AMBIGUOUS_DISPUTE_ID", field: "disputeId" });
  if (!row) throw new UserError(404, "Dispute not found", { field: "disputeId" });
  const f = fulfillments;
  const [shipment] = await q.select({
    shippingCarrier: f.trackingCompany, shippingTrackingNumber: f.trackingNumber, createdAt: f.createdAt,
  }).from(f).where(and(eq(f.orgId, orgId), eq(f.orderId, row.d.orderId), ne(f.status, "cancelled"), isNull(f.cancelledAt)))
    .orderBy(desc(f.createdAt), desc(f.id)).limit(1);
  const suggestedFulfillment = shipment ? {
    shippingCarrier: shipment.shippingCarrier, shippingTrackingNumber: shipment.shippingTrackingNumber,
    suggestedShippingDate: shipment.createdAt.toISOString(),
  } : null;
  return { dispute: { ...await disputeView(row, dashboard, accessible), suggestedFulfillment } };
}

/** The Finance summary's period figures, per currency: charges, refunds, fees, disputes and the net of all money in the shop's balance. */
export async function periodTotals(q: Queryable, orgId: string, p: { from: Date; to: Date }) {
  const rows = await q.with(bt).select({
    currency: bt.currency,
    charges: sumWhere(bt.amountMinor, typesIn("charges")), refunds: sumWhere(bt.amountMinor, typesIn("refunds")), fees: sumWhere(bt.feeMinor, MONEY_TYPES),
    disputes: sumWhere(bt.amountMinor, DISPUTE_TYPES), net: sumWhere(bt.netMinor, MONEY_TYPES),
  }).from(bt).where(and(eq(bt.orgId, orgId), gte(bt.stripeCreatedAt, p.from), lt(bt.stripeCreatedAt, p.to))).groupBy(bt.currency).orderBy(bt.currency);
  return rows.map((r) => ({
    currencyCode: r.currency, charges: money(r.charges, r.currency), refunds: money(r.refunds, r.currency), fees: money(r.fees, r.currency),
    disputes: money(r.disputes, r.currency), net: money(r.net, r.currency),
  }));
}

/** The payout that arrives next (scheduled or in transit), and the newest five. */
export async function payoutHighlights(q: Queryable, orgId: string) {
  const [next] = await q.with(payouts).select().from(payouts).where(and(eq(payouts.orgId, orgId), inArray(payouts.status, ["pending", "in_transit"])))
    .orderBy(payouts.arrivalDate, payouts.legacyId).limit(1);
  const recent = await q.with(payouts).select().from(payouts).where(eq(payouts.orgId, orgId)).orderBy(desc(payouts.arrivalDate), desc(payouts.legacyId)).limit(5);
  const views = await payoutViews(q, orgId, next ? [next, ...recent] : recent);
  return { nextPayout: next ? views[0] : null, recentPayouts: next ? views.slice(1) : views };
}

/** Open disputes now, and disputes opened in the period. */
export async function disputeCounts(q: Queryable, orgId: string, p: { from: Date; to: Date }) {
  const [row] = await q.select({
    open: sql<number>`count(*) filter (where ${disputes.closedAt} is null and ${or(matchesStatus("NEEDS_RESPONSE"), matchesStatus("UNDER_REVIEW"))})::int`,
    total: sql<number>`count(*) filter (where ${disputes.openedAt} >= ${p.from} and ${disputes.openedAt} < ${p.to})::int`,
  }).from(disputes).where(eq(disputes.orgId, orgId));
  return { open: row.open, total: row.total };
}


export async function paypalTransactions(q: Queryable, orgId: string, period: Period, page: Page) {
  const rows = await q.select().from(movements).where(and(eq(movements.orgId, orgId), eq(movements.paymentProvider, "paypal"),
    ...inPeriod(movements.providerCreatedAt, period),
    pastCursor("base.cm__provider_balance_transactions", movements.providerCreatedAt, movements.legacyId, orgId, page.after),
  )).orderBy(desc(movements.providerCreatedAt), desc(movements.legacyId)).limit(page.limit + 1);
  const balances = await q.select({ accountId: feeds.providerAccountId, merchantAccountId: feeds.merchantAccountId,
    available: feeds.available, syncedAt: feeds.syncedAt, lastError: feeds.lastError }).from(feeds)
    .where(and(eq(feeds.orgId, orgId), eq(feeds.paymentProvider, "paypal"), eq(feeds.feed, "balance_transactions")));
  return { balances, transactions: rows.slice(0, page.limit).map(r => ({
    id: r.providerBalanceTxnId, paymentProvider: r.paymentProvider, accountId: r.providerAccountId, merchantAccountId: r.merchantAccountId,
    live: r.livemode, orderId: r.orderId, payoutId: r.providerPayoutId, paymentId: r.providerPaymentId, refundId: r.providerRefundId,
    type: r.providerType, status: r.status, createdAt: iso(r.providerCreatedAt), gross: money(r.grossMinor, r.currency),
    fee: money(r.feeMinor, r.currency), net: money(r.netMinor, r.currency),
  })), nextCursor: nextCursorOf(rows, page, r => ["createdAt", r.providerCreatedAt, r.legacyId]) };
}
