// The Shopify order export the recompute pass reads, in one of two shapes Shopify itself produces:
//   jsonl  Admin GraphQL bulk-operation output (one object per line, children carry __parentId), the shape docs/verification-oracle.md and
//          src/importer/bulk.ts read;
//   csv    the admin's "Export orders" CSV (one row per line item; the order's own columns are filled on its first row).
// Only the columns and fields listed below are read. A file of any other shape, a missing column or field, an amount that is not a decimal in
// its currency, an order's child of a type this pass does not know, or a record it cannot place inside an order is refused with
// ExportShapeError, which names the line and the field, never a value. A record that is not an order nor part of one (a discount, a product),
// and its children, are ignored and counted.
import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { subtractMinor, sumMinor, toMinor } from "../../src/money/money.ts";

export class ExportShapeError extends Error {}
const refuse = (message: string): never => { throw new ExportShapeError(message); };

/** One line item: its unit price before discounts, the discount allocated to it, and its tax (null: the export gives tax per order only). */
export type ExportLine = { key: string; quantity: bigint; unitMinor: bigint; discountMinor: bigint; taxMinor: bigint | null };
/** The order's shipping, summed over its shipping lines: price before discounts, the discount on it, its tax (null: not given per shipping). */
export type ExportShipping = { priceMinor: bigint; discountMinor: bigint; taxMinor: bigint | null };
export type ExportRefundLine = { line: string; quantity: bigint; restockType?: string | null; subtotalMinor?: bigint | null; taxMinor?: bigint | null };
/** One refund: what it paid out, and the line units and shipping it names (an amount-only refund names neither). */
export type ExportRefund = { key: string; amountMinor: bigint; lines: ExportRefundLine[]; shippingMinor: bigint | null };
/** The figures Shopify reported for the order. A figure the export does not carry is null and is not compared. */
export type Reported = { total: bigint; tax: bigint; discount: bigint; shipping: bigint | null; refunded: bigint; currentTotal: bigint | null };
export type ExportOrder = {
  id: string; name: string; currency: string; taxesIncluded: boolean;
  lines: ExportLine[]; shipping: ExportShipping; refunds: ExportRefund[];
  /** Child record types the pass does not model (a return, an order edit). The order is skipped, never recomputed half-way. */
  unmodelled: string[];
  reported: Reported;
};
export type ExportFormat = "jsonl" | "csv";
export type LoadedExport = { format: ExportFormat; orders: ExportOrder[]; ignored: Record<string, number> };

/** Reads `path` by its extension: .jsonl (bulk) or .csv (admin export). A CSV says nothing about tax-included prices, so the caller must. */
export function loadExport(path: string, opts: { taxesIncluded?: boolean } = {}): LoadedExport {
  const ext = extname(path).toLowerCase();
  if (ext !== ".jsonl" && ext !== ".csv") refuse(`${path}: the recompute pass reads a bulk export (.jsonl) or the admin orders CSV (.csv), not ${ext || "a file without an extension"}`);
  const text = readFileSync(path, "utf8").replace(/^﻿/, "");
  if (ext === ".jsonl") {
    if (opts.taxesIncluded !== undefined) refuse("--taxes-included is for a CSV export; a bulk export carries Order.taxesIncluded itself");
    return { format: "jsonl", ...readBulk(text) };
  }
  if (opts.taxesIncluded === undefined) refuse("a CSV export does not say whether its prices include tax: pass --taxes-included yes|no");
  return { format: "csv", orders: readCsv(text, opts.taxesIncluded!), ignored: {} };
}

// ---- jsonl (Admin GraphQL bulk) ------------------------------------------------------------------

type J = Record<string, any>;
/** Children of an order the pass reads. */
const READ = new Set(["LineItem", "ShippingLine", "Refund", "OrderTransaction"]);
/** Children of a refund, when the export writes its connections as records of their own instead of inline. */
const REFUND_PARTS = new Set(["RefundLineItem", "RefundShippingLine"]);
/** Children of an order that carry no money the pass compares. */
const NO_MONEY = new Set(["Fulfillment", "FulfillmentOrder", "FulfillmentLineItem", "Metafield"]);
/** Children of an order that change its money in ways the pass does not replay: the order is skipped and listed. */
const UNMODELLED = new Set(["Return", "ReturnLineItem", "ExchangeLineItem", "OrderEditAgreement", "SalesAgreement", "RefundAgreement"]);
/** Records that only belong inside an order: one found outside an order of this file is refused, never ignored. */
const ORDER_PARTS = new Set(["Order", ...READ, ...REFUND_PARTS, ...UNMODELLED]);

