// Exit-check model of LEDGER-DESIGN v3.2 sections 1-3: derive (2.1), the planner (2.2, 3.1), append with replay (3.2) and shop money (2.5).
// A TypeScript port of the ledger-v32 exit-check model (ledger.mjs), line for line: bigint money, the same entry order, field values, replay keys and refusal codes.
// The rules are SQL in this repo and are not ported; the cases in ledger-cases.ts hold the model's expected literals.
import { createHash } from "node:crypto";
import { exponentsOf, parseRate, toShopMinor } from "../markets/convert.ts";
import { share } from "../orders/refund-calc.ts";

// One ledger entry, every column of BLANK. The identity fields (seq, group_*, kind, currency) are filled when a group is composed.
export interface Entry {
  seq: number; group_seq: number; group_kind: string; group_key: string; command_hash: string | null; kind: string; target: string; line_id: string | null; quantity: bigint | null;
  amount_minor: bigint; tax_minor: bigint; included_tax_minor: bigint; currency: string; shop_run: string | null; shop_amount_minor: bigint | null; shop_tax_minor: bigint | null;
  tender: string | null; tender_ref: string | null; stripe_refundable: boolean | null; destination: string | null; destination_ref: string | null; tax_owner: string | null; tax_txn: string | null; tax_ref: string | null;
  source_kind: string | null; source_id: string | null; request_id: string | null; base_request_id: string | null; return_id: string | null; return_generation: number | null;
  scope_seq: number | null; reverses_seq: number | null; of_seq: number | null; cause: string | null; concession_reason: string | null; replay_key: string | null; origin: string;
}
// An entry before its group is composed: any subset of the columns. The identity fields may also be null, as BLANK leaves them.
type Unfilled = "seq" | "group_seq" | "group_kind" | "group_key" | "kind" | "currency";
export type Draft = { [K in keyof Entry]?: K extends Unfilled ? Entry[K] | null : Entry[K] };
export interface Header {
  orderId: string; currency: string; taxesIncluded: boolean; shopCurrency: string | null; shopTotal?: bigint; total?: bigint;
  /** Frozen checkout exchange rate (presentment units per 1 major shop unit, db/0283 cm__orders.exchange_rate). */
  exchangeRate?: string | null;
  /** True once a command explicitly persisted a command-supplied exchangeRate (db/0947 cm__money_commands.shop_exchange_rate). */
  shopRateFromCommand?: boolean;
  /** Explicit shop ratio anchor persisted on cm__money_commands for a zero-total market order. */
  shopAnchor?: { total: bigint; shopTotal: bigint } | null;
  authorizedMinor?: bigint; cancelled?: boolean; imported?: boolean; importedStatus?: string;
  /** A pre-order's balance is still to collect (db/0895 cm__order_payment_schedules pending or overdue): a payment short of the charge is partial. */
  deferredBalance?: boolean;
}
export interface Flag { rule: string; opened_seq: number; opened_at: number; opened_key: string; closed_seq: number | null; resolution: string | null; closed_at?: number; closed_by_kind?: string }
export interface FlagOp { op: "open" | "close"; rule: string; resolution?: string }
export interface CommandRow { group_key: string; command_hash: string; command: string; first_seq: number | null }
export interface Order { id: string; header: Header; entries: Entry[]; flags: Flag[]; commands: Map<string, CommandRow>; clock: number; financial_status: string | null }
// A money command (3.1). The fields each command reads are optional here; the model is dynamic over the 18 commands.
export interface Command {
  type: string; key: string;
  lines?: { line: string; qty: bigint; amount?: bigint; tax?: bigint; incl?: bigint }[];
  tipMinor?: bigint;
  shipping?: { amount: bigint; tax?: bigint; incl?: bigint };
  shippingRefund?: { amount: bigint; tax?: bigint };
  tender?: string | null; ref?: string | null; amount?: bigint; tax?: bigint; incl?: bigint; taxOwner?: string | null; taxTxn?: string | null; txnId?: string; stripeRefundable?: boolean;
  editId?: string; changes?: { line: string; qty?: bigint; amount: bigint; tax?: bigint; incl?: bigint }[];
  refundId?: string; requestId?: string; returnId?: string; gen?: number; G?: bigint; scope?: number;
  legs?: { tender: string; ref: string; amount: bigint }[];
  targets?: { target: string; line?: string; amount: bigint; qty?: bigint; returnId?: string; gen?: number }[];
  back?: { line: string; qty: bigint }[]; add?: { line: string; qty: bigint; amount: bigint; tax?: bigint }[]; fees?: { line: string; amount: bigint }[];
  failedLeg?: boolean; disputeId?: string; outcome?: string;
  facts?: { owner: string; txn: string; ref?: string; amount: bigint; tax: bigint; id: string }[];
  exchangeRate?: string; shopTotal?: bigint; origin?: "live" | "first_touch" | "backfill" | "import";
  changed?: number;
}

const VALUE = new Set(["sale", "edit_change", "units_refunded", "return_credit", "expected_return_credit", "exchange_line", "fee", "concession", "concession_return", "debt"]);
const CASH = new Set(["payment", "refund", "dispute_loss"]);
const RESERVATION = new Set(["reserve", "unreserve"]);
const LOWERING_KINDS = new Set(["edit_change", "units_refunded", "return_credit", "expected_return_credit"]);
const P6_GROUPS = new Set(["refund_plan", "refund_booking", "outside_refund", "release", "dispute"]);
const SCOPED_REASONS = new Set(["goodwill", "outside_refund", "base_request", "dispute", "failed_leg"]);
// The commands of 3.1, the enum of cm__money_commands.command (1.4). run.mjs asserts the rules hold the same list.
export const COMMANDS = ["place", "pay", "edit", "refund", "request_refund", "outside_refund", "book_refund", "release", "refund_failed", "exchange_approve", "return_receive", "return_close", "dispute_open", "dispute_close", "tax", "tax_refused", "cancel", "debt"];
const isFL = (c: Entry) => c.concession_reason === "failed_leg";
const BASE_KINDS = new Set(["sale", "edit_change", "exchange_line"]);

export const bookOf = (kind: string) => (VALUE.has(kind) ? "value" : CASH.has(kind) ? "cash" : RESERVATION.has(kind) ? "reservation" : "stripe_tax");
const dp = (e: Entry): bigint => (bookOf(e.kind) === "cash" ? -e.amount_minor : bookOf(e.kind) === "stripe_tax" ? 0n : e.amount_minor);
const sum = <T>(xs: T[], f: (x: T) => bigint): bigint => xs.reduce((s, x) => s + f(x), 0n);
const amountOf = (xs: Draft[]): bigint => sum(xs, (e) => e.amount_minor!);
const taxOf = (e: Draft): bigint => e.tax_minor! + e.included_tax_minor!;
const max = (a: bigint, b: bigint) => (a > b ? a : b);
const min = (a: bigint, b: bigint) => (a < b ? a : b);
export const divRound = (n: bigint, d: bigint): bigint => { const h = d / 2n; return n >= 0n ? (n + h) / d : -((-n + h) / d); }; // convert.ts:29 [v1]

// allocate(amount, weights): parts summing to amount, largest remainder then index (the money module's one allocation function, 8).
// Its domain is a non-negative amount over non-negative weights, at least one when the amount is positive; anything else is refused
// (plan refuses negative command amounts first).
export function allocate(amount: bigint, weights: bigint[]): bigint[] {
  if (amount < 0n || weights.some((w) => w < 0n) || (amount > 0n && !weights.length)) refuse("allocate_domain", `allocate takes a non-negative amount and weights, and a positive amount needs a recipient: ${amount} over [${weights.join(", ")}]`);
  const total = weights.reduce((s, w) => s + w, 0n);
  if (total === 0n) return weights.map((_, i) => (i === weights.length - 1 ? amount : 0n));
  const base = weights.map((w) => (amount * w) / total);
  let left = amount - base.reduce((s, x) => s + x, 0n);
  const order = weights.map((w, i): [bigint, number] => [((amount * w) % total), i]).sort((a, b) => (b[0] > a[0] ? 1 : b[0] < a[0] ? -1 : a[1] - b[1]));
  for (const [, i] of order) { if (left === 0n) break; base[i] += 1n; left -= 1n; }
  return base;
}

// BLANK is the template of a draft: the identity fields stay null until compose fills them (seq, group_seq, group_kind, group_key, kind, currency).
const BLANK: Omit<Entry, Unfilled> & Record<Unfilled, null> = {
  seq: null, group_seq: null, group_kind: null, group_key: null, command_hash: null, kind: null, target: "order", line_id: null, quantity: null,
  amount_minor: 0n, tax_minor: 0n, included_tax_minor: 0n, currency: null, shop_run: null, shop_amount_minor: null, shop_tax_minor: null,
  tender: null, tender_ref: null, stripe_refundable: null, destination: null, destination_ref: null, tax_owner: null, tax_txn: null, tax_ref: null,
  source_kind: null, source_id: null, request_id: null, base_request_id: null, return_id: null, return_generation: null,
  scope_seq: null, reverses_seq: null, of_seq: null, cause: null, concession_reason: null, replay_key: null, origin: "live",
};

