// The generator of the subtotal differential (IMPSUB4): a true order, whose right figures it knows, emitted as a source states it.
//
// Each case is one order as Shopify had it (lines, their own discounts, shipping lines and their discounts, tax, refunds of line items) and one
// way a source states it: a CSV export (which headers it has, and whether its Shipping is before or after the shipping discount), a bulk JSONL
// export (each shipping line with discountedPriceSet, discountAllocations, an empty list, or neither; one shipping line, two, the singular field,
// or none; with or without subtotalPriceSet), or a body for the import API. Some cases come in ambiguous pairs: a free-shipping order and a
// line-discount order whose CSV without a Subtotal states the same columns. The truth is what Shopify shows for the order whatever the source
// left out (truthOf). run.ts imports the cases with m1/v1's code and the head's and checks the head is never further from the truth.

export type Currency = "USD" | "JPY";
export type Route = "csv" | "bulk" | "api";

/** One line as Shopify lists it: its unit price (with the tax inside on a tax-included order), units, its own discount, and its tax. */
export type TrueLine = { title: string; unit: bigint; quantity: number; discount: bigint; tax: bigint };
/** One shipping line: its price before discounts, and what a shipping discount (a free-shipping code) took off it. */
export type TrueShipping = { title: string; price: bigint; discount: bigint };
/** A refund of units of one line: Shopify's RefundLineItem subtotal (the units after their discount, with the tax inside when the prices hold it) and tax. */
export type TrueRefund = { line: number; quantity: number; subtotal: bigint; tax: bigint };
export type TrueOrder = {
  n: number; currency: Currency; taxesIncluded: boolean;
  lines: TrueLine[]; shipping: TrueShipping[]; refunds: TrueRefund[];
  /** A refund of an amount alone (goodwill): it takes nothing off the line items. */
  goodwill: bigint;
  code: string;
};

/** How the case's source states the order. */
export type Emission =
  | { route: "csv"; subtotal: boolean; shippingMethod: boolean; lineDiscount: boolean; taxColumns: boolean; synthetic: boolean; shippingAfterDiscount: boolean }
  | {
    route: "bulk"; subtotal: boolean; shippingAfterDiscount: boolean; layout: "plural" | "singular" | "none";
    lines: ("discounted" | "allocations" | "split-allocations" | "empty-allocations" | "neither")[];
  }
  | { route: "api"; subtotal: boolean; shippingLines: "omitted" | "discounted" | "undiscounted"; lineDiscounts: boolean; taxesIncluded: boolean };

export type Case = { order: TrueOrder; emission: Emission; pair?: string };

/** Mulberry32: a small seeded generator, so a seed always makes the same cases. */
function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)),
    chance: (p: number) => next() < p,
    pick: <T>(items: readonly T[]) => items[Math.floor(next() * items.length)],
  };
}
type Random = ReturnType<typeof random>;

export const fractionDigits = (currency: Currency) => (currency === "JPY" ? 0 : 2);
/** An amount in minor units as Shopify writes it: "12.50", or "1250" in yen. */
export function decimal(minor: bigint, currency: Currency): string {
  if (fractionDigits(currency) === 0) return minor.toString();
  const sign = minor < 0n ? "-" : "";
  const abs = minor < 0n ? -minor : minor;
  return `${sign}${abs / 100n}.${(abs % 100n).toString().padStart(2, "0")}`;
}

/** The figures of a true order, as Shopify shows them. */
export function totalsOf(o: TrueOrder) {
  const listed = o.lines.reduce((s, l) => s + l.unit * BigInt(l.quantity), 0n);
  const lineDiscount = o.lines.reduce((s, l) => s + l.discount, 0n);
  const shippingPrice = o.shipping.reduce((s, l) => s + l.price, 0n);
  const shippingDiscount = o.shipping.reduce((s, l) => s + l.discount, 0n);
  const tax = o.lines.reduce((s, l) => s + l.tax, 0n);
  const subtotal = listed - lineDiscount;
  const total = subtotal + shippingPrice - shippingDiscount + (o.taxesIncluded ? 0n : tax);
  const refunded = o.refunds.reduce((s, r) => s + r.subtotal + (o.taxesIncluded ? 0n : r.tax), 0n) + o.goodwill;
  return { listed, lineDiscount, shippingPrice, shippingDiscount, discount: lineDiscount + shippingDiscount, tax, subtotal, total, refunded };
}

