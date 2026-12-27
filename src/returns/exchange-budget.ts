// What an exchange holds for its items, what each return may draw from it, and what a line is worth. Shared by the return refund caps (store.ts) and by an order edit that takes an exchange item off.
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import { orderLines, returnLines, returnSettlements, returns } from "../db/schema.ts";
import type { returnRefundClaims } from "../orders/return-refund-balance.ts";
import { lineValue } from "../orders/paid-units.ts";
import { orderedQuantity } from "../orders/state.ts";
import { claimsReturnedUnits } from "./claims.ts";
import { computeRestockingFee } from "./policy.ts";
import type { OrderLineRow } from "./store.ts";

export { lineValue };

type ClaimRows = Awaited<ReturnType<typeof returnRefundClaims>>;

const add = (to: Map<string, bigint>, key: string, amount: bigint) => to.set(key, (to.get(key) ?? 0n) + amount);
const sum = (values: Iterable<bigint>) => { let n = 0n; for (const v of values) n += v; return n; };

/**
 * The money an order holds for each exchange's items, and what each return may draw from it.
 *
 * An exchange's budget is the balance the customer paid for its items, plus what its own returned items were worth once received (less their
 * restocking fees and the return shipping fee), less what it paid back in cash; never more than the items cost. A line an exchange added
 * (`added_by_return_id`) is refunded from this and nothing else, so a new item is not paid back with money for an original that never arrived.
 *
 * The budget goes to whichever return takes it first, whatever order the returns were made, received or refunded in: a return's room on an
 * exchange is the budget less the money every other return has already taken from it. A plain return takes what it asked for in cash on the
 * exchange's items. An exchange that returned them takes what it, and every return beneath it, paid out beyond its own money (its balance paid and
 * the placed items it got back), its items' restocking fees with it. An order edit that took an exchange's item off takes the value it removed (the
 * edit offers that back, up to what the exchange held). Everything is read from the order's rows as they are now; the oldest-first walk only values
 * received units (and decides which exchange a later one draws on), it never decides who is paid first.
 *
 * `room` is each return's room on each exchange; `left` is what each exchange holds less everything taken from it (below 0 when more was taken).
 */