// ---------- derive (2.1) ----------
export interface Tender { tender: string | null; paid: bigint; out: bigint; reserved: bigint; stripeRefundable: boolean | null; taxOwner: string | null; taxTxn: string | null; refundable: bigint; refundableByStripe: bigint }
export interface LineState { units: bigint; value: bigint; collected: bigint; collectedTax: bigint; collectedIncl: bigint; out: bigint; outTax: bigint; outIncl: bigint; valueTax: bigint; valueIncl: bigint }
export interface Bucket { owner: string | null; txn: string | null; ref: string | null; recNet: bigint; recTax: bigint; net: bigint; tax: bigint }
export function derive(header: Header, es: Entry[]) {
  const charged = amountOf(es.filter((e) => bookOf(e.kind) === "value"));
  const captured = amountOf(es.filter((e) => e.kind === "payment"));
  const refunded = -amountOf(es.filter((e) => e.kind === "refund"));
  const disputed = -amountOf(es.filter((e) => e.kind === "dispute_loss"));
  const reserved = amountOf(es.filter((e) => bookOf(e.kind) === "reservation"));
  const netPaid = captured - refunded - disputed;
  const owed = charged - netPaid;
  const position = owed + reserved;
  const refundableRaw = netPaid - reserved;
  const valueTax = sum(es.filter((e) => bookOf(e.kind) === "value"), taxOf);
  const cashTax = sum(es.filter((e) => bookOf(e.kind) === "cash"), taxOf);
  const reservedTax = sum(es.filter((e) => bookOf(e.kind) === "reservation"), taxOf);
  const stripeTax = sum(es.filter((e) => e.kind === "stripe_tax"), (e) => e.tax_minor);
  const tenders: Record<string, Tender> = {};
  for (const e of es.filter((x) => x.tender_ref && (CASH.has(x.kind) || RESERVATION.has(x.kind)))) {
    const t = (tenders[e.tender_ref!] ??= { tender: e.tender, paid: 0n, out: 0n, reserved: 0n, stripeRefundable: null, taxOwner: null, taxTxn: null, refundable: 0n, refundableByStripe: 0n });
    if (e.kind === "payment") { t.paid += e.amount_minor; t.stripeRefundable = e.stripe_refundable; t.taxOwner = e.tax_owner; t.taxTxn = e.tax_txn; }
    else if (CASH.has(e.kind)) t.out -= e.amount_minor; else t.reserved += e.amount_minor;
  }
  for (const t of Object.values(tenders)) { t.refundable = t.paid - t.out - t.reserved; t.refundableByStripe = t.stripeRefundable === false ? 0n : t.refundable; }
  const lines: Record<string, LineState> = {};
  const lineOf = (k: string) => (lines[k] ??= { units: 0n, value: 0n, collected: 0n, collectedTax: 0n, collectedIncl: 0n, out: 0n, outTax: 0n, outIncl: 0n, valueTax: 0n, valueIncl: 0n });
  for (const e of es) {
    if (e.target !== "line" && e.target !== "shipping") continue;
    const L = lineOf(e.target === "shipping" ? "shipping" : e.line_id!);
    if (bookOf(e.kind) === "value") {
      L.value += e.amount_minor; L.valueTax += e.tax_minor; L.valueIncl += e.included_tax_minor; if (e.quantity != null) L.units += e.quantity;
      if (e.amount_minor > 0n && e.reverses_seq == null && ["sale", "edit_change", "exchange_line", "fee"].includes(e.kind)) { L.collected += e.amount_minor; L.collectedTax += e.tax_minor; L.collectedIncl += e.included_tax_minor; }
    } else if (e.kind === "refund" || e.kind === "dispute_loss") { L.out -= e.amount_minor; L.outTax -= e.tax_minor; L.outIncl -= e.included_tax_minor; }
    else if (RESERVATION.has(e.kind)) { L.out += e.amount_minor; L.outTax += e.tax_minor; L.outIncl += e.included_tax_minor; }
  }
  const buckets: Record<string, Bucket> = {};
  for (const e of es.filter((x) => x.kind === "stripe_tax")) {
    const b = (buckets[`${e.tax_owner}|${e.tax_txn}|${e.tax_ref ?? "-"}`] ??= { owner: e.tax_owner, txn: e.tax_txn, ref: e.tax_ref, recNet: 0n, recTax: 0n, net: 0n, tax: 0n });
    b.net += e.amount_minor - e.tax_minor; b.tax += e.tax_minor;
    if (e.amount_minor > 0n && e.reverses_seq == null) { b.recNet += e.amount_minor - e.tax_minor; b.recTax += e.tax_minor; }
  }
  const status = header.imported ? (header.importedStatus as string)
    : header.cancelled && captured === 0n ? "voided"
    : captured === 0n && (header.authorizedMinor ?? 0n) > 0n && charged > 0n ? "authorized"
    : captured === 0n ? (charged > 0n ? "pending" : "paid")
    : refunded === 0n && captured < charged && header.deferredBalance ? "partially_paid"
    : refunded === 0n ? "paid" : refunded >= captured ? "refunded" : "partially_refunded";
  return { charged, captured, refunded, disputed, reserved, netPaid, owed, position, due: max(0n, position), credit: max(0n, -position),
    refundable: max(0n, refundableRaw), excess: max(0n, -refundableRaw), refundableRaw, valueTax, cashTax, reservedTax, stripeTax,
    taxOnCredit: cashTax - valueTax - reservedTax, tenders, lines, buckets, status };
}

export type State = ReturnType<typeof derive>;

// The one place v3 assumes how Stripe lowers a sale it keeps (Still open 2): the refunded gross at the sale's own rate.
export const keptTaxLowering = (gross: bigint, bucket: Bucket): bigint => divRound(gross * bucket.recTax, bucket.recNet + bucket.recTax);

// ---------- planner (2.2, 3.1) ----------
interface Leg { tender: string | null; ref: string | null | undefined; amount: bigint; reserve?: boolean }
interface Target { target: string; line?: string; amount: bigint; qty?: bigint; credit?: { amount: bigint; tax: bigint }; returnId?: string | null; gen?: number | null }
interface RestContext { pBefore: bigint; dL: bigint; creditAfterL: bigint; stateAfterL: State; groupSeq: number; cur: () => Entry[] }
interface ComposeOpt {
  restFn?: (ctx: RestContext) => Draft[]; scope?: number | null; reason?: string; failedLines?: { line: string | null | undefined; target?: string; weight: bigint }[]; commerce?: boolean; G?: bigint;
}
export interface Refused { code: string; message: string }
// A refusal writes nothing; every other plan carries its entries and flag operations.
export type Plan = { refused: Refused; entries?: undefined; flags?: undefined; issued?: undefined; cap?: undefined; header?: undefined }
  | { refused?: undefined; entries: Entry[]; flags: FlagOp[]; issued?: bigint; cap?: bigint | null; header?: Partial<Header> };
// append: a refusal, a replay (the group's entries again) or the entries written.
export type AppendResult = { refused: Refused; replayed?: undefined; entries?: undefined; issued?: undefined; cap?: undefined }
  | { replayed: true; entries: Entry[]; refused?: undefined; issued?: undefined; cap?: undefined }
  | { replayed?: undefined; entries: Entry[]; issued?: bigint; cap?: bigint | null; refused?: undefined };
class Refusal extends Error { code: string; detail: string; constructor(code: string, detail: string) { super(`${code}: ${detail}`); this.code = code; this.detail = detail; } }
const refuse = (code: string, detail: string): never => { throw new Refusal(code, detail); };

// Open amount of each concession: issued minus its concession_return entries. Newest first.
function openConcessions(es: Entry[], pred: (c: Entry) => boolean): [Entry, bigint][] {
  return es.filter((c) => c.kind === "concession" && pred(c))
    .map((c): [Entry, bigint] => [c, -c.amount_minor - amountOf(es.filter((r) => r.kind === "concession_return" && r.of_seq === c.seq))])
    .filter(([, a]) => a > 0n).sort((a, b) => b[0].seq - a[0].seq);
}
// v3.2 change 2: a floor give-back draws first from concessions whose scope still has an open reservation, then newest first.
const pendingFirst = (es: Entry[], list: [Entry, bigint][]): [Entry, bigint][] => { const open = (c: Entry) => c.scope_seq != null && amountOf(es.filter((e) => e.scope_seq === c.scope_seq && RESERVATION.has(e.kind))) > 0n;
  return list.map((x, i): [[Entry, bigint], number, number] => [x, open(x[0]) ? 0 : 1, i]).sort((a, b) => a[1] - b[1] || a[2] - b[2]).map((x) => x[0]); };
const isLowering = (e: Draft) => LOWERING_KINDS.has(e.kind!) && e.reverses_seq == null && e.amount_minor! < 0n;

function reverseOf(e: Entry, extra: Draft = {}): Draft {
  return { ...BLANK, ...pick(e), kind: e.kind === "reserve" ? "unreserve" : e.kind, amount_minor: -e.amount_minor, tax_minor: -e.tax_minor,
    included_tax_minor: -e.included_tax_minor, quantity: e.quantity == null ? null : -e.quantity, reverses_seq: e.seq, replay_key: `rev:${e.seq}`, ...extra };
}
const MIRROR: (keyof Entry)[] = ["target", "line_id", "tender", "tender_ref", "stripe_refundable", "destination", "destination_ref", "tax_owner", "tax_txn", "tax_ref", "scope_seq", "return_id", "return_generation", "request_id", "base_request_id", "source_kind", "source_id"];
const pick = (e: Entry): Draft => Object.fromEntries(MIRROR.map((k) => [k, e[k]])) as Draft;

// Scope facts (2.2 R, P6b) read from stored columns only.
function scopeFacts(es: Entry[], s: number) {
  const inS = es.filter((e) => e.scope_seq === s && e.kind !== "concession");
  const groups = [...new Set(inS.map((e) => e.group_seq))];
  let R = 0n;
  for (const g of groups) {
    const ge = inS.filter((e) => e.group_seq === g);
    const reservedNew = amountOf(ge.filter((e) => e.kind === "reserve"));
    const cashNew = -amountOf(ge.filter((e) => (e.kind === "refund" || e.kind === "dispute_loss") && e.reverses_seq == null));
    const unreserved = -amountOf(ge.filter((e) => e.kind === "unreserve"));
    R += reservedNew + max(0n, cashNew - unreserved);
  }
  const paid = -amountOf(inS.filter((e) => e.kind === "refund" || e.kind === "dispute_loss"));
  const open = amountOf(inS.filter((e) => RESERVATION.has(e.kind)));
  const cons = es.filter((e) => e.kind === "concession" && e.scope_seq === s && !isFL(e));
  const C = -amountOf(cons);
  const rets = es.filter((r) => r.kind === "concession_return" && cons.some((c) => c.seq === r.of_seq));
  const F = amountOf(rets.filter((r) => r.cause !== "scope_release"));
  const Rel = amountOf(rets.filter((r) => r.cause === "scope_release"));
  return { R, paid, open, C, F, Rel, kept: C - F - Rel };
}

const taxShare = (tax: bigint, cash: bigint, credit: bigint) => credit > 0n ? divRound(tax * min(cash, credit), credit) : 0n;
function legTaxes(d: State, legs: { ref: string; amount: bigint }[], T: bigint, lines: string[], selected: Map<string, { gross: bigint; tax: bigint }>, strict: boolean, unlined: boolean): bigint[] {
  const out = legs.map(() => 0n);
  const explained = legs.map(() => 0n); // the cash of each engine leg its own charge's buckets explain
  let left = T;
  legs.forEach((leg, i) => { // engine legs first: the bucket their charge paid, within its remaining
    const t = d.tenders[leg.ref]; if (!t || t.taxOwner !== "engine" || left === 0n) return;
    const matching = Object.values(d.buckets).filter((b) => b.owner === "engine" && b.txn === t.taxTxn && (!lines.length || lines.includes(b.ref as string)));
    // A mixed refund can draw cash from a charge beyond its shipping bucket. That bucket alone cannot explain the whole leg.
    const shippingOnly = lines.some((line) => line !== "shipping") && matching.every((b) => b.ref === "shipping");
    const bs = shippingOnly && leg.amount > sum(matching, (b) => b.net + b.tax) ? [] : matching;
    const remNet = sum(bs, (b) => b.net), remTax = sum(bs, (b) => b.tax);
    if (remNet + remTax <= 0n) return;
    // The units this refund selects carry their own tax on the cash that pays them, as far as this bucket holds them; only cash beyond them
    // takes the rest of the bucket's rate. The charge's average rate misstates the selected units' tax both ways and pushes the difference
    // onto the other legs.
    const selectedGross = sum(bs, (b) => min(max(0n, b.net + b.tax), selected.get(b.ref!)?.gross ?? 0n));
    const selectedTax = sum(bs, (b) => min(max(0n, b.tax), selected.get(b.ref!)?.tax ?? 0n));
    const beyond = max(0n, leg.amount - selectedGross), outside = remNet + remTax - selectedGross;
    const atRate = taxShare(selectedTax, leg.amount, selectedGross) + (outside > 0n ? divRound(beyond * max(0n, remTax - selectedTax), outside) : 0n);
    const x = max(0n, min(min(remTax, left), atRate));
    // Credit paid out with no line or shipping named can only be reversed on the leg's own charge, so its net must fit that charge's
    // buckets. Named lines and shipping take any extra net through the spill below, capped by their recorded tax.
    if (strict && unlined && leg.amount - x > remNet) refuse("stripe_tax_bucket", `leg ${leg.ref} net ${leg.amount - x} exceeds bucket remaining ${remNet}`);
    out[i] = x; left -= x; explained[i] = min(leg.amount, remNet + remTax);
  });
  const engine = (ref: string) => d.tenders[ref]?.taxOwner === "engine";
  const rest = legs.map((leg, i): [(typeof legs)[number], number] => [leg, i]).filter(([leg]) => !engine(leg.ref));
  const restGross = sum(rest, ([leg]) => leg.amount);
  // A line's engine tax follows the line's own tax bucket, whichever charge returns the cash: Shopify records refund tax per refunded line,
  // and its refund transactions carry cash only. Tax beyond what the other legs carry goes on the engine legs' cash their own buckets do
  // not explain, then on any engine cash left, as far as the refunded lines' recorded engine buckets still hold it.
  const recorded = sum(Object.values(d.buckets).filter((b) => b.owner === "engine" && (!lines.length || lines.includes(b.ref as string))), (b) => max(0n, b.tax));
  const room = legs.map((leg, i) => (engine(leg.ref) ? max(0n, leg.amount - out[i]) : 0n));
  const spill = min(min(max(0n, left - restGross), max(0n, recorded - sum(out, (x) => x))), sum(room, (x) => x));
  if (spill > 0n) {
    const first = room.map((r, i) => min(r, max(0n, legs[i].amount - explained[i])));
    const a = allocate(min(spill, sum(first, (x) => x)), first);
    const b = allocate(spill - sum(a, (x) => x), room.map((r, i) => r - a[i]));
    legs.forEach((_, i) => { out[i] += a[i] + b[i]; });
    left -= spill;
  }
  if (strict && left > restGross) refuse("stripe_tax_split", `no leg can carry ${left - restGross} tax`);
  const parts = rest.length ? allocate(min(left, restGross), rest.map(([leg]) => leg.amount)) : [];
  rest.forEach(([, i], k) => { out[i] += parts[k]; });
  if (!rest.length && left !== 0n) out[out.length - 1] += left; // An outside fact is booked and P7 can open stripe_tax_due.
  return out;
}