/**
 * What Shopify shows for the order, by field, in minor units: the subtotal (the line items after their own discounts), the current subtotal (less
 * what refunds gave back for line items), the total, its tax and its discounts (a shipping discount's too), the lines as listed, and each line's
 * unit price and total as listed, its own discount, its total and unit price after it, and its tax. A field it does not name has no truth here: a reader may still show it, but only as m1/v1 did (run.ts).
 */
export function truthOf(o: TrueOrder) {
  const t = totalsOf(o);
  const current = t.subtotal - o.refunds.reduce((s, r) => s + r.subtotal, 0n);
  return {
    subtotal: t.subtotal, currentSubtotal: current, total: t.total, tax: t.tax, discount: t.discount, listed: t.listed,
    line: Object.fromEntries(o.lines.map((l) => [l.title, {
      unit: l.unit, total: l.unit * BigInt(l.quantity), discount: l.discount, discounted: l.unit * BigInt(l.quantity) - l.discount,
      discountedUnit: (l.unit * BigInt(l.quantity) - l.discount) / BigInt(l.quantity), tax: l.tax,
    }])),
  };
}

const ROUND = (x: bigint, step: bigint) => (x / step) * step;

function trueOrder(r: Random, n: number, currency: Currency): TrueOrder {
  // The amounts below are minor units: cents, or whole yen.
  const step = currency === "JPY" ? 100n : 50n;
  const taxesIncluded = r.chance(0.4);
  const rate = r.pick([10n, 20n]);
  const lines: TrueLine[] = Array.from({ length: r.int(1, 3) }, (_, i) => {
    const unit = ROUND(BigInt(r.int(500, 8000)), step) || step;
    const quantity = r.int(1, 4);
    const gross = unit * BigInt(quantity);
    return { title: `L${n}-${i}`, unit, quantity, discount: 0n, tax: taxesIncluded ? (gross * rate) / (100n + rate) : 0n };
  });
  const shippingLines = r.pick([0, 1, 1, 1, 2]);
  const shipping: TrueShipping[] = Array.from({ length: shippingLines }, (_, i) => ({
    title: i === 0 ? "Standard" : "Express", price: ROUND(BigInt(r.int(300, 1500)), step) || step, discount: 0n,
  }));
  const kind = r.pick(["none", "free-shipping", "partial-shipping", "line", "line+free-shipping", "line+partial-shipping"] as const);
  if (kind.startsWith("line")) {
    for (const l of lines) if (r.chance(0.7)) l.discount = ROUND((l.unit * BigInt(l.quantity) * BigInt(r.int(5, 40))) / 100n, step);
    if (lines.every((l) => l.discount === 0n)) lines[0].discount = step;
  }
  if (shipping.length && (kind.endsWith("free-shipping") || kind === "free-shipping")) for (const s of shipping) s.discount = s.price;
  if (shipping.length && kind.endsWith("partial-shipping")) shipping[0].discount = ROUND(shipping[0].price / 2n, step) || step;
  // m1/v1 and the head refuse a discount above the lines as listed (writes.ts orderMoney): the first line is dearer then.
  const over = [...lines.map((l) => l.discount), ...shipping.map((x) => x.discount)].reduce((x, y) => x + y, 0n) - lines.reduce((x, l) => x + l.unit * BigInt(l.quantity), 0n);
  if (over >= 0n) lines[0].unit += ((over / BigInt(lines[0].quantity)) / step + 1n) * step;
  // Tax added on top: on the line after its discount.
  if (!taxesIncluded) for (const l of lines) l.tax = ((l.unit * BigInt(l.quantity) - l.discount) * rate) / 100n;
  else for (const l of lines) l.tax = ((l.unit * BigInt(l.quantity) - l.discount) * rate) / (100n + rate);
  const code = kind === "none" ? "" : kind.includes("shipping") && !kind.startsWith("line") ? "FREESHIP" : kind.startsWith("line+") ? "SAVE+SHIP" : "SAVE";
  return { n, currency, taxesIncluded, lines, shipping, refunds: [], goodwill: 0n, code };
}

/** Refunds of line items: some units of a line, each worth its share of the line after its discount, and its share of the line's tax. */
function withRefunds(r: Random, o: TrueOrder): TrueOrder {
  if (!r.chance(0.35)) return o;
  const i = r.int(0, o.lines.length - 1);
  const l = o.lines[i];
  const quantity = r.int(1, l.quantity);
  const q = BigInt(l.quantity);
  const k = BigInt(quantity);
  return { ...o, refunds: [{ line: i, quantity, subtotal: ((l.unit * q - l.discount) * k) / q, tax: (l.tax * k) / q }] };
}

