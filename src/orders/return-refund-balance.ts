import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { claimsReturnedUnits } from "../returns/claims.ts";
import type { Queryable } from "../db/client.ts";
import { sumMinor } from "../money/paid-units.ts";
import { govRequests, refundLines, refundPlans, refunds, returnExchangeLines, returnLines, returns } from "../db/schema.ts";

export async function liveDirectRefundLines(db: Queryable, orgId: string, orderId: string) {
  return db.select({
    refundId: refundLines.refundId, lineId: refundLines.orderLineId, restockType: refundLines.restockType, quantity: refundLines.quantity, createdAt: refunds.createdAt,
    amount: refundLines.amountMinor, subtotal: refundLines.subtotalMinor, tax: refundLines.taxMinor,
  }).from(refundLines).innerJoin(refunds, and(eq(refunds.orgId, refundLines.orgId), eq(refunds.id, refundLines.refundId)))
    .where(and(eq(refundLines.orgId, orgId), eq(refundLines.orderId, orderId), inArray(refunds.status, ["succeeded", "pending"])))
    .orderBy(asc(refunds.createdAt), asc(refunds.id));
}

export async function activeReturnLines(db: Queryable, orgId: string, orderId: string, exchangesOnly = false) {
  const exchange = sql<boolean>`exists (select 1 from ${returnExchangeLines} where ${returnExchangeLines.orgId} = ${returnLines.orgId}
    and ${returnExchangeLines.returnId} = ${returnLines.returnId})`;
  return db.select({ line: returnLines, createdAt: returns.createdAt, exchange }).from(returnLines)
    .innerJoin(returns, and(eq(returns.orgId, returnLines.orgId), eq(returns.id, returnLines.returnId)))
    .where(and(eq(returnLines.orgId, orgId), eq(returnLines.orderId, orderId), claimsReturnedUnits, exchangesOnly ? exchange : undefined))
    .orderBy(asc(returns.createdAt), asc(returnLines.id));
}

/**
 * What each returned line is credited when a return's refund of `amount` is asked (cm__gov_requests.return_line_amounts). A line's
 * own restocking fee comes off that line. Whatever else the return keeps back as a whole (its shipping fee, an exchange's items) is shared over the
 * lines in proportion to what each has left after its fee; the odd cents go to the largest remainders, then by line id. The same lines give the
 * same credits whatever order they come in, so refunds/create splits each line's tax from that line's own credit (events/shopify/orders.ts).
 */
export function allocateReturnRefund(amount: bigint, lines: readonly { lineId: string; left: bigint; fee: bigint }[]): Record<string, bigint> {
  const out: Record<string, bigint> = {};
  if (amount <= 0n) return out;
  const byId = [...lines].sort((a, b) => (a.lineId < b.lineId ? -1 : a.lineId > b.lineId ? 1 : 0))
    .map((l) => ({ id: l.lineId, left: l.left, net: l.left > l.fee ? l.left - l.fee : 0n }));
  const total = byId.reduce((sum, l) => sum + l.net, 0n);
  if (amount >= total) {
    // All of every line's value less its fee. Anything above that (the caller's cap keeps the fees back, so it does not happen) fills lines to their value, by id.
    let extra = amount - total;
    for (const l of byId) {
      const room = l.left - l.net;
      const more = extra < room ? extra : room;
      extra -= more;
      if (l.net + more > 0n) out[l.id] = l.net + more;
    }
    return out;
  }
  const shares = byId.map((l) => ({ id: l.id, credit: (amount * l.net) / total, rest: (amount * l.net) % total }));
  let odd = amount - shares.reduce((sum, s) => sum + s.credit, 0n);
  for (const s of [...shares].sort((a, b) => (a.rest === b.rest ? (a.id < b.id ? -1 : 1) : a.rest > b.rest ? -1 : 1))) {
    if (odd === 0n) break;
    s.credit += 1n;
    odd -= 1n;
  }
  for (const s of shares) if (s.credit > 0n) out[s.id] = s.credit;
  return out;
}

/** Divide the surviving tender credit among its original lines, rounding cumulatively. */
export function shareCredit(lines: Record<string, string>, credited: bigint, total: bigint): Map<string, bigint> {
  const result = new Map<string, bigint>();
  if (total <= 0n || credited <= 0n) return result;
  let cumulative = 0n;
  let previous = 0n;
  for (const [lineId, amount] of Object.entries(lines).sort(([a], [b]) => a.localeCompare(b))) {
    cumulative += BigInt(amount);
    const allocated = (cumulative < total ? cumulative : total) * credited / total;
    result.set(lineId, allocated - previous);
    previous = allocated;
  }
  return result;
}