// The refund planner calls legTaxes through this object, so refund-lockstep.test.ts can run the previous version beside it.
export const planner = { legTaxes };

function refundCells(legs: (Leg & { ref: string; index: number })[], legTax: bigint[], gross: bigint[], targetTax: bigint[], lineKeys: string[], state: State) {
  const taxLeft = targetTax.slice();
  const taxByLeg = allocate(sum(targetTax, (x) => x), legTax);
  const cells = legs.map(() => ({ gross: [] as bigint[], tax: targetTax.map(() => 0n) }));
  const assignTax = (i: number, room: bigint[]) => {
    const tax = min(taxByLeg[i], sum(room, (x) => x));
    allocate(tax, room).forEach((x, k) => { cells[i].tax[k] += x; taxLeft[k] -= x; });
    taxByLeg[i] -= tax;
  };
  const engine = legs.map((leg) => state.tenders[leg.ref]?.taxOwner === "engine");
  legs.forEach((leg, i) => {
    if (!engine[i]) return;
    const buckets = Object.values(state.buckets).filter((b) => b.owner === "engine" && b.txn === state.tenders[leg.ref].taxTxn);
    assignTax(i, taxLeft.map((left, k) => min(left, max(0n, sum(buckets.filter((b) => b.ref === lineKeys[k]), (b) => b.tax)))));
  });
  legs.forEach((_, i) => assignTax(i, taxLeft));

  // Hold back enough gross to carry every later leg's tax. The remainder follows the open cash amounts.
  const open = gross.slice();
  const laterTax = targetTax.slice();
  const allocationOrder = legs.map((_, i) => i);
  const hasEngine = engine.some(Boolean);
  if (hasEngine) allocationOrder.sort((a, b) => {
    const rate = legTax[b] * max(1n, legs[a].amount) - legTax[a] * max(1n, legs[b].amount);
    return rate > 0n ? 1 : rate < 0n ? -1 : 0;
  });
  for (const i of allocationOrder) {
    const { amount } = legs[i];
    const { tax } = cells[i];
    const ceiling = tax.map((x, k) => { laterTax[k] -= x; return open[k] - laterTax[k]; });
    const atRate = tax.map((x, k) => x === 0n || !hasEngine ? x : min(ceiling[k], (x * gross[k] + targetTax[k] - 1n) / targetTax[k]));
    const floor = sum(atRate, (x) => x) <= amount ? atRate : tax;
    const parts = allocate(amount, open).map((x, k) => min(ceiling[k], max(floor[k], x)));
    const difference = amount - sum(parts, (x) => x);
    const adjustment = allocate(max(difference, -difference), parts.map((x, k) => difference >= 0n ? ceiling[k] - x : x - floor[k]));
    cells[i].gross = parts.map((x, k) => x + (difference >= 0n ? adjustment[k] : -adjustment[k]));
    cells[i].gross.forEach((x, k) => { open[k] -= x; });
  }
  const byInput: typeof cells = [];
  legs.forEach((leg, i) => { byInput[leg.index] = cells[i]; });
  return byInput;
}

// One append group: classify by columns, then floors (F1, F2), rest, scope release (R), issued concession (C or W). Order per 2.2.
function compose(header: Header, prior: Entry[], kind: string, key: string, own: Draft[], opt: ComposeOpt = {}) {
  const base = prior.length;
  const out: Entry[] = [];
  const add = (e: Draft): Entry => { const x = { ...BLANK, ...e, seq: base + out.length + 1, group_seq: base + 1, group_kind: kind, group_key: key, currency: header.currency } as Entry; out.push(x); return x; };
  const cur = () => [...prior, ...out];
  const pBefore = derive(header, prior).position;
  const lowering = own.filter(isLowering);
  const lowLines = new Set(lowering.filter((e) => e.target === "line").map((e) => e.line_id));
  const replaced = own.filter((e) => e.reverses_seq != null && LOWERING_KINDS.has(e.kind!) && e.target === "line" && lowLines.has(e.line_id));
  const rest = own.filter((e) => !lowering.includes(e) && !replaced.includes(e));
  replaced.forEach(add); lowering.forEach(add);
  // F1: per line, the block's net lowering gives back that line's open concessions.
  for (const tk of [...new Set([...replaced, ...lowering].filter((e) => e.target !== "order").map((e) => `${e.target}|${e.line_id ?? ""}`))]) {
    const [tgt, lid] = tk.split("|"); const line = lid === "" ? null : lid;
    let need = -amountOf([...replaced, ...lowering].filter((e) => e.target === tgt && (e.line_id ?? null) === line));
    for (const [c, open] of pendingFirst(cur(), openConcessions(cur(), (c) => c.target === tgt && c.line_id === line))) {
      if (need <= 0n) break; const t = min(open, need);
      add({ kind: "concession_return", target: tgt, line_id: line, amount_minor: t, of_seq: c.seq, cause: "floor_line", replay_key: `cret:${c.seq}:floor_line:${key}` }); need -= t;
    }
  }
  // F2: charged before + the block above may not go below 0; order-level concessions give back the shortfall.
  let short = -derive(header, cur()).charged;
  for (const [c, open] of pendingFirst(cur(), openConcessions(cur(), (c) => c.target === "order"))) {
    if (short <= 0n) break; const t = min(open, short);
    add({ kind: "concession_return", target: "order", amount_minor: t, of_seq: c.seq, cause: "floor_order", replay_key: `cret:${c.seq}:floor_order:${key}` }); short -= t;
  }
  const dL = derive(header, cur()).position - pBefore;
  const creditAfterL = max(0n, -(pBefore + dL));
  const stateAfterL = derive(header, cur());
  const restEntries = [...rest, ...(opt.restFn ? opt.restFn({ pBefore, dL, creditAfterL, stateAfterL, groupSeq: base + 1, cur }) : [])];
  restEntries.forEach(add);
  // R: every scope this group's cash or reservations touch gives back its concession down to the kept amount.
  for (const s of [...new Set(restEntries.filter((e) => e.scope_seq != null).map((e) => e.scope_seq))]) {
    const f = scopeFacts(cur(), s as number);
    let give = f.kept - max(0n, f.paid + f.open - (f.R - f.C) - f.F);
    for (const [c, open] of openConcessions(cur(), (c) => c.scope_seq === s && !isFL(c))) {
      if (give <= 0n) break; const t = min(open, give);
      add({ kind: "concession_return", target: c.target, line_id: c.line_id, amount_minor: t, of_seq: c.seq, cause: "scope_release", replay_key: `cret:${c.seq}:scope_release:${key}` }); give -= t;
    }
    // failed_leg concessions of the scope: never more than the cash still out that kept goodwill does not explain
    const f2 = scopeFacts(cur(), s as number);
    const fl = openConcessions(cur(), (c) => c.scope_seq === s && isFL(c));
    let over = fl.reduce((a, [, o]) => a + o, 0n) - max(0n, f2.paid + f2.open - f2.kept);
    for (const [c, open] of fl) {
      if (over <= 0n) break; const t = min(open, over);
      add({ kind: "concession_return", target: c.target, line_id: c.line_id, amount_minor: t, of_seq: c.seq, cause: "scope_release", replay_key: `cret:${c.seq}:scope_release:${key}` }); over -= t;
    }
  }
  const dRest = derive(header, cur()).position - pBefore - dL;
  let issued = kind === "write_off" ? max(0n, dL + dRest) : P6_GROUPS.has(kind) ? max(0n, dRest + min(0n, pBefore + dL)) : 0n;
  if (kind === "release") { const f3 = scopeFacts(cur(), opt.scope!); const flOpen = openConcessions(cur(), (c) => c.scope_seq === opt.scope && isFL(c)).reduce((a, [, o]) => a + o, 0n); issued = min(issued, max(0n, f3.paid + f3.open - f3.kept - flOpen)); }
  if (opt.commerce) {
    if (opt.G == null) throw new Error(`G is a required input of ${kind} commands started by Commerce (open item 3 ruling)`);
    const cap = opt.G + max(0n, -(pBefore + dL)); // the owing-order cap: cash committed may not exceed G plus the credit this group creates
    if (issued > opt.G) refuse("goodwill_exceeded", `needs goodwill ${issued}, declared ${opt.G}; cash cap ${cap}`);
  }
  if (issued > 0n) {
    const reason = opt.reason ?? "goodwill";
    if (reason === "failed_leg") {
      const ls = opt.failedLines!; const parts = allocate(issued, ls.map((l) => l.weight));
      ls.forEach((l, i) => { if (parts[i] > 0n) add({ kind: "concession", target: l.target ?? "line", line_id: l.line, amount_minor: -parts[i], concession_reason: reason, scope_seq: opt.scope, replay_key: `conc:${key}:${l.line ?? "shipping"}` }); });
    } else add({ kind: "concession", target: "order", amount_minor: -issued, concession_reason: reason, scope_seq: SCOPED_REASONS.has(reason) ? opt.scope : null, replay_key: `conc:${key}` });
  }
  return { entries: out, issued, pBefore, dL, dRest, cap: opt.G != null ? opt.G + max(0n, -(pBefore + dL)) : null };
}

// Planner self-check after composing: what a Commerce command may not break, and the flags an outside fact opens instead (P2, P4, P9).
function guard(header: Header, all: Entry[], commerce: boolean, flags: FlagOp[]) {
  const d = derive(header, all);
  const fail = (rule: string, msg: string): void => { if (commerce) refuse(rule, msg); flags.push({ op: "open", rule: rule === "P4_charged" ? "charged_below_zero" : "refund_beyond_captured" }); };
  // Line rules and P9: a Commerce command is refused. An outside fact's entries target the order or mirror existing cells, so it cannot break them; a breach is a planner defect, never a refusal.
  const lineFail = (rule: string, msg: string): void => { if (commerce) refuse(rule, msg); throw new Error(`planner defect on an outside fact: ${rule}: ${msg}`); };
  for (const [k, L] of Object.entries(d.lines)) {
    if (L.units < 0n || L.value < 0n) lineFail("P4_line", `${k}: units ${L.units}, value ${L.value}`);
    if (L.out > L.collected || L.outTax > L.collectedTax || L.outIncl > L.collectedIncl) lineFail("P4_line_cap", `${k}: out ${L.out} of ${L.collected}`);
  }
  if (d.charged < 0n) fail("P4_charged", `charged ${d.charged}`);
  if (d.refundableRaw < 0n || Object.values(d.tenders).some((t) => t.refundable < 0n)) fail("P2", `refundable ${d.refundableRaw}`);
  for (const e of all) if (e.kind !== "stripe_tax" && ((header.taxesIncluded && e.tax_minor !== 0n) || (!header.taxesIncluded && e.included_tax_minor !== 0n))) lineFail("P9", `seq ${e.seq}`);
  return d;
}

