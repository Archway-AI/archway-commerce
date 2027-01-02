import { and, eq, inArray, sql } from "drizzle-orm";
import { isMarketOrder, shopRefundMoney } from "../money/shopify.ts";
import type { RefundMoneyPart } from "../money/shopify.ts";
import type { Queryable } from "../db/client.ts";
import { govRequests, refundPlans, returnLines, returns } from "../db/schema.ts";
import type { orders, paymentTransactions, refundLines, refunds } from "../db/schema.ts";
import { minorAsNumber, multiplyMinor, positiveMinor, shareMinor, subtractMinor, sumMinor } from "../money/money.ts";
import { refundExcess, statedBeyondPaid } from "./imported-refunds.ts";
import { shareCredit } from "./return-refund-balance.ts";
import type { LineState } from "./state.ts";

type OrderRow = typeof orders.$inferSelect;
type RefundRow = typeof refunds.$inferSelect;
type TransactionRow = typeof paymentTransactions.$inferSelect;

export function refundPlansOf({ db, orgId }: { db: Queryable; orgId: string }, orderId: string) {
  return db.select({ requestId: refundPlans.requestId, result: refundPlans.result }).from(refundPlans)
    .where(and(eq(refundPlans.orgId, orgId), eq(refundPlans.orderId, orderId)));
}

/**
 * The refund requests of a return (cm.payment.refund with a returnId) behind this order's refunds, found by request id: a governed refund's key
 * (cm__refund_plans) or the Base request a refund row names. Each keeps what it credited each returned line (return_line_amounts, db/0713), fixed
 * when it was asked, and the return's line quantities. A refund made some other way has none.
 */
type ReturnRefund = { requestId: string; requestedMinor: bigint; lines: Record<string, string>; returnedQuantity: Map<string, number> };
export type OrderReturnRefunds = { links: Map<string, string>; allocations: ReturnRefund[] };

export async function returnRefundsByOrderIds(
  db: Queryable,
  orgId: string,
  idsByOrder: ReadonlyMap<string, readonly string[]>,
): Promise<Map<string, OrderReturnRefunds>> {
  const allowedByOrder = new Map<string, Set<string>>();
  const allIds = new Set<string>();
  for (const [orderId, ids] of idsByOrder) {
    if (!ids.length) continue;
    const set = new Set(ids);
    allowedByOrder.set(orderId, set);
    for (const id of set) allIds.add(id);
  }
  const out = new Map<string, OrderReturnRefunds>();
  if (!allIds.size) return out;
  const orderIds = [...allowedByOrder.keys()];
  const requests = await db.select({
    orderId: returns.orderId, id: govRequests.id, returnId: returns.id, params: govRequests.params, lines: govRequests.returnLineAmounts,
  }).from(govRequests)
    .innerJoin(returns, and(
      eq(returns.orgId, govRequests.orgId),
      inArray(returns.orderId, orderIds),
      sql`${returns.id}::text = ${govRequests.params} ->> 'returnId'`,
    ))
    .where(and(eq(govRequests.orgId, orgId), inArray(govRequests.id, [...allIds]), eq(govRequests.action, "cm.payment.refund")));
  const byOrder = new Map<string, { links: Map<string, string>; found: { id: string; returnId: string; requestedMinor: bigint; lines: Record<string, string> }[] }>();
  const returnIds = new Set<string>();
  for (const r of requests) {
    if (!allowedByOrder.get(r.orderId)?.has(r.id)) continue;
    let bucket = byOrder.get(r.orderId);
    if (!bucket) byOrder.set(r.orderId, (bucket = { links: new Map(), found: [] }));
    bucket.links.set(r.id, r.returnId);
    const params = r.params as { amountMinor?: unknown };
    if (typeof params.amountMinor === "number" && r.lines && Object.keys(r.lines).length) {
      bucket.found.push({ id: r.id, returnId: r.returnId, requestedMinor: BigInt(params.amountMinor), lines: r.lines });
      returnIds.add(r.returnId);
    }
  }
  const returned = returnIds.size
    ? await db.select({ returnId: returnLines.returnId, orderLineId: returnLines.orderLineId, quantity: returnLines.quantity })
      .from(returnLines)
      .where(and(eq(returnLines.orgId, orgId), inArray(returnLines.orderId, orderIds), inArray(returnLines.returnId, [...returnIds])))
    : [];
  const returnedByReturn = Map.groupBy(returned, (l) => l.returnId);
  for (const [oid, bucket] of byOrder) {
    const allocations = bucket.found.map((f) => {
      const returnedQuantity = new Map<string, number>();
      for (const l of returnedByReturn.get(f.returnId) ?? []) {
        returnedQuantity.set(l.orderLineId, (returnedQuantity.get(l.orderLineId) ?? 0) + l.quantity);
      }
      return { requestId: f.id, requestedMinor: f.requestedMinor, lines: f.lines, returnedQuantity };
    });
    out.set(oid, { links: bucket.links, allocations });
  }
  return out;
}

