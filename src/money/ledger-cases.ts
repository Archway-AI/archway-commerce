// Cases for the v3.1 exit check: every 7.1 row, every case in FABLE-LEDGER-V2-REVIEW.md and its scripts, selected 7.2 rows, and the faulty sequences.
// Expected values are literals from 7.1, the review and the v2 scripts' printed output, never computed by the planner.
import { append, plan, derive, newOrder, shopAmounts, commandHash, BLANK, divRound, lineShares } from "./ledger.ts";
import type { AppendResult, Command, CommandRow, Draft, Entry, Flag, Header, Order, State } from "./ledger.ts";
import { distributeShippingAndTax, share } from "../orders/refund-calc.ts";

// Today's tables as the cases mirror them (P1) and the request statuses (P10).
interface RefundLeg { amount: bigint; status: string }
interface RefundRow { id: string | undefined; amount_minor: bigint; shipping_minor?: bigint; status: string; legs: Record<string, RefundLeg> }
interface Stored { orderTotal: bigint; edits: { id: string | undefined; price_difference_minor: bigint }[]; refunds: RefundRow[]; refundLines: { refund_id: string | undefined; order_line_id: string; quantity: bigint; amount_minor: bigint; subtotal_minor?: bigint; tax_minor?: bigint }[]; paymentTxns: { id: string | null | undefined; amount_minor: bigint | undefined; status: string; kind: string }[]; requestAmounts: Record<string, bigint | undefined> }
interface Sources { status: Record<string, string>; requests: Record<string, unknown> }
export interface Snap { tag: string; faulty: boolean; header: Header; entries: Entry[]; flags: Flag[]; commands: CommandRow[]; stored: Stored; sources: Sources; financialStatus: string | null; asOf: number }
export interface Ctx { o: Order; stored: Stored; sources: Sources; snaps: Snap[]; history: Command[]; faulty: boolean }
// The check the test hands each correct case: name, what the planner produced, the literal the case expects.
export interface Checker { check: (name: string, got: unknown, want: unknown) => void }
type Case = (t: Checker) => Ctx;
// What run() returns: every non-refused append carries its entries (replayed or fresh).
export interface Ran { entries: Entry[]; issued?: bigint; cap?: bigint | null; replayed?: boolean }

// ---------- harness: today's tables (P1), request statuses (P10), a snapshot after every group ----------
export function makeCtx(id: string, header?: Partial<Header>): Ctx {
  return { o: newOrder(id, header), stored: { orderTotal: 0n, edits: [], refunds: [], refundLines: [], paymentTxns: [], requestAmounts: {} }, sources: { status: {}, requests: {} }, snaps: [], history: [], faulty: false };
}
const snap = (c: Ctx, tag: string) => c.snaps.push({ tag, faulty: c.faulty, header: { ...c.o.header }, entries: c.o.entries.slice(), flags: c.o.flags.map((f) => ({ ...f })), commands: [...c.o.commands.values()].map((m) => ({ ...m })), stored: structuredClone(c.stored), sources: structuredClone(c.sources), financialStatus: c.o.financial_status, asOf: c.o.clock });
export const asDb = (c: Ctx): Snap => c.snaps.at(-1)!;
// v3.2: refund status is kept per leg, as today keeps one cm__refunds row per leg. A refund is pending while any leg is
// pending; then succeeded when any leg succeeded (or it has no leg), else failed. Its stored amount is the sum of the legs that did not fail.
const settle = (row: RefundRow): string => { const v = Object.values(row.legs); row.amount_minor = v.filter((l) => l.status !== "failed").reduce((a, l) => a + l.amount, 0n);
  row.status = v.some((l) => l.status === "pending") ? "pending" : v.length === 0 || v.some((l) => l.status === "succeeded") ? "succeeded" : "failed"; return row.status; };
const neg = (es: Draft[], k: string) => -es.filter((e) => e.kind === k).reduce((s, e) => s + e.amount_minor!, 0n);
// Today's rows are built from the command's facts (what today's code stores), never from the planner's entries, so P1 compares two sources.
function mirror(c: Ctx, cmd: Command, r: AppendResult, before: Entry[]) {
  const s = c.stored, st = c.sources.status, es = r.entries ?? [];
  // today: refund-calc's cumulative share of the line's net for the units already gone and these (refund-calc.ts calculateRefundMath).
  // cm__refund_lines.amount_minor holds merchandise net of tax (refund.ts paidLines, db/0712); the tax goes to cm__refunds.tax_minor.
  // alreadyRefundedQty counts the units of today's refund lines that did not fail, not units a return received and nobody refunded yet.
  const unitAmount = (line: string, qty: bigint) => { const L = lineShares(before, line);
    const gone = s.refundLines.filter((l) => l.order_line_id === line && s.refunds.find((r) => r.id === l.refund_id)?.status !== "failed").reduce((n, l) => n + l.quantity, 0n);
    return share(L.net, gone + qty, L.qty) - share(L.net, gone, L.qty); };
  switch (cmd.type) {
    case "place": s.orderTotal = cmd.lines!.reduce((a, l) => a + l.amount!, 0n) + (cmd.shipping?.amount ?? 0n); break;
    case "pay": s.paymentTxns.push({ id: cmd.txnId ?? cmd.ref, amount_minor: cmd.amount, status: "succeeded", kind: cmd.tender === "manual" ? "manual" : "sale" }); break;
    case "edit": { const d = cmd.changes!.reduce((a, x) => a + x.amount, 0n); s.edits.push({ id: cmd.editId, price_difference_minor: d }); s.orderTotal += d; break; }
    case "exchange_approve": s.orderTotal += cmd.add!.reduce((a, x) => a + x.amount, 0n); break;
    case "refund": {
      const legs = Object.fromEntries(cmd.legs!.map((l) => [l.ref, { amount: l.amount, status: l.tender === "stripe" ? "pending" : "succeeded" }]));
      const ship = cmd.shippingRefund; // today: cm__refunds.shipping_minor and tax_minor are stored apart (schema.ts:1172-1173 [f2])
      const row = { id: cmd.refundId, amount_minor: 0n, shipping_minor: ship ? ship.amount - (ship.tax ?? 0n) : 0n, status: "pending", legs }; settle(row); s.refunds.push(row);
      // today (refund.ts:596-616, 678-686) stores per line the units' value (subtotal_minor, the calculator's cumulative share) and the
      // merchandise PAID (amount_minor): the payout less the shipping and tax distributeShippingAndTax gives it, at most the lines' value,
      // shared over the lines by value. A payout below the value (a restocking fee) stores less.
      const ls = (cmd.lines ?? []).map((l) => { const L = lineShares(before, l.line); const sub = unitAmount(l.line, l.qty);
        const gone = s.refundLines.filter((x) => x.order_line_id === l.line && s.refunds.find((r) => r.id === x.refund_id)?.status !== "failed").reduce((n, x) => n + x.quantity, 0n);
        return { l, sub, tax: share(L.tax + L.incl, gone + l.qty, L.qty) - share(L.tax + L.incl, gone, L.qty) }; });
      const subAll = ls.reduce((a, x) => a + x.sub, 0n), lineTax = ls.reduce((a, x) => a + x.tax, 0n);
      const splits = distributeShippingAndTax(cmd.legs!.map((l) => l.amount), ship ? ship.amount - (ship.tax ?? 0n) : 0n, lineTax + (ship?.tax ?? 0n));
      const available = cmd.legs!.reduce((a, l) => a + l.amount, 0n) - splits.reduce((a, x) => a + x.shippingMinor + x.taxMinor, 0n);
      const merch = available < subAll ? available : subAll;
      const effTax = splits.reduce((a, x) => a + x.taxMinor, 0n), shipTax = ship?.tax ?? 0n, paidLineTax = effTax - (shipTax < effTax ? shipTax : effTax);
      let cum = 0n, taxCum = 0n;
      for (const { l, sub, tax } of ls) { const amount_minor = share(merch, cum + sub, subAll) - share(merch, cum, subAll); cum += sub;
        const tax_minor = share(paidLineTax, taxCum + tax, lineTax) - share(paidLineTax, taxCum, lineTax); taxCum += tax;
        s.refundLines.push({ refund_id: cmd.refundId, order_line_id: l.line, quantity: l.qty, amount_minor, subtotal_minor: sub, tax_minor }); }
      st[`refund:${cmd.refundId}`] = row.status; break;
    }
    case "request_refund": st[`gov_request:${cmd.requestId}`] = "approved"; s.requestAmounts[cmd.requestId!] = cmd.amount; break;
    case "book_refund": {
      // today: the refund row holds what Stripe booked (the command's amount), else the leg or request amount asked for
      const reserve0 = before.find((e) => e.kind === "reserve" && e.scope_seq === cmd.scope);
      let row = s.refunds.find((x) => x.id === cmd.refundId);
      const booked = cmd.amount ?? row?.legs[cmd.ref!]?.amount ?? (reserve0?.source_kind === "gov_request" ? s.requestAmounts[reserve0.source_id!] : neg(es, "refund"));
      if (!row) { row = { id: cmd.refundId, amount_minor: 0n, status: "pending", legs: {} }; s.refunds.push(row); }
      row.legs[cmd.ref!] = { amount: booked!, status: "succeeded" }; settle(row);
      const res = es.find((e) => e.kind === "unreserve");
      if (res?.source_kind === "gov_request") st[`gov_request:${res.source_id}`] = "executed";
      if (res?.source_kind === "refund" || (res && c.o.entries.find((x) => x.seq === res.reverses_seq)?.source_kind === "refund")) st[`refund:${cmd.refundId}`] = row.status;
      break;
    }
    case "release": {
      const r0 = c.o.entries.find((e) => e.kind === "reserve" && e.scope_seq === cmd.scope);
      if (r0?.source_kind === "gov_request") st[`gov_request:${r0.source_id}`] = "expired";
      if (r0?.source_kind === "refund") {
        const row = s.refunds.find((x) => x.id === r0.source_id);
        // v3.2: only the released leg fails; the refund is terminal once no leg is pending
        if (row) { for (const [ref, l] of Object.entries(row.legs)) if (l.status === "pending" && (cmd.ref == null || ref === cmd.ref)) l.status = "failed"; st[`refund:${r0.source_id}`] = settle(row); }
        else st[`refund:${r0.source_id}`] = "failed";
        // today deletes the refused leg with its refund lines and shipping part (refund.ts:719-725 [f2]); the release reverses the lowering
        if (cmd.failedLeg) { s.refundLines = s.refundLines.filter((l) => l.refund_id !== r0.source_id); if (row) row.shipping_minor = 0n; }
      }
      break;
    }
    case "refund_failed": { const row = s.refunds.find((x) => x.id === cmd.refundId); if (row) { for (const l of Object.values(row.legs)) l.status = "failed"; settle(row); row.status = "failed"; } st[`refund:${cmd.refundId}`] = "failed"; break; }
    case "outside_refund": s.refunds.push({ id: cmd.refundId, amount_minor: cmd.amount!, shipping_minor: 0n, status: "succeeded", legs: {} }); break;
    case "dispute_open": st[`dispute:${cmd.disputeId}`] = "open"; break;
    case "dispute_close": st[`dispute:${cmd.disputeId}`] = "closed"; break;
  }
}
// Property (step 1 item 5): a Commerce command never opens refund_beyond_captured or charged_below_zero; it is refused instead.
export const COMMERCE_COMMANDS = ["edit", "refund", "exchange_approve", "return_receive"];
export const commerceFlagBreaks: string[] = [];
function appendWatched(c: Ctx, cmd: Command): AppendResult {
  const r = append(c.o, cmd);
  if (!r.refused && !r.replayed && COMMERCE_COMMANDS.includes(cmd.type))
    for (const f of c.o.flags.filter((x) => x.opened_key === cmd.key && (x.rule === "refund_beyond_captured" || x.rule === "charged_below_zero"))) commerceFlagBreaks.push(`${c.o.id}:${cmd.key}:${f.rule}`);
  return r;
}
// Property (step 1 item 5): at the end of a correct case no Stripe tax flag is open, except in the cases named here with the reason.
export const STRIPE_FLAG_OPEN_AT_END: Record<string, string> = {
  A1: "open item 2: the kept-sale assumption lowers 260 where the ledger's tax part is 0",
  B2: "open item 2: goodwill on a kept charge (Stripe lowers 58 by the assumption, the ledger 0)",
  "outside refund of 1210 on the link after T9's edit: booked, never refused": "an outside fact beyond its engine bucket; Stripe has not answered",
  "refused: a tax part no engine leg can carry (stripe_tax_split)": "Stripe recorded 50 of the sale's 130 tax; a person decides",
};
export function run(c: Ctx, cmd: Command): Ran {
  const before = c.o.entries.slice();
  const r = appendWatched(c, cmd);
  if (r.refused) throw new Error(`unexpected refusal of ${cmd.key}: ${r.refused.message}`);
  if (!r.replayed) { mirror(c, cmd, r, before); c.history.push(cmd); }
  snap(c, cmd.key);
  return r as Ran;
}
export function refused(c: Ctx, cmd: Command): string { const before = c.o.entries.length; const r = appendWatched(c, cmd); if (!r.refused) throw new Error(`expected a refusal of ${cmd.key}`); if (c.o.entries.length !== before) throw new Error("a refusal wrote entries"); snap(c, `${cmd.key} (refused)`); return r.refused.code; }
const COMMAND_OF: Record<string, string> = { placement: "place", payment: "pay", edit: "edit", refund_plan: "refund", refund_booking: "book_refund", outside_refund: "outside_refund", release: "release", dispute: "dispute_open", exchange: "exchange_approve", return: "return_receive", write_off: "return_close", tax: "tax", debt: "debt" };
// Faulty entries written past the planner, as today's code or a broken planner would. Seq, group and hash are assigned so only the named fault differs.
export function inject(c: Ctx, groupKind: string, key: string, raw: Draft[], { shop = true }: { shop?: boolean } = {}): Entry[] {
  c.faulty = true;
  const base = c.o.entries.length;
  const es = raw.map((e, i) => ({ ...BLANK, currency: c.o.header.currency, ...e, seq: base + i + 1, group_seq: base + 1, group_kind: groupKind, group_key: key, command_hash: commandHash({ key, raw: raw.length }), replay_key: e.replay_key ?? `faulty:${key}:${i}` }) as Entry);
  c.o.entries.push(...(shop ? shopAmounts(c.o.header, c.o.entries, es) : es.map((x) => ({ ...x, shop_run: x.shop_run ?? null }))));
  // the command row the append would write, so only the named fault differs (1.4)
  c.o.commands.set(key, { group_key: key, command_hash: es[0].command_hash as string, command: COMMAND_OF[groupKind], first_seq: base + 1 });
  c.o.financial_status = derive(c.o.header, c.o.entries).status;
  snap(c, `${key} (injected)`);
  return es;
}
const d = (c: Ctx): State => derive(c.o.header, c.o.entries);
const flagOpen = (c: Ctx, rule: string) => c.o.flags.some((f) => f.rule === rule && f.closed_seq == null);

// ---------- orders ----------
const B = (qty: bigint, unit = 1000n) => ({ line: "B", qty, amount: qty * unit });
const A = (qty: bigint, unit = 2000n) => ({ line: "A", qty, amount: qty * unit });
const edit = (c: Ctx, key: string, ...changes: NonNullable<Command["changes"]>) => run(c, { type: "edit", key, editId: key, changes });
function probe(id = "probe", qty = 3n, unit = 1000n, ship = 500n, pays: [string, bigint | null, string?][] = [["pi_1", null]]): Ctx {
  const c = makeCtx(id);
  run(c, { type: "place", key: "place", lines: [{ line: "B", qty, amount: qty * unit }], shipping: { amount: ship } });
  const total = qty * unit + ship;
  if (pays.length === 1) run(c, { type: "pay", key: "pay", ref: pays[0][0], amount: total });
  else for (const [ref, amt, tender] of pays) run(c, { type: "pay", key: `pay:${ref}`, ref, tender, amount: amt as bigint });
  return c;
}
const split = () => probe("split", 3n, 1000n, 500n, [["gc_1", 300n, "gift_card"], ["pi_1", 3200n, "stripe"]]);
const twoReturns = (id: string) => { const c = makeCtx(id);
  run(c, { type: "place", key: "place", lines: [{ line: "B", qty: 4n, amount: 4000n }] }); run(c, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 4000n });
  run(c, { type: "return_receive", key: "recv1", returnId: "ret1", gen: 0, lines: [{ line: "B", qty: 3n }] }); run(c, { type: "return_receive", key: "recv2", returnId: "ret2", gen: 0, lines: [{ line: "B", qty: 1n }] }); return c; };
// Commerce refund on Stripe: plan (reserve) then booking. amount-only => G = amount (open item 3 ruling).
function refundStripe(c: Ctx, key: string, amount: bigint, { ref = "pi_1", G = amount, book = true, booked }: { ref?: string; G?: bigint; book?: boolean; booked?: bigint } = {}) {
  const p = run(c, { type: "refund", key, refundId: key, legs: [{ tender: "stripe", ref, amount }], G });
  const scope = p.entries[0].group_seq;
  const b = book ? run(c, { type: "book_refund", key: `${key}:book`, scope, ref, refundId: key, amount: booked }) : null;
  return { issued: p.issued!, bookIssued: b?.issued ?? 0n, scope, plan: p };
}
const lined = (c: Ctx, key: string, lines: [string, bigint][], legs: NonNullable<Command["legs"]>, G = 0n) => run(c, { type: "refund", key, refundId: key, lines: lines.map(([line, qty]) => ({ line, qty })), legs, G });
// TAXCALC6 order: 3 x B at 1130 (130 tax), Checkout with automatic tax, so Stripe keeps the sale (stripe_kept).
function taxOrder(id: string): Ctx {
  const c = makeCtx(id);
  run(c, { type: "place", key: "place", lines: [{ line: "B", qty: 3n, amount: 3390n, tax: 390n }] });
  run(c, { type: "pay", key: "pay", ref: "pi_t", amount: 3390n, tax: 390n, taxOwner: "stripe_kept" });
  return c;
}
const spend = (c: Ctx) => edit(c, "spend", { line: "B", qty: -2n, amount: -2260n, tax: -260n }, { line: "A", qty: 1n, amount: 2260n, tax: 260n });
// T8 order: B 1050 (50 tax at 5%) x 2, shipping 525 (25 tax), kept original charge; edit swaps one B for A 2260 (260 tax at 13%), link pays 1210.
function t8Order(id: string): Ctx {
  const c = makeCtx(id);
  run(c, { type: "place", key: "place", lines: [{ line: "B", qty: 2n, amount: 2100n, tax: 100n }], shipping: { amount: 525n, tax: 25n } });
  run(c, { type: "pay", key: "pay", ref: "pi_orig", amount: 2625n, tax: 125n, taxOwner: "stripe_kept" });
  edit(c, "swap", { line: "B", qty: -1n, amount: -1050n, tax: -50n }, { line: "A", qty: 1n, amount: 2260n, tax: 260n });
  run(c, { type: "pay", key: "pay:link", ref: "pi_link", amount: 1210n, tax: 210n, taxOwner: "engine", taxTxn: "tx_edit" });
  run(c, { type: "tax", key: "tax:edit", facts: [{ owner: "engine", txn: "tx_edit", ref: "A", amount: 2260n, tax: 260n, id: "tx_edit" }, { owner: "engine", txn: "tx_edit", ref: "A", amount: -1050n, tax: -50n, id: "tr_transfer" }] });
  return c;
}
const bucket = (c: Ctx, owner: string, txn: string, ref?: string | null) => d(c).buckets[`${owner}|${txn}|${ref ?? "-"}`];
function t8Refund(c: Ctx, refundTargets?: Command["targets"]) {
  const p = run(c, { type: "refund", key: "r8", refundId: "r8", targets: refundTargets, returnId: refundTargets ? "ret1" : undefined, legs: [{ tender: "stripe", ref: "pi_link", amount: 1210n }, { tender: "stripe", ref: "pi_orig", amount: 1050n }], G: refundTargets ? 0n : 2260n });
  const scope = p.entries[0].group_seq;
  run(c, { type: "book_refund", key: "r8:link", scope, ref: "pi_link", refundId: "r8" });
  run(c, { type: "book_refund", key: "r8:orig", scope, ref: "pi_orig", refundId: "r8" });
  return p;
}
const sumCause = (r: Ran, cause: string) => r.entries.filter((x) => x.cause === cause).reduce((s, x) => s + x.amount_minor, 0n);
const owing500 = (id: string) => { const c = probe(id); edit(c, "e1", B(1n)); run(c, { type: "pay", key: "pay2", ref: "pi_2", amount: 500n }); return c; };
const cellTax = (p: Ran, ref: string) => p.entries.filter((e) => e.kind === "reserve" && e.tender_ref === ref).reduce((s, e) => s + e.tax_minor, 0n);