export async function exchangeBudgets(db: Queryable, orgId: string, orderId: string, claims: ClaimRows) {
  const rets = await db.select({
    id: returns.id, exchangeTotal: returns.exchangeTotalMinor, shippingFee: returns.returnShippingFeeMinor,
    exchange: sql<boolean>`(${returns.exchangeTotalMinor} > 0 or exists
      (select 1 from ${orderLines} x where x.org_id = ${returns.orgId} and x.added_by_return_id = ${returns.id}))`,
  }).from(returns).where(and(eq(returns.orgId, orgId), eq(returns.orderId, orderId), claimsReturnedUnits)).orderBy(asc(returns.createdAt), asc(returns.id));
  const room = new Map<string, Map<string, bigint>>();
  const left = new Map<string, bigint>();
  if (!rets.length) return { room, left };
  const ids = rets.map((r) => r.id);
  const lines = await db.select({ id: returnLines.id, returnId: returnLines.returnId, orderLineId: returnLines.orderLineId, received: returnLines.receivedQuantity, feePercent: returnLines.restockingFeePercent })
    .from(returnLines).where(and(eq(returnLines.orgId, orgId), inArray(returnLines.returnId, ids)));
  const paid = await db.select({ returnId: returnSettlements.returnId, amount: sql<string>`sum(${returnSettlements.amountMinor})::text` }).from(returnSettlements)
    .where(and(eq(returnSettlements.orgId, orgId), inArray(returnSettlements.returnId, ids), eq(returnSettlements.direction, "charge"), eq(returnSettlements.status, "succeeded")))
    .groupBy(returnSettlements.returnId);
  const items = await db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, orderId)));
  const lineOf = new Map(items.map((l) => [l.id, l]));
  const paidOf = new Map(paid.map((p) => [p.returnId, BigInt(p.amount)]));

  /** Each return's received units: what they are worth, the exchange that added their line (null for a placed line) and their restocking fee. */
  const received = new Map<string, { source: string | null; value: bigint; feePercent: number }[]>();
  const counted = new Map<string, number>();
  for (const r of rets) {
    const own: { source: string | null; value: bigint; feePercent: number }[] = [];
    for (const l of lines.filter((x) => x.returnId === r.id && x.received > 0).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
      const line = lineOf.get(l.orderLineId);
      if (!line || line.addedByEditId) continue;
      const previous = counted.get(line.id) ?? 0;
      const next = Math.min(orderedQuantity(line), previous + l.received);
      counted.set(line.id, next);
      own.push({ source: line.addedByReturnId, value: lineValue(line, next) - lineValue(line, previous), feePercent: Number(l.feePercent) });
    }
    received.set(r.id, own);
  }

  /** What each return asked for in cash, in all and on each exchange's items. */
  const cash = new Map<string, bigint>();
  const cashOn = new Map<string, Map<string, bigint>>();
  for (const c of claims) {
    add(cash, c.returnId, c.amountMinor);
    for (const [lineId, amount] of c.lines) {
      const source = lineOf.get(lineId)?.addedByReturnId;
      if (!source) continue;
      if (!cashOn.has(c.returnId)) cashOn.set(c.returnId, new Map());
      add(cashOn.get(c.returnId)!, source, amount);
    }
  }

  /** The money taken from each exchange, by the return that took it. Youngest first, so what lies beneath an exchange is known before it is. */
  const taken = new Map<string, Map<string, bigint>>();
  const take = (source: string, by: string, amount: bigint) => {
    if (amount <= 0n) return;
    if (!taken.has(source)) taken.set(source, new Map());
    add(taken.get(source)!, by, amount);
  };
  for (const line of items) {
    if (!line.addedByReturnId || line.editedQuantity === null || line.editedQuantity >= line.quantity) continue;
    const asPlaced = { ...line, editedQuantity: null, editDiscountMinor: 0n };
    take(line.addedByReturnId, `edit:${line.id}`, lineValue(asPlaced, line.quantity) - lineValue(asPlaced, line.editedQuantity));
  }
  for (const r of [...rets].reverse()) {
    if (!r.exchange) {
      // A plain return of an exchange's items takes what it asked for in cash and keeps its restocking fee, both out of the exchange's money:
      // a fee on a unit that was received is the shop's whether or not the rest has been paid yet, so it is not left for another return to take.
      const fees = new Map<string, bigint>();
      for (const p of received.get(r.id) ?? []) if (p.source) add(fees, p.source, computeRestockingFee(p.value, p.feePercent));
      for (const source of new Set([...(cashOn.get(r.id)?.keys() ?? []), ...fees.keys()])) take(source, r.id, (cashOn.get(r.id)?.get(source) ?? 0n) + (fees.get(source) ?? 0n));
      continue;
    }
    const own = received.get(r.id) ?? [];
    const placed = own.filter((p) => p.source === null).reduce((n, p) => n + p.value - computeRestockingFee(p.value, p.feePercent), 0n);
    const ownMoney = (paidOf.get(r.id) ?? 0n) + placed - (own.some((p) => p.value > 0n) ? r.shippingFee : 0n);
    const beyond = (cash.get(r.id) ?? 0n) + sum(taken.get(r.id)?.values() ?? []) - ownMoney;
    if (beyond <= 0n) continue;
    const bySource = new Map<string, { value: bigint; fee: bigint }>();
    for (const p of own) {
      if (!p.source) continue;
      const s = bySource.get(p.source) ?? { value: 0n, fee: 0n };
      bySource.set(p.source, { value: s.value + p.value, fee: s.fee + computeRestockingFee(p.value, p.feePercent) });
    }
    // With items from more than one exchange, all of it is counted against each: never less than any of them gave.
    for (const [source, s] of bySource) take(source, r.id, beyond + s.fee < s.value ? beyond + s.fee : s.value);
  }

  const budget = new Map<string, bigint>();
  const roomOn = (by: string, source: string) => {
    const others = sum(taken.get(source)?.values() ?? []) - (taken.get(source)?.get(by) ?? 0n);
    const held = budget.get(source) ?? 0n;
    return held > others ? held - others : 0n;
  };
  for (const r of rets) {
    if (!r.exchange) continue;
    const draw = new Map<string, bigint>();
    let worth = 0n;
    let credit = 0n;
    for (const p of received.get(r.id) ?? []) {
      let value = p.value;
      if (p.source) {
        const room = draw.get(p.source) ?? roomOn(r.id, p.source);
        if (value > room) value = room;
        draw.set(p.source, room - value);
      }
      worth += value;
      // The fee is on what the unit is worth, not on what the exchange's money has room for.
      const fee = computeRestockingFee(p.value, p.feePercent);
      credit += value > fee ? value - fee : 0n;
    }
    if (worth > 0n) credit -= r.shippingFee;
    const out = cash.get(r.id) ?? 0n;
    const held = (paidOf.get(r.id) ?? 0n) + (credit > out ? credit - out : 0n);
    budget.set(r.id, held < r.exchangeTotal ? held : r.exchangeTotal);
  }
  for (const r of rets) room.set(r.id, new Map([...budget.keys()].map((source) => [source, roomOn(r.id, source)])));
  for (const [source, held] of budget) left.set(source, held - sum(taken.get(source)?.values() ?? []));
  return { room, left };
}
