// What a line was paid for: the units the customer paid for, what they are worth, and what can still be refunded of them.
// PURE: no database, no clock. The reads live in orders/paid-units-loader.ts; this file takes facts and returns numbers.
//
// Two earlier rounds read "paid" off one number: the quantity as placed, then the quantity as edited. Each is wrong in some state. A raise nobody has paid
// for is in the edited quantity; a cut that a line refund had already paid back is out of it. A line's paid units are what it was sold for, plus the raises
// whose balance was paid, less the cuts that were paid back, with the edits' discounts in its value:
//
//   - a raise is owed while the order's edits hold more than was paid for them (the edits' price differences, less what the edits were paid and what a manual
//     payment took, plus the credits of cuts that were paid out in cash). A cut's credit is not counted for the units a refund had already paid back. The line refund and the
//     return of a line whose raise is owed are refused (as the TAXCALC lane does: "Settle the outstanding edit first"); every other line is refundable, and the line's units come
//     back as soon as the raise is paid;
//   - a cut takes units off a line the customer was already paid back for (a line refund of two units, then the line cut by two): those units are paid back twice over unless the
//     cut says it took them. The cut records which refunds by line it stood on (`absorbed`: refund id and units), under the order's lock, up to the money the order's refunds hold that
//     the order total does not yet count (`outstanding`, which the edit balance owns and this module does not change). What counts is read per line from the refunds that are live
//     now (`liveEdits`): a refund that failed at Stripe takes its absorbed units with it, and no count outlives the refund it stood on.
//
// The edit paths (edit.ts, edit-session.ts) record the units a cut absorbed instead of flooring a cut at the units already refunded: a floor refuses the cut
// that settles nothing (Opus scenario A), but leaves the cut that owes the unit back (scenario B) refusing the unit that was paid for.
//
// Mapping to the order money ledger (wave3/design/LEDGER-DESIGN.md, sections 1-2). The facts are the ledger's entries summed per line: `sale` is the sale entries,
// `editChanges` the edit_change entries (a cut's absorbed units are the part of a negative edit_change that live units_refunded had already taken), `owedUnits` the edit_change +
// entries no payment settled, `unitsRefunded` the units_refunded entries, `unitsClaimed` the return_credit and exchange_line units claimed, `cashRefundedMinor` the refund
// cells on the line. `derivePaidLine` is P4 and P5 for one line: `paidUnits` is Σ units(sale, edit_change +, exchange_line) less the raises not paid; `refundableUnits` is what is
// left after P5 (a unit refunded or returned once); `refundableValueMinor` is what is left after P4 (cash refunded <= the value of the paid units). When the ledger lands it
// replaces the loader and keeps this function: the facts then come from derive().

/** A line as sold, or as an edit or an exchange added it: the `sale` entries. */
export type LineSale = { units: number; unitPriceMinor: bigint; discountMinor: bigint; taxMinor: bigint };

/** What the committed edits left on a line: its units now (null: never edited), the edit's own discount on it, and the units cuts took off that refunds had paid back. */
export type LineEditChanges = { unitsNow: number | null; editDiscountMinor: bigint; absorbedUnits: number };

export type LineMoneyFacts = {
  sale: LineSale;
  editChanges: LineEditChanges;
  /** Units of the line in an edit whose raise is owed (0: none). */
  owedUnits: number;
  /** Units refunded on the line without a return (units_refunded). A caller that already adds the units returned passes them here. */
  unitsRefunded: number;
  /** Units claimed by returns or given to exchanges that are not already in `unitsRefunded` (return_credit, exchange_line). */
  unitsClaimed: number;
  /** Cash refunded on the line, with its tax. */
  cashRefundedMinor: bigint;
};

