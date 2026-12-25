// What an order edit leaves to settle, and how it is settled.
//
// The balance is never stored as a state; it is read (`outstanding`, from `moneyTimeline`): the order's current total (as placed, plus every edit)
// less what the customer has paid net of refunds, where a refund counts only as far as it settled what an edit left the shop owing. Positive: the
// customer owes it, and it is collected. Negative: the shop may refund it, through the existing cm.payment.refund (a refund this module does not
// make). A refund with nothing to settle (goodwill, an item, a cancellation) gives money back without lowering the price, and is never money the
// customer owes; the one exception is a late Base refund (see moneyTimeline).
//
//   payment link   a Stripe Checkout session for exactly the amount owed, whose metadata names the order and the edit. Made after the commit,
//                  never inside a transaction. When the customer pays, the webhook lands here (settleEditPayment) and the money is recorded.
//   mark as paid   a person took the money another way (cash, bank transfer): the same record, with who said so.
//
// Either way the money enters the books as a succeeded `sale` transaction and `captured_minor`, so the invariants that tie them together hold.
import { randomUUIDv7 } from "node:crypto";
import { and, eq, gt, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import type Stripe from "stripe";
import { UserError, WriteError } from "../admin/input.ts";
import type { CheckoutDeps } from "../checkout/config.ts";
import { tagMetadata } from "../checkout/environment.ts";
import { paymentIntentOf } from "../checkout/orders.ts";
import type { EventCtx, SessionLike } from "../checkout/orders.ts";
import { assertStripeRoute } from "../payments/events.ts";
import { findSessionByRequest, idempotencyMismatch, LATE_RETRY_MESSAGE, refusedByStripe, REQUEST_METADATA, sessionExpiry, STRIPE_CLIENT_CALL } from "../checkout/stripe.ts";
import type { StripePort } from "../checkout/stripe.ts";
import { sha256 } from "../customer/crypto.ts";
import { withTx } from "../db/client.ts";
import type { Db, Queryable, Tx } from "../db/client.ts";
import { editTaxTransfers, orderEditTaxPayments, orderEdits, orderLines, orders, paymentTransactions, refundLines, refunds, returnLines } from "../db/schema.ts";
import type { OrderEditChange } from "../db/schema.ts";
import { negateMinor, shareMinorRounded, subtractMinor, sumMinor } from "../money/money.ts";
import { lineValue } from "../returns/store.ts";
import { assessOrder } from "./risk.ts";
import { logger } from "../ops/log.ts";
import { baseRefundReservations } from "./base-refund-reservation.ts";
import { lockOrder, orderPayload, queueEvent } from "./common.ts";
import type { OrderRow } from "./common.ts";
import { currentTotal } from "./edit.ts";
import { absorbedValue, liveEdits } from "./paid-units.ts";
import { recordStripeSale } from "./payment-intents.ts";
import { requireStripeChargeCurrency } from "./payment-currency.ts";
import { liveDirectRefundLines } from "./return-refund-balance.ts";

export type EditPayment = Pick<CheckoutDeps, "publicUrl" | "storefrontUrl" | "tag">;
const LINK_LIFETIME_S = 24 * 3600 - 60;

/**
 * The order's money in the order it happened: edits, payments and every refund, in the order the order's lock let them through (write_seq, one
 * sequence for all of them; time is never compared, see timelineMoney). A Base refund counts in full from its request, with the request's return: its booked legs and its unbooked
 * remainder are one refund.
 *
 *   credit   what the customer paid beyond what the order costs: a refund settles it first.
 *   spent    credit that an edit spent on lines it added, per line. An edit takes its lines off first (their money is credit), then adds (the
 *            additions spend that credit), so a swap in one edit spends what the same swap in two edits does. Taking an added line off again,
 *            or returning it, gives back what was spent on it. A cancelled order keeps nothing, so nothing is spent.
 *   room     paid money that is neither credit nor spent, less what was refunded: a refund may take it as goodwill.
 *   refunded every refund, a return's too.
 * A refund may take up to the money received less earlier refunds (Shopify's cap, refundableOrderBalance). A person's refund (admin, API) or a
 * refund made in Stripe's dashboard that takes more than credit + room books no debt: the order is flagged when it is booked
 * (flagRefundBeyondEdits). A Base refund asked after the spend is the same: what it takes beyond credit + room is flagged, nothing owed
 * (`beyond`). Only a late Base refund differs: of the credit the order had when Base was asked, what an edit spent before the refund was
 * recorded is owed (`shortfalls`). Base paid it before Commerce could check it. Both are flagged when the refund is recorded.
 *
 * Three rules from OWEDFIX1/OWEDFIX2 (owedAfter states them on their own):
 *   - after every event the credit is at most what the customer has net paid at that point, so a credit they no longer have is never carried
 *     into the next edit;
 *   - a legacy cut that absorbed a refund by item (paid-units.ts) counts as settled while that refund is live;
 *   - a row with no write_seq (db/0732 numbered every older row; only a historic refund found later has none) counts after the placement
 *     payments that funded it and before every other row, and among such rows a refund counts after every edit, so it settles the edit's
 *     credit.
 */
async function moneyTimeline(db: Queryable, order: OrderRow) {
  const booked = await db.select({ id: refunds.id, amount: refunds.amountMinor, status: refunds.status, returnId: refunds.returnId, seq: refunds.writeSeq,
    shipping: refunds.shippingMinor, tax: refunds.taxMinor, duty: refunds.dutyMinor, importTax: refunds.importTaxMinor, fee: refunds.customsFeeMinor,
    at: sql`greatest(${refunds.createdAt}, uuid_extract_timestamp(${refunds.id}))`.mapWith(refunds.createdAt) }).from(refunds)
    .where(and(eq(refunds.orgId, order.orgId), eq(refunds.orderId, order.id), ne(refunds.status, "failed")));
  const base = await baseRefundReservations(db, order);
  // The units each refund took, as orders/edit.ts displayCurrentTotal reads them: a line is worth its subtotal (or its amount on an older row).
  const refundedLines = new Map<string, { lineId: string; gross: bigint; tax: bigint }[]>();
  for (const l of await db.select({ refundId: refundLines.refundId, lineId: refundLines.orderLineId, amount: refundLines.amountMinor, subtotal: refundLines.subtotalMinor, tax: refundLines.taxMinor })
    .from(refundLines).where(and(eq(refundLines.orgId, order.orgId), eq(refundLines.orderId, order.id)))) {
    const list = refundedLines.get(l.refundId) ?? [];
    list.push({ lineId: l.lineId, gross: sumMinor([l.subtotal > 0n ? l.subtotal : l.amount, l.tax]), tax: l.tax });
    refundedLines.set(l.refundId, list);
  }
  const amountOf = new Map(booked.map(r => [r.id, r.amount]));
  const baseLegs = new Set(base.flatMap(r => r.legs));
  const all = [
    ...booked.filter(r => !baseLegs.has(r.id))
      .map(({ shipping, tax, duty, importTax, fee, ...r }) => {
        const lines = refundedLines.get(r.id) ?? [];
        const linesTax = sumMinor(lines.map(l => l.tax));
        const priced = sumMinor([...lines.map(l => subtractMinor(l.gross, l.tax)), shipping, duty, importTax, fee, tax > linesTax ? tax : linesTax]);
        return { ...r, base: false, askedSeq: null, priced: min(r.amount, priced), lines: lines.map(({ lineId, gross }) => ({ lineId, gross })) };
      }),
    ...base.map(r => ({ id: r.id, seq: r.seq, at: r.at, base: true, askedSeq: r.askedSeq, returnId: r.returnId, amount: sumMinor([r.held, ...r.legs.map(id => amountOf.get(id) ?? 0n)]) })),
  ].filter(r => r.amount > 0n);
  // An edit's UUIDv7 is minted under the order's lock when it commits (edit-session.ts commitSession, edit.ts applyEdit), as a payment's is.
  const editRows = await db.select({ id: orderEdits.id, seq: orderEdits.writeSeq, amount: orderEdits.priceDifferenceMinor, changes: orderEdits.changes,
    createdAt: orderEdits.createdAt, priceDifferenceMinor: orderEdits.priceDifferenceMinor, paidMinor: orderEdits.paidMinor,
    at: sql`coalesce(uuid_extract_timestamp(${orderEdits.id}), ${orderEdits.createdAt})`.mapWith(orderEdits.createdAt) }).from(orderEdits)
    .where(and(eq(orderEdits.orgId, order.orgId), eq(orderEdits.orderId, order.id)));
  // A cut that took units a refund by item had paid back (paid-units.ts) was settled by that refund, while it is live.
  const absorbs = editRows.some(e => e.changes.some(c => c.absorbed?.length));
  const live = absorbs ? liveEdits(editRows, await liveDirectRefundLines(db, order.orgId, order.id)) : [];
  const absorbedOf = new Map(live.map(e => [e.id, absorbedValue(e)]));
  const edits = editRows.map(({ createdAt: _c, priceDifferenceMinor: _p, paidMinor: _m, ...e }) => ({ ...e, absorbed: absorbedOf.get(e.id) ?? 0n }));
  const kept = order.status !== "cancelled";
  const paymentRows = await db.select({ id: paymentTransactions.id, seq: paymentTransactions.writeSeq,
    at: sql`coalesce(uuid_extract_timestamp(${paymentTransactions.id}), ${paymentTransactions.createdAt})`.mapWith(paymentTransactions.createdAt),
    amount: paymentTransactions.amountMinor }).from(paymentTransactions)
    .where(and(eq(paymentTransactions.orgId, order.orgId), eq(paymentTransactions.orderId, order.id), eq(paymentTransactions.status, "succeeded"),
      inArray(paymentTransactions.kind, ["sale", "capture", "manual"])));
  const placement = new Set((await db.execute<{ id: string }>(sql`select id from base.cm__routed_money_timeline_rows(${order.orgId}::uuid, ${order.id}::uuid)
    where kind = 'payment' and first`)).rows.map(r => r.id));
  const payments = paymentRows.map(p => ({ ...p, placement: placement.has(p.id) }));
  // Every writer of this revision numbers its row, and db/0732 numbered every older one. An edit, payment or Base request with no number on an order
  // whose edits are numbered was stored by a writer of the previous revision after db/0732 ran (the deploy contract, docs/migrations.md "0732"):
  // its place is not known, so the money is not guessed. A refund with no number is a historic one: checkout/backfill-refunds.ts is its only writer.
  if (editRows.some(e => e.seq !== null) && (editRows.some(e => e.seq === null) || base.some(r => r.seq === null) || payments.some(p => p.seq === null))) {
    throw unnumberedRow(order);
  }
  // The lines edits added that a return took back: the return's refund gives back what was spent on them.
  const returnedAdded = new Map<string, { lineId: string; gross: bigint }[]>();
  if (kept && edits.length && all.some(r => r.returnId)) {
    const rows = await db.select({ returnId: returnLines.returnId, line: orderLines, quantity: returnLines.quantity, credit: returnLines.creditMinor })
      .from(returnLines).innerJoin(orderLines, and(eq(orderLines.orgId, returnLines.orgId), eq(orderLines.id, returnLines.orderLineId)))
      .where(and(eq(returnLines.orgId, order.orgId), eq(returnLines.orderId, order.id), isNotNull(orderLines.addedByEditId)));
    for (const r of rows) {
      const list = returnedAdded.get(r.returnId) ?? [];
      list.push({ lineId: r.line.id, gross: r.credit ?? lineValue(r.line, r.quantity) });
      returnedAdded.set(r.returnId, list);
    }
  }
  const pending = sumMinor([...base.map(r => r.held), ...booked.filter(r => r.status === "pending").map(r => r.amount)]);
  return { ...timelineMoney({ order, edits, payments, refunds: all, returnedAdded }), pending };
}

/** 409. The order is flagged when the row is stored (db/0732 cm__money_timeline_unnumbered, a Base request) and the flag names the re-run. */
const unnumberedRow = (order: OrderRow) => new WriteError(409, `order #${order.number} has an un-numbered money row on an order whose money rows are numbered: `
  + "re-run the numbering (db/0732's procedure is restartable: node scripts/number-money-timeline.ts)");

/** An edit, payment or refund of moneyTimeline, as the database gave it. `base`: a Base refund request; its `askedSeq` is where Base was asked among
 * the order's money writes (the sequence write_seq comes from), null when that is not known (it then counts as asked where it was stored). */
export type TimelineInput = {
  order: { totalMinor: bigint; capturedMinor: bigint; status: string };
  edits: { id: string; seq: bigint | null; at: Date; amount: bigint; changes: OrderEditChange[]; absorbed: bigint }[];
  /** `placement`: the order's own checkout paid it (db/0851 cm__routed_money_timeline_rows `first`), never an edit's, an exchange's or a cashier's payment. */
  payments: { id: string; seq: bigint | null; at: Date; amount: bigint; placement: boolean }[];
  /**
   * `priced`: what the refund took off the order's price (its units, its shipping and their tax). It lowered the price as much as the money paid,
   * so it settles no credit. `lines`: the units it took, at what they are worth; a line an edit added gives back the credit the edit spent on it.
   */
  refunds: { id: string; seq: bigint | null; at: Date; base: boolean; askedSeq: bigint | null; returnId: string | null; amount: bigint; priced?: bigint;
    lines?: { lineId: string; gross: bigint }[] }[];
  /** Per return: the lines edits added that the return took back, and what they are worth. */
  returnedAdded: Map<string, { lineId: string; gross: bigint }[]>;
};

/**
 * The arithmetic of moneyTimeline, with no database: the one balance formula (docs/order-edit-and-risk-contracts.md, "The order's balance").
 * src/orders/balance-formula.test.ts computes it beside the money ledger's derive (src/money/ledger.ts) on the same histories.
 */
export function timelineMoney({ order, edits, payments, refunds: all, returnedAdded }: TimelineInput) {
  const kept = order.status !== "cancelled";
  // One order: the order's lock numbers every money write from one sequence (base.cm__money_write_seq: edits and refunds db/0517, Base requests
  // db/0731, payments and the moment Base is asked db/0732), and the events go in that order. No clock is read. A row with no number was written
  // before its table took one and db/0732 did not number it (a historic refund found later, checkout/backfill-refunds.ts). When the order has one,
  // three groups: the placement payments, which paid for what it refunded (TAXREC14, Codex TAXREV12 P1: before the placement sale, a refund of an
  // overcapture's excess settled nothing and the sale then made that excess credit again); then the rows with no number, an edit before a payment
  // before a refund, so a refund settles what such an edit left refundable; then every other numbered row. A placement payment is the stored
  // relationship, never inferred from its number: an exchange's or an edit's payment numbered below every edit still counts after the historic
  // refund (TAXREC15, Codex TAXREV13 P1). An order whose rows are all numbered goes in number order.
  const rank = { edit: 0, payment: 1, refund: 2, returned: 2 } as const;
  const historic = [...edits, ...payments, ...all].some(r => r.seq === null);
  const group = (e: { seq: bigint | null; kind: string; placement?: boolean }) =>
    !historic ? 0 : e.kind === "payment" && e.placement ? 0 : e.seq === null ? 1 : 2;
  const events = [
    ...edits.map(e => ({ ...e, kind: "edit" as const })),
    ...payments.map(p => ({ ...p, kind: "payment" as const })),
    ...all.map(r => ({ ...r, kind: r.returnId === null ? "refund" as const : "returned" as const })),
  ].sort((a, b) => group(a) - group(b) || (a.seq !== null && b.seq !== null ? (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0)
    : a.seq !== null ? 1 : b.seq !== null ? -1 : rank[a.kind] - rank[b.kind] || a.id.localeCompare(b.id)));
  const paidBefore = sumMinor(payments.map(p => p.amount));
  let balance = sumMinor([subtractMinor(order.totalMinor, order.capturedMinor), paidBefore]);
  let paid = subtractMinor(order.capturedMinor, paidBefore);
  let refunded = 0n;
  let applied = 0n;
  // Credit spent per added line. "" holds what an edit made before lines were recorded spent.
  const spentOn = new Map<string, bigint>();
  const spent = () => sumMinor([...spentOn.values()]);
  const giveBack = (lineId: string | null, amount: bigint) => {
    for (const key of lineId === null ? [...spentOn.keys()].reverse() : [lineId]) {
      const back = min(spentOn.get(key) ?? 0n, amount);
      spentOn.set(key, subtractMinor(spentOn.get(key) ?? 0n, back));
      amount = subtractMinor(amount, back);
    }
  };
  // Credit the edits have spent so far, net of what later edits gave back: what a Base refund asked earlier may owe.
  let editsSpent = 0n;
  // After each event: the credit, and what edits had spent. Base was asked between two events: after every one whose write_seq is lower than the
  // ask's number, which the order's lock handed out in the same sequence. No clock is read.
  const history: { credit: bigint; editsSpent: bigint }[] = [];
  const askedAfter = (asked: bigint) => {
    const at = events.findIndex(e => e.seq !== null && e.seq > asked);
    return at === -1 ? history.at(-1) : history[at - 1];
  };
  const creditAt = (asked: bigint) => askedAfter(asked)?.credit ?? positive(subtractMinor(order.capturedMinor, paidBefore, order.totalMinor));
  const shortfalls = new Map<string, bigint>();
  const beyond = new Map<string, { amount: bigint; spent: bigint }>();
  const released = new Set<string>();
  for (const event of events) {
    const credit = positive(negateMinor(balance));
    let editCreditBefore: bigint | null = null;
    if (event.kind === "returned") {
      if (!released.has(event.returnId!)) for (const line of returnedAdded.get(event.returnId!) ?? []) giveBack(line.lineId, line.gross);
      released.add(event.returnId!);
      refunded = sumMinor([refunded, event.amount]);
    } else if (event.kind === "refund") {
      if (kept) for (const line of event.lines ?? []) giveBack(line.lineId, line.gross);
      const settled = min(credit, subtractMinor(event.amount, event.priced ?? 0n));
      let shortfall = 0n;
      if (event.base) {
        const room = positive(subtractMinor(paid, refunded, credit, spent()));
        const askedSeq = event.askedSeq ?? event.seq;
        const asked = askedSeq === null ? 0n : min(event.amount, creditAt(askedSeq));
        shortfall = askedSeq === null ? 0n : min(positive(subtractMinor(asked, settled)), positive(subtractMinor(editsSpent, askedAfter(askedSeq)?.editsSpent ?? 0n)));
        if (shortfall > 0n) shortfalls.set(event.id, shortfall);
        const over = positive(subtractMinor(event.amount, settled, shortfall, room));
        if (over > 0n) beyond.set(event.id, { amount: over, spent: spent() });
      }
      applied = sumMinor([applied, settled, shortfall]);
      balance = sumMinor([balance, settled, shortfall]);
      refunded = sumMinor([refunded, event.amount]);
    } else if (event.kind === "payment") {
      paid = sumMinor([paid, event.amount]);
      balance = subtractMinor(balance, event.amount);
    } else {
      if (kept && "changes" in event) spendIn(event, balance);
      const creditBefore = positive(negateMinor(balance));
      const absorbed = "absorbed" in event ? event.absorbed : 0n;
      balance = sumMinor([balance, event.amount, absorbed]);
      applied = sumMinor([applied, absorbed]);
      editCreditBefore = creditBefore;
    }
    // The credit is at most what the customer has net paid now (OWEDFIX2).
    const floor = negateMinor(positive(subtractMinor(paid, refunded)));
    if (balance < floor) {
      applied = sumMinor([applied, subtractMinor(floor, balance)]);
      balance = floor;
    }
    // What the edit spent of the credit, measured after the floor: credit a cut made that the customer no longer has paid is not credit an edit
    // could give back or spend.
    if (editCreditBefore !== null) editsSpent = sumMinor([editsSpent, subtractMinor(editCreditBefore, positive(negateMinor(balance)))]);
    history.push({ credit: positive(negateMinor(balance)), editsSpent });
  }
  /** An edit takes its lines off, then adds: what it adds spends the credit there is after the lines it took off. */
  function spendIn(edit: { amount: bigint; changes: OrderEditChange[] }, before: bigint) {
    if (edit.changes.some(c => c.grossMinor === undefined)) {
      if (edit.amount > 0n) spentOn.set("", sumMinor([spentOn.get("") ?? 0n, min(edit.amount, positive(negateMinor(before)))]));
      else giveBack(null, negateMinor(edit.amount));
      return;
    }
    let removed = 0n;
    for (const c of edit.changes) {
      const gross = BigInt(c.grossMinor!);
      if (gross >= 0n) continue;
      removed = subtractMinor(removed, gross);
      giveBack(c.lineId, negateMinor(gross));
    }
    let use = min(sumMinor([edit.amount, removed]), positive(subtractMinor(removed, before)));
    for (const c of edit.changes) {
      const gross = BigInt(c.grossMinor!);
      if (gross <= 0n || use <= 0n) continue;
      const take = min(gross, use);
      spentOn.set(c.lineId, sumMinor([spentOn.get(c.lineId) ?? 0n, take]));
      use = subtractMinor(use, take);
    }
  }
  const credit = positive(negateMinor(balance));
  return { applied, spent: spent(), credit, refundable: sumMinor([credit, positive(subtractMinor(paid, refunded, credit, spent()))]), shortfalls, beyond };
}

export async function balanceAtTotal(db: Queryable, order: OrderRow, total: bigint) {
  if (order.landedCostMode === "ddp" && total !== order.totalMinor) {
    throw new WriteError(409, "Changing a DDP order's lines or shipping requires a new landed-cost quote");
  }
  const { applied, pending } = await moneyTimeline(db, order);
  return owedAtTotal(total, order, applied, pending);
}

/** What the order owes at `total` (positive) or may refund (negative): never more credit than the money the shop still holds. */
export function owedAtTotal(total: bigint, order: { capturedMinor: bigint; refundedMinor: bigint }, applied: bigint, pending: bigint): bigint {
  const owed = sumMinor([subtractMinor(total, order.capturedMinor), applied]);
  const held = positive(subtractMinor(order.capturedMinor, order.refundedMinor, pending));
  return owed < negateMinor(held) ? negateMinor(held) : owed;
}

/** What a refund may take now without taking credit an edit spent on lines the order keeps: the credit, and paid money no edit has spent. Read under the order's lock to decide. */
export async function directRefundRoom(db: Queryable, order: OrderRow) {
  const { refundable, spent } = await moneyTimeline(db, order);
  return { refundable, spent };
}

/**
 * What a Base refund request took of money edits spent. `owed`: credit the order had when Base was asked that an edit spent before the refund was
 * recorded. `beyond`: what else it took beyond credit + room, which books no debt; `spent` is what the edits had spent then.
 */
export async function baseRefundSpend(db: Queryable, order: OrderRow, requestId: string) {
  const { shortfalls, beyond } = await moneyTimeline(db, order);
  return { owed: shortfalls.get(requestId) ?? 0n, beyond: beyond.get(requestId)?.amount ?? 0n, spent: beyond.get(requestId)?.spent ?? 0n };
}

/** An edit or a succeeded refund of one order, in the order the order's lock let it through (db/0517 write_seq; null: written before that file). */
export type MoneyWrite = { seq: bigint | null; at: Date } & (
  /** What the edit changed the charge by (its price difference, plus the part of a cut that a refund by item had already paid back), and what it was paid. */
  | { kind: "edit"; changeMinor: bigint; paidMinor: bigint }
  | { kind: "refund"; amountMinor: bigint }
);

/**
 * db/0517 numbered every write from the day it landed, so a null row was written before every numbered one. Two null rows cannot be ordered: a
 * refund took the transaction's start time and an edit the application's clock. Among them an edit goes first, so a refund settles what the edit
 * left refundable: the smaller credit.
 */
const bySeq = (a: MoneyWrite, b: MoneyWrite): number => {
  if (a.seq !== null && b.seq !== null) return a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0;
  if (a.seq !== null || b.seq !== null) return a.seq === null ? -1 : 1;
  if (a.kind !== b.kind) return a.kind === "edit" ? -1 : 1;
  return a.at.getTime() - b.at.getTime();
};

/**
 * OWEDFIX2's rules on their own, with no database (owed-after.test.ts checks them against a model): edits and refunds only. The orders engine is
 * moneyTimeline, which applies the same rules and also places payments and Base refund requests.
 *
 * The balance after `writes`, from `startMinor` (what the order owed before any of them): a refund written while an edit left the shop owing settles
 * that credit and no more; a refund with no credit to settle lowers what was paid and what is charged alike, so it leaves the balance where it was.
 * After every write the credit is at most what the customer has net paid at that point, so a credit they no longer have is never carried into the
 * next edit. `netPaidMinor` is net paid after every write. `stagedMinor` is an edit not yet written (the edit screen's preview).
 */
export function owedAfter(startMinor: bigint, writes: readonly MoneyWrite[], netPaidMinor: bigint, stagedMinor = 0n): bigint {
  const atLeastMinusPaid = (owed: bigint, paid: bigint) => {
    const floor = paid < 0n ? 0n : negateMinor(paid);
    return owed < floor ? floor : owed;
  };
  let paid = sumMinor([netPaidMinor, ...writes.map((w) => (w.kind === "edit" ? negateMinor(w.paidMinor) : w.amountMinor))]);
  let owed = startMinor;
  for (const w of [...writes].sort(bySeq)) {
    if (w.kind === "edit") {
      owed = sumMinor([owed, w.changeMinor, negateMinor(w.paidMinor)]);
      paid = sumMinor([paid, w.paidMinor]);
    } else {
      if (owed < 0n) owed = sumMinor([owed, w.amountMinor < negateMinor(owed) ? w.amountMinor : negateMinor(owed)]);
      paid = sumMinor([paid, negateMinor(w.amountMinor)]);
    }
    owed = atLeastMinusPaid(owed, paid);
  }
  return atLeastMinusPaid(sumMinor([owed, stagedMinor]), paid);
}

/**
 * What the customer owes now (positive) or the shop may refund (negative), from moneyTimeline. `stagedMinor` is an edit not yet written (the edit
 * screen's preview).
 */
export async function outstanding(db: Queryable, order: OrderRow, stagedMinor = 0n): Promise<bigint> {
  const edits = await db.select({ priceDifferenceMinor: orderEdits.priceDifferenceMinor }).from(orderEdits).where(and(eq(orderEdits.orgId, order.orgId), eq(orderEdits.orderId, order.id)));
  return balanceAtTotal(db, order, sumMinor([currentTotal(order, edits), stagedMinor]));
}

/** A payment or a payment link takes the amount that was approved: when the order now owes another amount, a person must approve that one. */
function assertApprovedOwed(order: OrderRow, owed: bigint, approved: bigint): void {
  if (owed !== approved) throw new UserError(409, `order #${order.number} now owes ${owed} (minor units), not the ${approved} that was approved: ask again, and approve what it now shows`, { field: ["id"], code: "TERMS_CHANGED" });
}

export type LinkTry = {
  /** An earlier try of this request began and did not end: look for the session it made before asking Stripe for another. */
  resumed?: boolean;
  /** When the request first ran: its expiry counts from it, and the lookup need not look further back. */
  since?: Date;
  /** A try that cannot be repeated (a commit that has already committed) looks for the session at once when Stripe could not confirm it, instead of leaving it to a retry. */
  adoptAfterUnknown?: boolean;
  sendInvoice?: boolean;
};

/** Stripe could not confirm the link: it may exist. The request stays open and the same Idempotency-Key finishes it. */
const unknownLink = (why: string) => Object.assign(
  new WriteError(502, `Stripe did not confirm the payment link (${why}). The request stays open: send it again with the same Idempotency-Key and no second link will be made.`),
  { outcomeUnknown: true },
);

/** An interrupted expiry can return an error for a session already expired. A completed session needs a recorded sale. */
async function retireBalanceLink(db: Db, stripe: StripePort, order: OrderRow, sessionId: string) {
  try {
    await stripe.expireSession(sessionId, STRIPE_CLIENT_CALL);
  } catch {
    const remote = await stripe.retrieveSession(sessionId, STRIPE_CLIENT_CALL).catch(() => undefined);
    if (remote?.status === "expired") return;
    if (remote?.status !== "complete") throw unknownLink("the payment link's expiry could not be confirmed");
    const intent = paymentIntentOf(remote.payment_intent);
    const [settled] = await db.select({ id: paymentTransactions.id }).from(paymentTransactions).where(and(
      eq(paymentTransactions.orgId, order.orgId), eq(paymentTransactions.orderId, order.id),
      eq(paymentTransactions.kind, "sale"), eq(paymentTransactions.status, "succeeded"), eq(paymentTransactions.provider, "stripe"),
      or(eq(sql`coalesce(${paymentTransactions.providerSessionId}, ${paymentTransactions.stripeSessionId})`, sessionId), inArray(paymentTransactions.providerPaymentId, intent ? [intent, sessionId] : [sessionId])),
    )).limit(1);
    if (!settled) throw new UserError(409, "This payment link was completed. Reconcile the payment before making a new link.", { field: ["id"], code: "TERMS_CHANGED" });
  }
}

/**
 * Makes (or re-makes) the payment link for what an order edit left owed. `requestId` is Stripe's idempotency key, so a repeat after a crash gets
 * the same session. Three steps, because Stripe is never called inside a transaction and the balance can change while it is asked:
 *   1. under the order's lock: what is owed now, and that it is what was approved;
 *   2. retire the edit's recorded session at Stripe, then make (or adopt) the approved session;
 *   3. under the order's lock again: the balance must still be that amount. If it moved (a payment, a manual settlement, a refund) the new session is
 *      expired and the call refused. Publish the new link only if the prior session is still the one this request retired.
 */
export async function createBalanceLink(db: Db, stripe: StripePort | undefined, pay: EditPayment, orgId: string, requestId: string, editId: string, now: Date, approvedOwed: bigint, attempt: LinkTry = {}) {
  const editKey = and(eq(orderEdits.orgId, orgId), eq(orderEdits.id, editId));
  const { owed, order, previous } = await withTx(db, async (tx) => {
    const [found] = await tx.select({ orderId: orderEdits.orderId }).from(orderEdits).where(editKey);
    if (!found) throw new UserError(404, "order edit not found", { field: ["id"] });
    const locked = await lockOrder(tx, orgId, found.orderId);
    await assertStripeRoute(tx, orgId, locked);
    const owed = await outstanding(tx, locked);
    if (owed <= 0n) throw new UserError(409, `order #${locked.number} owes nothing`, { field: ["id"] });
    assertApprovedOwed(locked, owed, approvedOwed);
    if (!stripe) throw new WriteError(409, "Stripe is not configured on this server, so a payment link cannot be made");
    if (locked.status === "cancelled") throw new UserError(409, `order #${locked.number} is cancelled`, { field: ["id"] });
    const [current] = await tx.select({ id: orderEdits.paymentSessionId, url: orderEdits.paymentUrl }).from(orderEdits).where(editKey);
    return { owed, order: locked, previous: current };
  });
  const currency = order.currency.toLowerCase();
  const tags = { org_id: orgId, order_id: order.id, order_edit_id: editId, [REQUEST_METADATA]: requestId, ...tagMetadata(pay.tag) };
  const params: Stripe.Checkout.SessionCreateParams = {
    mode: "payment", adaptive_pricing: { enabled: false },
    line_items: [{ quantity: 1, price_data: { currency, unit_amount: Number(owed), product_data: { name: `Order #${order.number}: changes to your order` } } }],
    customer_email: order.email ?? undefined, metadata: tags, payment_intent_data: { metadata: tags },
    expires_at: sessionExpiry(attempt.since, now, LINK_LIFETIME_S),
    success_url: `${pay.storefrontUrl}/?order=${order.number}`, cancel_url: `${pay.storefrontUrl}/`,
  };
  const lookup = async () => {
    try { return await findSessionByRequest(stripe!, requestId, attempt.since); } catch (error) {
      logger.warn("order_edit.session_lookup_failed", { orgId, editId, requestId, reason: error instanceof Error ? error.message : String(error) });
      throw unknownLink("the sessions an earlier try made could not be looked up");
    }
  };
  let got: { id: string; url: string | null } | undefined;
  // A retry looks for what the earlier try made before it asks for more: Stripe's key would return the same session only while the parameters are
  // the same, and only for a day.
  if (attempt.resumed) got = await lookup();
  if (attempt.resumed && !got && previous.id) {
    // Listing is bounded. The recorded link can belong to this request after a crash following publication.
    const current = await stripe!.retrieveSession(previous.id, STRIPE_CLIENT_CALL).catch(() => { throw unknownLink("the recorded link could not be checked"); });
    if (current.metadata?.[REQUEST_METADATA] === requestId) {
      if (current.status !== "open" || !previous.url) throw new WriteError(409, "This request's payment link is no longer available.");
      got = { id: previous.id, url: previous.url };
    }
  }
  if (!got) requireStripeChargeCurrency(order.currency);
  // The edit retains the prior ID until Stripe confirms retirement and the replacement is ready to publish.
  if (previous.id && previous.id !== got?.id) await retireBalanceLink(db, stripe!, order, previous.id);
  if (!got) {
    try {
      got = await stripe!.createSession(params, requestId, STRIPE_CLIENT_CALL);
      if (!got.url) throw new Error("Stripe returned a session without a URL");
    } catch (error) {
      logger.error("order_edit.stripe_session_failed", error, { orgId, editId });
      const why = error instanceof Error ? error.message : String(error);
      if (refusedByStripe(error)) throw new WriteError(502, `Stripe did not make the payment link: ${why}`);
      if (idempotencyMismatch(error) && attempt.resumed) throw new WriteError(409, LATE_RETRY_MESSAGE);
      got = attempt.adoptAfterUnknown ? await lookup().catch(() => undefined) : undefined;
      if (!got) throw unknownLink(why);
    }
  }
  const session = got;
  let edit: typeof orderEdits.$inferSelect;
  try {
    edit = await withTx(db, async (tx) => {
      const locked = await lockOrder(tx, orgId, order.id);
      if (order.paymentProvider !== locked.paymentProvider || order.providerAccountId !== locked.providerAccountId || order.merchantAccountId !== locked.merchantAccountId) {
        throw new UserError(409, "The payment account changed while making this link.", { field: ["id"], code: "TERMS_CHANGED" });
      }
      const [current] = await tx.select({ id: orderEdits.paymentSessionId }).from(orderEdits).where(editKey);
      if (current.id !== previous.id && current.id !== session.id) {
        throw new UserError(409, "The order edit's payment link changed while this request was running.", { field: ["id"], code: "TERMS_CHANGED" });
      }
      const now = await outstanding(tx, locked);
      if (now !== owed || locked.status === "cancelled") {
        throw new UserError(409, `order #${locked.number} owes ${now > 0n ? now : 0n} (minor units) now, not the ${owed} the link was made for: the balance changed while the link was made, so the link was not kept`, { field: ["id"], code: "TERMS_CHANGED" });
      }
      const [edit] = await tx.update(orderEdits).set({ paymentSessionId: session.id, paymentUrl: session.url }).where(editKey).returning();
      if (attempt.sendInvoice && session.url && current.id !== session.id) {
        await queueEvent(tx, orgId, "orders/edited", {
          order: orderPayload(locked),
          order_edit: {
            id: edit.id, order_id: Number(locked.legacyId), payment_link: true,
            balance_minor: owed.toString(), expires_at: params.expires_at, session_digest: sha256(session.id),
          },
        });
      }
      return edit;
    });
  } catch (error) {
    if (!(error instanceof UserError)) throw unknownLink("saving the payment link could not be confirmed");
    await retireBalanceLink(db, stripe!, order, session.id);
    throw error;
  }
  return { edit, order, owedMinor: owed, paymentUrl: session.url };
}

type EditPaymentStatus = typeof orderEdits.$inferSelect;
const positive = (amount: bigint) => amount > 0n ? amount : 0n;
const min = (a: bigint, b: bigint) => a < b ? a : b;

function share(tax: bigint, part: bigint, total: bigint) {
  return total > 0n ? shareMinorRounded(tax, part, total) : 0n;
}

type Balance = { amount: bigint; tax: bigint };

function offsetBalance(due: Balance, credit: Balance) {
  const amount = min(due.amount, credit.amount);
  if (amount === 0n) return;
  const tax = min(due.tax, share(credit.tax, amount, credit.amount));
  due.amount = subtractMinor(due.amount, amount);
  due.tax = min(due.amount, subtractMinor(due.tax, tax));
  credit.amount = subtractMinor(credit.amount, amount);
  credit.tax = min(credit.amount, subtractMinor(credit.tax, tax));
}

export async function editAmountsOwed(db: Queryable, edits: EditPaymentStatus[], orderOwed: bigint) {
  const adjustments = new Map<string, bigint>();
  const first = edits[0];
  if (first && edits.some(e => e.exchangeFundedMinor > 0n)) {
    const transfers = await db.select().from(editTaxTransfers).where(and(eq(editTaxTransfers.orgId, first.orgId), eq(editTaxTransfers.orderId, first.orderId)));
    for (const transfer of transfers) {
      const [creditEdit] = transfer.creditId.split("/");
      adjustments.set(creditEdit, sumMinor([adjustments.get(creditEdit) ?? 0n, transfer.grossMinor]));
      adjustments.set(transfer.editId, subtractMinor(adjustments.get(transfer.editId) ?? 0n, transfer.grossMinor));
    }
  }
  const difference = (edit: EditPaymentStatus) => sumMinor([edit.priceDifferenceMinor, adjustments.get(edit.id) ?? 0n]);
  const due = edits.map((edit) => {
    const paid = edit.allocatedPaidMinor ?? edit.paidMinor;
    const paidTax = edit.allocatedTaxMinor ?? share(edit.taxDifferenceMinor, paid, edit.priceDifferenceMinor);
    const legacySale = edit.taxTransactionId !== null && edit.allocatedTaxMinor === null;
    return { edit, paid, paidTax, amount: legacySale ? 0n : positive(subtractMinor(difference(edit), paid)), tax: positive(subtractMinor(edit.taxDifferenceMinor, paidTax)) };
  });
  let credit = positive(subtractMinor(sumMinor(due.map(edit => edit.amount)), orderOwed));
  const carried = { amount: 0n, tax: 0n };
  // Match reductions to unpaid increases on the same line first. Credits already refunded cannot offset another payment.
  for (const [i, edit] of edits.entries()) {
    offsetBalance(due[i], carried);
    const amount = min(positive(negateMinor(difference(edit))), credit);
    if (amount === 0n) continue;
    credit = subtractMinor(credit, amount);
    const decrease = { amount, tax: share(positive(negateMinor(edit.taxDifferenceMinor)), amount, negateMinor(edit.priceDifferenceMinor)) };
    const changedLines = new Set(edit.changes.map((change) => change.lineId));
    const matches = (prior: typeof due[number]) => prior.edit.changes.some((change) => changedLines.has(change.lineId));
    const prior = due.slice(0, i).reverse();
    for (const earlier of [...prior.filter(matches), ...prior.filter((item) => !matches(item))]) offsetBalance(earlier, decrease);
    carried.amount = sumMinor([carried.amount, decrease.amount]);
    carried.tax = sumMinor([carried.tax, decrease.tax]);
  }
  // Prior unallocated payments may also cover part of this order.
  for (const edit of due) {
    const offset = min(edit.amount, credit);
    edit.tax = subtractMinor(edit.tax, share(edit.tax, offset, edit.amount));
    edit.amount = subtractMinor(edit.amount, offset);
    credit = subtractMinor(credit, offset);
  }
  return due;
}

export async function editPaymentAllocation(tx: Tx, order: OrderRow, orderOwed: bigint, amount: bigint) {
  const edits = await tx.select().from(orderEdits)
    .where(and(eq(orderEdits.orgId, order.orgId), eq(orderEdits.orderId, order.id))).orderBy(orderEdits.createdAt, orderEdits.id);
  let remaining = amount;
  return (await editAmountsOwed(tx, edits, orderOwed)).flatMap(({ edit, paid, paidTax, amount: owed, tax }) => {
    const gross = min(remaining, owed);
    if (gross === 0n) return [];
    remaining = subtractMinor(remaining, gross);
    return [{ edit, previouslyPaid: paid, previouslyPaidTax: paidTax, gross, tax: share(tax, gross, owed) }];
  });
}

type Allocation = Awaited<ReturnType<typeof editPaymentAllocation>>;

export const paymentShares = (allocation: Allocation): Record<string, string> =>
  Object.fromEntries(allocation.map((part) => [part.edit.id, part.gross.toString()]));

export async function applyEditPayment(tx: Tx, allocation: Allocation, paymentId: string, by: string, now: Date, taxInOrderSale = false) {
  for (const { edit, previouslyPaid, previouslyPaidTax, gross, tax } of allocation) {
    await tx.update(orderEdits).set({ allocatedPaidMinor: sumMinor([previouslyPaid, gross]), allocatedTaxMinor: sumMinor([previouslyPaidTax, tax]), paidAt: now, paidBy: by })
      .where(and(eq(orderEdits.orgId, edit.orgId), eq(orderEdits.id, edit.id)));
    if ((tax > 0n || edit.taxCollectionCalculationId) && !taxInOrderSale && edit.exchangeSaleMinor === null) {
      await tx.insert(orderEditTaxPayments).values({
        orgId: edit.orgId, editId: edit.id, paymentId, amountMinor: gross, taxMinor: tax,
        reference: previouslyPaid === 0n ? `tax-collect-${edit.id}` : `tax-collect-${edit.id}-${paymentId}`,
        calculationId: gross === edit.priceDifferenceMinor && tax === edit.taxDifferenceMinor ? edit.taxCollectionCalculationId : null,
      });
    }
  }
}

/**
 * Writes one sale at its full amount and allocates what it settled to the edits whose balances were owed. Returns false when this payment was
 * already recorded. The caller holds the order lock.
 */
export async function recordPayment(tx: Tx, ctx: Pick<EventCtx, "eventId" | "now" | "route">, order: OrderRow, editId: string, amount: bigint, payment: { stripeObjectId: string; stripeSessionId?: string }, by: string | null, orderOwed: bigint): Promise<boolean> {
  const applied = min(amount, orderOwed);
  const allocation = await editPaymentAllocation(tx, order, orderOwed, applied);
  const { inserted, transaction } = await recordStripeSale(tx, {
    orgId: order.orgId, orderId: order.id, amountMinor: amount, currency: order.currency, providerCurrency: order.currency,
    ...payment, providerEventId: ctx.eventId, createdAt: ctx.now, editAllocations: paymentShares(allocation),
  }, ctx.route, order);
  // Already recorded only when the sale found is this payment's own; another order's or another session's sale on the intent is not this payment.
  if (!inserted && (transaction.orderId !== order.id || (payment.stripeSessionId && (transaction.providerSessionId ?? transaction.stripeSessionId) !== payment.stripeSessionId))) {
    throw new Error(`Stripe payment ${payment.stripeObjectId} for order edit ${editId} is already recorded as sale ${transaction.id} of order ${transaction.orderId}: reconcile it before this payment is acknowledged`);
  }
  if (!inserted) return false;
  // Keep the aggregate amount with its payment source for financial reports and Stripe reconciliation. It may include money left to refund.
  await tx.update(orderEdits).set({
    paidMinor: sql`${orderEdits.paidMinor} + ${amount}`, allocatedPaidMinor: sql`coalesce(${orderEdits.allocatedPaidMinor}, ${orderEdits.paidMinor})`,
    paidAt: ctx.now, paidBy: by ?? "stripe",
  }).where(and(eq(orderEdits.orgId, order.orgId), eq(orderEdits.orderId, order.id), eq(orderEdits.id, editId)));
  await applyEditPayment(tx, allocation, transaction.id, by ?? "stripe", ctx.now);
  const overpaid = subtractMinor(amount, applied);
  // Money that came in for a balance that was already settled is on the books (it is real) and is flagged for a person to refund.
  const note = overpaid > 0n ? `Customer paid ${amount} (minor units) by payment link for an order edit, but ${subtractMinor(amount, overpaid)} was owed: ${overpaid} is to be refunded` : null;
  const [captured] = await tx.update(orders).set({
    capturedMinor: sql`${orders.capturedMinor} + ${amount}`, updatedAt: ctx.now, version: sql`${orders.version} + 1`,
    ...(note ? { attentionReason: order.attentionReason ? `${order.attentionReason}; ${note}` : note } : {}),
  }).where(and(eq(orders.orgId, order.orgId), eq(orders.id, order.id))).returning();
  // A refunded order has refunded all it had captured. Money captured since is money not refunded, so the order is partly refunded again, which
  // is a status the refund, return and fulfil routes accept (a "refunded" order is refused by all three).
  const [partly] = await tx.update(orders).set({ financialStatus: "partially_refunded" })
    .where(and(eq(orders.orgId, order.orgId), eq(orders.id, order.id), eq(orders.financialStatus, "refunded"), gt(orders.capturedMinor, orders.refundedMinor))).returning();
  const after = partly ?? captured;
  await queueEvent(tx, order.orgId, "orders/updated", orderPayload(after, { payment_collected_minor: amount.toString(), order_edit_id: editId, ...(overpaid > 0n ? { overpaid_minor: overpaid.toString() } : {}) }));
  return true;
}

/** "Mark as paid": a person took what the edit left owed by other means. Records the amount owed, by whom, and why. */
export async function markEditPaid(tx: Tx, orgId: string, editId: string, by: string, now: Date, approvedOwed: bigint) {
  const [found] = await tx.select({ orderId: orderEdits.orderId }).from(orderEdits).where(and(eq(orderEdits.orgId, orgId), eq(orderEdits.id, editId)));
  if (!found) throw new UserError(404, "order edit not found", { field: ["id"] });
  const [orderRow] = await tx.select({ number: orders.number }).from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, found.orderId)));
  const order = await lockOrder(tx, orgId, String(orderRow.number));
  if (order.status === "cancelled") throw new UserError(409, `order #${order.number} is cancelled`, { field: ["id"] });
  const owed = await outstanding(tx, order);
  if (owed <= 0n) throw new UserError(409, `order #${order.number} owes nothing`, { field: ["id"] });
  assertApprovedOwed(order, owed, approvedOwed);
  if (order.financialStatus === "pending") throw new UserError(409, `order #${order.number} has not been paid yet: settle the order first`, { field: ["id"] });
  const links = and(eq(orderEdits.orgId, orgId), eq(orderEdits.orderId, order.id), isNotNull(orderEdits.paymentSessionId));
  const retiredLinks = await tx.select({ id: orderEdits.paymentSessionId }).from(orderEdits).where(links);
  if (retiredLinks.length) await tx.update(orderEdits).set({ paymentSessionId: null, paymentUrl: null }).where(links);
  const eventId = `manual:${randomUUIDv7()}`;
  await recordPayment(tx, { eventId, now }, order, editId, owed, { stripeObjectId: `manual:${editId}:${eventId}` }, by, owed);
  const [after] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
  return { order: after, paidMinor: owed, retiredLinks: retiredLinks.flatMap(({ id }) => id ? [id] : []) };
}