function emission(r: Random, o: TrueOrder, route: Route): Emission {
  if (route === "csv") {
    const synthetic = r.chance(0.25);
    return {
      route, synthetic, subtotal: synthetic || r.chance(0.6), shippingMethod: !synthetic && r.chance(0.6), lineDiscount: synthetic || r.chance(0.6),
      taxColumns: !synthetic && r.chance(0.7), shippingAfterDiscount: r.chance(0.3),
    };
  }
  if (route === "bulk") {
    const layout = o.shipping.length === 0 ? "none" : o.shipping.length === 1 ? r.pick(["plural", "plural", "singular", "none"] as const) : r.pick(["plural", "plural", "none"] as const);
    return {
      route, subtotal: r.chance(0.5), shippingAfterDiscount: r.chance(0.2), layout,
      // An empty discountAllocations list is only true of a line nothing was taken off.
      lines: o.shipping.map((s) => r.pick(s.discount > 0n ? ["discounted", "allocations", "split-allocations", "neither"] as const : ["discounted", "allocations", "empty-allocations", "neither"] as const)),
    };
  }
  return { route, subtotal: r.chance(0.5), shippingLines: o.shipping.length ? r.pick(["omitted", "discounted", "undiscounted"] as const) : "omitted", lineDiscounts: r.chance(0.6), taxesIncluded: r.chance(0.7) };
}

/**
 * The cases of a seed: `count` orders, numbered from `first`, each with a random way to state it, and some as ambiguous pairs: a free-shipping
 * order and an order whose line discount is the same amount, with the same lines, tax and shipping, stated by a CSV without Subtotal, Lineitem
 * discount or Shipping Method (they store the same data), and then again with them.
 */
export function generate(seed: number, count = 24, first = 10_000 + seed * 100): Case[] {
  const r = random(seed);
  const cases: Case[] = [];
  let n = first;
  while (cases.length < count) {
    const currency: Currency = r.chance(0.1) ? "JPY" : "USD";
    if (r.chance(0.15) && cases.length + 2 <= count) {
      const base = trueOrder(r, 0, currency);
      const shipping = { title: "Standard", price: ROUND(BigInt(r.int(400, 1200)), currency === "JPY" ? 100n : 50n), discount: 0n };
      const lines = base.lines.map((l) => ({ ...l, discount: 0n }));
      if (lines[0].unit * BigInt(lines[0].quantity) <= shipping.price) lines[0].unit += shipping.price;
      // The same tax on both: the files then differ in nothing but the order's name.
      const tax = (lines[0].unit * BigInt(lines[0].quantity) * 10n) / 100n;
      const shared = { ...base, code: "CODE", refunds: [], goodwill: 0n, lines: lines.map((l, i) => ({ ...l, tax: i === 0 ? tax : 0n })) };
      const free: TrueOrder = { ...shared, n, shipping: [{ ...shipping, discount: shipping.price }], lines: shared.lines.map((l, i) => ({ ...l, title: `L${n}-${i}` })) };
      const save: TrueOrder = { ...shared, n: n + 1, shipping: [shipping], lines: shared.lines.map((l, i) => ({ ...l, title: `L${n + 1}-${i}`, discount: i === 0 ? shipping.price : 0n })) };
      const plain = r.chance(0.5);
      const csv: Emission = { route: "csv", subtotal: !plain, shippingMethod: !plain && r.chance(0.5), lineDiscount: !plain, taxColumns: true, synthetic: false, shippingAfterDiscount: false };
      cases.push({ order: free, emission: csv, pair: `${n}/${n + 1}` }, { order: save, emission: csv, pair: `${n}/${n + 1}` });
      n += 2;
      continue;
    }
    const route = r.pick(["csv", "bulk", "api"] as const);
    let o = trueOrder(r, n, currency);
    if (route === "csv") o = { ...o, goodwill: r.chance(0.2) ? ROUND(totalsOf(o).total / 4n, currency === "JPY" ? 100n : 1n) : 0n };
    else o = withRefunds(r, o);
    cases.push({ order: o, emission: emission(r, o, route) });
    n += 1;
  }
  return cases;
}

type Json = Record<string, unknown>;

// ---- CSV ----------------------------------------------------------------------------------------------------------------------------------------