export type PaidLine = {
  /** The units the line holds now. */
  ordered: number;
  /** Units the customer paid for: those the line holds now, less a raise still owed, plus the units a cut took off that a refund had paid back. */
  paidUnits: number;
  /** Whether a raise on the line is owed: the line is refused for a refund or a return until it is paid. */
  owed: boolean;
  /** Units refunded on the line that no cut took off: the ones that still use up its units. */
  refundedOnLine: number;
  /** Units that can still be refunded or returned. */
  refundableUnits: number;
  /** What the paid units are worth. */
  paidValueMinor: bigint;
  /** What can still be refunded in cash: the value of the paid units, less the units claimed, less what was refunded. */
  refundableValueMinor: bigint;
};

type Priced = { unitPriceMinor: bigint; discountMinor: bigint; taxMinor: bigint };

/**
 * What `k` of the units a line holds now (`now`) are worth: the share of its net total at those units (the placed discount's share of them, and the
 * edit's own discount) plus the share of its tax, which an edit does not recalculate; each share rounded half up on its own, the one rule a return's
 * credit, a refund by line and the money ledger value units by (returns/store.ts lineValue). `placed` is the line's units as sold. A line standing
 * at 0 units is worth nothing.
 */
export function valueOfUnits(line: Priced & { placed: number; now: number; editDiscountMinor: bigint }, k: number): bigint {
  if (line.now <= 0 || k <= 0) return 0n;
  const net = line.unitPriceMinor * BigInt(line.now) - (line.discountMinor * BigInt(line.now)) / BigInt(line.placed) - line.editDiscountMinor;
  if (net + line.taxMinor <= 0n) return 0n;
  const share = (amount: bigint) => (amount * BigInt(k) * 2n + BigInt(line.now)) / (2n * BigInt(line.now));
  return share(net) + share(line.taxMinor);
}

/** `valueOfUnits` for an order line row (`quantity` as sold, `editedQuantity` as an edit left it). */
export function lineValue(line: Priced & { quantity: number; editedQuantity: number | null; editDiscountMinor: bigint }, k: number): bigint {
  return valueOfUnits({ ...line, placed: line.quantity, now: line.editedQuantity ?? line.quantity }, k);
}

/** The units refunded by line that no cut took off the line: the ones that still use up the line's edited quantity. */
export const refundedOnLine = (refunded: number, absorbed: number): number => Math.max(0, refunded - absorbed);

/** The paid units of one line, what they are worth and what is left to refund: ledger P4 and P5 for a line. */
export function derivePaidLine(f: LineMoneyFacts): PaidLine {
  const ordered = f.editChanges.unitsNow ?? f.sale.units;
  const owed = f.owedUnits > 0;
  const paidUnits = Math.max(0, ordered - f.owedUnits) + f.editChanges.absorbedUnits;
  const used = refundedOnLine(f.unitsRefunded, f.editChanges.absorbedUnits);
  // A line an edit took to 0 units is valued at the price it was sold at, so the units a cut took off it are still worth what was paid for them.
  const valued = ordered > 0
    ? { ...f.sale, placed: f.sale.units, now: ordered, editDiscountMinor: f.editChanges.editDiscountMinor }
    : { ...f.sale, placed: f.sale.units, now: f.sale.units, editDiscountMinor: 0n };
  const left = valueOfUnits(valued, Math.max(0, paidUnits - f.unitsClaimed)) - f.cashRefundedMinor;
  return {
    ordered, paidUnits, owed, refundedOnLine: used,
    refundableUnits: owed ? 0 : Math.max(0, ordered - used - f.unitsClaimed),
    paidValueMinor: valueOfUnits(valued, paidUnits),
    refundableValueMinor: left > 0n ? left : 0n,
  };
}

export const settleFirst = (title: string, what: string) => `Settle the outstanding edit for "${title}" before ${what} it.`;

// ---- the order's edits ------------------------------------------------------------------------------------------------------------

/** The units a cut took off one refund by line (one row of cm__refund_lines): its quantity was already paid back, so the cut takes nothing for them. `unitMinor` is what the cut took off per unit. */
export type CutAbsorption = { refundId: string; units: number; unitMinor: string };