const openReserves = (es: Entry[], pred: (r: Entry) => boolean) => es.filter((r) => r.kind === "reserve" && pred(r) && !es.some((u) => u.reverses_seq === r.seq));
// Cumulative share of total for n of `of` units: today's per-unit rule itself (refund-calc.ts share, half up), so the ledger and today's
// calculator cannot round a unit apart.
const cumShare = share;
// The share positions of a line, replayed from its entries in order. The base is what the line holds before refunds and returns (sale,
// edits of either sign, exchange lines), as today values a refund on the edited quantity (refund.ts placedQuantity, lineNetAt in edit.ts).
// Position p of the base is worth the difference of cumulative shares at p and p - 1, the net and each tax column apart, as
// calculateRefundMath shares the line's net and its tax. A lowering takes the lowest free positions; its reversal frees exactly those, so a
// unit is always valued at the share it consumed (100: 33, 34, 33). A change of the base keeps the units gone at its first positions, as
// today counts them (alreadyRefundedQty).
export function lineShares(es: Draft[], line: string) {
  let qty = 0n, net = 0n, tax = 0n, incl = 0n;
  let taken: bigint[] = [];
  const by = new Map<number, bigint[]>();
  // Past the base, positions keep their per-unit share, so taking more units than the line holds lowers more than it holds (P4_line).
  const free = (n: bigint) => { const out: bigint[] = []; for (let p = 1n; BigInt(out.length) < n; p++) if (p > qty || !taken.includes(p)) out.push(p); return out; };
  for (const e of es) {
    if (bookOf(e.kind!) !== "value" || e.target !== "line" || e.line_id !== line || e.quantity == null) continue;
    if (e.reverses_seq != null) { const ps = by.get(e.reverses_seq); if (ps) { taken = taken.filter((p) => !ps.includes(p)); by.delete(e.reverses_seq); } continue; }
    if (BASE_KINDS.has(e.kind!)) {
      qty += e.quantity; tax += e.tax_minor ?? 0n; incl += e.included_tax_minor ?? 0n; net += (e.amount_minor ?? 0n) - (e.tax_minor ?? 0n) - (e.included_tax_minor ?? 0n);
      const at = new Map([...taken].sort((a, b) => (a < b ? -1 : 1)).map((p, i) => [p, BigInt(i + 1)]));
      taken = taken.map((p) => at.get(p)!); for (const [k, ps] of by) by.set(k, ps.map((p) => at.get(p)!));
    } else if (e.quantity < 0n) { const ps = free(-e.quantity); taken.push(...ps); if (e.seq != null) by.set(e.seq, ps); }
  }
  const worth = (ps: bigint[]) => { const part = (x: bigint) => ps.reduce((s, p) => s + cumShare(x, p, qty) - cumShare(x, p - 1n, qty), 0n);
    const t = part(tax), i = part(incl); return { amount: part(net) + t + i, tax: t, incl: i }; };
  return { qty, net, tax, incl, gone: BigInt(taken.length), take: (n: bigint) => worth(free(n)) };
}
// qty units of a line after the entries `es`, valued at the free share positions they take.
const unitLine = (es: Draft[], line: string, qty: bigint) => lineShares(es, line).take(qty);

// The first negative amount of a command, by path. Only an edit's changes and a tax fact carry a sign; every other amount is non-negative.
const negativeAt = (v: unknown, at: string): string | null => (typeof v === "bigint" ? (v < 0n ? at : null)
  : Array.isArray(v) ? v.reduce<string | null>((f, x, i) => f ?? negativeAt(x, `${at}[${i}]`), null)
  : v && typeof v === "object" ? Object.entries(v).reduce<string | null>((f, [k, x]) => f ?? (k === "changes" || k === "facts" ? null : negativeAt(x, at ? `${at}.${k}` : k)), null)
  : null);

// The shape of each command (3.1): its required fields, then the type of every field any command may carry. Arrays name the fields each
// item needs. Checked before planning, so a malformed command is a refusal naming the field, not a TypeError deep in the planner.
const REQUIRED: Record<string, string[]> = {
  place: ["lines"], pay: ["ref", "amount"], edit: ["editId", "changes"], refund: ["refundId", "legs", "G"], request_refund: ["requestId", "amount"],
  outside_refund: ["refundId", "ref", "amount"], book_refund: ["scope", "ref", "refundId"], release: ["scope"], refund_failed: ["refundId"],
  exchange_approve: ["returnId", "gen", "back", "add"], return_receive: ["returnId", "gen", "lines"], return_close: ["returnId"],
  dispute_open: ["ref", "amount", "disputeId"], dispute_close: ["disputeId", "outcome"], tax: ["facts"], tax_refused: [], cancel: [], debt: ["amount", "requestId"],
};
const ITEM: Record<string, string[]> = {
  lines: ["line", "qty"], legs: ["tender", "ref", "amount"], changes: ["line", "amount"], back: ["line", "qty"], add: ["line", "qty", "amount"],
  fees: ["line", "amount"], facts: ["owner", "txn", "amount", "tax", "id"], targets: ["target", "amount"], shipping: ["amount"], shippingRefund: ["amount"],
};
const BIG_FIELDS = new Set(["tipMinor", "amount", "tax", "incl", "G", "qty", "shopTotal"]);
const NUM_FIELDS = new Set(["gen", "scope", "changed"]);
const BOOL_FIELDS = new Set(["stripeRefundable", "failedLeg"]);
const ORIGINS = new Set(["live", "first_touch", "backfill", "import"]);
function shapeError(cmd: Command): string | null {
  if (typeof cmd !== "object" || cmd == null) return "the command is not an object";
  if (typeof cmd.type !== "string" || !Object.hasOwn(REQUIRED, cmd.type)) return `type ${String(cmd.type)} is not a command`;
  if (typeof cmd.key !== "string" || cmd.key === "") return "key is missing";
  if (cmd.origin != null && (typeof cmd.origin !== "string" || !ORIGINS.has(cmd.origin))) return `origin ${String(cmd.origin)} is not valid`;
  if (cmd.exchangeRate != null && typeof cmd.exchangeRate !== "string") return "exchangeRate is not a string";
  const at = (v: Record<string, unknown>, need: string[], path: string): string | null => {
    for (const k of need) if (v[k] == null) return `${path}${k} is missing`;
    for (const [k, x] of Object.entries(v)) {
      if (x == null) continue;
      const p = `${path}${k}`;
      if (BIG_FIELDS.has(k) && typeof x !== "bigint") return `${p} is not a bigint`;
      if (NUM_FIELDS.has(k) && !Number.isInteger(x)) return `${p} is not an integer`;
      if (BOOL_FIELDS.has(k) && typeof x !== "boolean") return `${p} is not a boolean`;
      if (k in ITEM) {
        const items = k === "shipping" || k === "shippingRefund" ? [x] : x;
        if (!Array.isArray(items)) return `${p} is not a list`;
        for (const [i, it] of items.entries()) {
          if (typeof it !== "object" || it == null) return `${p}[${i}] is not an object`;
          const e = at(it as Record<string, unknown>, k === "lines" && cmd.type === "place" ? [...ITEM.lines, "amount"] : ITEM[k], items === x ? `${p}[${i}].` : `${p}.`);
          if (e) return e;
        }
      }
    }
    return null;
  };
  return at(cmd as unknown as Record<string, unknown>, REQUIRED[cmd.type], "");
}