const gidType = (id: unknown): string | undefined => (typeof id === "string" ? /^gid:\/\/shopify\/(\w+)\//.exec(id)?.[1] : undefined);
const typeOf = (n: J): string | undefined => (typeof n.__typename === "string" ? n.__typename : gidType(n.id));

/** Minor units of a MoneyBag ({shopMoney: {amount, currencyCode}}) or a MoneyV2 ({amount, currencyCode}), in the order's currency. */
function bagMinor(bag: unknown, currency: string, at: string): bigint {
  const b = bag as J | null | undefined;
  const m = b?.shopMoney ?? b;
  if (!m || typeof m !== "object" || m.amount === undefined || m.amount === null) return refuse(`${at}: missing, or not a MoneyBag with an amount`);
  if (m.currencyCode !== undefined && m.currencyCode !== currency) refuse(`${at}: in ${String(m.currencyCode).slice(0, 3)}, the order is in ${currency}; the pass compares in the shop currency only`);
  try { return toMinor(String(m.amount), currency); } catch { return refuse(`${at}: the amount is not a decimal in ${currency}`); }
}
const optionalBag = (bag: unknown, currency: string, at: string): bigint | null => (bag === undefined || bag === null ? null : bagMinor(bag, currency, at));
/** A connection or list as bulk output writes it: a plain array, {nodes}, or {edges: [{node}]}. A missing one is empty. */
const listOf = (v: unknown, at: string): J[] => {
  if (v === undefined || v === null) return [];
  const c = v as J;
  if (Array.isArray(c)) return c;
  if (Array.isArray(c.nodes)) return c.nodes;
  if (Array.isArray(c.edges)) return c.edges.map((e: J) => e.node);
  return refuse(`${at}: not a list`);
};
const count = (v: unknown, at: string): bigint => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : refuse(`${at}: not a whole number of units`));
const sumOf = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);

function readBulk(text: string): { orders: ExportOrder[]; ignored: Record<string, number> } {
  const ignored: Record<string, number> = {};
  const ignore = (type: string) => { ignored[type] = (ignored[type] ?? 0) + 1; };
  const orders = new Map<string, { node: J; at: string; children: { node: J; at: string }[] }>();
  const pending: { node: J; at: string }[] = [];
  text.split("\n").forEach((raw, i) => {
    if (!raw.trim()) return;
    const at = `line ${i + 1}`;
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return refuse(`${at}: not JSON (a bulk export holds one object per line)`); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return refuse(`${at}: not an object`);
    const node = parsed as J;
    const type = typeOf(node) ?? refuse(`${at}: no __typename and no gid://shopify/<Type>/ id, so its record type is unknown`);
    if (typeof node.__parentId === "string") { pending.push({ node, at }); return; }
    if (type === "Order") { orders.set(String(node.id), { node, at, children: [] }); return; }
    if (ORDER_PARTS.has(type)) refuse(`${at}: ${type} has no __parentId, so the pass cannot place it inside an order`);
    ignore(type);
  });
  const refunds = new Map<string, J>();
  for (const child of pending) {
    const parent = orders.get(child.node.__parentId);
    const type = typeOf(child.node)!;
    if (type === "Refund" && parent) refunds.set(String(child.node.id), child.node);
    if (REFUND_PARTS.has(type)) continue;
    if (!parent) {
      // Children of non-Order Shopify records (such as InventoryItem or InventoryLevel) are ignored and counted. An order part, a child
      // whose __parentId points to a missing Order, or one whose __parentId is not a Shopify GID is refused so a truncated file cannot pass.
      const parentType = gidType(child.node.__parentId);
      if (!ORDER_PARTS.has(type) && parentType !== undefined && parentType !== "Order") { ignore(type); continue; }
      refuse(`${child.at}: ${type} names a parent that is not an order in this file`);
    }
    if (!READ.has(type) && !NO_MONEY.has(type) && !UNMODELLED.has(type)) refuse(`${child.at}: an order's child of type ${type} is not one the recompute pass knows`);
    parent!.children.push(child);
  }
  // A refund's lines and shipping lines written as records of their own join the refund's inline lists.
  for (const child of pending.filter((c) => REFUND_PARTS.has(typeOf(c.node)!))) {
    const refund = refunds.get(child.node.__parentId) ?? refuse(`${child.at}: ${typeOf(child.node)} names a parent that is not a refund of an order in this file`);
    const key = typeOf(child.node) === "RefundLineItem" ? "refundLineItems" : "refundShippingLines";
    refund[key] = [...listOf(refund[key], `${child.at}: Refund.${key}`), child.node];
  }
  return { orders: [...orders.values()].map(bulkOrder), ignored };
}