function unitByUnit(t: Checker, id: string, lineTotal: bigint, legs: bigint[]): Ctx {
  const c = makeCtx(id);
  run(c, { type: "place", key: "place", lines: [{ line: "B", qty: 3n, amount: lineTotal }] });
  run(c, { type: "pay", key: "pay", ref: "pi_1", amount: lineTotal });
  legs.forEach((amount, i) => {
    const p = lined(c, `r${i + 1}`, [["B", 1n]], [{ tender: "stripe", ref: "pi_1", amount }]);
    t.check(`unit ${i + 1}: units_refunded, issued`, [p.entries.find((e) => e.kind === "units_refunded")!.amount_minor, p.issued], [-amount, 0n]);
    run(c, { type: "book_refund", key: `r${i + 1}:book`, scope: p.entries[0].group_seq, ref: "pi_1", refundId: `r${i + 1}` });
  });
  t.check("line B units, value; owed", [d(c).lines.B.units, d(c).lines.B.value, d(c).owed], [0n, 0n, 0n]);
  return c;
}

// ---------- correct sequences ----------
// Each case: (t) => void; t.check(name, got, want). Every snapshot of a correct case must give zero rows from every rule.
export const CORRECT: Record<string, Case> = {
  // 7.1 LOOPFIX probe order: 3 x B at 1000, shipping 500, paid 3500; A = 2000.
  S1: (t) => { const c = probe(); const r = refundStripe(c, "r1", 1000n); t.check("concession", r.issued, 1000n); t.check("owed", d(c).owed, 0n); return c; },
  S2: (t) => { const c = probe(); refundStripe(c, "r1", 1000n); edit(c, "e1", A(1n)); t.check("owed after +2000", d(c).owed, 2000n); run(c, { type: "pay", key: "pay2", ref: "pi_2", amount: 2000n }); t.check("owed after payment", d(c).owed, 0n); return c; },
  S3: (t) => { const c = probe(); edit(c, "e1", B(-2n)); t.check("owed after -2000", d(c).owed, -2000n); const a = refundStripe(c, "r1", 500n); t.check("refund 500 issued", a.issued, 0n); t.check("owed", d(c).owed, -1500n); const b = refundStripe(c, "r2", 1500n); t.check("refund 1500 issued", b.issued, 0n); t.check("owed", d(c).owed, 0n); return c; },
  S3b: (t) => { const c = probe(); edit(c, "e1", B(-2n)); const r = refundStripe(c, "r1", 2500n); t.check("concession", r.issued, 500n); t.check("owed", d(c).owed, 0n); edit(c, "e2", B(1n)); t.check("owed after +1000", d(c).owed, 1000n); return c; },
  S4: (t) => { const c = probe(); refundStripe(c, "r1", 1000n); edit(c, "e1", B(-2n)); t.check("owed", d(c).owed, -2000n); return c; },
  S4b: (t) => { const c = probe(); const r = refundStripe(c, "r1", 3000n); t.check("concession", r.issued, 3000n); const e = edit(c, "e1", B(-2n)); t.check("floor_order give-back", e.entries.filter((x) => x.cause === "floor_order").reduce((s, x) => s + x.amount_minor, 0n), 1500n); t.check("owed", d(c).owed, -500n); t.check("charged", d(c).charged, 0n); return c; },
  S5: (t) => { const c = probe(); edit(c, "e1", B(-2n)); const r = refundStripe(c, "r1", 2000n); t.check("issued", r.issued, 0n); t.check("owed", d(c).owed, 0n); edit(c, "e2", B(1n)); t.check("owed after +1000", d(c).owed, 1000n); return c; },
  S5b: (t) => { const c = probe(); edit(c, "e1", B(-2n)); refundStripe(c, "r1", 2000n); edit(c, "e2", A(2n)); t.check("owed after +4000", d(c).owed, 4000n); return c; },
  S5c: (t) => { const c = probe(); edit(c, "e1", B(-2n)); refundStripe(c, "r1", 2000n); edit(c, "e2", B(2n)); t.check("owed after +2000", d(c).owed, 2000n); return c; },
  S6: (t) => { const c = probe(); const r = refundStripe(c, "r1", 3500n); t.check("concession", r.issued, 3500n); t.check("owed", d(c).owed, 0n); edit(c, "e1", A(1n)); t.check("owed after +2000", d(c).owed, 2000n); run(c, { type: "pay", key: "pay2", ref: "pi_2", amount: 2000n }); t.check("owed", d(c).owed, 0n); t.check("refundable", d(c).refundable, 2000n); t.check("status", d(c).status, "partially_refunded"); return c; },
  S7: (t) => { const c = probe(); edit(c, "e1", A(1n)); t.check("owed after +2000", d(c).owed, 2000n); run(c, { type: "pay", key: "pay2", ref: "pi_2", amount: 2000n }); const r = refundStripe(c, "r1", 1000n, { ref: "pi_2" }); t.check("concession", r.issued, 1000n); t.check("owed", d(c).owed, 0n); edit(c, "e2", A(-1n)); t.check("owed after -2000", d(c).owed, -2000n); return c; },
  S7b: (t) => { const c = probe(); edit(c, "e1", A(1n)); run(c, { type: "pay", key: "pay2", ref: "pi_2", amount: 2000n }); edit(c, "e2", A(-1n)); t.check("owed after -2000", d(c).owed, -2000n); const r = refundStripe(c, "r1", 2000n, { ref: "pi_2" }); t.check("issued", r.issued, 0n); t.check("owed", d(c).owed, 0n); edit(c, "e3", A(1n)); t.check("owed after +2000", d(c).owed, 2000n); return c; },
  E1: (t) => { const c = probe(); run(c, { type: "edit", key: "one-step", editId: "one-step", changes: [B(-2n)] }); refundStripe(c, "r1", 2000n); run(c, { type: "edit", key: "one-step-2", editId: "one-step-2", changes: [B(1n)] }); t.check("owed", d(c).owed, 1000n); return c; },
  "P1 pending refund": (t) => { const c = probe(); edit(c, "e1", B(-2n)); const r = refundStripe(c, "r1", 2000n, { book: false }); t.check("issued", r.issued, 0n); t.check("owed", d(c).owed, -2000n); t.check("credit", d(c).credit, 0n); t.check("refundable", d(c).refundable, 1500n);
    t.check("a further refund of 500 at G = 0 is refused", refused(c, { type: "refund", key: "r2", refundId: "r2", legs: [{ tender: "stripe", ref: "pi_1", amount: 500n }], G: 0n }), "goodwill_exceeded");
    const g = refundStripe(c, "r3", 500n, { book: false }); t.check("further refund is goodwill", g.issued, 500n); return c; },
  "C3a (change 3)": (t) => { const c = probe("c3a", 2n, 30n, 0n); edit(c, "e1", B(-1n, 30n)); const r = run(c, { type: "request_refund", key: "q1", requestId: "q1", amount: 30n }); t.check("issued", r.issued, 0n); edit(c, "e2", B(1n, 30n)); t.check("due after the second edit", d(c).due, 30n);
    run(c, { type: "book_refund", key: "q1:book", scope: r.entries[0].group_seq, ref: "pi_1", refundId: "rq1" }); t.check("owed after refund", d(c).owed, 30n); return c; },
  "C3b own reservation": (t) => { const c = probe("c3b", 2n, 30n, 0n); edit(c, "e1", B(-1n, 30n)); const r = refundStripe(c, "r1", 30n, { G: 0n }); t.check("issued", r.issued! + r.bookIssued, 0n); t.check("owed", d(c).owed, 0n); return c; },
  // VLOOPFIX matrix: 2 x 2000 + 500.
  VS1: (t) => { const c = probe("vs", 2n, 2000n); refundStripe(c, "r1", 1000n); t.check("owed", d(c).owed, 0n); return c; },
  "VS2-VS3": (t) => { const c = probe("vs", 2n, 2000n); edit(c, "e1", B(-1n, 2000n)); refundStripe(c, "r1", 2000n); t.check("owed", d(c).owed, 0n); edit(c, "e2", B(1n, 2000n)); t.check("owed after +2000", d(c).owed, 2000n); return c; },
  VS4: (t) => { const c = probe("vs", 2n, 2000n); edit(c, "e1", B(-1n, 2000n)); const r = refundStripe(c, "r1", 1000n); t.check("issued", r.issued, 0n); edit(c, "e2", B(1n, 2000n)); t.check("owed", d(c).owed, 1000n); return c; },
  VS5: (t) => { const c = probe("vs", 2n, 2000n); refundStripe(c, "r1", 1000n); edit(c, "e1", B(1n, 2000n)); t.check("owed", d(c).owed, 2000n); return c; },
  VS6: (t) => { const c = probe("vs", 2n, 2000n); edit(c, "e1", B(-1n, 2000n)); const r = refundStripe(c, "r1", 2500n); t.check("concession", r.issued, 500n); t.check("owed", d(c).owed, 0n); return c; },
  // TAXCALC6: B 1130 incl. 130 tax, A 2260 incl. 260 tax, kept sale; spend = one edit [B -2 units, A +1].
  A1: (t) => { const c = taxOrder("a1"); spend(c); t.check("owed after the spend", d(c).owed, 0n); const r = run(c, { type: "request_refund", key: "q1", requestId: "q1", amount: 2260n }); t.check("base_request concession", r.issued, 2260n); t.check("flag outside_refund_beyond_credit", flagOpen(c, "outside_refund_beyond_credit"), true);
    const b = run(c, { type: "book_refund", key: "q1:book", scope: r.entries[0].group_seq, ref: "pi_t", refundId: "rq1" }); t.check("booking issued", b.issued, 0n); t.check("owed", d(c).owed, 0n);
    t.check("kept tax lowered by the assumption (Stripe 130, cash tax 390): stripe_tax_due open", flagOpen(c, "stripe_tax_due"), true);
    edit(c, "e2", { line: "B", qty: 1n, amount: 1130n, tax: 130n }); t.check("next edit +1 B: due", d(c).due, 1130n); return c; },
  "A1' on time": (t) => { const c = taxOrder("a1p"); edit(c, "e1", { line: "B", qty: -2n, amount: -2260n, tax: -260n }); const r = run(c, { type: "request_refund", key: "q1", requestId: "q1", amount: 2260n }); t.check("issued", r.issued, 0n); t.check("reserve tax part", r.entries[0].tax_minor, 260n);
    edit(c, "e2", { line: "A", qty: 1n, amount: 2260n, tax: 260n }); t.check("due once A is added", d(c).due, 2260n); run(c, { type: "book_refund", key: "q1:book", scope: r.entries[0].group_seq, ref: "pi_t", refundId: "rq1" }); t.check("due after booking", d(c).due, 2260n); t.check("owed", d(c).owed, 2260n);
    t.check("Stripe tax = cash tax", d(c).stripeTax, d(c).cashTax); return c; },
  B2: (t) => { const c = taxOrder("b2"); spend(c); const p = lined(c, "r1", [["A", 1n]], [{ tender: "stripe", ref: "pi_t", amount: 2260n }]); t.check("lined A issued", p.issued, 0n); t.check("cell tax part", p.entries.find((e) => e.kind === "reserve")!.tax_minor, 260n);
    run(c, { type: "book_refund", key: "r1:book", scope: p.entries[0].group_seq, ref: "pi_t", refundId: "r1" }); t.check("owed after lined A", d(c).owed, 0n); t.check("Stripe tax after lined A", d(c).stripeTax, 130n); t.check("cash tax after lined A", d(c).cashTax, 130n);
    const q = run(c, { type: "request_refund", key: "q2", requestId: "q2", amount: 500n }); t.check("goodwill concession", q.issued, 500n); run(c, { type: "book_refund", key: "q2:book", scope: q.entries[0].group_seq, ref: "pi_t", refundId: "rq2" }); t.check("owed", d(c).owed, 0n);
    t.check("goodwill on a kept charge: Stripe lowers 58 tax, the ledger 0: stripe_tax_due open (open item 2)", flagOpen(c, "stripe_tax_due"), true); return c; },
  T8: (t) => { const c = t8Order("t8"); t.check("Stripe = cash tax after the edit", [d(c).stripeTax, d(c).cashTax], [335n, 335n]); t.check("tx_edit/A remaining", [bucket(c, "engine", "tx_edit", "A").net, bucket(c, "engine", "tx_edit", "A").tax], [1000n, 210n]);
    run(c, { type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "A", qty: 1n }] });
    const p = t8Refund(c, [{ target: "line", line: "A", amount: 2260n }]); t.check("link leg tax part", cellTax(p, "pi_link"), 210n); t.check("original leg tax part", cellTax(p, "pi_orig"), 50n);
    t.check("stripe_tax_due open until Stripe answers", flagOpen(c, "stripe_tax_due"), true);
    run(c, { type: "tax", key: "tax:r8", facts: [{ owner: "engine", txn: "tx_edit", ref: "A", amount: -1210n, tax: -210n, id: "txr_r8" }] });
    t.check("Stripe tax, cash tax, value tax", [d(c).stripeTax, d(c).cashTax, d(c).valueTax], [75n, 75n, 75n]); t.check("tx_edit/A remaining", [bucket(c, "engine", "tx_edit", "A").net, bucket(c, "engine", "tx_edit", "A").tax], [0n, 0n]);
    t.check("line A tax collected, refunded", [d(c).lines.A.collectedTax, d(c).lines.A.outTax], [260n, 260n]); t.check("stripe_tax_due closed", flagOpen(c, "stripe_tax_due"), false); t.check("owed", d(c).owed, 0n); return c; },
  T9: (t) => { const c = t8Order("t9"); edit(c, "drop-A", { line: "A", qty: -1n, amount: -2260n, tax: -260n }); t.check("tax on credit", d(c).taxOnCredit, 260n); t.check("nothing due between edit and refund", [d(c).stripeTax, d(c).cashTax, flagOpen(c, "stripe_tax_due")], [335n, 335n, false]);
    const p = t8Refund(c, undefined); t.check("leg tax parts", [cellTax(p, "pi_link"), cellTax(p, "pi_orig")], [210n, 50n]);
    run(c, { type: "tax", key: "tax:r8", facts: [{ owner: "engine", txn: "tx_edit", ref: "A", amount: -1210n, tax: -210n, id: "txr_r8" }] });
    t.check("Stripe tax = cash tax", [d(c).stripeTax, d(c).cashTax], [75n, 75n]); t.check("owed", d(c).owed, 0n); return c; },

  // ---- v2: required-change cases and script cases ----
  "goodwill 3500, two edits of -1000 (partial give-back)": (t) => { const c = probe(); run(c, { type: "outside_refund", key: "o1", refundId: "o1", ref: "pi_1", amount: 3500n }); edit(c, "e1", B(-1n)); edit(c, "e2", B(-1n)); t.check("owed, charged", [d(c).owed, d(c).charged], [0n, 0n]); return c; },
  "dispute open, edit -1000, lost": (t) => { const c = probe(); const o = run(c, { type: "dispute_open", key: "dp", disputeId: "dp1", ref: "pi_1", amount: 3500n }); t.check("dispute concession", o.issued, 3500n); t.check("owed, position while open (change 19 wording)", [d(c).owed, d(c).position], [-3500n, 0n]);
    edit(c, "e1", B(-1n)); run(c, { type: "dispute_close", key: "dp:lost", disputeId: "dp1", outcome: "lost" }); t.check("owed, credit, charged", [d(c).owed, d(c).credit, d(c).charged], [0n, 0n, 0n]); t.check("status unchanged", d(c).status, "paid"); return c; },
  "dispute open, edit -1000, won": (t) => { const c = probe(); run(c, { type: "dispute_open", key: "dp", disputeId: "dp1", ref: "pi_1", amount: 3500n }); edit(c, "e1", B(-1n)); run(c, { type: "dispute_close", key: "dp:won", disputeId: "dp1", outcome: "won" });
    t.check("owed, credit, charged", [d(c).owed, d(c).credit, d(c).charged], [-1000n, 1000n, 2500n]); t.check("dispute_written_off closed", flagOpen(c, "dispute_written_off"), false); return c; },
  "dispute open then lost (no edit)": (t) => { const c = probe(); run(c, { type: "dispute_open", key: "dp", disputeId: "dp1", ref: "pi_1", amount: 3500n }); t.check("refundable while open", d(c).refundable, 0n); run(c, { type: "dispute_close", key: "dp:lost", disputeId: "dp1", outcome: "lost" }); t.check("owed, refundable", [d(c).owed, d(c).refundable], [0n, 0n]); t.check("flag dispute_written_off stays open", flagOpen(c, "dispute_written_off"), true); return c; },
  "dispute open then won (no edit)": (t) => { const c = probe(); run(c, { type: "dispute_open", key: "dp", disputeId: "dp1", ref: "pi_1", amount: 3500n }); run(c, { type: "dispute_close", key: "dp:won", disputeId: "dp1", outcome: "won" }); t.check("owed, refundable", [d(c).owed, d(c).refundable], [0n, 3500n]); return c; },
  "receive after floor-triggered approval (R4)": (t) => { const c = probe(); run(c, { type: "outside_refund", key: "o1", refundId: "o1", ref: "pi_1", amount: 3500n }); run(c, { type: "exchange_approve", key: "x1", returnId: "ret1", gen: 0, add: [{ line: "C", qty: 1n, amount: 1000n }], back: [{ line: "B", qty: 2n }] });
    t.check("charged after approval", d(c).charged, 1000n); run(c, { type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "B", qty: 2n }] }); t.check("charged, due after receive", [d(c).charged, d(c).due], [1000n, 1000n]); return c; },
  "close, goods never returned, one write_off group (R5)": (t) => { const c = probe(); run(c, { type: "outside_refund", key: "o1", refundId: "o1", ref: "pi_1", amount: 3500n }); run(c, { type: "exchange_approve", key: "x1", returnId: "ret1", gen: 0, add: [{ line: "C", qty: 1n, amount: 1000n }], back: [{ line: "B", qty: 2n }] });
    const p0 = d(c).position; const w = run(c, { type: "return_close", key: "close", returnId: "ret1", gen: 0 }); t.check("write-off issued", w.issued, 2000n); t.check("one group", new Set(w.entries.map((e) => e.group_kind)).size === 1 && w.entries[0].group_kind === "write_off", true); t.check("position before, after", [p0, d(c).position], [1000n, 1000n]); t.check("charged", d(c).charged, 1000n); return c; },
  "failed leg (gift 300 + Stripe 700), then retry (R2)": (t) => { const c = split(); const p = lined(c, "r1", [["B", 1n]], [{ tender: "gift_card", ref: "gc_1", amount: 300n }, { tender: "stripe", ref: "pi_1", amount: 700n }]); t.check("plan issued", p.issued, 0n);
    const f = run(c, { type: "release", key: "r1:failed", scope: p.entries[0].group_seq, ref: "pi_1", failedLeg: true }); t.check("failed_leg concession", f.issued, 300n); t.check("owed", d(c).owed, 0n); t.check("flag failed_refund_leg", flagOpen(c, "failed_refund_leg"), true);
    const q = lined(c, "r2", [["B", 1n]], [{ tender: "stripe", ref: "pi_1", amount: 700n }]); run(c, { type: "book_refund", key: "r2:book", scope: q.entries[0].group_seq, ref: "pi_1", refundId: "r2" });
    t.check("retry issued", q.issued, 0n); t.check("owed, credit", [d(c).owed, d(c).credit], [0n, 0n]); t.check("line B value", d(c).lines.B.value, 2000n); t.check("flag closed by the retry", flagOpen(c, "failed_refund_leg"), false); return c; },
  "change 3: owing 1000, lined refund of 1000": (t) => { const c = probe(); edit(c, "e1", B(1n)); t.check("owed", d(c).owed, 1000n);
    t.check("1000 cash at G = 0 refused", refused(c, { type: "refund", key: "r1", refundId: "r1", lines: [{ line: "B", qty: 1n }], legs: [{ tender: "stripe", ref: "pi_1", amount: 1000n }], G: 0n }), "goodwill_exceeded");
    const r = lined(c, "r2", [["B", 1n]], []); t.check("0 cash accepted, issued", r.issued, 0n); t.check("cash cap", r.cap, 0n); t.check("owed", d(c).owed, 0n); return c; },
  "change 3: owing 500, lined refund of 1000": (t) => { const c = probe(); edit(c, "e1", B(1n)); run(c, { type: "pay", key: "pay2", ref: "pi_2", amount: 500n }); t.check("owed", d(c).owed, 500n);
    t.check("1000 cash refused", refused(c, { type: "refund", key: "r1", refundId: "r1", lines: [{ line: "B", qty: 1n }], legs: [{ tender: "stripe", ref: "pi_1", amount: 1000n }], G: 0n }), "goodwill_exceeded");
    const r = lined(c, "r2", [["B", 1n]], [{ tender: "stripe", ref: "pi_1", amount: 500n }]); t.check("500 accepted, issued", r.issued, 0n); t.check("cash cap", r.cap, 500n); run(c, { type: "book_refund", key: "r2:book", scope: r.entries[0].group_seq, ref: "pi_1", refundId: "r2" }); t.check("owed", d(c).owed, 0n); return c; },
  "change 3: failed-leg retry on an order owing 1000 (R3)": (t) => { const c = split(); const p = lined(c, "r1", [["B", 1n]], [{ tender: "gift_card", ref: "gc_1", amount: 300n }, { tender: "stripe", ref: "pi_1", amount: 700n }]); run(c, { type: "release", key: "r1:failed", scope: p.entries[0].group_seq, ref: "pi_1", failedLeg: true });
    edit(c, "e1", B(1n)); t.check("owed before retry", d(c).owed, 1000n);
    t.check("retry with 700 cash refused", refused(c, { type: "refund", key: "r2", refundId: "r2", lines: [{ line: "B", qty: 1n }], legs: [{ tender: "stripe", ref: "pi_1", amount: 700n }], G: 0n }), "goodwill_exceeded");
    const r = lined(c, "r3", [["B", 1n]], []); t.check("retry with 0 cash issued", r.issued, 0n); t.check("owed after", d(c).owed, 300n); return c; },
  "goodwill reserve 500, Stripe books 400": (t) => { const c = probe(); const r = refundStripe(c, "r1", 500n, { booked: 400n }); t.check("issued", r.issued, 500n); t.check("owed, position", [d(c).owed, d(c).position], [0n, 0n]); return c; },
  "Stripe books more than reserved (600 of 500)": (t) => { const c = probe(); const r = refundStripe(c, "r1", 500n, { booked: 600n }); t.check("plan, booking issued", [r.issued, r.bookIssued], [500n, 100n]); t.check("flag", flagOpen(c, "outside_refund_beyond_credit"), true); t.check("owed", d(c).owed, 0n); return c; },
  "two reservations for one credit (change 18; ruling: not amended)": (t) => { const c = probe("two", 2n, 30n, 0n); edit(c, "e1", B(-1n, 30n)); const a = refundStripe(c, "rA", 30n, { G: 0n, book: false }); const b = run(c, { type: "request_refund", key: "qB", requestId: "qB", amount: 30n });
    t.check("issued A, B", [a.issued, b.issued], [0n, 30n]); run(c, { type: "release", key: "rA:released", scope: a.scope, ref: "pi_1" }); run(c, { type: "book_refund", key: "qB:book", scope: b.entries[0].group_seq, ref: "pi_1", refundId: "rqB" });
    t.check("owed, spendable credit", [d(c).owed, d(c).credit], [-30n, 30n]); t.check("flag outside_refund_beyond_credit is the control", flagOpen(c, "outside_refund_beyond_credit"), true); return c; },
  "replay (break.mjs 4): a re-plan of the same refund would issue 1000": (t) => { const c = probe(); edit(c, "e1", B(-2n)); const r1 = run(c, { type: "outside_refund", key: "o1", refundId: "o1", ref: "pi_1", amount: 1500n }); const n = c.o.entries.length;
    const r2 = run(c, { type: "outside_refund", key: "o1", refundId: "o1", ref: "pi_1", amount: 1500n }); t.check("first issued", r1.issued, 0n); t.check("replay returns the stored group", [r2.replayed, c.o.entries.length], [true, n]);
    t.check("a fresh plan of the same command now would issue", plan({ type: "outside_refund", key: "o1-again", refundId: "o1", ref: "pi_1", amount: 1500n }, c.o.header, c.o.entries, c.o.flags).issued, 1000n);
    let conflict: string | null = null; try { append(c.o, { type: "outside_refund", key: "o1", refundId: "o1", ref: "pi_1", amount: 1600n }); } catch (e) { conflict = (e as Error).message.split(":")[0]; } t.check("same key, other inputs", conflict, "replay_conflict"); return c; },
  "outside refund of 1210 on the link after T9's edit: booked, never refused": (t) => { const c = t8Order("t9o"); edit(c, "drop-A", { line: "A", qty: -1n, amount: -2260n, tax: -260n });
    const r = run(c, { type: "outside_refund", key: "o9", refundId: "o9", ref: "pi_link", amount: 1210n }); t.check("issued (credit 2260 covers it)", r.issued, 0n);
    t.check("tax part 139 puts 1071 net on a bucket holding 1000: booked, stripe_tax_due open", [r.entries.find((e) => e.kind === "refund")!.tax_minor, flagOpen(c, "stripe_tax_due")], [-139n, true]); return c; },
  "flag-only command replayed after its flag closed": (t) => { const c = makeCtx("tr"); run(c, { type: "place", key: "place", lines: [{ line: "I", qty: 1n, amount: 1130n, tax: 130n }] });
    run(c, { type: "pay", key: "pay", ref: "pi_1", amount: 1130n, tax: 130n, taxOwner: "engine", taxTxn: "tx_s" }); run(c, { type: "tax", key: "tax:s", facts: [{ owner: "engine", txn: "tx_s", ref: "I", amount: 1130n, tax: 130n, id: "tx_s" }] });
    run(c, { type: "tax_refused", key: "refused:1" }); t.check("stripe_tax_refused open", flagOpen(c, "stripe_tax_refused"), true);
    edit(c, "e-zero", { line: "J", qty: 1n, amount: 0n }); t.check("closed by the next group with equality", flagOpen(c, "stripe_tax_refused"), false);
    const again = append(c.o, { type: "tax_refused", key: "refused:1" }); t.check("replay writes nothing and does not reopen", [again.replayed, flagOpen(c, "stripe_tax_refused")], [true, false]); return c; },
  // ---- v2 author model cases ----
  "goodwill reservation released unpaid": (t) => { const c = probe(); const r = refundStripe(c, "r1", 500n, { book: false }); t.check("issued", r.issued, 500n); run(c, { type: "release", key: "r1:released", scope: r.scope, ref: "pi_1" }); t.check("owed, position", [d(c).owed, d(c).position], [0n, 0n]); return c; },
  "gift 300 + Stripe 700 goodwill, Stripe leg fails": (t) => { const c = split(); const p = run(c, { type: "refund", key: "r1", refundId: "r1", legs: [{ tender: "gift_card", ref: "gc_1", amount: 300n }, { tender: "stripe", ref: "pi_1", amount: 700n }], G: 1000n }); t.check("issued", p.issued, 1000n);
    run(c, { type: "release", key: "r1:released", scope: p.entries[0].group_seq, ref: "pi_1" }); t.check("owed, position", [d(c).owed, d(c).position], [0n, 0n]); t.check("concession kept (gift part paid)", -d(c).charged + 3500n, 300n); return c; },
  "exchange: approve, pay, receive": (t) => { const c = probe(); run(c, { type: "exchange_approve", key: "x1", returnId: "ret1", gen: 0, add: [A(1n)], back: [{ line: "B", qty: 1n }], fees: [{ line: "B", amount: 100n }] }); t.check("due at approval", d(c).due, 1100n);
    run(c, { type: "pay", key: "pay:x", ref: "pi_x", amount: 1100n }); t.check("owed after charge", d(c).owed, 0n); run(c, { type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "B", qty: 1n }] }); t.check("owed after receive", d(c).owed, 0n); return c; },
  "exchange: partial receipt": (t) => { const c = probe(); run(c, { type: "exchange_approve", key: "x1", returnId: "ret1", gen: 0, add: [A(1n)], back: [{ line: "B", qty: 2n }] });
    run(c, { type: "return_receive", key: "recv1", returnId: "ret1", gen: 0, lines: [{ line: "B", qty: 1n }] }); t.check("due at approval (A 2000 for 2 B)", d(c).due, 0n); t.check("owed after one of two", d(c).owed, 0n); t.check("units B", d(c).lines.B.units, 1n); run(c, { type: "return_receive", key: "recv2", returnId: "ret1", gen: 0, lines: [{ line: "B", qty: 1n }] }); t.check("owed after both", d(c).owed, 0n); return c; },
  "exchange unreturned: write-off": (t) => { const c = probe(); run(c, { type: "exchange_approve", key: "x1", returnId: "ret1", gen: 0, add: [A(1n)], back: [{ line: "B", qty: 1n }], fees: [{ line: "B", amount: 100n }] }); run(c, { type: "pay", key: "pay:x", ref: "pi_x", amount: 1100n });
    const w = run(c, { type: "return_close", key: "close", returnId: "ret1", gen: 0 }); t.check("write-off", w.issued, 1000n); t.check("owed", d(c).owed, 0n); t.check("flag", flagOpen(c, "exchange_unreturned"), true); return c; },
  "exchange unreturned with credit: credit kept": (t) => { const c = probe(); run(c, { type: "exchange_approve", key: "x1", returnId: "ret1", gen: 0, add: [A(1n)], back: [{ line: "B", qty: 1n }], fees: [{ line: "B", amount: 100n }] }); run(c, { type: "pay", key: "pay:x", ref: "pi_x", amount: 1100n }); edit(c, "e1", B(-1n));
    const w = run(c, { type: "return_close", key: "close", returnId: "ret1", gen: 0 }); t.check("write-off", w.issued, 1000n); t.check("owed", d(c).owed, -1000n); return c; },
  "exchange after a full goodwill refund": (t) => { const c = probe(); refundStripe(c, "r1", 3500n); run(c, { type: "exchange_approve", key: "x1", returnId: "ret1", gen: 0, add: [A(1n)], back: [{ line: "B", qty: 1n }], fees: [{ line: "B", amount: 100n }] }); t.check("due", d(c).due, 2100n); return c; },
  "exchange of units refunded as line items is refused": (t) => { const c = probe(); const p = lined(c, "r1", [["B", 3n]], [{ tender: "stripe", ref: "pi_1", amount: 3000n }]); run(c, { type: "book_refund", key: "r1:book", scope: p.entries[0].group_seq, ref: "pi_1", refundId: "r1" });
    t.check("refused", refused(c, { type: "exchange_approve", key: "x1", returnId: "ret1", gen: 0, add: [A(1n)], back: [{ line: "B", qty: 1n }] }), "P4_line"); return c; },
  "lined refund booked, then fails (bank return)": (t) => { const c = probe(); const p = lined(c, "r1", [["B", 1n]], [{ tender: "stripe", ref: "pi_1", amount: 1000n }]); run(c, { type: "book_refund", key: "r1:book", scope: p.entries[0].group_seq, ref: "pi_1", refundId: "r1" }); t.check("owed", d(c).owed, 0n);
    const f = run(c, { type: "refund_failed", key: "r1:failed", refundId: "r1" }); t.check("issued, owed, refundable", [f.issued, d(c).owed, d(c).refundable], [0n, 0n, 3500n]); return c; },
  "return refund booked, then fails: return_credit stays (change 15)": (t) => { const c = probe(); run(c, { type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "B", qty: 1n }] }); const p = run(c, { type: "refund", key: "r1", refundId: "r1", returnId: "ret1", targets: [{ target: "line", line: "B", amount: 1000n }], legs: [{ tender: "stripe", ref: "pi_1", amount: 1000n }], G: 0n });
    run(c, { type: "book_refund", key: "r1:book", scope: p.entries[0].group_seq, ref: "pi_1", refundId: "r1" }); run(c, { type: "refund_failed", key: "r1:failed", refundId: "r1" }); t.check("owed (credit back), units B", [d(c).owed, d(c).lines.B.units], [-1000n, 2n]); return c; },
  "goodwill refund booked, then fails": (t) => { const c = probe(); const r = refundStripe(c, "r1", 500n); const f = run(c, { type: "refund_failed", key: "r1:failed", refundId: "r1" }); t.check("issued, owed", [f.issued, d(c).owed], [0n, 0n]); t.check("concession given back", d(c).charged, 3500n); void r; return c; },
  // ---- 7.2 rows the model can express ----
  "B3 correct: edit removing a refunded line is refused": (t) => { const c = probe(); edit(c, "e1", A(1n)); run(c, { type: "pay", key: "pay2", ref: "pi_2", amount: 2000n }); const p = lined(c, "r1", [["A", 1n]], [{ tender: "stripe", ref: "pi_2", amount: 2000n }]); run(c, { type: "book_refund", key: "r1:book", scope: p.entries[0].group_seq, ref: "pi_2", refundId: "r1" });
    t.check("edit -1 A refused", refused(c, { type: "edit", key: "e2", editId: "e2", changes: [A(-1n)] }), "P4_line"); t.check("owed unchanged", d(c).owed, 0n); return c; },
  "two lined refunds of the same unit": (t) => { const c = probe("one", 1n, 1000n, 0n); lined(c, "r1", [["B", 1n]], [{ tender: "stripe", ref: "pi_1", amount: 1000n }]); t.check("second refused", refused(c, { type: "refund", key: "r2", refundId: "r2", lines: [{ line: "B", qty: 1n }], legs: [{ tender: "stripe", ref: "pi_1", amount: 1000n }], G: 0n }), "P4_line"); return c; },
  "payment on a voided order": (t) => { const c = makeCtx("void"); run(c, { type: "place", key: "place", lines: [B(3n)], shipping: { amount: 500n } }); run(c, { type: "cancel", key: "cancel" }); t.check("voided", d(c).status, "voided");
    run(c, { type: "pay", key: "pay", ref: "pi_1", amount: 3500n }); t.check("status, refundable", [d(c).status, d(c).refundable], ["paid", 3500n]); t.check("flag", flagOpen(c, "payment_on_cancelled_order"), true); return c; },
  "zero-total order": (t) => { const c = makeCtx("zero"); run(c, { type: "place", key: "place", lines: [{ line: "Z", qty: 1n, amount: 0n }] }); t.check("status, refundable", [d(c).status, d(c).refundable], ["paid", 0n]); return c; },
  "gift-card-only order (change 19 wording)": (t) => { const c = makeCtx("gift"); run(c, { type: "place", key: "place", lines: [B(1n)] }); run(c, { type: "pay", key: "pay", ref: "gc_1", tender: "gift_card", amount: 1000n }); t.check("captured, status", [d(c).captured, d(c).status], [1000n, "paid"]); return c; },
  "payment under a Checkout session id": (t) => { const c = makeCtx("cs"); run(c, { type: "place", key: "place", lines: [B(1n)] }); run(c, { type: "pay", key: "pay", ref: "cs_1", amount: 1000n, stripeRefundable: false }); t.check("refundable_by_stripe, flag", [d(c).tenders.cs_1.refundableByStripe, flagOpen(c, "non_stripe_refundable_payment")], [0n, true]);
    t.check("Stripe leg refused", refused(c, { type: "refund", key: "r1", refundId: "r1", legs: [{ tender: "stripe", ref: "cs_1", amount: 100n }], G: 100n }), "not_stripe_refundable"); return c; },
  "shipping refund: line 1000 + shipping 500": (t) => { const c = probe(); const p = run(c, { type: "refund", key: "r1", refundId: "r1", lines: [{ line: "B", qty: 1n }], targets: [{ target: "line", line: "B", amount: 1000n }, { target: "shipping", amount: 500n }], legs: [{ tender: "stripe", ref: "pi_1", amount: 1500n }], shippingRefund: { amount: 500n }, G: 0n });
    t.check("cells by target", p.entries.filter((e) => e.kind === "reserve").map((e) => `${e.target}:${e.amount_minor}`).join(","), "line:1000,shipping:500"); t.check("shipping refund is a lowering, not goodwill", p.issued, 0n); return c; },
  "inclusive-tax order": (t) => { const c = makeCtx("incl", { taxesIncluded: true }); run(c, { type: "place", key: "place", lines: [{ line: "I", qty: 1n, amount: 1200n, incl: 200n }] }); run(c, { type: "pay", key: "pay", ref: "pi_1", amount: 1200n, incl: 200n, taxOwner: "engine", taxTxn: "tx_s" });
    run(c, { type: "tax", key: "tax:s", facts: [{ owner: "engine", txn: "tx_s", ref: "I", amount: 1200n, tax: 200n, id: "tx_s" }] });
    const p = lined(c, "r1", [["I", 1n]], [{ tender: "stripe", ref: "pi_1", amount: 1200n }]); const cell = p.entries.find((e) => e.kind === "reserve"); t.check("cell 1200 with included 200, tax 0", [cell!.amount_minor, cell!.included_tax_minor, cell!.tax_minor], [1200n, 200n, 0n]);
    run(c, { type: "book_refund", key: "r1:book", scope: p.entries[0].group_seq, ref: "pi_1", refundId: "r1" }); run(c, { type: "tax", key: "tax:r1", facts: [{ owner: "engine", txn: "tx_s", ref: "I", amount: -1200n, tax: -200n, id: "txr_1" }] }); t.check("Stripe = cash tax", d(c).stripeTax, d(c).cashTax); return c; },
  "market order in shop money": (t) => { const c = makeCtx("mkt", { shopCurrency: "USD", shopTotal: 10000n }); run(c, { type: "place", key: "place", lines: [{ line: "M", qty: 1n, amount: 13500n }] }); run(c, { type: "pay", key: "pay", ref: "pi_1", amount: 13500n });
    const a = run(c, { type: "outside_refund", key: "o1", refundId: "o1", ref: "pi_1", amount: 4500n }); const b = run(c, { type: "outside_refund", key: "o2", refundId: "o2", ref: "pi_1", amount: 9000n });
    const shop = (r: Ran) => r.entries.find((e) => e.kind === "refund")!.shop_amount_minor; t.check("shop amounts", [shop(a), shop(b)], [-3333n, -6667n]); return c; },
  // ---- v3.1: closing cases on the v3 confirmation, with the figures their labels state ("hand-worked: ...") as literals. ----
  "X1 goodwill reserve 3000, edit -2000, Stripe books 2000 of 3000": (t) => { const c = probe("x1"); const p = run(c, { type: "refund", key: "r1", refundId: "r1", legs: [{ tender: "stripe", ref: "pi_1", amount: 3000n }], G: 3000n });
    t.check("floor gives back", sumCause(edit(c, "e1", B(-2n)), "floor_order"), 1500n);
    const b = run(c, { type: "book_refund", key: "r1:book", scope: p.entries[0].group_seq, ref: "pi_1", refundId: "r1", amount: 2000n });
    t.check("scope release gives back", sumCause(b, "scope_release"), 1000n); t.check("credit, owed, charged", [d(c).credit, d(c).owed, d(c).charged], [500n, -500n, 1000n]); return c; },
  "X2 Stripe books 600 of a 500 goodwill reservation, then the refund fails": (t) => { const c = probe("x2"); const r = refundStripe(c, "r1", 500n, { booked: 600n }); t.check("plan, booking issued", [r.issued, r.bookIssued], [500n, 100n]);
    t.check("both concessions in the reserve's scope", c.o.entries.filter((e) => e.kind === "concession").map((e) => e.scope_seq), [r.scope, r.scope]);
    run(c, { type: "refund_failed", key: "r1:failed", refundId: "r1" }); t.check("all cash back: owed, charged, net paid", [d(c).owed, d(c).charged, d(c).netPaid], [0n, 3500n, 3500n]); return c; },
  "X4 Commerce refund of 1210 on the link leg after T9's edit is refused": (t) => { const c = t8Order("x4"); edit(c, "drop-A", { line: "A", qty: -1n, amount: -2260n, tax: -260n });
    t.check("refused before Stripe", refused(c, { type: "refund", key: "r9", refundId: "r9", legs: [{ tender: "stripe", ref: "pi_link", amount: 1210n }], G: 0n }), "stripe_tax_bucket"); return c; },
  "Y1a owing 500: lined refund of one B with 500 cash, the Stripe leg fails": (t) => { const c = owing500("y1a"); t.check("owed before", d(c).owed, 500n);
    const p = lined(c, "r1", [["B", 1n]], [{ tender: "stripe", ref: "pi_1", amount: 500n }]); const f = run(c, { type: "release", key: "r1:failed", scope: p.entries[0].group_seq, ref: "pi_1", failedLeg: true });
    t.check("no concession; owed back to 500", [f.issued, d(c).owed], [0n, 500n]); return c; },
  "Y1b owing 500: lined refund booked, then the refund fails": (t) => { const c = owing500("y1b");
    const p = lined(c, "r1", [["B", 1n]], [{ tender: "stripe", ref: "pi_1", amount: 500n }]); run(c, { type: "book_refund", key: "r1:book", scope: p.entries[0].group_seq, ref: "pi_1", refundId: "r1" });
    const f = run(c, { type: "refund_failed", key: "r1:bounced", refundId: "r1" }); t.check("no concession; owed back to 500", [f.issued, d(c).owed], [0n, 500n]); return c; },
  "Y1c owing 500: lined refund of one B with no cash": (t) => { const c = owing500("y1c"); const p = lined(c, "r1", [["B", 1n]], []); t.check("issued, owed, credit", [p.issued, d(c).owed, d(c).credit], [0n, -500n, 500n]); return c; },
  "Z1 shipping refund 500 as a lowering (gift 300 + Stripe 200), the Stripe leg fails, then a retry of 200": (t) => { const c = split();
    const p = run(c, { type: "refund", key: "r1", refundId: "r1", shippingRefund: { amount: 500n }, targets: [{ target: "shipping", amount: 500n }], legs: [{ tender: "gift_card", ref: "gc_1", amount: 300n }, { tender: "stripe", ref: "pi_1", amount: 200n }], G: 0n });
    t.check("plan issued (the lowering covers the cash)", p.issued, 0n);
    const f = run(c, { type: "release", key: "r1:failed", scope: p.entries[0].group_seq, ref: "pi_1", failedLeg: true });
    t.check("shipping lowering reversed", f.entries.filter((e) => e.kind === "units_refunded").map((e) => `${e.target}:${e.amount_minor}`), ["shipping:500"]);
    t.check("failed_leg concession on shipping, in the scope", f.entries.filter((e) => e.kind === "concession").map((e) => `${e.target}:${e.amount_minor}:${e.concession_reason}:${e.scope_seq}`), [`shipping:-300:failed_leg:${p.entries[0].group_seq}`]);
    t.check("shipping value (500 back, less the 300 concession), owed", [d(c).lines.shipping.value, d(c).owed], [200n, 0n]);
    const q = run(c, { type: "refund", key: "r2", refundId: "r2", shippingRefund: { amount: 500n }, targets: [{ target: "shipping", amount: 200n }], legs: [{ tender: "stripe", ref: "pi_1", amount: 200n }], G: 0n });
    run(c, { type: "book_refund", key: "r2:book", scope: q.entries[0].group_seq, ref: "pi_1", refundId: "r2" });
    t.check("the retry gives the concession back (floor_line on shipping)", sumCause(q, "floor_line"), 300n);
    t.check("owed, shipping value, shipping cash out", [d(c).owed, d(c).lines.shipping.value, d(c).lines.shipping.out], [0n, 0n, 500n]); return c; },
  "Q1' shipping refund 500 as a lowering at G = 0, then a shipping edit and a second shipping refund": (t) => { const c = probe("q1");
    const p = run(c, { type: "refund", key: "r1", refundId: "r1", shippingRefund: { amount: 500n }, targets: [{ target: "shipping", amount: 500n }], legs: [{ tender: "stripe", ref: "pi_1", amount: 500n }], G: 0n });
    run(c, { type: "book_refund", key: "r1:book", scope: p.entries[0].group_seq, ref: "pi_1", refundId: "r1" }); t.check("issued, shipping value", [p.issued, d(c).lines.shipping.value], [0n, 0n]);
    t.check("edit shipping -500 refused", refused(c, { type: "edit", key: "e1", editId: "e1", changes: [{ line: "shipping", amount: -500n }] }), "P4_line");
    t.check("second shipping refund refused", refused(c, { type: "refund", key: "r2", refundId: "r2", shippingRefund: { amount: 500n }, targets: [{ target: "shipping", amount: 500n }], legs: [{ tender: "stripe", ref: "pi_1", amount: 500n }], G: 0n }), "P4_line"); return c; },
  "Q1c' shipping 525 including 25 tax refunded as a lowering": (t) => { const c = makeCtx("q1c");
    run(c, { type: "place", key: "place", lines: [{ line: "B", qty: 1n, amount: 1050n, tax: 50n }], shipping: { amount: 525n, tax: 25n } });
    run(c, { type: "pay", key: "pay", ref: "pi_1", amount: 1575n, tax: 75n, taxOwner: "engine", taxTxn: "tx_s" });
    run(c, { type: "tax", key: "tax:s", facts: [{ owner: "engine", txn: "tx_s", ref: "B", amount: 1050n, tax: 50n, id: "tx_s" }, { owner: "engine", txn: "tx_s", ref: "shipping", amount: 525n, tax: 25n, id: "tx_s2" }] });
    const p = run(c, { type: "refund", key: "r1", refundId: "r1", shippingRefund: { amount: 525n, tax: 25n }, targets: [{ target: "shipping", amount: 525n }], legs: [{ tender: "stripe", ref: "pi_1", amount: 525n }], G: 0n });
    t.check("lowering tax share (computed by the planner), reserve tax part, issued", [p.entries.find((e) => e.kind === "units_refunded")!.tax_minor, p.entries.find((e) => e.kind === "reserve")!.tax_minor, p.issued], [-25n, 25n, 0n]);
    run(c, { type: "book_refund", key: "r1:book", scope: p.entries[0].group_seq, ref: "pi_1", refundId: "r1" }); t.check("stripe_tax_due open until Stripe answers", flagOpen(c, "stripe_tax_due"), true);
    run(c, { type: "tax", key: "tax:r1", facts: [{ owner: "engine", txn: "tx_s", ref: "shipping", amount: -525n, tax: -25n, id: "txr_1" }] });
    t.check("Stripe tax, cash tax, value tax", [d(c).stripeTax, d(c).cashTax, d(c).valueTax], [50n, 50n, 50n]); return c; },
  "Q3' two Stripe legs on a lined refund: leg a booked, leg b failed, then leg a's refund fails": (t) => { const c = makeCtx("q3");
    run(c, { type: "place", key: "place", lines: [B(3n)], shipping: { amount: 500n } });
    run(c, { type: "pay", key: "pay:a", ref: "pi_a", tender: "stripe", amount: 300n }); run(c, { type: "pay", key: "pay:b", ref: "pi_b", tender: "stripe", amount: 3200n });
    const p = lined(c, "r1", [["B", 1n]], [{ tender: "stripe", ref: "pi_a", amount: 300n }, { tender: "stripe", ref: "pi_b", amount: 700n }]); const sc = p.entries[0].group_seq;
    run(c, { type: "book_refund", key: "r1:a", scope: sc, ref: "pi_a", refundId: "r1" }); const f = run(c, { type: "release", key: "r1:b:failed", scope: sc, ref: "pi_b", failedLeg: true });
    t.check("failed_leg concession, owed, charged", [f.issued, d(c).owed, d(c).charged], [300n, 0n, 3200n]);
    const g = run(c, { type: "refund_failed", key: "r1:a:bounced", refundId: "r1" });
    t.check("bounce: concession given back by scope release; owed, charged", [sumCause(g, "scope_release"), d(c).owed, d(c).charged], [300n, 0n, 3500n]); return c; },
  // ---- v3.1 refusal cases: each refusal code a Commerce command can get (3.1), on a command that would otherwise be booked ----
  "refused: a gift card leg beyond what the card paid (P2)": (t) => { const c = split();
    t.check("refused", refused(c, { type: "refund", key: "r1", refundId: "r1", legs: [{ tender: "gift_card", ref: "gc_1", amount: 500n }], G: 500n }), "P2"); return c; },
  "refused: a line target beyond the line's collected value (P4_line_cap)": (t) => { const c = probe("cap");
    t.check("refused", refused(c, { type: "refund", key: "r1", refundId: "r1", targets: [{ target: "line", line: "B", amount: 3100n }], legs: [{ tender: "stripe", ref: "pi_1", amount: 3100n }], G: 3100n }), "P4_line_cap"); return c; },
  "refused: goodwill beyond what is charged while a goodwill refund is pending (P4_charged)": (t) => { const c = probe("chg"); refundStripe(c, "r1", 3500n, { book: false });
    t.check("refused", refused(c, { type: "refund", key: "r2", refundId: "r2", legs: [{ tender: "stripe", ref: "pi_1", amount: 500n }], G: 500n }), "P4_charged"); return c; },
  "refused: an edit with added tax on an inclusive order (P9)": (t) => { const c = makeCtx("p9", { taxesIncluded: true }); run(c, { type: "place", key: "place", lines: [{ line: "I", qty: 1n, amount: 1200n, incl: 200n }] });
    t.check("refused", refused(c, { type: "edit", key: "e1", editId: "e1", changes: [{ line: "I", qty: 1n, amount: 1200n, tax: 200n }] }), "P9"); return c; },
  "refused: a tax part no engine leg can carry (stripe_tax_split)": (t) => { const c = makeCtx("split-tax"); run(c, { type: "place", key: "place", lines: [{ line: "I", qty: 1n, amount: 1130n, tax: 130n }] });
    run(c, { type: "pay", key: "pay", ref: "pi_1", amount: 1130n, tax: 130n, taxOwner: "engine", taxTxn: "tx_s" });
    run(c, { type: "tax", key: "tax:s", facts: [{ owner: "engine", txn: "tx_s", ref: "I", amount: 1130n, tax: 50n, id: "tx_s" }] }); t.check("Stripe recorded 50 of the 130: stripe_tax_due", flagOpen(c, "stripe_tax_due"), true);
    edit(c, "drop-I", { line: "I", qty: -1n, amount: -1130n, tax: -130n });
    t.check("refused", refused(c, { type: "refund", key: "r1", refundId: "r1", legs: [{ tender: "stripe", ref: "pi_1", amount: 1130n }], G: 0n }), "stripe_tax_split"); return c; },
  "engine order: half of the credit refunded, Stripe reverses its share": (t) => { const c = makeCtx("half"); run(c, { type: "place", key: "place", lines: [{ line: "I", qty: 1n, amount: 1130n, tax: 130n }] });
    run(c, { type: "pay", key: "pay", ref: "pi_1", amount: 1130n, tax: 130n, taxOwner: "engine", taxTxn: "tx_s" });
    run(c, { type: "tax", key: "tax:s", facts: [{ owner: "engine", txn: "tx_s", ref: "I", amount: 1130n, tax: 130n, id: "tx_s" }] }); edit(c, "drop-I", { line: "I", qty: -1n, amount: -1130n, tax: -130n });
    const r = refundStripe(c, "r1", 565n, { G: 0n }); t.check("issued, cell tax part", [r.issued, cellTax(r.plan, "pi_1")], [0n, 65n]);
    run(c, { type: "tax", key: "tax:r1", facts: [{ owner: "engine", txn: "tx_s", ref: "I", amount: -565n, tax: -65n, id: "txr_1" }] });
    t.check("Stripe tax = cash tax, owed", [d(c).stripeTax, d(c).cashTax, d(c).owed], [65n, 65n, -565n]); return c; },
  "outside refund beyond captured: booked and flagged": (t) => { const c = probe("beyond"); run(c, { type: "outside_refund", key: "o1", refundId: "o1", ref: "pi_1", amount: 4000n });
    t.check("flags refund_beyond_captured, charged_below_zero", [flagOpen(c, "refund_beyond_captured"), flagOpen(c, "charged_below_zero")], [true, true]); t.check("excess", d(c).excess, 500n); return c; },
  // ---- P5 (DECISIONS 8 Dec, "Ledger P5 vs direct refunds"; [f2] refund-stock-balance.test.ts:70) ----
  "P5 (INV1): a direct refund of a received unit consumes the return's credit": (t) => { const c = probe("inv1", 1n, 1000n, 0n);
    run(c, { type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "B", qty: 1n }] }); t.check("credit after receipt", d(c).credit, 1000n);
    const p = lined(c, "r1", [["B", 1n]], [{ tender: "stripe", ref: "pi_1", amount: 1000n }]);
    t.check("no units_refunded; the cell carries the return; issued", [p.entries.filter((e) => e.kind === "units_refunded").length, p.entries.find((e) => e.kind === "reserve")!.return_id, p.issued], [0, "ret1", 0n]);
    run(c, { type: "book_refund", key: "r1:book", scope: p.entries[0].group_seq, ref: "pi_1", refundId: "r1" }); t.check("owed, units B, line B value", [d(c).owed, d(c).lines.B.units, d(c).lines.B.value], [0n, 0n, 0n]);
    t.check("a second direct refund of the unit is refused", refused(c, { type: "refund", key: "r2", refundId: "r2", lines: [{ line: "B", qty: 1n }], legs: [], G: 0n }), "P4_line"); return c; },
  "P5 mixed: 3 x B, one B returned and received, then a direct refund of 2 B": (t) => { const c = probe("inv2");
    run(c, { type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "B", qty: 1n }] });
    const p = lined(c, "r1", [["B", 2n]], [{ tender: "stripe", ref: "pi_1", amount: 2000n }]);
    t.check("one units_refunded for the unit beyond the return", p.entries.filter((e) => e.kind === "units_refunded").map((e) => `${e.quantity}:${e.amount_minor}`), ["-1:-1000"]);
    t.check("two reserve cells on B, one tagged with the return", p.entries.filter((e) => e.kind === "reserve").map((e) => `${e.line_id}:${e.amount_minor}:${e.return_id}:${e.replay_key!.endsWith(":rret1")}`).sort(), ["B:1000:null:false", "B:1000:ret1:true"]);
    t.check("issued", p.issued, 0n);
    run(c, { type: "book_refund", key: "r1:book", scope: p.entries[0].group_seq, ref: "pi_1", refundId: "r1" });
    t.check("owed, units B, line B value", [d(c).owed, d(c).lines.B.units, d(c).lines.B.value], [0n, 1n, 1000n]); return c; },
  // ---- give-back order pinned (2.2): newest open concession first ----
  "give-back order: two goodwill concessions, a lowering gives back the newest first": (t) => { const c = probe("gbo"); refundStripe(c, "r1", 1000n); refundStripe(c, "r2", 500n);
    const [k1, k2] = c.o.entries.filter((e) => e.kind === "concession").map((e) => e.seq); const e = edit(c, "e1", B(-3n));
    t.check("floor_order give-backs, newest first", e.entries.filter((x) => x.cause === "floor_order").map((x) => `${x.of_seq}:${x.amount_minor}`), [`${k2}:500`, `${k1}:500`]); t.check("owed, credit", [d(c).owed, d(c).credit], [-2000n, 2000n]); return c; },
  // ---- v3.2 (FABLE-LEDGER-V31-CONFIRM.md): change 1 (failed_leg bound counts open reservations), change 2 (pending first), change 3 (four cases) ----
  "Q3'' two Stripe legs on a lined refund: leg b fails while leg a is pending, then leg a books": (t) => { const c = makeCtx("q3pp");
    run(c, { type: "place", key: "place", lines: [B(3n)], shipping: { amount: 500n } });
    run(c, { type: "pay", key: "pay:a", ref: "pi_a", tender: "stripe", amount: 300n }); run(c, { type: "pay", key: "pay:b", ref: "pi_b", tender: "stripe", amount: 3200n });
    const p = lined(c, "r1", [["B", 1n]], [{ tender: "stripe", ref: "pi_a", amount: 300n }, { tender: "stripe", ref: "pi_b", amount: 700n }]); const sc = p.entries[0].group_seq;
    const f = run(c, { type: "release", key: "r1:b:failed", scope: sc, ref: "pi_b", failedLeg: true }); t.check("leg b fails first: issued, due", [f.issued, d(c).due], [300n, 0n]);
    run(c, { type: "book_refund", key: "r1:a", scope: sc, ref: "pi_a", refundId: "r1" }); t.check("leg a books: owed, charged", [d(c).owed, d(c).charged], [0n, 3200n]); return c; },
  "Q3'' leg b fails while leg a is pending, then leg a fails too": (t) => { const c = makeCtx("q3pf");
    run(c, { type: "place", key: "place", lines: [B(3n)], shipping: { amount: 500n } });
    run(c, { type: "pay", key: "pay:a", ref: "pi_a", tender: "stripe", amount: 300n }); run(c, { type: "pay", key: "pay:b", ref: "pi_b", tender: "stripe", amount: 3200n });
    const p = lined(c, "r1", [["B", 1n]], [{ tender: "stripe", ref: "pi_a", amount: 300n }, { tender: "stripe", ref: "pi_b", amount: 700n }]); const sc = p.entries[0].group_seq;
    const f = run(c, { type: "release", key: "r1:b:failed", scope: sc, ref: "pi_b", failedLeg: true }); t.check("leg b fails first: issued, due", [f.issued, d(c).due], [300n, 0n]);
    const g = run(c, { type: "release", key: "r1:a:failed", scope: sc, ref: "pi_a", failedLeg: true });
    t.check("leg a fails: 300 given back by scope release; owed, charged", [sumCause(g, "scope_release"), d(c).owed, d(c).charged], [300n, 0n, 3500n]); return c; },
  "Q3 tail: an edit adding 300 after the bounce": (t) => { const c = makeCtx("q3t");
    run(c, { type: "place", key: "place", lines: [B(3n)], shipping: { amount: 500n } });
    run(c, { type: "pay", key: "pay:a", ref: "pi_a", tender: "stripe", amount: 300n }); run(c, { type: "pay", key: "pay:b", ref: "pi_b", tender: "stripe", amount: 3200n });
    const p = lined(c, "r1", [["B", 1n]], [{ tender: "stripe", ref: "pi_a", amount: 300n }, { tender: "stripe", ref: "pi_b", amount: 700n }]); const sc = p.entries[0].group_seq;
    run(c, { type: "book_refund", key: "r1:a", scope: sc, ref: "pi_a", refundId: "r1" }); run(c, { type: "release", key: "r1:b:failed", scope: sc, ref: "pi_b", failedLeg: true });
    run(c, { type: "refund_failed", key: "r1:a:bounced", refundId: "r1" }); t.check("after the bounce: owed, charged", [d(c).owed, d(c).charged], [0n, 3500n]);
    edit(c, "e1", { line: "C", qty: 1n, amount: 300n }); t.check("due", d(c).due, 300n); return c; },
  "Q3b lined refund of all 3 B (gift 300 paid, Stripe 2700 fails), then a retry of 2700": (t) => { const c = split();
    const p = lined(c, "r1", [["B", 3n]], [{ tender: "gift_card", ref: "gc_1", amount: 300n }, { tender: "stripe", ref: "pi_1", amount: 2700n }]);
    const f = run(c, { type: "release", key: "r1:failed", scope: p.entries[0].group_seq, ref: "pi_1", failedLeg: true });
    t.check("failed_leg concession on B", f.entries.filter((e) => e.kind === "concession").map((e) => `${e.target}:${e.line_id}:${e.amount_minor}:${e.concession_reason}`), ["line:B:-300:failed_leg"]);
    t.check("owed, charged", [d(c).owed, d(c).charged], [0n, 3200n]);
    const q = lined(c, "r2", [["B", 3n]], [{ tender: "stripe", ref: "pi_1", amount: 2700n }]); run(c, { type: "book_refund", key: "r2:book", scope: q.entries[0].group_seq, ref: "pi_1", refundId: "r2" });
    t.check("retry booked: owed, charged, failed_refund_leg open", [d(c).owed, d(c).charged, flagOpen(c, "failed_refund_leg")], [0n, 500n, false]); return c; },
  "second shipping refund while the first is pending is refused": (t) => { const c = probe("ship2");
    run(c, { type: "refund", key: "r1", refundId: "r1", shippingRefund: { amount: 500n }, targets: [{ target: "shipping", amount: 500n }], legs: [{ tender: "stripe", ref: "pi_1", amount: 500n }], G: 0n });
    t.check("refused", refused(c, { type: "refund", key: "r2", refundId: "r2", shippingRefund: { amount: 500n }, targets: [{ target: "shipping", amount: 500n }], legs: [{ tender: "stripe", ref: "pi_1", amount: 500n }], G: 0n }), "P4_line"); return c; },
  "goodwill and a failed leg in one scope: one B + 200 goodwill (gift 300 paid, Stripe 900 fails)": (t) => { const c = split();
    const p = lined(c, "r1", [["B", 1n]], [{ tender: "gift_card", ref: "gc_1", amount: 300n }, { tender: "stripe", ref: "pi_1", amount: 900n }], 200n); t.check("plan issued", p.issued, 200n);
    const f = run(c, { type: "release", key: "r1:failed", scope: p.entries[0].group_seq, ref: "pi_1", failedLeg: true });
    t.check("release gives back the goodwill; failed_leg on B", [sumCause(f, "scope_release"), f.entries.filter((e) => e.kind === "concession").map((e) => `${e.target}:${e.line_id}:${e.amount_minor}:${e.concession_reason}`)], [200n, ["line:B:-300:failed_leg"]]);
    t.check("owed, charged", [d(c).owed, d(c).charged], [0n, 3200n]); return c; },
  "B7 pending first: refunds of 1000 (pending) and 500 (booked), edit B -3, then the pending refund fails": (t) => { const c = probe("b7");
    const r1 = refundStripe(c, "r1", 1000n, { book: false }); refundStripe(c, "r2", 500n);
    const [k1, k2] = c.o.entries.filter((e) => e.kind === "concession").map((e) => e.seq); const e = edit(c, "e1", B(-3n));
    t.check("floor_order gives back the pending refund's concession first", e.entries.filter((x) => x.cause === "floor_order").map((x) => `${x.of_seq}:${x.amount_minor}`), [`${k1}:1000`]);
    t.check("the booked refund's concession stays open", -c.o.entries.find((x) => x.seq === k2)!.amount_minor - c.o.entries.filter((x) => x.kind === "concession_return" && x.of_seq === k2).reduce((a, x) => a + x.amount_minor, 0n), 500n);
    run(c, { type: "release", key: "r1:failed", scope: r1.scope, ref: "pi_1", failedLeg: true }); t.check("after the failure: owed, charged", [d(c).owed, d(c).charged], [-3000n, 0n]); return c; },
  "B7 partial booking: as B7, but Stripe books 400 of the pending 1000": (t) => { const c = probe("b7f");
    const r1 = refundStripe(c, "r1", 1000n, { book: false }); refundStripe(c, "r2", 500n); edit(c, "e1", B(-3n));
    run(c, { type: "book_refund", key: "r1:book", scope: r1.scope, ref: "pi_1", refundId: "r1", amount: 400n }); t.check("owed, charged", [d(c).owed, d(c).charged], [-2600n, 0n]); return c; },
  "B7 limit: two pending goodwill refunds of 1000, edit B -2, the older fails, the newer books": (t) => { const c = probe("b7g");
    const p1 = refundStripe(c, "p1", 1000n, { book: false }); const p2 = refundStripe(c, "p2", 1000n, { book: false }); edit(c, "e1", B(-2n));
    run(c, { type: "release", key: "p1:failed", scope: p1.scope, ref: "pi_1", failedLeg: true }); run(c, { type: "book_refund", key: "p2:book", scope: p2.scope, ref: "pi_1", refundId: "p2" });
    t.check("owed, charged (pinned limit: no neutral order for two pending refunds that end differently)", [d(c).owed, d(c).charged], [-1500n, 1000n]); return c; },
  // PR #54 review: per-unit refund shares are the difference of cumulative shares, as today's refund-calc.ts gives them, so goodwill stays 0.
  "a line of 3 units worth 100 refunded one unit at a time: 33, 34, 33": (t) => unitByUnit(t, "u100", 100n, [33n, 34n, 33n]),
  "a line of 3 units worth 1000 refunded one unit at a time: 333, 334, 333": (t) => unitByUnit(t, "u1000", 1000n, [333n, 334n, 333n]),
  // LEDGERFIX2 A2: a taxed line, one unit refunded; today's refund line holds 1 unit and 1000 net (its 130 tax is on the refund row).
  "a line of 3 x 1000 plus 390 tax, one unit refunded: today's refund line holds the net 1000": (t) => { const c = makeCtx("taxnet");
    run(c, { type: "place", key: "place", lines: [{ line: "B", qty: 3n, amount: 3390n, tax: 390n }] }); run(c, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 3390n });
    const p = lined(c, "r1", [["B", 1n]], [{ tender: "manual", ref: "m_1", amount: 1130n }]);
    t.check("units_refunded amount, tax; issued", [p.entries.find((e) => e.kind === "units_refunded")!.amount_minor, p.entries.find((e) => e.kind === "units_refunded")!.tax_minor, p.issued], [-1130n, -130n, 0n]);
    t.check("today's refund line", c.stored.refundLines.map((l) => [l.quantity, l.amount_minor]), [[1n, 1000n]]); return c; },
  // LEDGERFIX2 A3: today values the units a line holds now (refund.ts placedQuantity = the edited quantity, lineNetAt in edit.ts).
  // 2 x 50 with discount 13 is 87; an edit to 1 unit makes it lineNetAt(1) = 50 - 6 = 44 (difference -43); the last unit is worth 44.
  "a discounted line of 2 x 50 less 13, an edit cuts one unit, the last unit refunded for 44": (t) => { const c = makeCtx("cut");
    run(c, { type: "place", key: "place", lines: [{ line: "B", qty: 2n, amount: 87n }] }); run(c, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 87n });
    edit(c, "e1", { line: "B", qty: -1n, amount: -43n });
    const p = lined(c, "r1", [["B", 1n]], [{ tender: "manual", ref: "m_1", amount: 44n }]);
    t.check("units_refunded, issued", [p.entries.find((e) => e.kind === "units_refunded")!.amount_minor, p.issued], [-44n, 0n]);
    t.check("today's refund line", c.stored.refundLines.map((l) => [l.quantity, l.amount_minor]), [[1n, 44n]]);
    t.check("line B units, value", [d(c).lines.B.units, d(c).lines.B.value], [0n, 0n]); return c; },
  // LEDGERFIX2 B (Codex ledger.ts:481): an exchange's expected unit (33), a different return (34), then the exchange unit is received,
  // then the last unit: a fully returned line consumes exactly its 100, each unit at the share it took.
  "3 units worth 100: exchange one (33), return another (34), receive the exchange unit, return the last": (t) => { const c = makeCtx("xret");
    run(c, { type: "place", key: "place", lines: [{ line: "B", qty: 3n, amount: 100n }] }); run(c, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 100n });
    const x = run(c, { type: "exchange_approve", key: "x1", returnId: "ret1", gen: 0, add: [{ line: "X", qty: 1n, amount: 33n }], back: [{ line: "B", qty: 1n }] });
    const credit = (r: Ran, kind: string) => r.entries.filter((e) => e.kind === kind && e.reverses_seq == null).map((e) => e.amount_minor);
    t.check("expected credit", credit(x, "expected_return_credit"), [-33n]);
    t.check("the other return", credit(run(c, { type: "return_receive", key: "recv2", returnId: "ret2", gen: 0, lines: [{ line: "B", qty: 1n }] }), "return_credit"), [-34n]);
    t.check("the exchange unit, received", credit(run(c, { type: "return_receive", key: "recv1", returnId: "ret1", gen: 0, lines: [{ line: "B", qty: 1n }] }), "return_credit"), [-33n]);
    t.check("the last unit", credit(run(c, { type: "return_receive", key: "recv3", returnId: "ret3", gen: 0, lines: [{ line: "B", qty: 1n }] }), "return_credit"), [-33n]);
    t.check("line B units, value", [d(c).lines.B.units, d(c).lines.B.value], [0n, 0n]); return c; },
  // LEDGERFIX2 G (Codex ledger-cases.ts:35): today counts refunded units only (alreadyRefundedQty), not a received unit it has not paid.
  "3 units worth 100: receive one (33), then refund it: today's refund line holds 33": (t) => { const c = makeCtx("recvpay");
    run(c, { type: "place", key: "place", lines: [{ line: "B", qty: 3n, amount: 100n }] }); run(c, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 100n });
    run(c, { type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "B", qty: 1n }] });
    const p = lined(c, "r1", [["B", 1n]], [{ tender: "manual", ref: "m_1", amount: 33n }]);
    t.check("refund cell on the return; issued", [p.entries.filter((e) => e.kind === "refund").map((e) => [e.return_id, e.amount_minor]), p.issued], [[["ret1", -33n]], 0n]);
    t.check("today's refund line", c.stored.refundLines.map((l) => [l.quantity, l.amount_minor]), [[1n, 33n]]); return c; },
  "two one-cent lines refunded with one cent to the manual tender and one to the gift card": (t) => { const c = makeCtx("cents");
    run(c, { type: "place", key: "place", lines: [{ line: "X", qty: 1n, amount: 1n }, { line: "Y", qty: 1n, amount: 1n }] });
    run(c, { type: "pay", key: "pay:m", ref: "m_1", tender: "manual", amount: 1n }); run(c, { type: "pay", key: "pay:gc", ref: "gc_1", tender: "gift_card", amount: 1n });
    const p = lined(c, "r1", [["X", 1n], ["Y", 1n]], [{ tender: "manual", ref: "m_1", amount: 1n }, { tender: "gift_card", ref: "gc_1", amount: 1n }]);
    t.check("one cent per line and per tender", p.entries.filter((e) => e.kind === "refund").map((e) => `${e.line_id}:${e.tender_ref}:${e.amount_minor}`).sort(), ["X:m_1:-1", "Y:gc_1:-1"]);
    t.check("issued; owed", [p.issued, d(c).owed], [0n, 0n]); return c; },
  "a fully discounted market order (zero total in both currencies) carries shop amounts of 0": (t) => { const c = makeCtx("free", { shopCurrency: "USD", shopTotal: 0n });
    const p = run(c, { type: "place", key: "place", lines: [{ line: "F", qty: 1n, amount: 0n }] });
    t.check("sale amount, shop amount, shop tax", p.entries.map((e) => [e.amount_minor, e.shop_amount_minor, e.shop_tax_minor]), [[0n, 0n, 0n]]); return c; },
  "lost dispute, then a person-approved debt": (t) => { const c = probe(); run(c, { type: "dispute_open", key: "dp", disputeId: "dp1", ref: "pi_1", amount: 3500n }); run(c, { type: "dispute_close", key: "dp:lost", disputeId: "dp1", outcome: "lost" }); c.sources.requests.q9 = { status: "executed", approval: "person" };
    run(c, { type: "debt", key: "debt", requestId: "q9", amount: 3500n }); t.check("owed", d(c).owed, 3500n); return c; },
  // LEDGERFIX3 finding 1 (VLEDGER3 live-fee): a payout below the units' value is valid; today's refund line holds what was paid.
  "2 x B at 1000, one received on a return, both refunded with a payout of 999 (restocking fee)": (t) => { const c = makeCtx("fee2");
    run(c, { type: "place", key: "place", lines: [{ line: "B", qty: 2n, amount: 2000n }] }); run(c, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 2000n });
    run(c, { type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "B", qty: 1n }] });
    const p = lined(c, "r1", [["B", 2n]], [{ tender: "manual", ref: "m_1", amount: 999n }]);
    t.check("ordinary unit lowered by its value; cash cells", [p.entries.filter((e) => e.kind === "units_refunded").map((e) => [e.quantity, e.amount_minor]), p.entries.filter((e) => e.kind === "refund").map((e) => [e.return_id, e.amount_minor])],
      [[[-1n, -1000n]], [["ret1", -500n], [null, -499n]]]);
    t.check("today's refund line", c.stored.refundLines.map((l) => [l.quantity, l.amount_minor]), [[2n, 999n]]); return c; },
  "one A worth 2000 refunded with a payout of 1500 (restocking fee)": (t) => { const c = makeCtx("fee1");
    run(c, { type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 2000n }] }); run(c, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 2000n });
    lined(c, "r1", [["A", 1n]], [{ tender: "manual", ref: "m_1", amount: 1500n }]);
    t.check("today's refund line", c.stored.refundLines.map((l) => [l.quantity, l.amount_minor]), [[1n, 1500n]]); return c; },
  // Today pays what is left (2500) and stores it as amount_minor, the units' value 3000 as subtotal_minor.
  "3 x B at 1000 plus shipping 500: refund 1000 by amount, then all 3 B by item": (t) => { const c = probe("fable3"); refundStripe(c, "r1", 1000n);
    const p = lined(c, "r2", [["B", 3n]], [{ tender: "stripe", ref: "pi_1", amount: 2500n }]); run(c, { type: "book_refund", key: "r2:book", scope: p.entries[0].group_seq, ref: "pi_1", refundId: "r2" });
    t.check("today's refund line (quantity, amount, subtotal)", c.stored.refundLines.map((l) => [l.quantity, l.amount_minor, l.subtotal_minor]), [[3n, 2500n, 3000n]]); return c; },
  // LEDGERFIX3 finding 2: claims count against the returns the booked cells name; here the second refund names both returns.
  "4 x B at 1000, R1 receives 3 and R2 1: two refunds of 2 B paying 2000 each": (t) => { const c = twoReturns("tworet");
    lined(c, "r1", [["B", 2n]], [{ tender: "manual", ref: "m_1", amount: 2000n }]); const p = lined(c, "r2", [["B", 2n]], [{ tender: "manual", ref: "m_1", amount: 2000n }]);
    t.check("the second refund's cells name both returns", p.entries.filter((e) => e.kind === "refund").map((e) => [e.return_id, e.amount_minor]), [["ret1", -1000n], ["ret2", -1000n]]); return c; },
  // A unit worth 0, received on a return and refunded once, is valid and records its claimed unit quantity on the return cell.
  "a unit worth 0 received on a return and refunded once": (t) => { const c = makeCtx("zero1");
    run(c, { type: "place", key: "place", lines: [{ line: "B", qty: 1n, amount: 1000n }, { line: "Z", qty: 1n, amount: 0n }] }); run(c, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 1000n });
    run(c, { type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "Z", qty: 1n }] });
    const p = lined(c, "r1", [["Z", 1n]], []);
    t.check("zero-amount return cell carries claimed quantity", p.entries.filter((e) => e.kind === "refund").map((e) => [e.line_id, e.return_id, e.amount_minor, e.quantity]), [["Z", "ret1", 0n, -1n]]);
    t.check("today's refund line (quantity, amount, subtotal)", c.stored.refundLines.map((l) => [l.quantity, l.amount_minor, l.subtotal_minor]), [[1n, 0n, 0n]]); return c; },
  // Step 2A condition 1: zero-total market orders anchor shop money via frozen exchangeRate or first non-zero edit shopTotal.
  "zero-total market order anchored by frozen exchange rate, edited to add paid line, paid and refunded (step 2A condition 1)": (t) => {
    const c = makeCtx("free-edit-rate", { shopCurrency: "USD", shopTotal: 0n, exchangeRate: "1.35" });
    run(c, { type: "place", key: "place", lines: [{ line: "F", qty: 1n, amount: 0n }] });
    const e = edit(c, "e1", { line: "B", qty: 1n, amount: 13500n });
    t.check("edit shop amount from frozen rate", e.entries.map((x) => [x.amount_minor, x.shop_amount_minor]), [[13500n, 10000n]]);
    const pay = run(c, { type: "pay", key: "pay", ref: "pi_1", amount: 13500n });
    t.check("payment shop amount", pay.entries.map((x) => x.shop_amount_minor), [10000n]);
    const ref = run(c, { type: "outside_refund", key: "o1", refundId: "o1", ref: "pi_1", amount: 13500n });
    t.check("refund shop amount", ref.entries.filter((x) => x.kind === "refund").map((x) => x.shop_amount_minor), [-10000n]);
    return c;
  },
  "zero-total market order anchored by first non-zero edit shopTotal, paid and refunded (step 2A condition 1)": (t) => {
    const c = makeCtx("free-edit-anchor", { shopCurrency: "USD", shopTotal: 0n });
    run(c, { type: "place", key: "place", lines: [] });
    t.check("edit without rate or shopTotal is refused", refused(c, { type: "edit", key: "e0", editId: "e0", changes: [{ line: "B", qty: 1n, amount: 100n }] }), "shop_rate_required");
    const e = run(c, { type: "edit", key: "e1", editId: "e1", changes: [{ line: "B", qty: 1n, amount: 100n }], shopTotal: 74n });
    t.check("edit shop amount anchored", e.entries.map((x) => [x.amount_minor, x.shop_amount_minor]), [[100n, 74n]]);
    const pay = run(c, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 100n });
    t.check("payment uses anchored shop ratio", pay.entries.map((x) => x.shop_amount_minor), [74n]);
    const ref = lined(c, "r1", [["B", 1n]], [{ tender: "manual", ref: "m_1", amount: 100n }]);
    t.check("refund uses anchored shop ratio", ref.entries.filter((x) => x.kind === "refund").map((x) => x.shop_amount_minor), [-74n]);
    return c;
  },
  // Step 2A condition 5: quantity-based return claims fix both wrong-return attribution and zero-value double-claims.
  "4 x B at 1000, R1 receives 3 and R2 1: two refunds of 2 B paying 500 each split across R1 and R2 (step 2A condition 5)": (t) => {
    const c = twoReturns("tworet-partial");
    const p1 = lined(c, "r1", [["B", 2n]], [{ tender: "manual", ref: "m_1", amount: 500n }]);
    const p2 = lined(c, "r2", [["B", 2n]], [{ tender: "manual", ref: "m_1", amount: 500n }]);
    t.check("first refund claims 2 units from ret1", p1.entries.filter((e) => e.kind === "refund").map((e) => [e.return_id, e.amount_minor, e.quantity]), [["ret1", -500n, -2n]]);
    t.check("second refund claims 1 from ret1 and 1 from ret2", p2.entries.filter((e) => e.kind === "refund").map((e) => [e.return_id, e.amount_minor, e.quantity]), [["ret1", -250n, -1n], ["ret2", -250n, -1n]]);
    return c;
  },
  "zero-value returned unit beside a paid line: first refund claims it, second refund is refused P4_line (step 2A condition 5)": (t) => {
    const c = makeCtx("zero-beside-paid");
    run(c, { type: "place", key: "place", lines: [{ line: "F", qty: 1n, amount: 0n }, { line: "B", qty: 2n, amount: 200n }] });
    run(c, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 200n });
    run(c, { type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "F", qty: 1n }] });
    const p1 = lined(c, "r1", [["F", 1n], ["B", 1n]], [{ tender: "manual", ref: "m_1", amount: 100n }]);
    t.check("first refund emits zero-amount return cell on F and cash cell on B",
      p1.entries.filter((e) => e.kind === "refund").map((e) => [e.line_id, e.return_id, e.amount_minor, e.quantity]),
      [["F", "ret1", 0n, -1n], ["B", null, -100n, null]]);
    t.check("second refund claiming F again is refused", refused(c, { type: "refund", key: "r2", refundId: "r2", lines: [{ line: "F", qty: 1n }, { line: "B", qty: 1n }], legs: [{ tender: "manual", ref: "m_1", amount: 100n }], G: 0n }), "P4_line");
    return c;
  },
  "zero-value returned unit beside a paid line on Stripe: book_refund copies return quantity and refuses double-claim (step 2A condition 5)": (t) => {
    const c = makeCtx("zero-beside-stripe");
    run(c, { type: "place", key: "place", lines: [{ line: "F", qty: 1n, amount: 0n }, { line: "B", qty: 2n, amount: 200n }] });
    run(c, { type: "pay", key: "pay", ref: "pi_1", amount: 200n });
    run(c, { type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "F", qty: 1n }] });
    const p1 = lined(c, "r1", [["F", 1n], ["B", 1n]], [{ tender: "stripe", ref: "pi_1", amount: 100n }]);
    t.check("reserve carries F return quantity", p1.entries.filter((e) => e.kind === "reserve").map((e) => [e.line_id, e.return_id, e.amount_minor, e.quantity]), [["F", "ret1", 0n, 1n], ["B", null, 100n, null]]);
    const b1 = run(c, { type: "book_refund", key: "r1:book", scope: p1.entries[0].group_seq, ref: "pi_1", refundId: "r1" });
    t.check("book_refund preserves F return quantity", b1.entries.filter((e) => e.kind === "refund").map((e) => [e.line_id, e.return_id, e.amount_minor, e.quantity]), [["F", "ret1", 0n, -1n], ["B", null, -100n, null]]);
    t.check("second refund claiming F again is refused", refused(c, { type: "refund", key: "r2", refundId: "r2", lines: [{ line: "F", qty: 1n }, { line: "B", qty: 1n }], legs: [{ tender: "stripe", ref: "pi_1", amount: 100n }], G: 0n }), "P4_line");
    return c;
  },
  // Step 2A condition 7(a) & 7(b): writer-target splits match today's refund lines and pass P1d with zero rule rows.
  "writer targets (step 2A condition 7a): 3 x 1000 plus shipping 500, refund 1 B plus shipping paying 700 (shipping 500, line B 200)": (t) => {
    const c = probe("cond7a");
    const p = run(c, { type: "refund", key: "r1", refundId: "r1", lines: [{ line: "B", qty: 1n }], shippingRefund: { amount: 500n },
      targets: [{ target: "shipping", amount: 500n }, { target: "line", line: "B", amount: 200n }], legs: [{ tender: "stripe", ref: "pi_1", amount: 700n }], G: 0n });
    const b = run(c, { type: "book_refund", key: "r1:book", scope: p.entries[0].group_seq, ref: "pi_1", refundId: "r1" });
    t.check("booked cells match writer split (shipping 500, B 200)", b.entries.filter((e) => e.kind === "refund").map((e) => [e.target, e.line_id, e.amount_minor]), [["shipping", null, -500n], ["line", "B", -200n]]);
    t.check("today's refund line (quantity, amount, subtotal)", c.stored.refundLines.map((l) => [l.quantity, l.amount_minor, l.subtotal_minor]), [[1n, 200n, 1000n]]);
    return c;
  },
  "writer targets (step 2A condition 7b): three untaxed lines of 1000, refund all three paying 1000 (cumulative 333, 334, 333)": (t) => {
    const c = makeCtx("cond7b");
    run(c, { type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 1000n }, { line: "B", qty: 1n, amount: 1000n }, { line: "C", qty: 1n, amount: 1000n }] });
    run(c, { type: "pay", key: "pay", ref: "pi_1", amount: 3000n });
    const p = run(c, { type: "refund", key: "r1", refundId: "r1", lines: [{ line: "A", qty: 1n }, { line: "B", qty: 1n }, { line: "C", qty: 1n }],
      targets: [{ target: "line", line: "A", amount: 333n }, { target: "line", line: "B", amount: 334n }, { target: "line", line: "C", amount: 333n }],
      legs: [{ tender: "stripe", ref: "pi_1", amount: 1000n }], G: 0n });
    const b = run(c, { type: "book_refund", key: "r1:book", scope: p.entries[0].group_seq, ref: "pi_1", refundId: "r1" });
    t.check("booked cells match cumulative writer split (333, 334, 333)", b.entries.filter((e) => e.kind === "refund").map((e) => [e.line_id, e.amount_minor]), [["A", -333n], ["B", -334n], ["C", -333n]]);
    t.check("today's refund lines", c.stored.refundLines.map((l) => [l.order_line_id, l.amount_minor]), [["A", 333n], ["B", 334n], ["C", 333n]]);
    return c;
  },
};

