// What the oracle compares, without a database: an export directory read into nodes, the numbers Shopify itself reported in it, the same figures
// computed independently from the export's rows (analytics, storefront filters), and the comparison that turns two sets of numbers into
// difference rows. Every row carries order names, tokens and numbers only, never a personal value (the fixtures are anonymized before they get here).
import { parseMinor } from "../../../src/importer/model.ts";
import { readExport, typeOfNode } from "./anonymize.ts";

type J = Record<string, any>;

// ---- the export ----------------------------------------------------------------------------------

export type Export = { nodes: J[]; byType: Map<string, J[]>; children: Map<string, J[]>; shop: J | null; bulkFiles: string[] };

/** Reads an export directory: every *.jsonl is a bulk file the importer reads; a *.json holding a Shop record gives the timezone and currency. */
export function loadExport(dir: string): Export {
  const { files } = readExport(dir);
  const nodes = files.flatMap((f) => f.records);
  const byType = new Map<string, J[]>();
  const children = new Map<string, J[]>();
  for (const n of nodes) {
    const type = typeOfNode(n) ?? "unknown";
    if (typeof n.__parentId === "string") (children.get(n.__parentId) ?? children.set(n.__parentId, []).get(n.__parentId)!).push(n);
    else (byType.get(type) ?? byType.set(type, []).get(type)!).push(n);
  }
  return { nodes, byType, children, shop: byType.get("Shop")?.[0] ?? null, bulkFiles: files.filter((f) => f.format === "jsonl").map((f) => f.name) };
}

const kids = (x: Export, node: J, type: string) => (x.children.get(node.id) ?? []).filter((c) => typeOfNode(c) === type);
const nodesOf = (v: unknown): J[] => { const c = v as J | null | undefined; return Array.isArray(c) ? c : Array.isArray(c?.nodes) ? c.nodes : Array.isArray(c?.edges) ? c.edges.map((e: J) => e.node) : []; };
/** Money of a MoneyBag in the shop currency, in minor units. */
export const minorOf = (bag: J | null | undefined, currency: string): number | null => {
  const amount = bag?.shopMoney?.amount ?? bag?.amount;
  return amount === undefined || amount === null ? null : parseMinor(String(amount), String(bag?.shopMoney?.currencyCode ?? bag?.currencyCode ?? currency));
};
const shopCurrency = (x: Export) => String(x.shop?.currencyCode ?? x.byType.get("Order")?.[0]?.currencyCode ?? "USD");

// ---- money ---------------------------------------------------------------------------------------

// shipping is Shopify's totalShippingPriceSet, with the tax its prices hold on a taxesIncluded order (#1009); shipping_net is the same without that
// tax, the figure the engine's order read stores as shippingMinor, so a fault in either engine surface is a difference.
export const MONEY_FIELDS = ["total", "tax", "discount", "shipping", "shipping_net", "refunded", "net_payment", "current_total"] as const;
export type MoneyField = (typeof MONEY_FIELDS)[number];
export type MoneyFacts = Record<MoneyField, number | null>;

/** What Shopify reported for each order of the export, by order name (the token or #number the export carries). */
export function shopifyMoney(x: Export): Map<string, MoneyFacts> {
  const out = new Map<string, MoneyFacts>();
  for (const o of x.byType.get("Order") ?? []) {
    const cur = String(o.currencyCode ?? shopCurrency(x));
    const total = minorOf(o.totalPriceSet, cur);
    const refunds = kids(x, o, "Refund").reduce((a, r) => a + (minorOf(r.totalRefundedSet, cur) ?? 0), 0);
    const refunded = minorOf(o.totalRefundedSet, cur) ?? refunds;
    const shipping = minorOf(o.totalShippingPriceSet, cur);
    const lines = kids(x, o, "ShippingLine").length ? kids(x, o, "ShippingLine") : o.shippingLine ? [o.shippingLine] : [];
    const heldTax = o.taxesIncluded === true ? lines.flatMap((s) => Array.isArray(s.taxLines) ? s.taxLines : []).reduce((a: number, t: J) => a + (minorOf(t.priceSet, cur) ?? 0), 0) : 0;
    out.set(String(o.name ?? o.id), {
      total, tax: minorOf(o.totalTaxSet, cur), discount: minorOf(o.totalDiscountsSet, cur), shipping, shipping_net: shipping === null ? null : shipping - heldTax, refunded,
      net_payment: minorOf(o.netPaymentSet, cur) ?? (total === null ? null : total - refunded), current_total: minorOf(o.currentTotalPriceSet, cur),
    });
  }
  return out;
}