export function plan(cmd: Command, header: Header, prior: Entry[], flagsBefore: Pick<Flag, "rule" | "closed_seq">[]): Plan {
  const flags: FlagOp[] = [];
  const d0 = derive(header, prior);
  const commerce = ["edit", "refund", "exchange_approve", "return_receive"].includes(cmd?.type);
  // Shipping tax takes the order's tax column, as a line's does: tax added to the price (tax) or included in it (incl, inside amount).
  // The wrong column would break P9, so it is refused by name.
  const shippingTax = (tax = 0n, incl = 0n) => {
    if (header.taxesIncluded && tax !== 0n) refuse("shipping_incl_missing", "a tax-inclusive order's shipping tax goes in the included-tax field (shipping.incl), not shipping.tax");
    if (!header.taxesIncluded && incl !== 0n) refuse("shipping_incl_excluded", "a tax-exclusive order's shipping tax goes in shipping.tax, not the included-tax field (shipping.incl)");
    return { tax_minor: tax, included_tax_minor: incl };
  };
  let r: ReturnType<typeof compose>;
  try {
    const bad = shapeError(cmd);
    if (bad) refuse("bad_command", bad);
    const negative = negativeAt(cmd, "");
    if (negative) refuse("negative_amount", `${negative} is negative`);
    switch (cmd.type) {
      case "place": {
        const origin = cmd.origin ?? "live";
        const own: Draft[] = cmd.lines!.map((l) => ({ kind: "sale", target: "line", line_id: l.line, quantity: l.qty, amount_minor: l.amount, tax_minor: l.tax ?? 0n, included_tax_minor: l.incl ?? 0n, source_kind: "order", source_id: header.orderId, replay_key: `sale:${l.line}`, origin }));
        if (cmd.tipMinor) own.push({ kind: "sale", target: "order", amount_minor: cmd.tipMinor, source_kind: "order", source_id: header.orderId, replay_key: "sale:tip", origin });
        if (cmd.shipping != null) own.push({ kind: "sale", target: "shipping", amount_minor: cmd.shipping.amount, ...shippingTax(cmd.shipping.tax, cmd.shipping.incl), source_kind: "order", source_id: header.orderId, replay_key: "sale:shipping", origin });
        r = compose(header, prior, "placement", cmd.key, own); break;
      }
      case "pay": {
        const own: Draft[] = [{ kind: "payment", tender: cmd.tender ?? "stripe", tender_ref: cmd.ref, stripe_refundable: cmd.tender === "stripe" || cmd.tender == null ? (cmd.stripeRefundable ?? true) : null,
          amount_minor: cmd.amount, tax_minor: header.taxesIncluded ? 0n : (cmd.tax ?? 0n) + (cmd.incl ?? 0n), included_tax_minor: header.taxesIncluded ? (cmd.tax ?? 0n) + (cmd.incl ?? 0n) : 0n, tax_owner: cmd.taxOwner ?? null, tax_txn: cmd.taxOwner ? (cmd.taxOwner === "stripe_kept" ? cmd.ref : cmd.taxTxn) : null,
          source_kind: "payment_txn", source_id: cmd.txnId ?? cmd.ref, replay_key: `pay:${cmd.tender ?? "stripe"}:${cmd.ref}` }];
        if (cmd.taxOwner === "stripe_kept") own.push({ kind: "stripe_tax", tax_owner: "stripe_kept", tax_txn: cmd.ref, amount_minor: cmd.amount, tax_minor: (cmd.tax ?? 0n) + (cmd.incl ?? 0n), source_kind: "payment_txn", source_id: cmd.txnId ?? cmd.ref, replay_key: `tax:stripe_kept:${cmd.ref}:-` });
        if (header.cancelled) flags.push({ op: "open", rule: "payment_on_cancelled_order" });
        if (own[0].stripe_refundable === false) flags.push({ op: "open", rule: "non_stripe_refundable_payment" });
        r = compose(header, prior, "payment", cmd.key, own); break;
      }
      case "edit": {
        const own: Draft[] = cmd.changes!.map((c) => c.line === "shipping"
          ? { kind: "edit_change", target: "shipping", amount_minor: c.amount, ...shippingTax(c.tax, c.incl), source_kind: "edit", source_id: cmd.editId, replay_key: `edit:${cmd.editId}:shipping` }
          : { kind: "edit_change", target: "line", line_id: c.line, quantity: c.qty, amount_minor: c.amount, tax_minor: c.tax ?? 0n, included_tax_minor: c.incl ?? 0n, source_kind: "edit", source_id: cmd.editId, replay_key: `edit:${cmd.editId}:${c.line}` });
        r = compose(header, prior, "edit", cmd.key, own); break;
      }
      case "refund": case "request_refund": case "outside_refund": {
        // refund: Commerce-started (G required). request_refund: a Base request (outside, never refused, flag). outside_refund: a Stripe fact (dashboard).
        const outside = cmd.type !== "refund";
        // P5 (INV1): units a received return already credited, with that credit not yet claimed, are taken from the return first
        // (oldest return first). They get no units_refunded; the refund's cells on the line carry the return's id and claimed quantity.
        // A take is valued by its return's own credit (cumulative shares over the return's units), after the units already claimed.
        const returnBalance = (line: string, id: string | null) => {
          const entries = prior.filter((e) => e.target === "line" && e.line_id === line && e.return_id === id);
          const credits = entries.filter((e) => e.kind === "return_credit");
          if (!credits.length) return null;
          const refunds = entries.filter((e) => e.kind === "refund");
          const reservations = entries.filter((e) => RESERVATION.has(e.kind));
          const baseClaimed = -sum(refunds, (e) => e.quantity ?? 0n) + sum(reservations, (e) => e.quantity ?? 0n);
          let pendingShortfall = 0n;
          for (const scope of new Set(entries.filter((e) => e.scope_seq != null).map((e) => e.scope_seq!))) {
            if (!openReserves(prior, (e) => e.scope_seq === scope).length) continue;
            const inScope = entries.filter((e) => e.scope_seq === scope);
            const initial = sum(inScope.filter((e) => e.group_seq === scope && e.reverses_seq == null), (e) => e.kind === "refund" ? -(e.quantity ?? 0n) : e.kind === "reserve" ? (e.quantity ?? 0n) : 0n);
            const live = -sum(inScope.filter((e) => e.kind === "refund"), (e) => e.quantity ?? 0n) + sum(inScope.filter((e) => RESERVATION.has(e.kind)), (e) => e.quantity ?? 0n);
            if (initial > live) pendingShortfall += initial - live;
          }
          return { amount: -amountOf(credits), tax: -sum(credits, taxOf), units: -sum(credits, (e) => e.quantity!), gen: credits[0].return_generation,
            used: -amountOf(refunds) + amountOf(reservations), usedTax: -sum(refunds, taxOf) + sum(reservations, taxOf),
            claimed: baseClaimed + pendingShortfall };
        };
        const fromReturns = (line: string, qty: bigint) => {
          const takes: Target[] = [];
          const declared = cmd.targets?.filter((t) => t.target === "line" && t.line === line);
          const selected = new Set(declared?.length ? declared.map((t) => t.returnId ?? cmd.returnId) : [cmd.returnId]);
          let left = qty;
          for (const id of new Set(prior.filter((e) => e.kind === "return_credit" && e.line_id === line).map((e) => e.return_id))) {
            if (left === 0n) break;
            if (!selected.has(undefined) && (id == null || !selected.has(id))) continue;
            const { amount, tax, units, gen, claimed } = returnBalance(line, id)!;
            const avail = max(0n, units - claimed);
            const n = min(left, avail);
            const part = (x: bigint) => cumShare(x, claimed + n, units) - cumShare(x, claimed, units);
            if (n > 0n) {
              const credit = { amount: part(amount), tax: part(tax) };
              takes.push({ target: "line", line, amount: credit.amount, qty: n, credit, returnId: id, gen });
              left -= n;
            }
          }
          return { takes, rest: left };
        };
        const own: Draft[] = [];
        const inferred = (cmd.lines ?? []).flatMap(({ line, qty }) => {
          const { takes, rest } = fromReturns(line, qty);
          if (rest > 0n) {
            const u = unitLine(prior, line, rest);
            own.push({ kind: "units_refunded", target: "line", line_id: line, quantity: -rest, amount_minor: -u.amount, tax_minor: -u.tax, included_tax_minor: -u.incl, source_kind: "refund", source_id: cmd.refundId, replay_key: `units:${cmd.refundId}:${line}` });
            takes.push({ target: "line", line, amount: u.amount, credit: { amount: u.amount, tax: u.tax + u.incl } });
          }
          return takes;
        });
        if (cmd.shippingRefund) {
          const L = d0.lines.shipping ?? { value: 0n, valueTax: 0n, valueIncl: 0n }; const a = cmd.shippingRefund.amount;
          // Failed-leg concessions reduce shipping gross without lowering its tax. Take the share of the gross before those concessions.
          const concessions = openConcessions(prior, (c) => c.target === "shipping" && isFL(c));
          const taxableGross = L.value + sum(concessions, ([, open]) => open);
          const share = (x: bigint) => taxableGross <= 0n ? 0n : min(a, divRound(min(a, taxableGross) * x, taxableGross));
          const tax = share(L.valueTax), incl = share(L.valueIncl);
          own.push({ kind: "units_refunded", target: "shipping", amount_minor: -a, tax_minor: -tax, included_tax_minor: -incl, source_kind: "refund", source_id: cmd.refundId, replay_key: `units:${cmd.refundId}:shipping` });
          inferred.push({ target: "shipping", amount: a, credit: { amount: a, tax: tax + incl } });
        }
        const claimedInCmd = new Map<string, bigint>();
        const tg: Target[] = cmd.targets?.flatMap((t): Target[] => {
          const id = t.target === "line" ? t.returnId ?? cmd.returnId : undefined;
          const matches = inferred.filter((x) => x.target === t.target && x.line === t.line && (id != null ? x.returnId === id
            : !cmd.targets!.some((other) => other.line === x.line && other.returnId != null && other.returnId === x.returnId)));
          if (matches.length) {
            const amounts = allocate(t.amount, matches.map((x) => x.amount));
            return matches.map((x, k) => ({ ...x, amount: amounts[k], returnId: t.returnId ?? x.returnId, gen: t.gen ?? x.gen }));
          }
          const balance = id && t.line ? returnBalance(t.line, id) : null;
          if (balance) {
            const key = `${t.line}|${id}`;
            const already = claimedInCmd.get(key) ?? 0n;
            let qty = t.qty;
            if (qty == null) {
              const avail = max(0n, balance.units - balance.claimed - already);
              if (t.amount === 0n || avail === 0n) qty = 0n;
              else {
                let n = 0n;
                const base = cumShare(balance.amount, balance.claimed + already, balance.units);
                while (n < avail && cumShare(balance.amount, balance.claimed + already + n, balance.units) - base < t.amount) n++;
                qty = n;
              }
            }
            claimedInCmd.set(key, already + qty);
            return [{ ...t, qty, returnId: id, gen: t.gen ?? balance.gen,
              credit: { amount: max(0n, balance.amount - balance.used), tax: max(0n, balance.tax - balance.usedTax) } }];
          }
          return [id != null ? { ...t, returnId: id, qty: t.qty ?? 0n } : t];
        }) ?? inferred;
        if (cmd.targets) {
          const present = new Set(tg.filter((t) => t.target === "line" && t.returnId != null).map((t) => `${t.line}|${t.returnId}`));
          for (const x of inferred) {
            if (x.target === "line" && x.returnId != null && (x.qty ?? 0n) > 0n && !present.has(`${x.line}|${x.returnId}`)) {
              tg.push({ ...x, amount: 0n, credit: undefined });
              present.add(`${x.line}|${x.returnId}`);
            }
          }
        }
        if (!outside) {
          const claimedByReturn = new Map<string, { line: string; returnId: string; qty: bigint }>();
          for (const t of tg) {
            if (t.target !== "line" || t.returnId == null) continue;
            const q = t.qty ?? 0n;
            if (q <= 0n) continue;
            const key = `${t.line}|${t.returnId}`;
            const cur = claimedByReturn.get(key);
            if (cur) cur.qty += q;
            else claimedByReturn.set(key, { line: t.line!, returnId: t.returnId, qty: q });
          }
          for (const { line, returnId, qty } of claimedByReturn.values()) {
            const balance = returnBalance(line, returnId);
            const avail = balance ? max(0n, balance.units - balance.claimed) : 0n;
            if (qty > avail) refuse("P4_return_units", `line ${line} return ${returnId} claims ${qty} units, only ${avail} available`);
          }
        }
        if (cmd.targets) {
          const seenTargets = new Set<string>();
          for (const t of tg) {
            const k = `${t.target}|${t.line ?? ""}|${t.returnId ?? ""}`;
            if (seenTargets.has(k)) refuse("bad_command", `duplicate refund target ${t.target}:${t.line ?? "-"}${t.returnId ? `:r${t.returnId}` : ""}`);
            seenTargets.add(k);
          }
        }
        const legs: Leg[] = cmd.type === "request_refund" ? [{ tender: null, ref: null, amount: cmd.amount!, reserve: true }] : cmd.type === "outside_refund" ? [{ tender: "stripe", ref: cmd.ref, amount: cmd.amount! }] : cmd.legs!.map((l) => ({ ...l, reserve: l.tender === "stripe" }));
        const restFn = ({ creditAfterL, stateAfterL, groupSeq }: RestContext): Draft[] => {
          const cash = legs.reduce((s, l) => s + l.amount, 0n);
          for (const l of legs) if (l.tender === "stripe" && d0.tenders[l.ref!]?.stripeRefundable === false) refuse("not_stripe_refundable", `payment ${l.ref} was recorded under a Checkout session id`);
          const paymentSeq = new Map<string, number>();
          for (const e of prior) if (e.kind === "payment" && e.tender_ref && !paymentSeq.has(e.tender_ref)) paymentSeq.set(e.tender_ref, e.seq);
          const byPayment = legs.map((leg, index) => ({ ...leg, ref: leg.ref ?? "-", index })).sort((a, b) => {
            const seq = (paymentSeq.get(a.ref) ?? 0) - (paymentSeq.get(b.ref) ?? 0);
            return seq || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0);
          });
          const targetCash = min(cash, sum(tg, (t) => t.amount));
          const gross = allocate(targetCash, tg.map((t) => t.amount));
          const keyOf = (t: Target) => (t.target === "shipping" ? "shipping" : t.line!);
          const roomTax = new Map<string, bigint>();
          for (const t of tg) { const L = d0.lines[keyOf(t)]; if (!roomTax.has(keyOf(t))) roomTax.set(keyOf(t), L ? max(0n, L.collectedTax + L.collectedIncl - L.outTax - L.outIncl) : 0n); }
          const takeRoom = (t: Target, wanted: bigint) => {
            const room = roomTax.get(keyOf(t))!;
            const tax = min(wanted, room);
            roomTax.set(keyOf(t), room - tax);
            return tax;
          };
          const selectedGross = sum(tg, (t) => t.credit?.amount ?? 0n);
          const selectedPayout = sum(gross.filter((_, k) => tg[k].credit != null), (x) => x);
          const known = tg.map((t, k) => t.credit ? takeRoom(t, min(gross[k], selectedPayout >= selectedGross ? t.credit.tax
            : taxShare(t.credit.tax, gross[k], t.credit.amount))) : 0n);
          const estimated = tg.map((t, k) => {
            if (t.credit) return 0n;
            const L = d0.lines[keyOf(t)];
            const held = L ? L.collected - L.out : 0n;
            return takeRoom(t, min(gross[k], taxShare(roomTax.get(keyOf(t))!, gross[k], held)));
          });
          // Selected credits carry their own tax. Only the remaining payout uses the order's remaining credit rate.
          const creditCash = min(cash, creditAfterL);
          const knownCash = min(creditCash, min(selectedGross, selectedPayout));
          const availableTax = max(0n, stateAfterL.taxOnCredit);
          const knownTax = min(min(availableTax, knownCash), sum(known, (x) => x));
          const T = min(creditCash, creditCash === creditAfterL ? availableTax
            : knownTax + taxShare(availableTax - knownTax, creditCash - knownCash, creditAfterL - knownCash));
          const lineIds = (cmd.lines ?? []).map((l) => l.line).concat(cmd.targets?.filter((t) => t.target === "line").map((t) => t.line as string) ?? []);
          if (cmd.shippingRefund || tg.some((t) => t.target === "shipping")) lineIds.push("shipping");
          const selected = new Map<string, { gross: bigint; tax: bigint }>();
          tg.forEach((t, k) => {
            if (!t.credit) return;
            const totals = selected.get(keyOf(t)) ?? { gross: 0n, tax: 0n };
            totals.gross += gross[k]; totals.tax += known[k];
            selected.set(keyOf(t), totals);
          });
          const taxes = planner.legTaxes(d0, byPayment, T, lineIds, selected, !outside, creditCash > targetCash).map((tax, i) => min(tax, byPayment[i].amount));
          const fittedTax = sum(taxes, (x) => x);
          const ownTax = min(fittedTax, sum(known, (x) => x));
          const estimatedTax = min(fittedTax - ownTax, sum(estimated, (x) => x));
          const orderCash = cash - targetCash;
          const orderTax = min(fittedTax - ownTax - estimatedTax, orderCash);
          const beyond = tg.map((t, k) => takeRoom(t, gross[k] - known[k] - estimated[k]));
          const extra = allocate(min(fittedTax - ownTax - estimatedTax - orderTax, sum(beyond, (x) => x)), beyond);
          const estimatedParts = allocate(estimatedTax, estimated);
          const targetTaxes = [...allocate(ownTax, known).map((tax, k) => tax + estimatedParts[k] + extra[k]), orderTax];
          const matrix = refundCells(byPayment, taxes, [...gross, orderCash], targetTaxes, tg.map(keyOf), d0);
          // Assign claimed return units to settled legs first so a failing reserved leg cannot drop a partially paid unit claim;
          // within the chosen leg group, partition in payment order (leg-order invariant).
          const cellQty: (bigint | null)[][] = legs.map(() => tg.map(() => null));
          if (legs.length > 0) {
            tg.forEach((t, k) => {
              if (t.target !== "line" || t.returnId == null) return;
              const q = t.qty ?? 0n;
              const settledOnTarget = byPayment.filter((leg) => !leg.reserve && matrix[leg.index].gross[k] > 0n);
              const settled = settledOnTarget.length ? settledOnTarget : byPayment.filter((leg) => !leg.reserve);
              const holders = settled.length ? settled : byPayment;
              const weights = holders.map((leg) => matrix[leg.index].gross[k]);
              const qParts = sum(weights, (w) => w) > 0n ? allocate(q, weights) : holders.map((_, idx) => (idx === 0 ? q : 0n));
              byPayment.forEach((leg) => { cellQty[leg.index][k] = 0n; });
              holders.forEach((leg, idx) => { cellQty[leg.index][k] = qParts[idx]; });
            });
          }
          const out: Draft[] = [];
          legs.forEach((leg, i) => {
            const { gross: parts, tax: y } = matrix[i];
            const cells = tg.map((t, k) => ({ target: t.target, line_id: t.line ?? null, amount: parts[k], tax: y[k], qty: cellQty[i][k], returnId: t.returnId ?? null, gen: t.gen ?? cmd.gen ?? 0 }))
              .filter((c) => c.amount > 0n || (c.qty != null && c.qty > 0n));
            if (parts[tg.length] > 0n || !cells.length) cells.push({ target: "order", line_id: null, amount: parts[tg.length], tax: y[tg.length], qty: null, returnId: cmd.returnId ?? null, gen: cmd.gen ?? 0 });
            const incl = header.taxesIncluded;
            cells.forEach((c) => {
              const common = { target: c.target, line_id: c.line_id, tender: leg.tender, tender_ref: leg.ref, tax_minor: incl ? 0n : c.tax, included_tax_minor: incl ? c.tax : 0n,
                scope_seq: groupSeq, source_kind: cmd.type === "request_refund" ? "gov_request" : "refund", source_id: cmd.refundId ?? cmd.requestId, request_id: cmd.requestId ?? null, return_id: c.returnId ?? null, return_generation: c.returnId ? c.gen : null };
              const r = c.returnId ? `:r${c.returnId}` : "";
              if (leg.reserve) out.push({ ...common, kind: "reserve", quantity: c.qty, amount_minor: c.amount, replay_key: `res:${cmd.type === "request_refund" ? "gov_request" : "refund"}:${cmd.refundId ?? cmd.requestId}:g${cmd.gen ?? 0}:${leg.ref ?? "-"}:${c.line_id ?? c.target}${r}` });
              else out.push({ ...common, kind: "refund", quantity: c.qty == null ? null : -c.qty, amount_minor: -c.amount, tax_minor: -common.tax_minor, included_tax_minor: -common.included_tax_minor, destination: "same_tender", replay_key: `refund:${cmd.refundId}:${c.target}:${c.line_id ?? "-"}:${leg.ref}${r}` });
            });
          });
          if (!legs.length) {
            for (const t of tg) {
              if (t.target !== "line" || t.returnId == null || (t.qty ?? 0n) <= 0n) continue;
              out.push({ target: "line", line_id: t.line ?? null, kind: "refund", quantity: -t.qty!, amount_minor: 0n, tax_minor: 0n, included_tax_minor: 0n,
                tender: "manual", tender_ref: null, destination: "same_tender", scope_seq: groupSeq,
                source_kind: cmd.type === "request_refund" ? "gov_request" : "refund", source_id: cmd.refundId ?? cmd.requestId, request_id: cmd.requestId ?? null,
                return_id: t.returnId, return_generation: t.gen ?? cmd.gen ?? 0, replay_key: `refund:${cmd.refundId}:line:${t.line}:-:r${t.returnId}` });
            }
          }
          if (cmd.type === "outside_refund") out.push(...keptLowering(header, prior, out.filter((e) => e.kind === "refund"), cmd.refundId));
          return out;
        };
        const kind = cmd.type === "outside_refund" ? "outside_refund" : "refund_plan";
        r = compose(header, prior, kind, cmd.key, own, { restFn, commerce: !outside, G: cmd.G, reason: cmd.type === "request_refund" ? "base_request" : outside ? "outside_refund" : "goodwill", scope: prior.length + 1 });
        if (outside && r.issued > 0n) flags.push({ op: "open", rule: "outside_refund_beyond_credit" });
        break;
      }
      case "book_refund": {
        // A Stripe refund succeeded for a reserved leg: unreserve the leg, refund cells copied from the reserve (split by allocate), any excess is outside.
        const res = openReserves(prior, (x) => x.scope_seq === cmd.scope && (x.tender_ref === cmd.ref || x.tender_ref == null));
        if (!res.length) refuse("no_reservation", `scope ${cmd.scope}`);
        const reservedAmt = amountOf(res);
        const booked = cmd.amount ?? reservedAmt;
        const within = min(booked, reservedAmt);
        const parts = allocate(within, res.map((x) => x.amount_minor));
        const own: Draft[] = res.map((x) => reverseOf(x));
        const cells: Draft[] = res.map((x, i): Draft => {
          const taxPart = x.amount_minor === 0n ? 0n : divRound((x.tax_minor + x.included_tax_minor) * parts[i], x.amount_minor);
          return { ...BLANK, ...pick(x), kind: "refund", quantity: x.quantity == null ? null : -x.quantity, tender: "stripe", tender_ref: cmd.ref, amount_minor: -parts[i], tax_minor: header.taxesIncluded ? 0n : -taxPart, included_tax_minor: header.taxesIncluded ? -taxPart : 0n,
            destination: "same_tender", base_request_id: x.request_id ? x.request_id : null, source_kind: "refund", source_id: cmd.refundId, replay_key: `refund:${cmd.refundId}:${x.target}:${x.line_id ?? "-"}:${cmd.ref}${x.return_id ? `:r${x.return_id}` : ""}` };
        }).filter((c) => c.amount_minor !== 0n || (c.quantity != null && c.quantity !== 0n));
        // Restore any return-unit claims in this scope that were released on an earlier failing sibling leg (including zero-cash return lines).
        const seenScopeReturns = new Set<string>();
        for (const planned of prior) {
          if (planned.group_seq !== cmd.scope || planned.target !== "line" || planned.return_id == null || planned.reverses_seq != null) continue;
          const k = `${planned.line_id}|${planned.return_id}`;
          if (seenScopeReturns.has(k)) continue;
          seenScopeReturns.add(k);
          const match = (e: Draft) => e.scope_seq === cmd.scope && e.target === "line" && e.line_id === planned.line_id && e.return_id === planned.return_id;
          const initial = sum(prior.filter((e) => e.group_seq === cmd.scope && e.reverses_seq == null && match(e)),
            (e) => e.kind === "refund" ? -(e.quantity ?? 0n) : e.kind === "reserve" ? (e.quantity ?? 0n) : 0n);
          const after = [...prior, ...own, ...cells].filter(match);
          const liveAfter = -sum(after.filter((e) => e.kind === "refund"), (e) => e.quantity ?? 0n)
            + sum(after.filter((e) => RESERVATION.has(e.kind!)), (e) => e.quantity ?? 0n);
          const missing = max(0n, initial - liveAfter);
          if (missing <= 0n) continue;
          const existing = cells.find((c) => c.target === "line" && c.line_id === planned.line_id && c.return_id === planned.return_id);
          if (existing) existing.quantity = (existing.quantity ?? 0n) - missing;
          else cells.push({
            ...BLANK, target: "line", line_id: planned.line_id, return_id: planned.return_id, return_generation: planned.return_generation,
            scope_seq: cmd.scope, request_id: planned.request_id, base_request_id: planned.request_id ?? null,
            kind: "refund", tender: "stripe", tender_ref: cmd.ref,
            amount_minor: 0n, tax_minor: 0n, included_tax_minor: 0n, quantity: -missing,
            destination: "same_tender", source_kind: "refund", source_id: cmd.refundId,
            replay_key: `refund:${cmd.refundId}:line:${planned.line_id}:${cmd.ref}:r${planned.return_id}:keep${cmd.scope}`,
          });
        }
        if (booked > reservedAmt) cells.push({ ...BLANK, kind: "refund", target: "order", tender: "stripe", tender_ref: cmd.ref, amount_minor: -(booked - reservedAmt), scope_seq: cmd.scope, destination: "same_tender", source_kind: "refund", source_id: cmd.refundId, replay_key: `refund:${cmd.refundId}:order:-:${cmd.ref}:beyond` });
        own.push(...cells, ...keptLowering(header, prior, cells, cmd.refundId));
        r = compose(header, prior, "refund_booking", cmd.key, own, { reason: "outside_refund", scope: cmd.scope });
        if (r.issued > 0n) flags.push({ op: "open", rule: "outside_refund_beyond_credit" });
        break;
      }
      case "release": {
        // A Stripe leg failed or a request ended: unreserve, reverse the command's units_refunded when its Stripe leg failed (default 4), R, failed_leg C.
        const res = openReserves(prior, (x) => x.scope_seq === cmd.scope && (cmd.ref == null || x.tender_ref === cmd.ref));
        const own: Draft[] = res.map((x) => reverseOf(x));
        // If a failing leg carried return-unit claims while another leg of the same refund already succeeded, retain those unit claims on the surviving refund.
        const liveScopeRefunds = prior.filter((c) => c.kind === "refund" && c.scope_seq === cmd.scope && c.reverses_seq == null
          && !prior.some((y) => y.reverses_seq === c.seq));
        for (const x of res) {
          if (x.target !== "line" || x.return_id == null || (x.quantity ?? 0n) <= 0n) continue;
          const survivor = liveScopeRefunds.find((c) => c.target === "line" && c.line_id === x.line_id && c.return_id === x.return_id) ?? liveScopeRefunds[0];
          if (survivor) {
            own.push({
              ...BLANK, target: "line", line_id: x.line_id, return_id: x.return_id, return_generation: x.return_generation,
              scope_seq: x.scope_seq, request_id: x.request_id, base_request_id: x.request_id ?? survivor.base_request_id ?? null,
              kind: "refund", tender: survivor.tender, tender_ref: survivor.tender_ref,
              destination: survivor.destination ?? "same_tender", destination_ref: survivor.destination_ref,
              source_kind: "refund", source_id: survivor.source_id,
              amount_minor: 0n, tax_minor: 0n, included_tax_minor: 0n,
              quantity: -x.quantity!,
              replay_key: `refund:${survivor.source_id}:line:${x.line_id}:${survivor.tender_ref ?? "-"}:r${x.return_id}:keep${x.seq}`,
            });
          }
        }
        let failedLines: NonNullable<ComposeOpt["failedLines"]> = [];
        if (cmd.failedLeg) {
          const units = prior.filter((u) => u.kind === "units_refunded" && u.group_seq === cmd.scope && u.reverses_seq == null && !prior.some((x) => x.reverses_seq === u.seq));
          own.push(...units.map((u) => reverseOf(u)));
          failedLines = units.map((u) => ({ line: u.line_id, target: u.target, weight: -u.amount_minor }));
          flags.push({ op: "open", rule: "failed_refund_leg" });
        }
        r = compose(header, prior, "release", cmd.key, own, { reason: failedLines.length ? "failed_leg" : "goodwill", failedLines, scope: cmd.scope }); break;
      }
      case "refund_failed": {
        // A booked refund failed later (bank return): reverse its cells and its units_refunded, never return_credit (change 15); R on the scope.
        const cells = prior.filter((c) => c.kind === "refund" && c.source_id === cmd.refundId && c.reverses_seq == null && !prior.some((x) => x.reverses_seq === c.seq));
        const units = prior.filter((u) => u.kind === "units_refunded" && u.source_id === cmd.refundId && u.reverses_seq == null && !prior.some((x) => x.reverses_seq === u.seq));
        const own: Draft[] = [...cells, ...units].map((x) => reverseOf(x));
        // If a failed booked leg carried return-unit claims while a sibling leg in the same scope remains booked, retain those claims on the surviving refund.
        for (const x of cells) {
          if (x.target !== "line" || x.return_id == null || (x.quantity ?? 0n) >= 0n) continue;
          const liveScopeRefunds = prior.filter((c) => c.kind === "refund" && c.scope_seq === x.scope_seq && c.reverses_seq == null
            && !cells.includes(c) && !prior.some((y) => y.reverses_seq === c.seq));
          const survivor = liveScopeRefunds.find((c) => c.target === "line" && c.line_id === x.line_id && c.return_id === x.return_id) ?? liveScopeRefunds[0];
          if (survivor) {
            own.push({
              ...BLANK, target: "line", line_id: x.line_id, return_id: x.return_id, return_generation: x.return_generation,
              scope_seq: x.scope_seq, request_id: x.request_id, base_request_id: x.base_request_id ?? x.request_id ?? survivor.base_request_id ?? null,
              kind: "refund", tender: survivor.tender, tender_ref: survivor.tender_ref,
              destination: survivor.destination ?? "same_tender", destination_ref: survivor.destination_ref,
              source_kind: "refund", source_id: survivor.source_id,
              amount_minor: 0n, tax_minor: 0n, included_tax_minor: 0n,
              quantity: x.quantity!,
              replay_key: `refund:${survivor.source_id}:line:${x.line_id}:${survivor.tender_ref ?? "-"}:r${x.return_id}:keep${x.seq}`,
            });
          }
        }
        r = compose(header, prior, "release", cmd.key, own, { scope: cells[0]?.scope_seq, reason: units.length ? "failed_leg" : "goodwill", failedLines: units.map((u) => ({ line: u.line_id, target: u.target, weight: -u.amount_minor })) });
        flags.push({ op: "open", rule: "failed_refund_leg" }); break;
      }
      case "exchange_approve": {
        const own: Draft[] = [];
        for (const b of cmd.back!) { const u = unitLine([...prior, ...own], b.line, b.qty); own.push({ kind: "expected_return_credit", target: "line", line_id: b.line, quantity: -b.qty, amount_minor: -u.amount, tax_minor: -u.tax, included_tax_minor: -u.incl, return_id: cmd.returnId, return_generation: cmd.gen, source_kind: "return", source_id: cmd.returnId, replay_key: `xret:${cmd.returnId}:g${cmd.gen}:${b.line}` }); }
        for (const a of cmd.add!) own.push({ kind: "exchange_line", target: "line", line_id: a.line, quantity: a.qty, amount_minor: a.amount, tax_minor: a.tax ?? 0n, return_id: cmd.returnId, return_generation: cmd.gen, source_kind: "return", source_id: cmd.returnId, replay_key: `xline:${cmd.returnId}:g${cmd.gen}:${a.line}` });
        for (const f of cmd.fees ?? []) own.push({ kind: "fee", target: f.line === "shipping" ? "shipping" : "line", line_id: f.line === "shipping" ? null : f.line, amount_minor: f.amount, return_id: cmd.returnId, return_generation: cmd.gen, source_kind: "return", source_id: cmd.returnId, replay_key: `fee:${cmd.returnId}:g${cmd.gen}:${f.line}` });
        r = compose(header, prior, "exchange", cmd.key, own); break;
      }
      case "return_receive": {
        const own: Draft[] = [];
        for (const l of cmd.lines!) {
          const xs = prior.filter((x) => x.kind === "expected_return_credit" && x.return_id === cmd.returnId && x.line_id === l.line && x.reverses_seq == null && !prior.some((y) => y.reverses_seq === x.seq));
          const expectedQty = -(xs.reduce((s, x) => s + x.quantity!, 0n));
          own.push(...xs.map((x) => reverseOf(x)));
          // The expected credit is given back first, so the received units are valued where it stood, and what stays expected after them.
          const u = unitLine([...prior, ...own], l.line, l.qty);
          own.push({ kind: "return_credit", target: "line", line_id: l.line, quantity: -l.qty, amount_minor: -u.amount, tax_minor: -u.tax, included_tax_minor: -u.incl, return_id: cmd.returnId, return_generation: cmd.gen, source_kind: "return", source_id: cmd.returnId, replay_key: `return:${cmd.returnId}:g${cmd.gen}:${l.line}:${cmd.key}` });
          if (expectedQty > l.qty) { const v = unitLine([...prior, ...own], l.line, expectedQty - l.qty); own.push({ kind: "expected_return_credit", target: "line", line_id: l.line, quantity: -(expectedQty - l.qty), amount_minor: -v.amount, tax_minor: -v.tax, included_tax_minor: -v.incl, return_id: cmd.returnId, return_generation: cmd.gen, source_kind: "return", source_id: cmd.returnId, replay_key: `xret:${cmd.returnId}:g${cmd.gen}:${l.line}:${cmd.key}` }); }
        }
        r = compose(header, prior, "return", cmd.key, own); break;
      }
      case "return_close": {
        const xs = prior.filter((x) => x.kind === "expected_return_credit" && x.return_id === cmd.returnId && x.reverses_seq == null && !prior.some((y) => y.reverses_seq === x.seq));
        if (!xs.length) return { entries: [], flags: [] };
        r = compose(header, prior, "write_off", cmd.key, xs.map((x) => reverseOf(x)), { reason: "exchange_unreturned" });
        flags.push({ op: "open", rule: "exchange_unreturned" }); break;
      }
      case "dispute_open": {
        const restFn = ({ groupSeq }: RestContext): Draft[] => [{ kind: "reserve", tender: "stripe", tender_ref: cmd.ref, amount_minor: cmd.amount, scope_seq: groupSeq, source_kind: "dispute", source_id: cmd.disputeId, replay_key: `res:dispute:${cmd.disputeId}:g0:${cmd.ref}:-` }];
        r = compose(header, prior, "dispute", cmd.key, [], { restFn, reason: "dispute", scope: prior.length + 1 });
        if (r.issued > 0n) flags.push({ op: "open", rule: "dispute_written_off" }); break;
      }
      case "dispute_close": {
        // Stripe closes a dispute won, lost or closed (src/checkout/disputes.ts); any other outcome would release the reserve unpaid.
        if (!["won", "lost", "closed"].includes(cmd.outcome!)) refuse("bad_command", `outcome ${cmd.outcome} is not won, lost or closed`);
        const res = openReserves(prior, (x) => x.source_kind === "dispute" && x.source_id === cmd.disputeId);
        const own: Draft[] = res.map((x) => reverseOf(x));
        if (cmd.outcome === "lost") own.push(...res.map((x) => ({ ...BLANK, ...pick(x), kind: "dispute_loss", amount_minor: -x.amount_minor, replay_key: `dispute:${cmd.disputeId}:loss` })));
        r = compose(header, prior, "dispute", cmd.key, own, { reason: "dispute", scope: res[0]?.scope_seq });
        if (cmd.outcome === "won") flags.push({ op: "close", rule: "dispute_written_off", resolution: "corrected" }); break;
      }
      case "tax": {
        const own: Draft[] = cmd.facts!.map((f) => ({ kind: "stripe_tax", tax_owner: f.owner, tax_txn: f.txn, tax_ref: f.ref ?? null, amount_minor: f.amount, tax_minor: f.tax, source_kind: f.amount >= 0n ? "tax_txn" : "tax_reversal", source_id: f.id, replay_key: `tax:${f.owner}:${f.id}:${f.ref ?? "-"}` }));
        r = compose(header, prior, "tax", cmd.key, own); break;
      }
      case "tax_refused": {
        if (header.total === undefined && !prior.some((e) => e.kind === "sale")) refuse("placement_required", "tax_refused requires a prior placement so P1a_order_total has the order's sale entries");
        return { entries: [], flags: [{ op: "open", rule: "stripe_tax_refused" }] };
      }
      case "cancel": {
        if (header.total === undefined && !prior.some((e) => e.kind === "sale")) refuse("placement_required", "cancel requires a prior placement so P1a_order_total has the order's sale entries");
        return { entries: [], flags: [], header: { cancelled: true } };
      }
      case "debt": r = compose(header, prior, "debt", cmd.key, [{ kind: "debt", amount_minor: cmd.amount, request_id: cmd.requestId, source_kind: "gov_request", source_id: cmd.requestId, replay_key: `debt:${cmd.requestId}` }]); break;
      default: throw new Error(`unknown command ${cmd.type}`);
    }
    let headerPatch: Partial<Header> | undefined;
    if (header.shopCurrency != null) {
      const salesTotal = cmd.type === "place" ? amountOf(r.entries.filter((e) => e.kind === "sale")) : (header.total ?? amountOf(prior.filter((e) => e.kind === "sale")));
      const hasConverted = prior.some((e) => e.amount_minor !== 0n || taxOf(e) !== 0n);
      if (cmd.exchangeRate != null && cmd.shopTotal != null) {
        refuse("shop_rate_required", "cannot specify both exchangeRate and shopTotal on the same command");
      }
      if (cmd.exchangeRate != null) {
        let parsed = 0n;
        try { parsed = parseRate(cmd.exchangeRate); } catch { refuse("shop_rate_required", `invalid exchange rate ${cmd.exchangeRate}`); }
        if (salesTotal !== 0n) refuse("shop_rate_required", "cannot override exchangeRate on an order with a non-zero placed total");
        if (header.shopAnchor) refuse("shop_rate_required", "cannot override exchangeRate after a shopTotal anchor has been set");
        const sameAsHeader = header.exchangeRate != null && (() => { try { return parseRate(header.exchangeRate) === parsed; } catch { return false; } })();
        if ((hasConverted || header.shopRateFromCommand) && !sameAsHeader) {
          refuse("shop_rate_required", "cannot change exchangeRate after shop conversion has been locked");
        }
        if (!header.shopRateFromCommand) headerPatch = { ...headerPatch, exchangeRate: cmd.exchangeRate, shopRateFromCommand: true };
      }
      if (cmd.shopTotal != null) {
        if (salesTotal !== 0n) refuse("shop_rate_required", "cannot specify shopTotal anchor on an order with a non-zero placed total");
        if (header.shopAnchor || header.shopRateFromCommand || hasConverted) {
          refuse("shop_rate_required", "cannot set shopTotal anchor after shop conversion has been locked");
        }
        const anchorAmt = amountOf(r.entries.filter((e) => e.kind === "edit_change"));
        if (anchorAmt === 0n || cmd.shopTotal === 0n || (cmd.shopTotal < 0n) !== (anchorAmt < 0n)) {
          refuse("shop_rate_required", `shopTotal ${cmd.shopTotal} cannot anchor edit amount ${anchorAmt}`);
        }
        headerPatch = { ...headerPatch, shopAnchor: { total: anchorAmt, shopTotal: cmd.shopTotal } };
      }
      const eff: Header = { ...header, ...headerPatch, total: salesTotal };
      const needsConversion = r.entries.some((e) => e.reverses_seq == null && (e.amount_minor !== 0n || taxOf(e) !== 0n));
      if (needsConversion && salesTotal === 0n && !eff.shopAnchor?.total) {
        if (eff.exchangeRate != null) {
          try { parseRate(eff.exchangeRate); } catch { refuse("shop_rate_required", `invalid exchange rate ${eff.exchangeRate}`); }
        } else {
          refuse("shop_rate_required", `zero-total market order ${header.orderId} (${header.currency}/${header.shopCurrency}) needs an exchangeRate or shopTotal to book non-zero entries`);
        }
      }
    }
    const all = [...prior, ...r.entries];
    const d = guard(header, all, commerce, flags);
    // P7 flag form (change 7): a group that leaves Stripe tax unequal to cash tax opens stripe_tax_due; a group that restores equality closes it.
    const open = (rule: string) => flagsBefore.some((f) => f.rule === rule && f.closed_seq == null);
    if (d.stripeTax !== d.cashTax && !open("stripe_tax_due") && !open("stripe_tax_refused")) flags.push({ op: "open", rule: "stripe_tax_due" });
    if (d.stripeTax === d.cashTax) for (const rule of ["stripe_tax_due", "stripe_tax_refused"]) if (open(rule)) flags.push({ op: "close", rule, resolution: "corrected" });
    for (const f of flagsBefore.filter((x) => x.rule === "failed_refund_leg" && x.closed_seq == null))
      if (!openConcessions(all, (c) => c.concession_reason === "failed_leg").length && cmd.type === "refund") flags.push({ op: "close", rule: "failed_refund_leg", resolution: "refunded" });
    return { entries: r.entries, flags, issued: r.issued, cap: r.cap, ...(headerPatch ? { header: headerPatch } : {}) };
  } catch (err) {
    if (err instanceof Refusal) return { refused: { code: err.code, message: err.message } };
    throw err;
  }
}