// ---------- faulty sequences: the named rule must return its row ----------
const mut = (c: Ctx, f: (c: Ctx) => void, tag: string) => { f(c); c.faulty = true; c.o.financial_status = derive(c.o.header, c.o.entries).status; snap(c, tag); return c; };
const setLast = (c: Ctx, patch: Draft) => { c.o.entries[c.o.entries.length - 1] = { ...c.o.entries.at(-1), ...patch } as Entry; };
const ship = (amount: bigint, extra: Draft = {}): Draft => ({ kind: "edit_change", target: "shipping", amount_minor: amount, source_kind: "edit", source_id: "x", ...extra });
const market = () => { const c = makeCtx("mk", { shopCurrency: "USD", shopTotal: 10000n }); run(c, { type: "place", key: "place", lines: [{ line: "M", qty: 1n, amount: 13500n }] }); run(c, { type: "pay", key: "pay", ref: "pi_1", amount: 13500n }); return c; };
const conc = (amount: bigint, scope: number | bigint | null, reason = "goodwill"): Draft => ({ kind: "concession", target: "order", amount_minor: -amount, concession_reason: reason, scope_seq: scope as number | null });
const cell = (amount: bigint, scope: number, extra: Draft = {}): Draft => ({ kind: "refund", target: "order", tender: "stripe", tender_ref: "pi_1", amount_minor: -amount, scope_seq: scope, source_kind: "refund", ...extra });
export const FAULTY: Record<string, { rule: string; build: () => Ctx; detail?: (db: Snap) => unknown }> = {
  "VLOOPFIX H1 (credit refund counted as goodwill)": { rule: "P6a_concession", build: () => { const c = probe(); edit(c, "e1", B(-2n)); const s = c.o.entries.length + 1; inject(c, "refund_booking", "h1", [cell(2000n, s), conc(2000n, s)]); return c; } },
  "TAXCALC6 P2-1 / A1 (Base refund 2260 committed with concession 1130)": { rule: "P6a_concession", build: () => { const c = taxOrder("a1f"); spend(c); const s = c.o.entries.length + 1;
    inject(c, "refund_plan", "a1", [{ kind: "reserve", amount_minor: 2260n, scope_seq: s, source_kind: "gov_request", source_id: "q1" }, conc(1130n, s, "base_request")]); return c; } },
  "TAXCALC6 P2-2 / T8 (engine sends 1071 net / 139 tax for the link leg)": { rule: "P7_bounds", build: () => { const c = t8Order("t8f"); run(c, { type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "A", qty: 1n }] }); t8Refund(c, [{ target: "line", line: "A", amount: 2260n }]);
    run(c, { type: "tax", key: "tax:r8", facts: [{ owner: "engine", txn: "tx_edit", ref: "A", amount: -1210n, tax: -139n, id: "txr_bad" }] }); c.faulty = true; c.snaps.at(-1)!.faulty = true; return c; } },
  "TAXCALC6 P2-2 / T8 as it happened (Stripe refused, nothing written, no flag)": { rule: "P7_equality", build: () => { const c = t8Order("t8g"); run(c, { type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "A", qty: 1n }] }); t8Refund(c, [{ target: "line", line: "A", amount: 2260n }]);
    c.o.flags = []; c.faulty = true; snap(c, "today opens no flag"); return c; }, detail: (db) => db.entries },
  "FOLLOWUPS B3 (lined refund of A, then an edit removing A)": { rule: "P4_units", build: () => { const c = probe(); edit(c, "e1", A(1n)); run(c, { type: "pay", key: "pay2", ref: "pi_2", amount: 2000n }); const p = lined(c, "r1", [["A", 1n]], [{ tender: "stripe", ref: "pi_2", amount: 2000n }]); run(c, { type: "book_refund", key: "r1:book", scope: p.entries[0].group_seq, ref: "pi_2", refundId: "r1" });
    inject(c, "edit", "e2", [{ kind: "edit_change", target: "line", line_id: "A", quantity: -1n, amount_minor: -2000n, source_kind: "edit", source_id: "e2" }]); return c; } },
  "FOLLOWUPS B3 written as plain refund cells (refund_lines row, no units_refunded)": { rule: "P1d_refund_line_without_entry", build: () => { const c = probe(); edit(c, "e1", A(1n)); run(c, { type: "pay", key: "pay2", ref: "pi_2", amount: 2000n }); const s = c.o.entries.length + 1;
    inject(c, "outside_refund", "r1", [cell(2000n, s, { target: "line", line_id: "A", tender_ref: "pi_2", source_id: "r1" }), conc(2000n, s, "outside_refund")]);
    c.stored.refunds.push({ id: "r1", amount_minor: 2000n, status: "succeeded" } as RefundRow); c.stored.refundLines.push({ refund_id: "r1", order_line_id: "A", quantity: 1n, amount_minor: 2000n }); snap(c, "today's refund_lines row"); return c; } },
  "LOOPFIX head S4 class (goodwill refund written with no concession)": { rule: "P6a_concession", build: () => { const c = probe(); inject(c, "outside_refund", "o1", [cell(1000n, c.o.entries.length + 1)]); return c; } },
  "v2 S4b (partial give-back written as reverses_seq)": { rule: "P3_mirror", build: () => { const c = probe(); run(c, { type: "outside_refund", key: "o1", refundId: "o1", ref: "pi_1", amount: 3000n }); const k = c.o.entries.find((e) => e.kind === "concession")!.seq;
    inject(c, "edit", "e1", [{ kind: "edit_change", target: "line", line_id: "B", quantity: -2n, amount_minor: -2000n, source_kind: "edit", source_id: "e1" }, { kind: "concession", target: "order", amount_minor: 1500n, reverses_seq: k, concession_reason: "goodwill", scope_seq: k - 1 }]); return c; } },
  "refund hidden in a payment group": { rule: "CHECK_group_shape", build: () => { const c = probe(); inject(c, "payment", "p9", [cell(1000n, c.o.entries.length + 1)]); return c; } },
  "owing order pays 1000 cash on a lined refund with no concession": { rule: "P6a_concession", build: () => { const c = probe(); edit(c, "e1", B(1n)); const s = c.o.entries.length + 1;
    inject(c, "refund_plan", "r1", [{ kind: "units_refunded", target: "line", line_id: "B", quantity: -1n, amount_minor: -1000n, source_kind: "refund", source_id: "r1" }, cell(1000n, s)]); return c; } },
  "floor gives back 2000 where 1500 is due": { rule: "floor_order", build: () => { const c = probe(); run(c, { type: "outside_refund", key: "o1", refundId: "o1", ref: "pi_1", amount: 3000n }); const k = c.o.entries.find((e) => e.kind === "concession")!.seq;
    inject(c, "edit", "e1", [{ kind: "edit_change", target: "line", line_id: "B", quantity: -2n, amount_minor: -2000n, source_kind: "edit", source_id: "e1" }, { kind: "concession_return", target: "order", amount_minor: 2000n, of_seq: k, cause: "floor_order" }]); return c; } },
  "closeReturn as v2 3.3 worded (reversal in the exchange group, concession alone in a write_off group)": { rule: "P6a_concession", build: () => { const c = probe(); run(c, { type: "exchange_approve", key: "x1", returnId: "ret1", gen: 0, add: [A(1n)], back: [{ line: "B", qty: 1n }] }); run(c, { type: "pay", key: "pay:x", ref: "pi_x", amount: 1000n });
    const x = c.o.entries.find((e) => e.kind === "expected_return_credit"); inject(c, "exchange", "close-a", [{ ...x, seq: undefined, amount_minor: 1000n, quantity: 1n, reverses_seq: x!.seq, replay_key: `rev:${x!.seq}` }]); inject(c, "write_off", "close-b", [conc(1000n, null, "exchange_unreturned")]); return c; } },
  "concession given back beyond what it issued": { rule: "concession_return_bound", build: () => { const c = probe(); run(c, { type: "outside_refund", key: "o1", refundId: "o1", ref: "pi_1", amount: 1000n }); const k = c.o.entries.find((e) => e.kind === "concession")!.seq;
    inject(c, "refund_booking", "x", [{ kind: "concession_return", target: "order", amount_minor: 1500n, of_seq: k, cause: "scope_release" }]); return c; } },
  "Stripe books 400 of a 500 goodwill reservation with no scope release": { rule: "P6b_scope", build: () => { const c = probe(); const r = refundStripe(c, "r1", 500n, { book: false }); const res = c.o.entries.find((e) => e.kind === "reserve");
    inject(c, "refund_booking", "r1:book", [{ ...res, seq: undefined, kind: "unreserve", amount_minor: -500n, reverses_seq: res!.seq, replay_key: `rev:${res!.seq}` }, cell(400n, r.scope, { source_id: "r1" })]); return c; } },
  "refund beyond captured with no flag": { rule: "P2_order", build: () => { const c = probe(); const s = c.o.entries.length + 1; inject(c, "outside_refund", "o1", [cell(4000n, s), conc(4000n, s, "outside_refund")]); return c; } },
  "debt with no person-approved request": { rule: "P6c_debt", build: () => { const c = probe(); inject(c, "debt", "debt", [{ kind: "debt", amount_minor: 500n, request_id: "q-none", source_kind: "gov_request", source_id: "q-none" }]); return c; } },
  "shop money by the v2 run formula (reverse the first of two refunds)": { rule: "P8_shop_anchor", build: () => { const c = makeCtx("mktf", { shopCurrency: "USD", shopTotal: 10000n }); run(c, { type: "place", key: "place", lines: [{ line: "M", qty: 1n, amount: 13500n }] }); run(c, { type: "pay", key: "pay", ref: "pi_1", amount: 13500n });
    run(c, { type: "outside_refund", key: "o1", refundId: "o1", ref: "pi_1", amount: 100n }); run(c, { type: "outside_refund", key: "o2", refundId: "o2", ref: "pi_1", amount: 600n }); run(c, { type: "refund_failed", key: "o1:failed", refundId: "o1" });
    const before = c.o.entries.length; run(c, { type: "outside_refund", key: "o3", refundId: "o3", ref: "pi_1", amount: 12900n });
    const S = (x: bigint) => divRound(x * 10000n, 13500n); const net = -c.o.entries.slice(0, before).filter((e) => e.kind === "refund").reduce((s, e) => s + e.amount_minor, 0n); // v2: share(net run sum after) - share(net run sum before)
    const i = c.o.entries.findIndex((e, k) => k >= before && e.kind === "refund"); c.o.entries[i] = { ...c.o.entries[i], shop_amount_minor: -(S(net + 12900n) - S(net)) }; c.faulty = true; snap(c, "v2 shop formula"); return c; } },
  "inclusive order with tax in tax_minor": { rule: "P9_tax_mode", build: () => { const c = makeCtx("inclf", { taxesIncluded: true }); run(c, { type: "place", key: "place", lines: [{ line: "I", qty: 1n, amount: 1200n, incl: 200n }] }); inject(c, "edit", "e1", [{ kind: "edit_change", target: "line", line_id: "I", quantity: 1n, amount_minor: 1200n, tax_minor: 200n, source_kind: "edit", source_id: "e1" }]); return c; } },
  "reservation left open after its request expired": { rule: "P10_reservation_open", build: () => { const c = probe(); edit(c, "e1", B(-1n)); run(c, { type: "request_refund", key: "q1", requestId: "q1", amount: 500n }); c.sources.status["gov_request:q1"] = "expired"; c.faulty = true; snap(c, "expireDue without a release"); return c; } },
  "stored status not recomputed (recordPayment)": { rule: "P11_status", build: () => { const c = probe(); refundStripe(c, "r1", 3500n); edit(c, "e1", A(1n)); run(c, { type: "pay", key: "pay2", ref: "pi_2", amount: 2000n }); c.o.financial_status = "refunded"; c.faulty = true; snap(c, "status left at refunded"); return c; } },
  "edit price difference differs from the ledger": { rule: "P1b_edit", build: () => { const c = probe(); edit(c, "e1", B(-1n)); c.stored.edits[0].price_difference_minor = -2000n; c.faulty = true; snap(c, "stored edit row"); return c; } },
  "group split across another group's entries": { rule: "P8_group_contiguous", build: () => { const c = probe(); const ch = (id: string) => ({ kind: "edit_change", target: "line", line_id: "B", quantity: -1n, amount_minor: -1000n, source_kind: "edit", source_id: id });
    const [g1] = inject(c, "edit", "e1", [ch("e1")]); inject(c, "edit", "e2", [ch("e2")]); const [x] = inject(c, "edit", "e1b", [ch("e1")]); c.o.entries[c.o.entries.length - 1] = { ...x, group_seq: g1.seq, group_key: g1.group_key, command_hash: g1.command_hash }; snap(c, "third entry joins the first group"); return c; } },
  "charged below zero with no flag": { rule: "P4_charged", build: () => { const c = probe(); inject(c, "write_off", "w1", [conc(4000n, null, "exchange_unreturned")]); return c; } },
  // one faulty input for each sub-rule that no regression above reaches, so no rule passes by returning nothing
  "CHECK sign: negative payment": { rule: "CHECK_sign", build: () => { const c = probe(); inject(c, "payment", "f", [{ kind: "payment", tender: "stripe", tender_ref: "pi_1", amount_minor: -100n, source_kind: "payment_txn", source_id: "x" }]); return c; } },
  "CHECK quantity: line edit without quantity": { rule: "CHECK_quantity", build: () => { const c = probe(); inject(c, "edit", "f", [{ kind: "edit_change", target: "line", line_id: "B", amount_minor: -1000n, source_kind: "edit", source_id: "x" }]); return c; } },
  "CHECK line_id: line target without line": { rule: "CHECK_line_id", build: () => { const c = probe(); inject(c, "edit", "f", [{ kind: "edit_change", target: "line", line_id: null, quantity: -1n, amount_minor: -1000n, source_kind: "edit", source_id: "x" }]); return c; } },
  "CHECK concession_reason: concession without reason": { rule: "CHECK_concession_reason", build: () => { const c = probe(); inject(c, "write_off", "f", [{ kind: "concession", amount_minor: -100n }]); return c; } },
  "CHECK of_seq and cause: give-back naming nothing": { rule: "CHECK_of_seq_cause", build: () => { const c = probe(); inject(c, "edit", "f", [{ kind: "concession_return", amount_minor: 100n }]); return c; } },
  "CHECK unreserve mirrors: unreserve without reverses_seq": { rule: "CHECK_unreserve_mirrors", build: () => { const c = probe(); refundStripe(c, "r1", 500n, { book: false }); inject(c, "release", "f", [{ kind: "unreserve", tender: "stripe", tender_ref: "pi_1", amount_minor: -500n, scope_seq: 4 }]); return c; } },
  "CHECK scope_seq: refund cell without scope": { rule: "CHECK_scope_seq", build: () => { const c = probe(); inject(c, "outside_refund", "f", [{ kind: "refund", tender: "stripe", tender_ref: "pi_1", amount_minor: -100n }, conc(100n, 4n, "outside_refund")].map((x) => ({ ...x, scope_seq: x.kind === "refund" ? null : 4 }))); return c; } },
  "CHECK one tax column": { rule: "CHECK_one_tax_column", build: () => { const c = probe(); inject(c, "edit", "f", [ship(100n, { tax_minor: 10n, included_tax_minor: 10n })]); return c; } },
  "CHECK tax within amount": { rule: "CHECK_tax_within_amount", build: () => { const c = probe(); inject(c, "edit", "f", [ship(100n, { tax_minor: 200n })]); return c; } },
  "CHECK tender: payment without tender": { rule: "CHECK_tender", build: () => { const c = probe(); inject(c, "payment", "f", [{ kind: "payment", amount_minor: 100n, source_kind: "payment_txn", source_id: "x" }]); return c; } },
  "CHECK stripe_tax bucket: no owner": { rule: "CHECK_stripe_tax_bucket", build: () => { const c = probe(); inject(c, "tax", "f", [{ kind: "stripe_tax", amount_minor: 100n, tax_minor: 10n }]); return c; } },
  "CHECK replay_key: empty key": { rule: "CHECK_replay_key", build: () => { const c = probe(); inject(c, "edit", "f", [ship(100n, { replay_key: "" })]); return c; } },
  "CHECK shop_run: wrong run": { rule: "CHECK_shop_run", build: () => { const c = probe(); inject(c, "edit", "f", [ship(100n)]); return mut(c, (x) => setLast(x, { shop_run: "cash_plus" }), "shop_run"); } },
  "CHECK group_seq: beyond seq": { rule: "CHECK_group_seq", build: () => { const c = probe(); inject(c, "edit", "f", [ship(100n)]); return mut(c, (x) => setLast(x, { group_seq: x.o.entries.length + 5 }), "group_seq"); } },
  "P1c: stored refund amount differs": { rule: "P1c_refund", build: () => { const c = probe(); run(c, { type: "outside_refund", key: "o1", refundId: "o1", ref: "pi_1", amount: 1000n }); return mut(c, (x) => { x.stored.refunds[0].amount_minor = 900n; }, "stored refund"); } },
  "P1e: stored payment amount differs": { rule: "P1e_payment", build: () => mut(probe(), (x) => { x.stored.paymentTxns[0].amount_minor = 3000n; }, "stored payment") },
  "P3: two reversals of one reserve": { rule: "P3_unique_reverses_seq", build: () => { const c = probe(); refundStripe(c, "r1", 500n, { book: false }); const res = c.o.entries.find((e) => e.kind === "reserve");
    const rev = (k: number) => ({ ...res, seq: undefined, kind: "unreserve", amount_minor: -500n, reverses_seq: res!.seq, replay_key: `rev:${res!.seq}:${k}` }); inject(c, "release", "f", [rev(1), rev(2)]); return c; } },
  "P4 tax cap: refund carries more tax than the line collected": { rule: "P4_tax_cap", build: () => { const c = taxOrder("tcap"); const s = c.o.entries.length + 1; inject(c, "outside_refund", "f", [cell(1130n, s, { target: "line", line_id: "B", tender_ref: "pi_t", tax_minor: -500n }), conc(1130n, s, "outside_refund")]); return c; } },
  "floor_line: line concession not given back": { rule: "floor_line", build: () => { const c = split(); const p = lined(c, "r1", [["B", 1n]], [{ tender: "gift_card", ref: "gc_1", amount: 300n }, { tender: "stripe", ref: "pi_1", amount: 700n }]); run(c, { type: "release", key: "r1:failed", scope: p.entries[0].group_seq, ref: "pi_1", failedLeg: true });
    inject(c, "edit", "f", [{ kind: "edit_change", target: "line", line_id: "B", quantity: -1n, amount_minor: -1000n, source_kind: "edit", source_id: "e1" }]); return c; } },
  "concession_return target: floor_line naming an order concession": { rule: "concession_return_target", build: () => { const c = probe(); run(c, { type: "outside_refund", key: "o1", refundId: "o1", ref: "pi_1", amount: 3000n }); const k = c.o.entries.find((e) => e.kind === "concession")!.seq;
    inject(c, "edit", "f", [{ kind: "edit_change", target: "line", line_id: "B", quantity: -2n, amount_minor: -2000n, source_kind: "edit", source_id: "e1" }, { kind: "concession_return", target: "line", line_id: "B", amount_minor: 1500n, of_seq: k, cause: "floor_line" }]); return c; } },
  "P8 seq gap": { rule: "P8_seq_gap", build: () => { const c = probe(); inject(c, "edit", "f", [ship(100n)]); return mut(c, (x) => setLast(x, { seq: x.o.entries.length + 1, group_seq: x.o.entries.length + 1 }), "gap"); } },
  "P8 one group_kind": { rule: "P8_one_group_kind", build: () => { const c = probe(); inject(c, "edit", "f", [ship(100n), ship(50n, { replay_key: "f2" })]); return mut(c, (x) => setLast(x, { group_kind: "return" }), "kind"); } },
  "P8 one group_key": { rule: "P8_one_group_key", build: () => { const c = probe(); inject(c, "edit", "f", [ship(100n), ship(50n, { replay_key: "f2" })]); return mut(c, (x) => setLast(x, { group_key: "g" }), "key"); } },
  "P8 one command_hash": { rule: "P8_one_command_hash", build: () => { const c = probe(); inject(c, "edit", "f", [ship(100n), ship(50n, { replay_key: "f2" })]); return mut(c, (x) => setLast(x, { command_hash: "other" }), "hash"); } },
  "P8 group key used by two groups": { rule: "P8_group_key_unique", build: () => { const c = probe(); inject(c, "edit", "f", [ship(100n)]); inject(c, "edit", "f", [ship(50n, { replay_key: "f2" })]); return c; } },
  "P8 currency": { rule: "P8_currency", build: () => { const c = probe(); inject(c, "edit", "f", [ship(100n)]); return mut(c, (x) => setLast(x, { currency: "USD" }), "currency"); } },
  "P8 shop amount on a shop-currency order": { rule: "P8_shop_null", build: () => { const c = probe(); inject(c, "edit", "f", [ship(100n)]); return mut(c, (x) => setLast(x, { shop_amount_minor: 74n }), "shop"); } },
  "P8 sale shop total": { rule: "P8_sale_shop_total", build: () => mut(market(), (x) => { x.o.header.shopTotal = 9999n; }, "shop total") },
  "P8 two open flags of one rule": { rule: "P8_flag_unique_open", build: () => { const c = probe(); run(c, { type: "outside_refund", key: "o1", refundId: "o1", ref: "pi_1", amount: 500n }); return mut(c, (x) => { x.o.flags.push({ ...x.o.flags[0] }); }, "flag"); } },
  // v3.1 sub-rules
  "P1f: stored shipping part differs": { rule: "P1f_refund_shipping", build: () => { const c = probe(); run(c, { type: "refund", key: "r1", refundId: "r1", shippingRefund: { amount: 500n }, targets: [{ target: "shipping", amount: 500n }], legs: [{ tender: "stripe", ref: "pi_1", amount: 500n }], G: 0n });
    return mut(c, (x) => { x.stored.refunds[0].shipping_minor = 400n; }, "stored shipping part"); } },
  "concession in a scope that committed no cash (M14 shape)": { rule: "P6b_concession_beyond_committed", build: () => { const c = probe(); const s = c.o.entries.length + 1; inject(c, "outside_refund", "o1", [cell(100n, s, { source_id: "o1" }), conc(100n, 99)]); return c; } },
  "failed_leg concession beyond the cash still out (owing order)": { rule: "P6b_failed_leg", build: () => { const c = owing500("flf"); const p = lined(c, "r1", [["B", 1n]], [{ tender: "stripe", ref: "pi_1", amount: 500n }]); const s = p.entries[0].group_seq;
    const res = c.o.entries.find((e) => e.kind === "reserve" && e.scope_seq === s), u = c.o.entries.find((e) => e.kind === "units_refunded" && e.group_seq === s);
    inject(c, "release", "r1:failed", [{ ...res, seq: undefined, kind: "unreserve", amount_minor: -res!.amount_minor, reverses_seq: res!.seq, replay_key: `rev:${res!.seq}` }, { ...u, seq: undefined, amount_minor: -u!.amount_minor, quantity: -u!.quantity!, reverses_seq: u!.seq, replay_key: `rev:${u!.seq}` },
      { kind: "concession", target: "line", line_id: "B", amount_minor: -500n, concession_reason: "failed_leg", scope_seq: s }]); return c; } },
  "floor gives back the oldest concession first": { rule: "give_back_order", build: () => { const c = probe(); run(c, { type: "outside_refund", key: "o1", refundId: "o1", ref: "pi_1", amount: 1000n }); run(c, { type: "outside_refund", key: "o2", refundId: "o2", ref: "pi_1", amount: 500n });
    const [k1] = c.o.entries.filter((e) => e.kind === "concession").map((e) => e.seq);
    inject(c, "edit", "e1", [{ kind: "edit_change", target: "line", line_id: "B", quantity: -3n, amount_minor: -3000n, source_kind: "edit", source_id: "e1" }, { kind: "concession_return", target: "order", amount_minor: 1000n, of_seq: k1, cause: "floor_order" }]); return c; } },
  "stripe_tax_due left open while the books are equal (M6 shape)": { rule: "P7_flag_stale", build: () => mut(probe(), (x) => { x.o.flags.push({ rule: "stripe_tax_due", opened_seq: 2, opened_at: 0, opened_key: "pay", closed_seq: null, resolution: null }); }, "stale flag") },
  "refund of a kept charge without the kept-sale lowering (M12 shape)": { rule: "P7_kept_sale", build: () => { const c = taxOrder("kept"); const s = c.o.entries.length + 1;
    inject(c, "outside_refund", "o1", [cell(1130n, s, { source_id: "o1", tender_ref: "pi_t", tax_minor: -130n }), conc(1130n, s, "outside_refund")]); return c; } },
  "a group without its command row": { rule: "P8_command_row", build: () => { const c = probe(); inject(c, "edit", "f", [ship(100n)]); return mut(c, (x) => { x.o.commands.delete("f"); }, "row deleted"); } },
  "a command row naming no group": { rule: "P8_command_without_group", build: () => mut(probe(), (x) => { x.o.commands.set("ghost", { group_key: "ghost", command_hash: "h", command: "edit", first_seq: 99 }); }, "ghost row") },
  "a command row with a command outside the enum": { rule: "CHECK_mc_command", build: () => mut(probe(), (x) => { x.o.commands.get("pay")!.command = "teleport"; }, "enum") },
  "P5 read as a double refund (units_refunded on a unit a received return credited)": { rule: "P4_units", build: () => { const c = probe("inv1f", 1n, 1000n, 0n); run(c, { type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "B", qty: 1n }] }); const s = c.o.entries.length + 1;
    inject(c, "refund_plan", "r1", [{ kind: "units_refunded", target: "line", line_id: "B", quantity: -1n, amount_minor: -1000n, source_kind: "refund", source_id: "r1" }, { kind: "reserve", target: "line", line_id: "B", tender: "stripe", tender_ref: "pi_1", amount_minor: 1000n, scope_seq: s, source_kind: "refund", source_id: "r1" }]); return c; } },
  // PR #54 review: three states the SQL rules did not see.
  "an accepted command-only placement (no entry) against a stored total of 100": { rule: "P1a_order_total", build: () => { const c = makeCtx("cmdonly"); run(c, { type: "place", key: "place", lines: [] });
    return mut(c, (x) => { x.stored.orderTotal = 100n; }, "stored total 100"); } },
  "a refund line claiming 3 units / 3000 where a return and one refunded unit support 2": { rule: "P1d_refund_line_without_entry", build: () => { const c = probe("inv2f");
    run(c, { type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "B", qty: 1n }] });
    const p = lined(c, "r1", [["B", 2n]], [{ tender: "stripe", ref: "pi_1", amount: 2000n }]); run(c, { type: "book_refund", key: "r1:book", scope: p.entries[0].group_seq, ref: "pi_1", refundId: "r1" });
    return mut(c, (x) => { Object.assign(x.stored.refundLines.find((l) => l.refund_id === "r1")!, { quantity: 3n, amount_minor: 3000n }); }, "refund line 3 / 3000"); } },
  // LEDGERFIX2 E (Codex db/0723:303): the claims of all refunds of a line count against the return credit together, not each refund apart.
  "two refunds each claiming both units / 2000 of one return that credited 2 units / 2000": { rule: "P1d_claims_beyond_return_credit", build: () => { const c = makeCtx("claimsf");
    run(c, { type: "place", key: "place", lines: [{ line: "B", qty: 2n, amount: 2000n }] }); run(c, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 2000n });
    run(c, { type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "B", qty: 2n }] });
    lined(c, "r1", [["B", 1n]], [{ tender: "manual", ref: "m_1", amount: 1000n }]); lined(c, "r2", [["B", 1n]], [{ tender: "manual", ref: "m_1", amount: 1000n }]);
    return mut(c, (x) => { x.stored.refundLines = x.stored.refundLines.filter((l) => l.order_line_id !== "B").concat(["r1", "r2"].map((r) => ({ refund_id: r, order_line_id: "B", quantity: 2n, amount_minor: 2000n }))); }, "each refund line 2 / 2000"); } },
  // LEDGERFIX2 F (Codex db/0723:318): a claimed remainder below zero (the stored amount 1 under the ordinary entry's 1000) is a violation.
  "a refund line of 2 units for 1 where an ordinary refunded unit alone is 1000": { rule: "P1d_refund_line_without_entry", build: () => { const c = makeCtx("negclaimf");
    run(c, { type: "place", key: "place", lines: [{ line: "B", qty: 2n, amount: 2000n }] }); run(c, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 2000n });
    run(c, { type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "B", qty: 1n }] });
    lined(c, "r1", [["B", 2n]], [{ tender: "manual", ref: "m_1", amount: 2000n }]);
    return mut(c, (x) => { x.stored.refundLines = [{ refund_id: "r1", order_line_id: "B", quantity: 2n, amount_minor: 1n }]; }, "refund line 2 / 1"); } },
  // LEDGERFIX3 finding 1: the paid amount must match the booked line cash and stay within the claimed units' value.
  "a refund line of 2 units holding 1000 where the line cash booked is 999": { rule: "P1d_refund_line_without_entry", build: () => { const c = makeCtx("feecashf");
    run(c, { type: "place", key: "place", lines: [{ line: "B", qty: 2n, amount: 2000n }] }); run(c, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 2000n });
    run(c, { type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "B", qty: 1n }] });
    lined(c, "r1", [["B", 2n]], [{ tender: "manual", ref: "m_1", amount: 999n }]);
    return mut(c, (x) => { x.stored.refundLines[0].amount_minor = 1000n; }, "refund line 2 / 1000"); } },
  "a refund line claiming 3 units for 999 where one received unit and one refunded unit support 2": { rule: "P1d_refund_line_without_entry", build: () => { const c = makeCtx("feeunitf");
    run(c, { type: "place", key: "place", lines: [{ line: "B", qty: 3n, amount: 3000n }] }); run(c, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 3000n });
    run(c, { type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "B", qty: 1n }] });
    lined(c, "r1", [["B", 2n]], [{ tender: "manual", ref: "m_1", amount: 999n }]);
    return mut(c, (x) => { x.stored.refundLines[0].quantity = 3n; }, "refund line 3 / 999"); } },
  // LEDGERFIX3 finding 2 (VLEDGER3 live-two-returns): both refunds' cells name only R1, which received 3, yet they claim 4.
  // Condition 5 fixed the planner, so we inject the broken R1-only cell on r2 to verify P1d still catches it.
  "two refunds of 2 B paying 500 each whose cells name only the return that received 3": { rule: "P1d_claims_beyond_return_credit", build: () => { const c = twoReturns("tworetf");
    lined(c, "r1", [["B", 2n]], [{ tender: "manual", ref: "m_1", amount: 500n }]);
    const s = c.o.entries.length + 1;
    inject(c, "refund_plan", "r2", [cell(500n, s, { target: "line", line_id: "B", tender: "manual", tender_ref: "m_1", quantity: -2n, return_id: "ret1", return_generation: 0, source_id: "r2", destination: "same_tender" })]);
    return mut(c, (x) => {
      x.stored.refunds.push({ id: "r2", amount_minor: 500n, shipping_minor: 0n, status: "succeeded", legs: {} });
      x.stored.refundLines.push({ refund_id: "r2", order_line_id: "B", quantity: 2n, amount_minor: 500n, subtotal_minor: 2000n, tax_minor: 0n });
    }, "broken writer named only R1 on r2"); } },
  "a refund line of 2 units valued 999 where the ordinary refunded unit alone is 1000": { rule: "P1d_refund_line_without_entry", build: () => { const c = makeCtx("feevalf");
    run(c, { type: "place", key: "place", lines: [{ line: "B", qty: 2n, amount: 2000n }] }); run(c, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 2000n });
    run(c, { type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "B", qty: 1n }] });
    lined(c, "r1", [["B", 2n]], [{ tender: "manual", ref: "m_1", amount: 999n }]);
    return mut(c, (x) => { x.stored.refundLines[0].subtotal_minor = 999n; }, "refund line value 999"); } },
  // A claim worth 0 names no return, so only the line's total of returned units bounds it: one Z received, two refunds claim it.
  "two refunds each claiming the one unit worth 0 a return received": { rule: "P1d_claims_beyond_return_credit", build: () => { const c = makeCtx("zero2f");
    run(c, { type: "place", key: "place", lines: [{ line: "B", qty: 1n, amount: 1000n }, { line: "Z", qty: 1n, amount: 0n }] }); run(c, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 1000n });
    run(c, { type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "Z", qty: 1n }] });
    lined(c, "r1", [["Z", 1n]], []);
    return mut(c, (x) => { x.stored.refunds.push({ id: "r2", amount_minor: 0n, shipping_minor: 0n, status: "succeeded", legs: {} });
      x.stored.refundLines.push({ refund_id: "r2", order_line_id: "Z", quantity: 1n, amount_minor: 0n, subtotal_minor: 0n, tax_minor: 0n }); }, "a second refund line Z 1 / 0"); } },
  "a refund line of 1 unit worth 1000 holding 1200 with 1200 of line cash booked": { rule: "P1d_refund_line_without_entry", build: () => { const c = makeCtx("feenomf");
    run(c, { type: "place", key: "place", lines: [{ line: "B", qty: 2n, amount: 2000n }] }); run(c, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 2000n });
    lined(c, "r1", [["B", 1n]], [{ tender: "manual", ref: "m_1", amount: 1000n }]);
    inject(c, "outside_refund", "f", [{ kind: "refund", target: "line", line_id: "B", tender: "manual", tender_ref: "m_1", amount_minor: -200n, source_kind: "refund", source_id: "r1" }]);
    return mut(c, (x) => { x.stored.refundLines[0].amount_minor = 1200n; }, "refund line 1 / 1200"); } },
  "a failed refund's reversal sent to another destination": { rule: "P3_mirror", build: () => { const c = probe(); refundStripe(c, "r1", 1000n); run(c, { type: "refund_failed", key: "r1:failed", refundId: "r1" });
    return mut(c, (x) => { const i = x.o.entries.findIndex((e) => e.kind === "refund" && e.reverses_seq != null); x.o.entries[i] = { ...x.o.entries[i], destination: "gift_card" }; }, "reversal destination gift_card"); } },
  // LEDGERFIX2 4d: each field P3_mirror compares, changed on one reversal, gives its row (a mutation that drops the field is caught here).
  "a failed refund's reversal marked Stripe-refundable": { rule: "P3_mirror", build: () => { const c = probe(); refundStripe(c, "r1", 1000n); run(c, { type: "refund_failed", key: "r1:failed", refundId: "r1" });
    return mut(c, (x) => { const i = x.o.entries.findIndex((e) => e.kind === "refund" && e.reverses_seq != null); x.o.entries[i] = { ...x.o.entries[i], stripe_refundable: true }; }, "reversal stripe_refundable"); } },
  "a failed refund's reversal sent to another destination ref": { rule: "P3_mirror", build: () => { const c = probe(); refundStripe(c, "r1", 1000n); run(c, { type: "refund_failed", key: "r1:failed", refundId: "r1" });
    return mut(c, (x) => { const i = x.o.entries.findIndex((e) => e.kind === "refund" && e.reverses_seq != null); x.o.entries[i] = { ...x.o.entries[i], destination_ref: "gc_other" }; }, "reversal destination_ref"); } },
  "a released request's unreserve that drops its request id": { rule: "P3_mirror", build: () => { const c = probe(); edit(c, "e1", B(-1n)); const p = run(c, { type: "request_refund", key: "q1", requestId: "q1", amount: 500n });
    run(c, { type: "release", key: "q1:expired", scope: p.entries[0].group_seq });
    return mut(c, (x) => { const i = x.o.entries.findIndex((e) => e.kind === "unreserve"); x.o.entries[i] = { ...x.o.entries[i], request_id: null }; }, "unreserve request_id"); } },
  "a released request's unreserve naming a Base request": { rule: "P3_mirror", build: () => { const c = probe(); edit(c, "e1", B(-1n)); const p = run(c, { type: "request_refund", key: "q1", requestId: "q1", amount: 500n });
    run(c, { type: "release", key: "q1:expired", scope: p.entries[0].group_seq });
    return mut(c, (x) => { const i = x.o.entries.findIndex((e) => e.kind === "unreserve"); x.o.entries[i] = { ...x.o.entries[i], base_request_id: "b_other" }; }, "unreserve base_request_id"); } },
  "line cash cap exceeded": { rule: "P4_cash_cap", build: () => { const c = probe(); const s = c.o.entries.length + 1; inject(c, "outside_refund", "o1", [cell(3100n, s, { target: "line", line_id: "B" }), conc(3100n, s, "outside_refund")]); return c; } },
  // Step 2A condition 5: return-tied line cash/reserve cells must carry quantity (cm_ome_quantity).
  "CHECK quantity: return-tied line refund cell without quantity": { rule: "CHECK_quantity", build: () => {
    const c = probe("retqtyf", 1n, 1000n, 0n);
    run(c, { type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "B", qty: 1n }] });
    const s = c.o.entries.length + 1;
    inject(c, "refund_plan", "r1", [cell(1000n, s, { target: "line", line_id: "B", return_id: "ret1", return_generation: 0, quantity: null, source_id: "r1" })]);
    return c;
  } },
  // Step 2A condition 5/8: refund line's claimed return units must match the quantity booked on its return cells.
  "P1d: refund line claims 2 returned units while its return cell carries quantity -1": { rule: "P1d_refund_line_without_entry", build: () => {
    const c = makeCtx("rqs-mismatch");
    run(c, { type: "place", key: "place", lines: [{ line: "B", qty: 2n, amount: 2000n }] }); run(c, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 2000n });
    run(c, { type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "B", qty: 2n }] });
    lined(c, "r1", [["B", 2n]], [{ tender: "manual", ref: "m_1", amount: 2000n }]);
    return mut(c, (x) => { const i = x.o.entries.findIndex((e) => e.kind === "refund" && e.return_id === "ret1"); x.o.entries[i] = { ...x.o.entries[i], quantity: -1n }; }, "cell quantity -1 vs line 2");
  } },
  "P1d: refund line return-claimed value exceeds return credit while claimed quantity matches": { rule: "P1d_refund_line_without_entry", build: () => {
    const c = makeCtx("rc-credit-cap");
    run(c, { type: "place", key: "place", lines: [{ line: "B", qty: 2n, amount: 2000n }] }); run(c, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 2000n });
    run(c, { type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "B", qty: 1n }] });
    lined(c, "r1", [["B", 2n]], [{ tender: "manual", ref: "m_1", amount: 2000n }]);
    return mut(c, (x) => { x.stored.refundLines[0].subtotal_minor = 2500n; }, "subtotal 2500 vs 1000 ordinary + 1000 return credit");
  } },
  // Step 2A condition 8: overlapping return sets (R1+R2 and R2+R3) overclaim R2 (4 of 3) while R4's unit masks the whole-line total.
  "Condition 8: 6 units, 4 returns (1, 3, 1, 1); two refunds of 3 B paying 500 claim R1(1)+R2(2) and R2(2)+R3(1)": { rule: "P1d_claims_beyond_return_credit", build: () => {
    const c = makeCtx("overlap-returns");
    run(c, { type: "place", key: "place", lines: [{ line: "B", qty: 6n, amount: 6000n }] });
    run(c, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 6000n });
    run(c, { type: "return_receive", key: "recv1", returnId: "ret1", gen: 0, lines: [{ line: "B", qty: 1n }] });
    run(c, { type: "return_receive", key: "recv2", returnId: "ret2", gen: 0, lines: [{ line: "B", qty: 3n }] });
    run(c, { type: "return_receive", key: "recv3", returnId: "ret3", gen: 0, lines: [{ line: "B", qty: 1n }] });
    run(c, { type: "return_receive", key: "recv4", returnId: "ret4", gen: 0, lines: [{ line: "B", qty: 1n }] });
    lined(c, "r1", [["B", 3n]], [{ tender: "manual", ref: "m_1", amount: 500n }]);
    const s = c.o.entries.length + 1;
    inject(c, "refund_plan", "r2", [
      cell(333n, s, { target: "line", line_id: "B", tender: "manual", tender_ref: "m_1", quantity: -2n, return_id: "ret2", return_generation: 0, source_id: "r2", destination: "same_tender", replay_key: "refund:r2:line:B:m_1:rret2" }),
      cell(167n, s, { target: "line", line_id: "B", tender: "manual", tender_ref: "m_1", quantity: -1n, return_id: "ret3", return_generation: 0, source_id: "r2", destination: "same_tender", replay_key: "refund:r2:line:B:m_1:rret3" }),
    ]);
    return mut(c, (x) => {
      x.stored.refunds.push({ id: "r2", amount_minor: 500n, shipping_minor: 0n, status: "succeeded", legs: {} });
      x.stored.refundLines.push({ refund_id: "r2", order_line_id: "B", quantity: 3n, amount_minor: 500n, subtotal_minor: 3000n, tax_minor: 0n });
    }, "overlapping R2 overclaim (2+2 > 3)");
  } },
  // Step 2A reverse-direction monitoring rules (P1b, P1c, P1e).
  "P1b reverse: edit_change entry with no cm__order_edits row": { rule: "P1b_edit_entry_without_edit", build: () => {
    const c = probe(); edit(c, "e1", B(-1n)); return mut(c, (x) => { x.stored.edits = []; }, "stored edit removed");
  } },
  "P1c reverse: refund cell whose cm__refunds row is missing": { rule: "P1c_refund_cells_without_refund", build: () => {
    const c = probe(); run(c, { type: "outside_refund", key: "o1", refundId: "o1", ref: "pi_1", amount: 1000n }); return mut(c, (x) => { x.stored.refunds = []; }, "stored refund removed");
  } },
  "P1c reverse: refund cell whose cm__refunds row is pending with no open reservation": { rule: "P1c_refund_cells_without_refund", build: () => {
    const c = probe(); refundStripe(c, "r1", 1000n); return mut(c, (x) => { x.stored.refunds[0].status = "pending"; }, "stored refund stuck pending");
  } },
  "P1c reverse: refund cell whose cm__refunds row is failed": { rule: "P1c_refund_cells_without_refund", build: () => {
    const c = probe(); run(c, { type: "outside_refund", key: "o1", refundId: "o1", ref: "pi_1", amount: 1000n }); return mut(c, (x) => { x.stored.refunds[0].status = "failed"; }, "stored refund failed");
  } },
  "P1e reverse: payment entry with no cm__payment_transactions row": { rule: "P1e_payment_entry_without_txn", build: () =>
    mut(probe(), (x) => { x.stored.paymentTxns = []; }, "stored payment removed") },
  "P1e reverse: payment entry whose cm__payment_transactions row is pending": { rule: "P1e_payment_entry_without_txn", build: () =>
    mut(probe(), (x) => { x.stored.paymentTxns[0].status = "pending"; }, "stored payment pending") },
};