/** The CSV header a case's file has. The synthetic shape is scripts/oracle/synthetic.ts's, with the Created at the reader requires. */
export function csvHeader(e: Extract<Emission, { route: "csv" }>): string[] {
  if (e.synthetic) return ["Name", "Email", "Financial Status", "Currency", "Created at", "Subtotal", "Shipping", "Taxes", "Total", "Discount Code", "Discount Amount", "Lineitem quantity", "Lineitem name", "Lineitem price", "Lineitem discount", "Notes", "Refunded Amount", "Id"];
  return [
    "Name", "Id", "Email", "Financial Status", "Fulfillment Status", "Currency", "Created at", ...(e.subtotal ? ["Subtotal"] : []), "Shipping",
    ...(e.shippingMethod ? ["Shipping Method"] : []), "Taxes", "Total", "Discount Code", "Discount Amount", "Refunded Amount",
    "Lineitem quantity", "Lineitem name", "Lineitem price", ...(e.lineDiscount ? ["Lineitem discount"] : []), ...(e.taxColumns ? ["Tax 1 Name", "Tax 1 Value"] : []),
  ];
}

export function csvRows(c: Case): string[] {
  const e = c.emission as Extract<Emission, { route: "csv" }>;
  const o = c.order;
  const t = totalsOf(o);
  const money = (x: bigint) => decimal(x, o.currency);
  const shipping = e.shippingAfterDiscount ? t.shippingPrice - t.shippingDiscount : t.shippingPrice;
  return o.lines.map((l, i) => {
    const first = i === 0;
    const cell: Record<string, string> = {
      Name: `#${o.n}`, Id: first ? String(o.n) : "", Email: first ? `buyer${o.n}@example.com` : "",
      "Financial Status": first ? (o.goodwill > 0n ? "partially_refunded" : "paid") : "", "Fulfillment Status": first ? "unfulfilled" : "",
      Currency: first ? o.currency : "", "Created at": first ? "2025-10-04 16:20:00 +0000" : "", Subtotal: first ? money(t.subtotal) : "",
      Shipping: first ? money(shipping) : "", "Shipping Method": first && o.shipping.length ? o.shipping[0].title : "", Taxes: first ? money(t.tax) : "",
      Total: first ? money(t.total) : "", "Discount Code": first ? o.code : "", "Discount Amount": first ? money(t.discount) : "",
      "Refunded Amount": first ? money(o.goodwill) : "", Notes: "",
      "Lineitem quantity": String(l.quantity), "Lineitem name": l.title, "Lineitem price": money(l.unit), "Lineitem discount": money(l.discount),
      "Tax 1 Name": l.tax > 0n ? "Tax" : "", "Tax 1 Value": l.tax > 0n ? money(l.tax) : "",
    };
    return csvHeader(e).map((h) => cell[h] ?? "").join(",");
  });
}

// ---- bulk JSONL ---------------------------------------------------------------------------------------------------------------------------------