export type Difference = { key: string; field: string; shopify: number | string | null; engine: number | string | null; difference: number | null };

/** One row per field where the engine's number is not Shopify's, and one per order the engine does not have. Equal numbers make no row. */
export function compareMoney(shopify: ReadonlyMap<string, MoneyFacts>, engine: ReadonlyMap<string, MoneyFacts | undefined>): Difference[] {
  const rows: Difference[] = [];
  for (const [key, s] of shopify) {
    const e = engine.get(key);
    if (!e) { rows.push({ key, field: "imported", shopify: "yes", engine: "no", difference: null }); continue; }
    for (const field of MONEY_FIELDS) {
      if (s[field] === null) continue;
      if (s[field] !== e[field]) rows.push({ key, field, shopify: s[field], engine: e[field], difference: e[field] === null ? null : e[field]! - s[field]! });
    }
  }
  return rows;
}

// ---- analytics -----------------------------------------------------------------------------------

export const SALES_METRICS = ["orders", "gross_sales", "discounts", "returns", "net_sales", "shipping", "taxes", "return_fees", "total_sales"] as const;
export type SalesMetric = (typeof SALES_METRICS)[number];
export type SalesRow = Record<SalesMetric, number>;
type Event = { at: string; orders?: number; gross?: number; discounts?: number; returns?: number; shipping?: number; taxes?: number; fees?: number };

/** The calendar day of an instant in an IANA zone, as YYYY-MM-DD. */
export function dayIn(at: string, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(at));
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/**
 * Sales events from the export's own rows, with the Shopify semantics this oracle encodes (docs/verification-oracle.md):
 *   a sale is an order that is neither cancelled nor voided, dated by processedAt; its gross is unit price x quantity of its lines, less tax the
 *   price includes; gift card lines are deferred revenue (a liability), not sales, so they add nothing; a line an order edit added is sold on the
 *   edit's happenedAt (OrderEditAgreement); a refund is a return on its own createdAt: its line subtotals are returns, its line and shipping tax
 *   come off taxes and its shipping comes off shipping; a refund that names no lines is all returns; a Return with exchange lines and no refund
 *   is, on its createdAt, a return of the returned lines and a gross sale of the exchange lines, with their taxes;
 *   a refund is the order's child row or an entry of its own refunds list, as a bulk export nests it;
 *   a return fee (a restocking or return shipping fee) is its own figure, on the refund's createdAt: Shopify's sales report counts it apart and
 *   adds it to total sales ("Return fees: the value that you charge your customers for returning goods ... This doesn't include the returned item
 *   value"; total sales = gross sales - discounts - sales reversals + taxes + duties + shipping charges + fees). A refund with a RETURN line that
 *   paid something kept, as its fee, what its RETURN lines and shipping name (with their tax when the tax is added on top) beyond what it paid;
 *   one that paid nothing is an even exchange (dev-store order #1027). The returns, taxes and shipping it gave back are what it names, as for any
 *   refund.
 */