// ---------- shop drift over 3600 splits, both reversal orders (change 8) ----------
/** One run of the shop drift sweep (2.5): two outside refunds of a and b, one of them reversed, then the rest refunded. */
export function driftCase(reverse: string, a: bigint, b: bigint): Ctx {
  const c = makeCtx("drift", { shopCurrency: "USD", shopTotal: 10000n });
  run(c, { type: "place", key: "place", lines: [{ line: "M", qty: 1n, amount: 13500n }] }); run(c, { type: "pay", key: "pay", ref: "pi_1", amount: 13500n });
  run(c, { type: "outside_refund", key: "o1", refundId: "o1", ref: "pi_1", amount: a }); run(c, { type: "outside_refund", key: "o2", refundId: "o2", ref: "pi_1", amount: b });
  run(c, { type: "refund_failed", key: "rf", refundId: reverse === "first" ? "o1" : "o2" });
  const left = 13500n + c.o.entries.filter((e) => e.kind === "refund").reduce((s, e) => s + e.amount_minor, 0n);
  run(c, { type: "outside_refund", key: "o3", refundId: "o3", ref: "pi_1", amount: left });
  return c;
}
export const driftShop = (c: Ctx): bigint => c.o.entries.filter((e) => e.kind === "refund").reduce((s, e) => s + e.shop_amount_minor!, 0n);

export function shopDrift(reverse: string, onOrder: (c: Ctx) => number = () => 0) {
  let bad = 0, n = 0, rows = 0, first: string | null = null;
  for (let a = 1n; a <= 60n; a++) for (let b = 1n; b <= 60n; b++) {
    n++;
    const c = driftCase(reverse, a * 100n, b * 100n);
    const shop = driftShop(c);
    if (shop !== -10000n) { bad++; first ??= `a=${a * 100n} b=${b * 100n} shop=${shop}`; }
    rows += onOrder(c);
  }
  return { bad, n, first, rows };
}