function bulkOrder({ node: o, at, children }: { node: J; at: string; children: { node: J; at: string }[] }): ExportOrder {
  const field = (k: string) => (o[k] === undefined || o[k] === null ? refuse(`${at}: Order.${k} is missing`) : o[k]);
  const currency = String(field("currencyCode"));
  if (!/^[A-Z]{3}$/.test(currency)) refuse(`${at}: Order.currencyCode is not a currency code`);
  if (typeof field("taxesIncluded") !== "boolean") refuse(`${at}: Order.taxesIncluded is not true or false`);
  const of = (type: string) => children.filter((c) => typeOf(c.node) === type);
  const taxOf = (n: J, a: string) => (Array.isArray(n.taxLines) ? sumOf(n.taxLines.map((t: J, k: number) => bagMinor(t.priceSet, currency, `${a}: taxLines[${k}].priceSet`))) : refuse(`${a}: taxLines is missing`));
  const discountOf = (n: J, a: string) => sumOf(listOf(n.discountAllocations, `${a}: discountAllocations`).map((d, k) => bagMinor(d.allocatedAmountSet, currency, `${a}: discountAllocations[${k}].allocatedAmountSet`)));
  const lines = of("LineItem").map(({ node: l, at: a }): ExportLine => ({
    key: String(l.id ?? refuse(`${a}: LineItem.id is missing`)), quantity: count(l.quantity, `${a}: LineItem.quantity`),
    unitMinor: bagMinor(l.originalUnitPriceSet, currency, `${a}: LineItem.originalUnitPriceSet`), discountMinor: discountOf(l, `${a}: LineItem`), taxMinor: taxOf(l, `${a}: LineItem`),
  }));
  if (!lines.length) refuse(`${at}: the order has no LineItem records`);
  const ships = of("ShippingLine").length ? of("ShippingLine")
    : o.shippingLine && typeof o.shippingLine === "object" ? [{ node: o.shippingLine as J, at: `${at}: Order.shippingLine` }]
    : listOf(o.shippingLines, `${at}: Order.shippingLines`).map((node, k) => ({ node, at: `${at}: Order.shippingLines[${k}]` }));
  const shipping: ExportShipping = {
    priceMinor: sumMinor(ships.map(({ node: s, at: a }) => bagMinor(s.originalPriceSet, currency, `${a}: ShippingLine.originalPriceSet`))),
    discountMinor: sumMinor(ships.map(({ node: s, at: a }) => {
      const orig = bagMinor(s.originalPriceSet, currency, `${a}: ShippingLine.originalPriceSet`);
      const discounted = optionalBag(s.discountedPriceSet, currency, `${a}: ShippingLine.discountedPriceSet`);
      if (discounted !== null) {
        const diff = subtractMinor(orig, discounted);
        if (diff < 0n) refuse(`${a}: ShippingLine.discountedPriceSet exceeds originalPriceSet`);
        return diff;
      }
      return discountOf(s, `${a}: ShippingLine`);
    })),
    taxMinor: sumMinor(ships.map(({ node: s, at: a }) => taxOf(s, `${a}: ShippingLine`))),
  };
  const refunds = of("Refund").map(({ node: r, at: a }): ExportRefund => {
    const shipLines = listOf(r.refundShippingLines, `${a}: Refund.refundShippingLines`);
    return {
      key: String(r.id ?? refuse(`${a}: Refund.id is missing`)), amountMinor: bagMinor(r.totalRefundedSet, currency, `${a}: Refund.totalRefundedSet`),
      lines: listOf(r.refundLineItems, `${a}: Refund.refundLineItems`).map((x, k) => ({
        line: String(x.lineItem?.id ?? refuse(`${a}: refundLineItems[${k}].lineItem.id is missing`)),
        quantity: count(x.quantity, `${a}: refundLineItems[${k}].quantity`),
        restockType: typeof x.restockType === "string" ? x.restockType.toUpperCase() : null,
        subtotalMinor: optionalBag(x.subtotalSet, currency, `${a}: refundLineItems[${k}].subtotalSet`),
        taxMinor: optionalBag(x.totalTaxSet, currency, `${a}: refundLineItems[${k}].totalTaxSet`),
      })),
      // The engine refunds shipping with its tax: Shopify's subtotal is before tax unless the order's prices include it.
      shippingMinor: shipLines.length ? sumOf(shipLines.map((s, k) => bagMinor(s.subtotalAmountSet, currency, `${a}: refundShippingLines[${k}].subtotalAmountSet`)
        + (o.taxesIncluded ? 0n : optionalBag(s.taxAmountSet, currency, `${a}: refundShippingLines[${k}].taxAmountSet`) ?? 0n))) : null,
    };
  });
  const refundedSum = sumOf(refunds.map((r) => r.amountMinor));
  return {
    id: String(o.id), name: String(o.name ?? o.id), currency, taxesIncluded: o.taxesIncluded, lines, shipping, refunds,
    unmodelled: [...new Set(children.map((c) => typeOf(c.node)!).filter((t) => UNMODELLED.has(t)))].sort(),
    reported: {
      total: bagMinor(field("totalPriceSet"), currency, `${at}: Order.totalPriceSet`), tax: bagMinor(field("totalTaxSet"), currency, `${at}: Order.totalTaxSet`),
      discount: bagMinor(field("totalDiscountsSet"), currency, `${at}: Order.totalDiscountsSet`), shipping: optionalBag(o.totalShippingPriceSet, currency, `${at}: Order.totalShippingPriceSet`),
      refunded: optionalBag(o.totalRefundedSet, currency, `${at}: Order.totalRefundedSet`) ?? refundedSum, currentTotal: optionalBag(o.currentTotalPriceSet, currency, `${at}: Order.currentTotalPriceSet`),
    },
  };
}