export function salesEvents(x: Export): Event[] {
  const events: Event[] = [];
  for (const o of x.byType.get("Order") ?? []) {
    const cur = String(o.currencyCode ?? shopCurrency(x));
    if (o.cancelledAt || String(o.displayFinancialStatus).toUpperCase() === "VOIDED") continue;
    const included = o.taxesIncluded === true;
    const m = (bag: J | null | undefined) => minorOf(bag, cur) ?? 0;
    const lines = kids(x, o, "LineItem");
    const edits = kids(x, o, "OrderEditAgreement").concat(kids(x, o, "SalesAgreement").filter((a) => a.reason === "ORDER_EDIT"));
    const editedAt = new Map<string, string>();
    for (const a of edits) for (const s of nodesOf(a.sales)) if (s.lineItem?.id) editedAt.set(s.lineItem.id, a.happenedAt);
    const lineTax = (l: J) => (Array.isArray(l.taxLines) ? l.taxLines : []).reduce((a: number, t: J) => a + m(t.priceSet), 0);
    const lineDiscount = (l: J) => (Array.isArray(l.discountAllocations) ? l.discountAllocations : []).reduce((a: number, d: J) => a + m(d.allocatedAmountSet), 0);
    const sold = (l: J): Event & { at: string } => {
      const tax = lineTax(l);
      const gross = parseMinor(String(l.originalUnitPriceSet?.shopMoney?.amount ?? "0"), cur) * Number(l.quantity) - (included ? tax : 0);
      return { at: editedAt.get(l.id) ?? o.processedAt, gross, discounts: lineDiscount(l), taxes: tax };
    };
    const shippingLines = kids(x, o, "ShippingLine");
    const shippingTax = shippingLines.reduce((a, s) => a + (Array.isArray(s.taxLines) ? s.taxLines : []).reduce((b: number, t: J) => b + m(t.priceSet), 0), 0);
    events.push({ at: o.processedAt, orders: 1, shipping: m(o.totalShippingPriceSet) - (included ? shippingTax : 0), taxes: shippingTax });
    for (const l of lines) if (l.isGiftCard !== true) events.push(sold(l));
    const refunds = [...kids(x, o, "Refund"), ...nodesOf(o.refunds)];
    for (const r of refunds) {
      const rl = nodesOf(r.refundLineItems), rs = nodesOf(r.refundShippingLines);
      if (!rl.length && !rs.length) { events.push({ at: r.createdAt, returns: m(r.totalRefundedSet) }); continue; }
      const giftLines = new Set(lines.filter((l) => l.isGiftCard === true).map((l) => l.id));
      const counted = rl.filter((x2) => !giftLines.has(x2.lineItem?.id));
      const tax = counted.reduce((a, x2) => a + m(x2.totalTaxSet), 0);
      const shipTax = rs.reduce((a, s) => a + m(s.taxAmountSet), 0);
      const back = rl.filter((x2) => x2.restockType === "RETURN");
      const paid = m(r.totalRefundedSet);
      const named = back.reduce((a, x2) => a + m(x2.subtotalSet) + (included ? 0 : m(x2.totalTaxSet)), 0)
        + rs.reduce((a, s) => a + m(s.subtotalAmountSet) + (included ? 0 : m(s.taxAmountSet)), 0);
      events.push({
        at: r.createdAt, returns: counted.reduce((a, x2) => a + m(x2.subtotalSet), 0) - (included ? tax : 0),
        taxes: -(tax + shipTax), shipping: -(rs.reduce((a, s) => a + m(s.subtotalAmountSet), 0) - (included ? shipTax : 0)),
        fees: back.length && paid > 0 ? Math.max(named - paid, 0) : 0,
      });
    }
    if (!refunds.length) {
      for (const ret of kids(x, o, "Return")) {
        const exchange = nodesOf(ret.exchangeLineItems).map((e) => e.lineItem ?? e);
        if (!exchange.length) continue;
        const back = nodesOf(ret.returnLineItems);
        const backTax = back.reduce((a, b) => a + m(b.totalTaxSet), 0);
        const exTax = exchange.reduce((a, e) => a + lineTax(e), 0);
        events.push({
          at: ret.createdAt, returns: back.reduce((a, b) => a + m(b.subtotalSet), 0) - (included ? backTax : 0),
          gross: exchange.reduce((a, e) => a + parseMinor(String(e.originalUnitPriceSet?.shopMoney?.amount ?? "0"), cur) * Number(e.quantity ?? 1), 0) - (included ? exTax : 0),
          taxes: exTax - backTax,
        });
      }
    }
  }
  return events;
}

const zeroRow = (): SalesRow => ({ orders: 0, gross_sales: 0, discounts: 0, returns: 0, net_sales: 0, shipping: 0, taxes: 0, return_fees: 0, total_sales: 0 });

/** Events summed into day or month buckets in the zone (a month is keyed by its first day, as the engine's date_trunc writes it). */
export function bucketSales(events: Event[], interval: "day" | "month", timezone: string): Map<string, SalesRow> {
  const out = new Map<string, SalesRow>();
  for (const e of events) {
    const day = dayIn(e.at, timezone);
    const key = interval === "day" ? day : `${day.slice(0, 7)}-01`;
    const row = out.get(key) ?? out.set(key, zeroRow()).get(key)!;
    row.orders += e.orders ?? 0; row.gross_sales += e.gross ?? 0; row.discounts += e.discounts ?? 0; row.returns += e.returns ?? 0;
    row.shipping += e.shipping ?? 0; row.taxes += e.taxes ?? 0; row.return_fees += e.fees ?? 0;
  }
  for (const row of out.values()) { row.net_sales = row.gross_sales - row.discounts - row.returns; row.total_sales = row.net_sales + row.shipping + row.taxes + row.return_fees; }
  return out;
}