/** An order edit as the facts need it: what it changed, what it did to the price, what was paid for it. */
export type EditFact = {
  id: string; createdAt: Date; priceDifferenceMinor: bigint; paidMinor: bigint;
  changes: { lineId: string; fromQuantity: number; toQuantity: number; unitPriceMinor: string; absorbed?: CutAbsorption[] }[];
};

/** A refund by line that has not failed (succeeded or pending): the only refunds a cut can have taken units off. */
export type LiveRefundLine = { refundId: string; lineId: string; quantity: number };

const keyOf = (refundId: string, lineId: string) => `${refundId}:${lineId}`;

/**
 * The edits with only the absorption that still stands: a cut's absorbed units count while the refund line they stand on is live, and never beyond its quantity. A refund that failed at Stripe
 * releases them, because nothing was paid back for them. The absorption is read here, per line, and never stored as a count.
 */
export function liveEdits(edits: EditFact[], live: LiveRefundLine[]): EditFact[] {
  const room = new Map(live.map((r) => [keyOf(r.refundId, r.lineId), r.quantity]));
  return [...edits].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1)).map((e) => ({
    ...e,
    changes: e.changes.map((c) => {
      const absorbed: CutAbsorption[] = [];
      for (const a of c.absorbed ?? []) {
        const k = keyOf(a.refundId, c.lineId);
        const units = Math.min(a.units, room.get(k) ?? 0);
        if (units <= 0) continue;
        room.set(k, (room.get(k) ?? 0) - units);
        absorbed.push({ ...a, units });
      }
      return { ...c, absorbed };
    }),
  }));
}

/** The units that cuts took off each line, because refunds by line had already paid them back (of the live edits). */
export function absorbedOf(edits: Pick<EditFact, "changes">[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const e of edits) for (const c of e.changes) for (const a of c.absorbed ?? []) out.set(c.lineId, (out.get(c.lineId) ?? 0) + a.units);
  return out;
}

/** What an edit's cuts took off that refunds had already paid back: money that left, so it is no credit for a raise. */
export const absorbedValue = (e: Pick<EditFact, "changes">): bigint => e.changes.reduce((n, c) => (c.absorbed ?? []).reduce((m, a) => m + BigInt(a.units) * BigInt(a.unitMinor), n), 0n);

/**
 * The units of each line whose raise the customer has not paid for (`edits` are the live edits: `liveEdits`). What the edits left owed is their price differences, with the money of their
 * absorbed cuts left out (a cut's credit that a refund had already paid is not a credit), less what they were paid and what a manual payment of the order took, plus the credits of cuts that
 * were paid out in cash (a refund of an amount: they no longer offset a raise made after them). While that is more than 0 the order cannot say which raise the missing money belongs to, so
 * every raise that its own edit was not paid for is unpaid.
 */
export function owedUnitsOf(manualPaidEditMinor: bigint, edits: EditFact[], paidOutCreditsMinor = 0n): Map<string, number> {
  const effective = (e: EditFact) => e.priceDifferenceMinor + absorbedValue(e);
  const credits = edits.reduce((n, e) => (effective(e) < 0n ? n - effective(e) : n), 0n);
  const owed = edits.reduce((n, e) => n + effective(e) - e.paidMinor, -manualPaidEditMinor) + (paidOutCreditsMinor < credits ? paidOutCreditsMinor : credits);
  const lines = new Map<string, number>();
  if (owed <= 0n) return lines;
  for (const e of edits) {
    const raises = e.changes.filter((c) => c.toQuantity > c.fromQuantity);
    const raised = raises.reduce((n, c) => n + BigInt(c.unitPriceMinor) * BigInt(c.toQuantity - c.fromQuantity), 0n);
    if (raised > e.paidMinor) {
      for (const c of raises) lines.set(c.lineId, (lines.get(c.lineId) ?? 0) + c.toQuantity - c.fromQuantity);
      continue;
    }
    // A raise in value alone (an edit's discount taken off, no unit added) raised the line's price too: while the edit's difference is unpaid it is owed for the lines the edit
    // left at the same quantity (a line it cut is not one it raised). One unit stands for it, so the line is refused as an unpaid quantity raise is.
    if (effective(e) > e.paidMinor) {
      for (const c of e.changes) if (c.toQuantity === c.fromQuantity) lines.set(c.lineId, Math.max(1, lines.get(c.lineId) ?? 0));
    }
  }
  return lines;
}