// ---- csv (admin "Export orders") -----------------------------------------------------------------
// What the CSV cannot say, so the pass cannot check it from a CSV: tax per line (the order's Taxes is shared over the lines by the engine's
// allocate, so the tax figure only checks that the ledger keeps it whole), which part of Discount Amount was off shipping (Shipping is read as
// the price after its discount, so an order with a shipping discount shows a discount difference), and which lines or shipping a refund
// covered (Refunded Amount is replayed as one amount-only refund). The bulk JSONL export carries all three.

/** The columns the pass reads, by Shopify's own header names. Every other column of the export is left alone. */
export const CSV_COLUMNS = ["Name", "Id", "Currency", "Shipping", "Taxes", "Total", "Discount Amount", "Refunded Amount", "Lineitem quantity", "Lineitem price", "Lineitem discount"] as const;
/** Order columns Shopify fills on an order's first row only. */
const ORDER_COLUMNS = ["Id", "Currency", "Shipping", "Taxes", "Total", "Discount Amount", "Refunded Amount"] as const;

/** RFC 4180 rows: quoted fields may hold commas, quotes ("") and line breaks; CRLF or LF. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += c;
  }
  if (quoted) refuse("the CSV ends inside a quoted field");
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}

function readCsv(text: string, taxesIncluded: boolean): ExportOrder[] {
  const [header, ...rows] = parseCsv(text);
  if (!header) return refuse("the CSV is empty");
  const missing = CSV_COLUMNS.filter((c) => !header.includes(c));
  if (missing.length) refuse(`the CSV lacks the column(s) ${missing.join(", ")}; it is not Shopify's orders export, or not a shape the pass knows`);
  const col = Object.fromEntries(CSV_COLUMNS.map((c) => [c, header.indexOf(c)])) as Record<(typeof CSV_COLUMNS)[number], number>;
  const groups = new Map<string, { at: number; rows: { cells: string[]; at: number }[] }>();
  rows.forEach((cells, i) => {
    const at = i + 2;
    if (cells.length !== header.length) refuse(`row ${at}: ${cells.length} cells, the header has ${header.length}`);
    const name = cells[col.Name];
    if (!name) refuse(`row ${at}: Name is empty`);
    (groups.get(name) ?? groups.set(name, { at, rows: [] }).get(name)!).rows.push({ cells, at });
  });
  return [...groups].map(([name, g]): ExportOrder => {
    const first = g.rows[0].cells;
    const cell = (k: (typeof ORDER_COLUMNS)[number]) => first[col[k]] || refuse(`row ${g.at}: ${k} is empty on the order's first row`);
    const currency = cell("Currency");
    if (!/^[A-Z]{3}$/.test(currency)) refuse(`row ${g.at}: Currency is not a currency code`);
    const amount = (v: string, at: string) => { try { return toMinor(v, currency); } catch { return refuse(`${at}: not a decimal in ${currency}`); } };
    const order = (k: (typeof ORDER_COLUMNS)[number]) => amount(cell(k), `row ${g.at}: ${k}`);
    const lines = g.rows.map(({ cells, at }, k): ExportLine => {
      const q = cells[col["Lineitem quantity"]];
      if (!/^\d+$/.test(q)) refuse(`row ${at}: Lineitem quantity is not a whole number`);
      return { key: `${name}:${k + 1}`, quantity: BigInt(q), unitMinor: amount(cells[col["Lineitem price"]], `row ${at}: Lineitem price`), discountMinor: amount(cells[col["Lineitem discount"]] || "0", `row ${at}: Lineitem discount`), taxMinor: null };
    });
    const refunded = order("Refunded Amount");
    return {
      id: cell("Id"), name, currency, taxesIncluded, lines, shipping: { priceMinor: order("Shipping"), discountMinor: 0n, taxMinor: null },
      refunds: refunded > 0n ? [{ key: `${name}:refunded`, amountMinor: refunded, lines: [], shippingMinor: null }] : [],
      unmodelled: [], reported: { total: order("Total"), tax: order("Taxes"), discount: order("Discount Amount"), shipping: order("Shipping"), refunded, currentTotal: null },
    };
  });
}