export function bulkRecords(c: Case): Json[] {
  const e = c.emission as Extract<Emission, { route: "bulk" }>;
  const o = c.order;
  const t = totalsOf(o);
  const bag = (x: bigint) => ({ shopMoney: { amount: decimal(x, o.currency), currencyCode: o.currency }, presentmentMoney: { amount: decimal(x, o.currency), currencyCode: o.currency } });
  const id = `gid://shopify/Order/${o.n}`;
  const lineId = (i: number) => `gid://shopify/LineItem/${o.n}${i}`;
  // Shopify's figures add up either way: the shipping before its discount with the discount counted, or after it with the discount left out.
  const after = e.shippingAfterDiscount;
  const shippingLine = (s: TrueShipping, i: number, child: boolean) => {
    const how = e.lines[i];
    const allocations = how === "allocations" ? [s.discount] : how === "split-allocations" ? [s.discount / 2n, s.discount - s.discount / 2n] : how === "empty-allocations" ? [] : null;
    return {
      ...(child ? { id: `gid://shopify/ShippingLine/${o.n}${i}`, __parentId: id } : {}), title: s.title, originalPriceSet: bag(s.price),
      ...(how === "discounted" ? { discountedPriceSet: bag(s.price - s.discount) } : {}),
      ...(allocations ? { discountAllocations: allocations.map((a) => ({ allocatedAmountSet: bag(a) })) } : {}),
      taxLines: [],
    };
  };
  return [
    {
      id, name: `#${o.n}`, email: `buyer${o.n}@example.com`, processedAt: "2025-10-04T16:20:00Z", createdAt: "2025-10-04T16:20:00Z",
      currencyCode: o.currency, presentmentCurrencyCode: o.currency, taxesIncluded: o.taxesIncluded,
      displayFinancialStatus: t.refunded > 0n ? "PARTIALLY_REFUNDED" : "PAID", displayFulfillmentStatus: "UNFULFILLED", tags: [],
      totalPriceSet: bag(t.total), ...(e.subtotal ? { subtotalPriceSet: bag(t.subtotal) } : {}),
      totalShippingPriceSet: bag(after ? t.shippingPrice - t.shippingDiscount : t.shippingPrice), totalTaxSet: bag(t.tax),
      totalDiscountsSet: bag(after ? t.lineDiscount : t.discount), totalRefundedSet: bag(t.refunded),
      taxLines: t.tax > 0n ? [{ title: "Tax", rate: 0.2, priceSet: bag(t.tax) }] : [], discountCodes: o.code ? [o.code] : [],
      ...(e.layout === "singular" ? { shippingLine: shippingLine(o.shipping[0], 0, false) } : {}),
    },
    ...o.lines.map((l, i) => ({
      id: lineId(i), __parentId: id, title: l.title, name: l.title, sku: `SKU-${l.title}`, quantity: l.quantity, requiresShipping: true, isGiftCard: false,
      originalUnitPriceSet: bag(l.unit), discountAllocations: l.discount > 0n ? [{ allocatedAmountSet: bag(l.discount) }] : [],
      taxLines: l.tax > 0n ? [{ title: "Tax", rate: 0.2, priceSet: bag(l.tax) }] : [],
    })),
    ...(e.layout === "plural" ? o.shipping.map((s, i) => shippingLine(s, i, true)) : []),
    { id: `gid://shopify/OrderTransaction/${o.n}0`, __parentId: id, kind: "SALE", status: "SUCCESS", gateway: "manual", amountSet: bag(t.total), processedAt: "2025-10-04T16:20:00Z" },
    ...o.refunds.map((rf, k) => ({
      id: `gid://shopify/Refund/${o.n}${k}`, __parentId: id, createdAt: "2025-10-10T12:00:00Z", note: `refund ${k}`,
      totalRefundedSet: bag(rf.subtotal + (o.taxesIncluded ? 0n : rf.tax)),
      refundLineItems: { nodes: [{ lineItem: { id: lineId(rf.line) }, quantity: rf.quantity, restockType: "RETURN", subtotalSet: bag(rf.subtotal), totalTaxSet: bag(rf.tax) }] },
      refundShippingLines: { nodes: [] },
    })),
  ];
}

// ---- import API ---------------------------------------------------------------------------------------------------------------------------------

/** The body for POST /admin/v1/orgs/:orgId/orders/import. `knows` lists the fields the receiving code accepts: m1/v1's has no subtotalMinor. */
export function apiBody(c: Case, knows: { subtotalMinor: boolean }): Json {
  const e = c.emission as Extract<Emission, { route: "api" }>;
  const o = c.order;
  const t = totalsOf(o);
  const num = (x: bigint) => Number(x);
  return {
    sourceIdentifier: String(o.n), name: `#${o.n}`, number: o.n, email: `buyer${o.n}@example.com`, currency: o.currency, processedAt: "2025-10-04T16:20:00Z",
    financialStatus: t.refunded > 0n ? "PARTIALLY_REFUNDED" : "PAID",
    ...(e.taxesIncluded ? { taxesIncluded: o.taxesIncluded } : {}),
    lineItems: o.lines.map((l) => ({ title: l.title, quantity: l.quantity, priceMinor: num(l.unit), taxMinor: num(l.tax), ...(e.lineDiscounts ? { discountMinor: num(l.discount) } : {}) })),
    shippingMinor: num(t.shippingPrice), taxMinor: num(t.tax), discountMinor: num(t.discount), totalMinor: num(t.total),
    ...(o.code ? { discountCodes: [o.code] } : {}),
    ...(e.shippingLines === "omitted" ? {} : {
      shippingLines: o.shipping.map((s) => ({ title: s.title, priceMinor: num(s.price), ...(e.shippingLines === "discounted" ? { discountedPriceMinor: num(s.price - s.discount) } : {}) })),
    }),
    ...(e.subtotal && knows.subtotalMinor ? { subtotalMinor: num(t.subtotal) } : {}),
    ...(o.refunds.length ? {
      refunds: o.refunds.map((rf, k) => ({
        sourceId: `${o.n}-r${k}`, amountMinor: num(rf.subtotal + (o.taxesIncluded ? 0n : rf.tax)), createdAt: "2025-10-10T12:00:00Z",
        lineItems: [{ lineIndex: rf.line, quantity: rf.quantity, subtotalMinor: num(rf.subtotal), taxMinor: num(rf.tax), restockType: "RETURN" }],
      })),
    } : {}),
  };
}