export async function returnRefundsOf(ctx: { db: Queryable; orgId: string }, orderId: string, rows: RefundRow[], plans: { requestId: string }[]): Promise<OrderReturnRefunds> {
  const ids = [...new Set([...plans.map((p) => p.requestId), ...rows.flatMap((r) => (r.baseRefundRequestId ? [r.baseRefundRequestId] : []))])];
  if (!ids.length) return { links: new Map(), allocations: [] };
  return (await returnRefundsByOrderIds(ctx.db, ctx.orgId, new Map([[orderId, ids]]))).get(orderId) ?? { links: new Map(), allocations: [] };
}

/**
 * The refunds of an order. A refund is one cm__refunds row, except a governed refund request (cm__refund_plans), which is one refund however many
 * tenders it paid back: its Stripe legs (the request's own row and the legs its allocation names) and its gift card credits (the refund transactions
 * the request booked). `key` is the request's id (or the row's); `anchor` is the row its lines hang on (the request's row, else its first gift card
 * credit), and the refund's id is derived from it as from any refund row.
 */
export type RefundGroup = { key: string; anchor: RefundRow; rows: RefundRow[] };
/** Both a governed plan and a Base leg may identify the request. Never infer a return from the order or amount. */
export function refundRequestIds(group: RefundGroup) {
  return [group.key, ...group.rows.flatMap(row => row.baseRefundRequestId ? [row.baseRefundRequestId] : [])];
}

