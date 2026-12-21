// What a redaction leaves of an order's cm__orders.shopify_history and attributes: the facts its money is read from, and nothing else.
// An allow-list. A key that is not named here is removed, so a key the importer starts to write is removed until someone decides it here.
// The shapes are what src/importer/writes.ts importOrder writes. The readers are src/orders (imported-refunds.ts, refund.ts, edit.ts),
// src/reports/reports.ts and src/importer/export-orders.ts.
import { ORDER_FINANCIAL } from "../importer/input.ts";
import {
  CURRENT_TOTAL_DELTA, OWN_LINE_DISCOUNTS, REFUND_EXCESS, RETAINED_RETURN_FEES, SHIPPING_DISCOUNT, STATED_REFUNDS, STATED_SUBTOTAL,
} from "../orders/imported-refunds.ts";

/** What is kept of a value, or undefined to remove it. */
type Keep = (value: unknown) => unknown;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
/** An amount or a count as the importer accepts one: a whole number, not negative. */
const whole: Keep = (v) => (Number.isSafeInteger(v) && (v as number) >= 0 ? v : undefined);
const signedWhole: Keep = (v) => (Number.isSafeInteger(v) ? v : undefined);
const rate: Keep = (v) => (v === null || Number.isFinite(v) ? v : undefined);
const oneOf = (...allowed: unknown[]): Keep => (v) => (allowed.includes(v) ? v : undefined);
const currency = oneOf(...Intl.supportedValuesOf("currency"));
const instant: Keep = (v) => (typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?(Z|[+-]\d\d:?\d\d)$/.test(v) ? v : undefined);
/** A title typed by hand, replaced by a fixed word: the export's history is imported again, and the importer needs a title. */
const titled = (word: string): Keep => () => word;

/** An object's named fields, each in its own shape. Without one of `needed`, which its readers cannot do without, the whole object goes. */
const fields = (shape: Record<string, Keep>, ...needed: string[]): Keep => (v) => {
  if (!isObject(v)) return undefined;
  const kept = Object.fromEntries(Object.entries(shape).flatMap(([key, keep]) => { const x = keep(v[key]); return x === undefined ? [] : [[key, x]]; }));
  return needed.every((key) => key in kept) ? kept : undefined;
};
/** The entries that are kept, with no empty place for a removed one. A list with none left goes, as if the order had none (the export then reads its rows). */
const listOf = (item: Keep): Keep => (v) => {
  if (!Array.isArray(v)) return undefined;
  const kept = v.flatMap((x) => { const one = item(x); return one === undefined ? [] : [one]; });
  return kept.length || !v.length ? kept : undefined;
};
/** A list read by position (history.lineItems, src/importer/export-orders.ts): every entry keeps its place, emptied if nothing of it is kept. */
const byPosition = (item: Keep): Keep => (v) => (Array.isArray(v) ? v.map((x) => item(x) ?? {}) : undefined);
const mapOf = (keys: ReadonlySet<string>, item: Keep): Keep => (v) => (!isObject(v) ? undefined : Object.fromEntries(
  Object.entries(v).flatMap(([k, x]) => { const kept = keys.has(k) ? item(x) : undefined; return kept === undefined ? [] : [[k, kept]]; })));

// The ledger aggregates captures in shop currency. A Markets refund above that capture
// needs the buyer amounts again on re-import. Replace free-text transaction IDs by position.
const captureKind = oneOf("SALE", "CAPTURE");
const captured = oneOf("SUCCESS", "SUCCEEDED");
const capture = fields({
  currency, amountMinor: whole,
  presentmentCurrency: currency, presentmentAmountMinor: whole,
}, "currency", "amountMinor", "presentmentCurrency", "presentmentAmountMinor");
const captures: Keep = (v) => {
  if (!Array.isArray(v)) return undefined;
  const kept = [];
  for (const row of v) {
    if (!isObject(row) || !captureKind(row.kind) || !captured(row.status)) continue;
    const facts = capture(row);
    if (!isObject(facts) || facts.currency === facts.presentmentCurrency) return undefined;
    kept.push({ ...facts, kind: row.kind, status: row.status, sourceId: `capture-${kept.length + 1}` });
  }
  return kept.length ? kept : undefined;
};

const taxLines = listOf(fields({ title: titled("Tax"), rate, amountMinor: whole }, "amountMinor"));

/** The order's own rows that a history names by id. An id no row holds is words like any other, and goes. */
export type StoredIds = { refundIds: ReadonlySet<string>; lineIds: ReadonlySet<string> };

const history = ({ refundIds, lineIds }: StoredIds) => {
  // A refund's source id, which its row keeps as cm__refunds.stripe_refund_id (src/importer/writes.ts importOrder).
  const sourceId: Keep = (v) => (typeof v === "string" && refundIds.has(`shopify:refund:${v}`) ? v : undefined);
  return fields({
    [SHIPPING_DISCOUNT]: whole,
    [REFUND_EXCESS]: mapOf(refundIds, whole),
    [CURRENT_TOTAL_DELTA]: signedWhole,
    [RETAINED_RETURN_FEES]: whole,
    [STATED_REFUNDS]: mapOf(refundIds, fields({ shipping: whole, tax: whole, lines: mapOf(lineIds, whole) })),
    [OWN_LINE_DISCOUNTS]: oneOf(true),
    [STATED_SUBTOTAL]: whole,
    taxesIncluded: oneOf(true, false),
    financialStatus: oneOf(...ORDER_FINANCIAL),
    fulfillmentStatus: oneOf("FULFILLED"),
    currentTotalMinor: whole,
    presentmentCurrency: currency,
    presentmentTotalMinor: whole,
    transactions: captures,
    outstandingMinor: whole,
    taxLines,
    shippingLines: listOf(fields({ title: titled("Shipping"), priceMinor: whole, discountedPriceMinor: whole, taxLines }, "priceMinor")),
    lineItems: byPosition(fields({ taxLines, discountMinor: whole, quantity: whole })),
    refunds: listOf(fields({
      sourceId, amountMinor: whole, createdAt: instant, shippingMinor: whole, shippingTaxMinor: whole,
      presentmentCurrency: currency, presentmentAmountMinor: whole,
      lineItems: listOf(fields({ lineIndex: whole, quantity: whole, subtotalMinor: whole, taxMinor: whole, restockType: oneOf("RETURN", "CANCEL", "NO_RESTOCK") },
        "lineIndex", "quantity", "subtotalMinor", "taxMinor")),
    }, "sourceId", "amountMinor")),
  });
};

/** The money facts of an order's history; null for an order with none (a native order). */
export const keptHistory = (stored: unknown, ids: StoredIds) => (history(ids)(stored) as Record<string, unknown> | undefined) ?? null;

/** Of an order's attributes, only the one that says how its prices are read (pricesHoldTax; the order webhook's taxes_included). */
export const keptAttributes = (stored: unknown) => (Array.isArray(stored) ? stored : [])
  .filter((a) => isObject(a) && a.key === "taxes_included" && a.value === "true").map(() => ({ key: "taxes_included", value: "true" }));