/** One row per bucket and metric where the two disagree; a bucket only one side has counts as zeros on the other. */
export function compareSales(interval: string, shopify: ReadonlyMap<string, SalesRow>, engine: ReadonlyMap<string, SalesRow>): Difference[] {
  const rows: Difference[] = [];
  for (const date of [...new Set([...shopify.keys(), ...engine.keys()])].sort()) {
    const s = shopify.get(date) ?? zeroRow(), e = engine.get(date) ?? zeroRow();
    for (const metric of SALES_METRICS) if (s[metric] !== e[metric]) rows.push({ key: `${interval} ${date}`, field: metric, shopify: s[metric], engine: e[metric], difference: e[metric] - s[metric] });
  }
  return rows;
}

/** The first and last day any event falls on, in the zone. */
export function rangeOf(events: Event[], timezone: string): { from: string; to: string } | null {
  if (!events.length) return null;
  const days = events.map((e) => dayIn(e.at, timezone)).sort();
  return { from: days[0], to: days.at(-1)! };
}

// ---- customers -----------------------------------------------------------------------------------

export type CustomerFacts = { key: string; email: string; ordersCount: number | null; totalSpent: number | null; tags: string; acceptsMarketing: boolean; addresses: number };

/** Shopify's figures per customer: numberOfOrders, amountSpent, tags, email marketing state, and the addresses the importer would keep (deduplicated). */
export function shopifyCustomers(x: Export): CustomerFacts[] {
  const cur = shopCurrency(x);
  return (x.byType.get("Customer") ?? []).flatMap((c) => {
    const email = String(c.defaultEmailAddress?.emailAddress ?? c.email ?? "").toLowerCase();
    if (!email) return [];
    const list = [c.defaultAddress, ...nodesOf(c.addresses), ...kids(x, c, "MailingAddress")].filter((a: J | null) => a?.address1 && (a.countryCodeV2 ?? a.countryCode));
    const keyOf = (a: J) => JSON.stringify([a.address1, a.address2 ?? null, a.city ?? null, a.company ?? null, String(a.countryCodeV2 ?? a.countryCode).toUpperCase(), a.firstName ?? null, a.lastName ?? null, a.phone ?? null, a.provinceCode ?? null, a.zip ?? null]);
    const state = String((c.defaultEmailAddress ?? c.emailMarketingConsent)?.marketingState ?? "").toUpperCase();
    return [{
      key: String(c.id), email, ordersCount: c.numberOfOrders === undefined ? null : Number(c.numberOfOrders), totalSpent: minorOf(c.amountSpent, cur),
      tags: [...(Array.isArray(c.tags) ? c.tags : [])].map(String).sort().join(", "), acceptsMarketing: state === "SUBSCRIBED", addresses: new Set(list.map(keyOf)).size,
    }];
  });
}

export function compareCustomers(shopify: CustomerFacts[], engine: ReadonlyMap<string, Omit<CustomerFacts, "key" | "email"> | undefined>): Difference[] {
  const rows: Difference[] = [];
  for (const s of shopify) {
    const e = engine.get(s.email);
    // A row names the customer by the export's id, never by email or name: reports and notes carry no personal value even from a bad export.
    if (!e) { rows.push({ key: s.key, field: "imported", shopify: "yes", engine: "no", difference: null }); continue; }
    for (const field of ["ordersCount", "totalSpent", "tags", "acceptsMarketing", "addresses"] as const) {
      const a = s[field], b = e[field];
      if (a === null) continue;
      if (a !== b) rows.push({ key: s.key, field, shopify: typeof a === "boolean" ? String(a) : a, engine: typeof b === "boolean" ? String(b) : b, difference: typeof a === "number" && typeof b === "number" ? b - a : null });
    }
  }
  return rows;
}

/** The customer an erasure check erases: one tagged oracle-erase, else the one with the most orders (then the smallest id). */
export function customerToErase(x: Export): CustomerFacts | undefined {
  const all = shopifyCustomers(x);
  const tagged = all.find((c) => c.tags.split(", ").includes("oracle-erase"));
  return tagged ?? [...all].sort((a, b) => (b.ordersCount ?? 0) - (a.ordersCount ?? 0) || a.key.localeCompare(b.key))[0];
}

// ---- catalog -------------------------------------------------------------------------------------

export type CatalogVariant = { price: number; available: boolean; options: Record<string, string> };
export type CatalogProduct = { handle: string; status: string; variants: CatalogVariant[]; metafields: Record<string, string>; bundle: boolean };
export type Filter = { available?: boolean; price?: { min?: number; max?: number }; variantOption?: { name: string; value: string }; productMetafield?: { namespace: string; key: string; value: string } };