/**
 * The money the order's refunds hold that its total does not count yet: a line refund lowers what the customer has paid, so the order reads as owing it until a cut takes the units
 * off. It is what the edit balance says is owed (`outstanding`: the total with every edit, less what was paid net of refunds), never more than was refunded.
 */
export function absorbRoomMinor(o: { totalMinor: bigint; exchangePaidMinor: bigint; capturedMinor: bigint; refundedMinor: bigint }, editDifferences: bigint[]): bigint {
  const owedNow = editDifferences.reduce((n, d) => n + d, o.totalMinor + o.exchangePaidMinor) - (o.capturedMinor - o.refundedMinor);
  const room = owedNow < o.refundedMinor ? owedNow : o.refundedMinor;
  return room > 0n ? room : 0n;
}

/**
 * The refunds by line each cut of an edit takes units off. A cut absorbs no more units than it took, than the line's live refunds hold that no earlier cut took (`refunds`, oldest first),
 * or than `roomMinor` holds; each unit takes its price off that money, in order. `cutMinor` is what the cut took off the line's price. The result names the refunds, so the units stop
 * counting if one of them fails.
 */
export function absorbCuts(cuts: { lineId: string; cutUnits: number; cutMinor: bigint }[], refunds: LiveRefundLine[], absorbedBefore: Map<string, number>, roomMinor: bigint): Map<string, CutAbsorption[]> {
  const out = new Map<string, CutAbsorption[]>();
  const taken = new Map(absorbedBefore);
  let room = roomMinor;
  for (const cut of cuts) {
    if (cut.cutUnits <= 0 || cut.cutMinor < 0n || room <= 0n) continue;
    const unit = cut.cutMinor / BigInt(cut.cutUnits);
    const byMoney = unit > 0n ? Number(room / unit > BigInt(cut.cutUnits) ? BigInt(cut.cutUnits) : room / unit) : cut.cutUnits;
    let want = Math.min(cut.cutUnits, byMoney);
    const rows: CutAbsorption[] = [];
    for (const r of refunds) {
      if (want <= 0) break;
      if (r.lineId !== cut.lineId) continue;
      const k = keyOf(r.refundId, r.lineId);
      const units = Math.min(want, r.quantity - (taken.get(k) ?? 0));
      if (units <= 0) continue;
      taken.set(k, (taken.get(k) ?? 0) + units);
      rows.push({ refundId: r.refundId, units, unitMinor: unit.toString() });
      want -= units;
      room -= unit * BigInt(units);
    }
    if (rows.length) out.set(cut.lineId, rows);
  }
  return out;
}

/** The units already absorbed on each refund line, by `refundId:lineId`: what a new cut cannot take again. */
export function absorbedByRefund(edits: Pick<EditFact, "changes">[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const e of edits) for (const c of e.changes) for (const a of c.absorbed ?? []) out.set(keyOf(a.refundId, c.lineId), (out.get(keyOf(a.refundId, c.lineId)) ?? 0) + a.units);
  return out;
}

/** The sum of minor-unit amounts (the refund readers add through the money module, not by hand). */
export const sumMinor = (...amounts: readonly bigint[]): bigint => amounts.reduce((n, a) => n + a, 0n);