export function refundGroups(
  rows: RefundRow[], lines: { refundId: string }[], plans: { requestId: string; result: Record<string, unknown> }[], txs: TransactionRow[],
): RefundGroup[] {
  const requestOf = new Map<string, string>();
  for (const plan of plans) {
    const legs = ((plan.result as { allocation?: { refundId?: string }[] }).allocation ?? []).flatMap((a) => (a.refundId ? [a.refundId] : []));
    const gifts = new Set(txs.filter((t) => t.kind === "refund" && (t.provider === "gift_card" || t.provider === "store_credit") && t.providerEventId === plan.requestId).map((t) => t.id));
    for (const r of rows) {
      if (r.id === plan.requestId || legs.includes(r.id) || (r.giftTransactionId !== null && gifts.has(r.giftTransactionId))) requestOf.set(r.id, plan.requestId);
    }
  }
  const groups = new Map<string, RefundRow[]>();
  for (const r of rows) {
    const key = requestOf.get(r.id) ?? r.id;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return [...groups].map(([key, members]) => ({
    key, anchor: members.find((r) => r.id === key) ?? members.find((r) => lines.some((l) => l.refundId === r.id)) ?? members[0], rows: members,
  }));
}

type RefundLinePart = RefundMoneyPart & {
  key: string; orderLineId: string; quantity: number; locationId: string | null; restockType: string;
};

export function refundParts(
  order: OrderRow, g: RefundGroup, storedLines: (typeof refundLines.$inferSelect)[],
  states: readonly Pick<LineState, "line">[], returnRefunds: ReturnRefund[],
) {
  const ids = new Set(g.rows.map((r) => r.id));
  const counted = g.rows.some((r) => r.status !== "failed") ? g.rows.filter((r) => r.status !== "failed") : g.rows;
  const recorded = storedLines.filter((rl) => ids.has(rl.refundId));
  // A line written before refunds kept a subtotal and tax (db/0710) has only the amount paid back for it.
  // An imported refund that kept a fee shows what it stated it gave back: its lines' tax and its freight and tax beyond what it paid
  // (src/orders/imported-refunds.ts), the fee a discrepancy (Codex IMPREV5 #1). A native refund has none.
  const beyond = order.source !== null ? g.rows.flatMap((r) => statedBeyondPaid(order.shopifyHistory).get(r.stripeRefundId ?? "") ?? []) : [];
  const lineBeyond = (id: string) => sumMinor(beyond.map((b) => b.lines[id] ?? 0n));
  const part = (rl: (typeof recorded)[number]) => (rl.subtotalMinor === 0n && rl.taxMinor === 0n ? { subtotal: rl.amountMinor, tax: 0n }
    : { subtotal: rl.subtotalMinor, tax: sumMinor([rl.taxMinor, lineBeyond(rl.orderLineId)]) });
  const amount = sumMinor(counted.flatMap((r) => [r.amountMinor, refundExcess(order, r.stripeRefundId)]));
  let lines: RefundLinePart[] = recorded.map((rl) => ({
    key: `${rl.refundId}:${rl.orderLineId}`, orderLineId: rl.orderLineId, quantity: rl.quantity, locationId: rl.locationId,
    restockType: rl.restockType === "NO_RESTOCK" && rl.restock ? "return" : rl.restockType.toLowerCase(), ...part(rl),
  }));
  // A return's refund writes no cm__refund_lines: its lines are what its request credited each returned line, scaled as the books scale them
  // (returnRefundClaims) to what this refund paid back. Each credit is split into subtotal and tax as its order line is, the subtotal taking the
  // rounding; its quantity is the units the credit covers, at least one and at most what was returned. A fee kept back (a restocking fee) is
  // the credit falling short of the line's value, as on a partial line refund.
  const requests = refundRequestIds(g);
  const ret = recorded.length ? undefined : returnRefunds.find((r) => requests.includes(r.requestId));
  if (ret) {
    lines = [...shareCredit(ret.lines, amount, ret.requestedMinor)].flatMap(([orderLineId, credit]) => {
      const s = states.find((x) => x.line.id === orderLineId);
      if (!s || credit <= 0n) return [];
      const l = s.line;
      const gross = sumMinor([subtractMinor(multiplyMinor(l.unitPriceMinor, BigInt(l.quantity)), l.discountMinor), l.taxMinor]);
      const tax = gross > 0n ? shareMinor(credit, l.taxMinor, gross) : 0n;
      const unit = gross > 0n ? shareMinor(sumMinor([gross, BigInt(l.quantity - 1)]), 1n, BigInt(l.quantity)) : 0n;
      const covers = unit > 0n ? minorAsNumber(shareMinor(subtractMinor(sumMinor([credit, unit]), 1n), 1n, unit)) : 1;
      const quantity = Math.max(1, Math.min(covers, ret.returnedQuantity.get(orderLineId) ?? l.quantity, l.quantity));
      return [{ key: `${g.key}:${orderLineId}`, orderLineId, quantity, locationId: null, restockType: "return", subtotal: subtractMinor(credit, tax), tax }];
    });
  }
  const duty = sumMinor(counted.map((r) => r.dutyMinor));
  const importTax = sumMinor(counted.map((r) => r.importTaxMinor));
  const shipping = sumMinor([...counted.map((r) => r.shippingMinor), ...beyond.map((b) => b.shipping)]);
  const lineTax = sumMinor(lines.map((line) => line.tax));
  const refundTax = sumMinor([...counted.map((r) => r.taxMinor), importTax, ...beyond.map((b) => b.tax)]);
  const otherTax = positiveMinor(subtractMinor(refundTax, lineTax));
  const unexplained = subtractMinor(amount, ...lines.flatMap((line) => [line.subtotal, line.tax]), shipping, otherTax, duty);
  return {
    amount, lines,
    duty: { subtotal: duty, tax: 0n },
    shipping: { subtotal: shipping, tax: shipping > 0n ? otherTax : 0n },
    adjustment: { subtotal: unexplained, tax: shipping > 0n ? 0n : otherTax },
  };
}

export function marketRefundLedger(
  order: OrderRow, groups: readonly RefundGroup[], lines: (typeof refundLines.$inferSelect)[],
  states: readonly Pick<LineState, "line">[], returns: ReturnRefund[], txRows: TransactionRow[],
) {
  if (!isMarketOrder(order)) return null;
  const entries = groups.map((group) => {
    const pending = group.rows.filter((row) => row.status === "pending");
    return {
      key: group.key,
      live: group.rows.some((r) => r.status === "succeeded"),
      pending: pending.length ? { amount: sumMinor(pending.map((r) => r.amountMinor)), tax: sumMinor(pending.map((r) => sumMinor([r.taxMinor, r.importTaxMinor]))) } : undefined,
      ...refundParts(order, group, lines, states, returns),
      transactions: refundTransactions(group, txRows),
    };
  });
  return { parts: new Map(entries.map((entry) => [entry.key, entry])), shop: shopRefundMoney(order, entries)! };
}

function matchesTender(row: RefundRow, tx: TransactionRow) {
  if (tx.kind !== "refund") return false;
  // Gift and store credits share the request ID with the first card leg. Only their own transaction identifies them.
  if (row.giftTransactionId !== null) return tx.id === row.giftTransactionId;
  if (tx.provider === "gift_card" || tx.provider === "store_credit") return false;
  if (row.paymentProvider === "paypal" || row.paymentProvider === "braintree") {
    return tx.provider === row.paymentProvider && row.providerRefundId !== null &&
      tx.providerObjectId === row.providerRefundId && tx.providerPaymentId === row.providerPaymentId &&
      tx.providerAccountId === row.providerAccountId && tx.merchantAccountId === row.merchantAccountId;
  }
  return (row.stripeRefundId !== null && tx.stripeObjectId === row.stripeRefundId) || tx.providerEventId === row.id;
}

export function refundTransactions(group: Pick<RefundGroup, "rows">, txs: TransactionRow[]) {
  // A provider may report an older event time on a later status change. Prefer the ledger's write order.
  const latest = new Map<string, TransactionRow>();
  for (const t of txs) {
    if (t.kind !== "refund" || !group.rows.some(row => matchesTender(row, t))) continue;
    const key = t.stripeObjectId ?? t.id;
    const previous = latest.get(key);
    if (previous?.writeSeq != null && t.writeSeq != null && previous.writeSeq > t.writeSeq) continue;
    latest.delete(key);
    latest.set(key, t);
  }
  return [...latest.values()];
}

/** Reconstruct the legs visible at a return transition. Refund status is mutable, transaction history is append-only. */
export function refundHistoryAt(rows: RefundRow[], transactions: TransactionRow[], seq: bigint | null, time: Date) {
  const visible = (row: RefundRow | TransactionRow) =>
    seq !== null && row.writeSeq !== null ? row.writeSeq < seq : row.createdAt <= time;
  const txRows = transactions.filter(visible);
  const historical = rows.filter(visible).flatMap(row => {
    const [leg] = refundTransactions({ rows: [row] }, txRows);
    if (leg) return [{ ...row, status: leg.status }];
    // A reservation without a booked transaction can disappear on immediate rejection.
    // Keep legacy credits with a provider reference but no transaction history.
    if (row.writeSeq !== null || (!row.giftTransactionId && !row.stripeRefundId && !row.providerRefundId)) return [];
    return transactions.some(t => matchesTender(row, t)) ? [] : [row];
  });
  return { rows: historical, txRows };
}