export function catalogOf(x: Export): { products: CatalogProduct[]; collections: { handle: string; products: string[] }[] } {
  const cur = shopCurrency(x);
  const products = (x.byType.get("Product") ?? []).map((p) => ({
    handle: String(p.handle).toLowerCase(), status: String(p.status ?? "ACTIVE").toUpperCase(),
    variants: [...kids(x, p, "ProductVariant"), ...nodesOf(p.variants)].map((v) => ({
      price: parseMinor(String(v.price ?? "0"), cur),
      // Shopify: a variant is for sale when it has stock, or sells when out of stock, or does not track stock.
      available: (typeof v.inventoryQuantity === "number" && v.inventoryQuantity > 0) || String(v.inventoryPolicy ?? "DENY").toUpperCase() === "CONTINUE" || v.inventoryItem?.tracked === false,
      options: Object.fromEntries((v.selectedOptions ?? []).map((o: J) => [String(o.name), String(o.value)])),
    })),
    metafields: Object.fromEntries([...kids(x, p, "Metafield"), ...nodesOf(p.metafields)].map((m) => [`${m.namespace}.${m.key}`, String(m.value)])),
    bundle: p.hasVariantsThatRequiresComponents === true || [...kids(x, p, "ProductVariant"), ...nodesOf(p.variants)].some((v) => v.requiresComponents === true || nodesOf(v.productVariantComponents).length > 0),
  }));
  const collections = (x.byType.get("Collection") ?? []).map((c) => ({
    handle: String(c.handle), products: [...kids(x, c, "Product"), ...nodesOf(c.products)].map((p) => String(p.handle).toLowerCase()),
  }));
  return { products, collections };
}

/**
 * The handles a filtered collection shows, computed from the export alone. Only ACTIVE products are on the storefront. Variant filters (availability,
 * price, option) must hold for one and the same variant; a metafield filter holds for the product. Different filters are joined with AND.
 */
export function filterCollection(products: CatalogProduct[], members: string[], filters: Filter[]): string[] {
  const byHandle = new Map(products.map((p) => [p.handle, p]));
  return members.map((h) => byHandle.get(h)).filter((p): p is CatalogProduct => !!p && p.status === "ACTIVE").filter((p) => {
    const variantFilters = filters.filter((f) => f.available !== undefined || f.price || f.variantOption);
    const productFilters = filters.filter((f) => f.productMetafield);
    const variantOk = !variantFilters.length || p.variants.some((v) => variantFilters.every((f) =>
      (f.available === undefined || v.available === f.available)
      && (!f.price || ((f.price.min === undefined || v.price >= Math.round(f.price.min * 100)) && (f.price.max === undefined || v.price <= Math.round(f.price.max * 100))))
      && (!f.variantOption || v.options[f.variantOption.name] === f.variantOption.value)));
    return variantOk && productFilters.every((f) => p.metafields[`${f.productMetafield!.namespace}.${f.productMetafield!.key}`] === f.productMetafield!.value);
  }).map((p) => p.handle).sort();
}

/** The filter sets the catalog check runs on every collection: none, each availability, a price band, every option value and every metafield value in the export, and one combination. */
export function filterSets(products: CatalogProduct[]): Filter[][] {
  const options = new Set<string>(), metas = new Set<string>();
  const prices = products.flatMap((p) => p.variants.map((v) => v.price)).sort((a, b) => a - b);
  for (const p of products) {
    for (const v of p.variants) for (const [name, value] of Object.entries(v.options)) if (name !== "Title") options.add(JSON.stringify([name, value]));
    for (const [k, value] of Object.entries(p.metafields)) metas.add(JSON.stringify([...k.split(/\.(.*)/s).slice(0, 2), value]));
  }
  const mid = prices.length ? prices[Math.floor(prices.length / 2)] / 100 : 0;
  return [
    [], [{ available: true }], [{ available: false }], [{ price: { min: 0, max: mid } }], [{ price: { min: mid } }],
    ...[...options].sort().map((o) => { const [name, value] = JSON.parse(o); return [{ variantOption: { name, value } }]; }),
    ...[...metas].sort().map((m) => { const [namespace, key, value] = JSON.parse(m); return [{ productMetafield: { namespace, key, value } }]; }),
    [{ available: true }, { price: { min: 0, max: mid } }],
  ];
}