// stripe_kept lowering booked with a refund of a kept charge (3.6), by the assumption function. Never a reason to refuse (change 11).
function keptLowering(header: Header, prior: Entry[], cells: Draft[], refundId: string | undefined): Draft[] {
  const d = derive(header, prior);
  const out: Draft[] = [];
  for (const ref of [...new Set(cells.map((c) => c.tender_ref))]) {
    const b = Object.values(d.buckets).find((x) => x.owner === "stripe_kept" && x.txn === ref);
    if (!b) continue;
    const gross = -amountOf(cells.filter((c) => c.tender_ref === ref));
    if (gross === 0n) continue;
    const refunded = b.recNet + b.recTax - (b.net + b.tax);
    const tax = keptTaxLowering(refunded + gross, b) - keptTaxLowering(refunded, b);
    out.push({ kind: "stripe_tax", tax_owner: "stripe_kept", tax_txn: ref, amount_minor: -gross, tax_minor: -tax, source_kind: "refund", source_id: refundId, replay_key: `tax:stripe_kept:${refundId}:-:${ref}` });
  }
  return out;
}

// ---------- shop money (2.5, change 8): share(net run sum after) - stored run shop sum before; reversals copy the negated shop amounts ----------
// A zero-total market order has no placed ratio (total === 0): zero amounts stay 0, and non-zero amounts use the anchored ratio
// (shopAnchor from the first non-zero edit) or the frozen exchange rate (matching src/markets/convert.ts:shopShare); missing rate refuses.
export function shopShare(x: bigint, header: Header): bigint {
  if (x === 0n) return 0n;
  if (header.total != null && header.total !== 0n) return divRound(x * header.shopTotal!, header.total);
  if (header.shopAnchor && header.shopAnchor.total !== 0n) return divRound(x * header.shopAnchor.shopTotal, header.shopAnchor.total);
  if (header.exchangeRate != null) return toShopMinor(x, parseRate(header.exchangeRate), exponentsOf(header.currency, header.shopCurrency!));
  return refuse("shop_rate_required", `zero-total market order ${header.orderId} (${header.currency}/${header.shopCurrency}) has no exchange rate or shop anchor for amount ${x}`);
}
// shop_run is stored (1.1): a reversal takes the run of the entry it reverses; otherwise book and sign, and concession_return joins value_minus.
const runOf = (e: Entry, bySeq: Map<number, Entry>): string | null => (e.reverses_seq != null ? bySeq.get(e.reverses_seq)!.shop_run : e.kind === "concession_return" ? "value_minus" : `${bookOf(e.kind)}_${e.amount_minor < 0n ? "minus" : "plus"}`);
export function shopAmounts(header: Header, prior: Entry[], fresh: Entry[]): Entry[] {
  const all = [...prior];
  const bySeq = new Map(prior.map((e): [number, Entry] => [e.seq, e]));
  for (const e0 of fresh) {
    const shop_run = runOf(e0, bySeq);
    let e: Entry;
    if (!header.shopCurrency) e = { ...e0, shop_run, shop_amount_minor: null, shop_tax_minor: null };
    else if (e0.reverses_seq != null) { const x = bySeq.get(e0.reverses_seq)!; e = { ...e0, shop_run, shop_amount_minor: -x.shop_amount_minor!, shop_tax_minor: -x.shop_tax_minor! }; }
    else {
      const run = all.filter((y) => y.shop_run === shop_run);
      const net = amountOf(run) + e0.amount_minor, netTax = sum(run, taxOf) + taxOf(e0);
      e = { ...e0, shop_run, shop_amount_minor: shopShare(net, header) - sum(run, (y) => y.shop_amount_minor!), shop_tax_minor: shopShare(netTax, header) - sum(run, (y) => y.shop_tax_minor!) };
    }
    all.push(e); bySeq.set(e.seq, e);
  }
  return all.slice(prior.length);
}