export const editIdOf = (orgId: string, session: Pick<SessionLike, "metadata">): string | null => {
  const m = session.metadata as Record<string, string | undefined> | null | undefined;
  return m?.org_id === orgId && m.order_edit_id ? m.order_edit_id : null;
};

/** True when the Checkout session is an order edit's payment link (and was handled here); false when it is a cart's or a draft's. */
export async function settleEditPayment(tx: Tx, ctx: EventCtx, type: string, session: SessionLike): Promise<boolean> {
  const { orgId } = ctx;
  const editId = editIdOf(orgId, session);
  if (!editId) return false;
  const paid = type === "checkout.session.async_payment_succeeded" || (type === "checkout.session.completed" && session.payment_status === "paid");
  if (!paid) return true;
  const [edit] = await tx.select({ orderId: orderEdits.orderId }).from(orderEdits).where(and(eq(orderEdits.orgId, orgId), eq(orderEdits.id, editId)));
  if (!edit) throw new Error(`Stripe session ${session.id} pays order edit ${editId}, which does not exist here`);
  const [order] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, edit.orderId))).for("update");
  const amount = BigInt(session.amount_total ?? 0);
  const payment = { stripeObjectId: paymentIntentOf(session.payment_intent) ?? session.id, stripeSessionId: session.id };
  if (amount > 0n) {
    // What was owed when the payment arrived. A payment for more than that (the balance was settled by hand, or refunded, since the link was made) is
    // recorded all the same and flagged.
    const owed = await outstanding(tx, order);
    const recorded = await recordPayment(tx, ctx, order, editId, amount, payment, null, positive(owed));
    if (recorded) await assessOrder(tx, orgId, order.id, new Date());
  }
  return true;
}