export async function returnRefundClaims(db: Queryable, orgId: string, orderId: string) {
  const rows = await db.select({
    id: govRequests.id, status: govRequests.status, executor: govRequests.executor, params: govRequests.params, lines: govRequests.returnLineAmounts, createdAt: govRequests.createdAt,
    // A committed plan has already booked the gift credit. Only a live Stripe share still counts, and it may be paid from more than one payment:
    // the first leg's row has the request's id and each later leg's row is named in the plan's allocation.
    committed: sql<string | null>`(select (p.committed_minor + coalesce((select sum(f.amount_minor) from ${refunds} f where f.org_id = p.org_id and f.order_id = p.order_id
        and f.status <> 'failed' and (f.id = p.request_id or f.id::text in (select a ->> 'refundId' from jsonb_array_elements(coalesce(p.result -> 'allocation', '[]'::jsonb)) a))), 0))::text
      from ${refundPlans} p where p.org_id = cm__gov_requests.org_id and p.request_id = cm__gov_requests.id)`,
  }).from(govRequests).where(and(eq(govRequests.orgId, orgId), eq(govRequests.action, "cm.payment.refund"),
    // A request names the order by id, number or legacy id (BASE0's Base requests use the number), so it is found by its return.
    sql`${govRequests.params} ? 'returnId' and (${govRequests.params} ->> 'idOrNumber' = ${orderId} or ${govRequests.params} ->> 'returnId' in
      (select ${returns.id}::text from ${returns} where ${returns.orgId} = ${orgId} and ${returns.orderId} = ${orderId}))`)).orderBy(asc(govRequests.createdAt), asc(govRequests.id));
  return rows.flatMap((r) => {
    const params = r.params as { returnId: string; amountMinor: number };
    const requested = BigInt(params.amountMinor);
    // BASE0: an outcome_unknown or closed request may still have moved money (a local close cannot tell), so it keeps its claim.
    const live = ["pending", "approved", "executed", "outcome_unknown", "closed"].includes(r.status);
    const amountMinor = r.committed !== null ? BigInt(r.committed) : live ? requested : 0n;
    if (!amountMinor) return [];
    return [{
      requestId: r.id, returnId: params.returnId, status: r.status, createdAt: r.createdAt.toISOString(), amountMinor,
      // A refund Base runs is held on the order by baseRefundHeldMinor, not here, so it is not counted twice.
      reservedMinor: r.committed === null && r.executor !== "base" ? amountMinor : 0n,
      lines: shareCredit(r.lines ?? {}, amountMinor, requested),
    }];
  });
}

/**
 * A refund's lines belong to its first row (the request's id). When that row is gone or failed, the lines follow the money that actually left: the
 * gift share, and every later Stripe leg that has not failed. A plan whose first leg failed but whose second paid still has those lines credited
 * for the second leg's share, so the same units cannot be refunded again in full.
 */
export async function failedSplitRefundLines(db: Queryable, orgId: string, orderId: string) {
  const plans = await db.select({
    requestId: refundPlans.requestId, result: refundPlans.result, gift: refundPlans.committedMinor, stripe: sql<bigint>`${refundPlans.stripeMinor}`.mapWith(refundPlans.stripeMinor), createdAt: refundPlans.createdAt,
  }).from(refundPlans)
    .where(and(eq(refundPlans.orgId, orgId), eq(refundPlans.orderId, orderId),
      sql`${refundPlans.stripeMinor} > 0 and ${refundPlans.result} ? 'refundLineItems'
        and not exists (select 1 from ${refunds} f where f.org_id = ${refundPlans.orgId} and f.id = ${refundPlans.requestId} and f.status <> 'failed')`));
  if (!plans.length) return [];
  const live = await db.select({ id: refunds.id, amount: refunds.amountMinor }).from(refunds)
    .where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, orderId), ne(refunds.status, "failed"), isNull(refunds.giftTransactionId)));
  const liveAmount = new Map(live.map((r) => [r.id, r.amount]));
  return plans.flatMap((p) => {
    // Later legs are named in the allocation by their refund id; a leg that is still live (pending or succeeded) has paid, or is about to.
    const laterLegs = (p.result.allocation as { tender: string; refundId?: string }[] | undefined ?? [])
      .map((a) => (a.tender === "stripe" && a.refundId ? liveAmount.get(a.refundId) ?? 0n : 0n));
    const paid = sumMinor(p.gift, ...laterLegs);
    if (paid <= 0n) return [];
    const lines = p.result.refundLineItems as { lineItemId: string; restockType?: string; quantity: number; subtotalMinor: string; amountMinor?: string; taxMinor: string }[];
    const amounts = Object.fromEntries(lines.map((l) => [l.lineItemId, String(BigInt(l.amountMinor ?? l.subtotalMinor) + BigInt(l.taxMinor))]));
    const shares = shareCredit(amounts, paid, p.gift + p.stripe);
    return lines.map((l) => ({ lineId: l.lineItemId, restockType: l.restockType, quantity: l.quantity, createdAt: p.createdAt, amount: shares.get(l.lineItemId) ?? 0n }));
  });
}

export async function directRefundsForReturn(db: Queryable, orgId: string, orderId: string) {
  const live = await liveDirectRefundLines(db, orgId, orderId);
  const failed = await failedSplitRefundLines(db, orgId, orderId);
  return [
    ...live.map((r) => ({ lineId: r.lineId, restockType: r.restockType, quantity: r.quantity, createdAt: r.createdAt, amount: r.amount + r.tax })),
    ...failed.filter((r) => r.amount > 0n),
  ].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}