// ---------- append (3.2): replay decided before planning, then plan, shop amounts, insert, flags, status ----------
// The command hash (3.2) reads what a command says: object members in sorted order, a null member the same as an omitted one, arrays in
// their order, bigints marked so 5n and 5 differ.
const canonical = (v: unknown): unknown => (typeof v === "bigint" ? `${v}n` : Array.isArray(v) ? v.map(canonical)
  : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().flatMap((k) => { const x = (v as Record<string, unknown>)[k]; return x == null ? [] : [[k, canonical(x)]]; }))
  : v);
const canon = (v: unknown) => JSON.stringify(canonical(v));
export const commandHash = (cmd: unknown): string => createHash("sha256").update(canon(cmd)).digest("hex");
export function newOrder(id: string, header?: Partial<Header>): Order { return { id, header: { orderId: id, currency: "EUR", taxesIncluded: false, shopCurrency: null, ...header }, entries: [], flags: [], commands: new Map(), clock: 0, financial_status: null }; }
export function append(o: Order, cmd: Command): AppendResult {
  const hash = commandHash(cmd);
  // Replay is decided on the command record before anything is planned (3.2; base.cm__money_commands holds every accepted command, with or without entries).
  if (o.commands.has(cmd.key)) {
    if (o.commands.get(cmd.key)!.command_hash !== hash) throw new Error(`replay_conflict: key ${cmd.key}`);
    return { replayed: true, entries: o.entries.filter((e) => e.group_key === cmd.key) };
  }
  const p = plan(cmd, o.header, o.entries, o.flags);
  if (p.refused) return p;
  if (p.header) Object.assign(o.header, p.header);
  if (cmd.type === "place") o.header.total = amountOf(p.entries.filter((e) => e.kind === "sale"));
  const fresh = shopAmounts(o.header, o.entries, p.entries.map((e) => ({ ...e, command_hash: hash })));
  o.entries.push(...fresh);
  if (o.commands.has(cmd.key)) throw new Error(`cm_mc_pkey: a second command row for ${cmd.key} (primary key on group_key, 1.4)`);
  o.commands.set(cmd.key, { group_key: cmd.key, command_hash: hash, command: cmd.type, first_seq: fresh.length ? fresh[0].group_seq : null });
  const lastSeq = o.entries.length;
  for (const f of p.flags) {
    const open = o.flags.find((x) => x.rule === f.rule && x.closed_seq == null);
    if (f.op === "open" && !open) o.flags.push({ rule: f.rule, opened_seq: lastSeq, opened_at: o.clock, opened_key: cmd.key, closed_seq: null, resolution: null });
    if (f.op === "close" && open) Object.assign(open, { closed_seq: lastSeq, closed_at: o.clock, resolution: f.resolution, closed_by_kind: "entry" });
  }
  o.financial_status = derive(o.header, o.entries).status;
  return { entries: fresh, issued: p.issued, cap: p.cap };
}
export { BLANK };
