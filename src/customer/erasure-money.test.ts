// A redaction removes the person from their orders and leaves every money figure as it was. An imported order keeps money facts in
// cm__orders.shopify_history (kept return fees, what a refund stated beyond what it paid, the stated subtotal, the lines' own discounts, the tax
// convention, the shipping lines' prices and tax) and the taxes_included attribute says how its prices are read; both held free text too.
// Each surface is read before and after: the order webhook, Admin GraphQL, Admin REST, the refund preview, the orders export and the sales report.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { shops } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { adminGraphql, importOrdersCsv, importShopify, shopifyOrder, webhookOf, type OrderIn } from "../importer/shopify-order-test-support.ts";
import { parseCsvRecords } from "../importer/csv.ts";
import { suggestRefund } from "../orders/refund.ts";
import { ADMIN_TOKEN, orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";
import { salesOverTime } from "../reports/reports.ts";

/** Words typed by hand, each planted where an import keeps them; none may stay in an order's history or attributes. */
const MARK = "Zzyzx";

const base = (over: Partial<OrderIn>): OrderIn => ({
  taxesIncluded: false, lines: [{ unit: "30.00", quantity: 2, tax: "0.00" }], shippingLine: { price: "0.00", tax: "0.00" },
  totalShipping: "0.00", totalDiscounts: "0.00", totalTax: "0.00", total: "60.00", ...over,
});

const ORDERS: Record<string, OrderIn> = {
  // Tax added, one of two units returned for 25.00, 5.00 kept: Shopify's total is 65.00 and the current total 35.00.
  "9601": base({ total: "65.00", subtotal: "60.00", refunds: [{ amount: "25.00", lines: [{ line: 0, quantity: 1, subtotal: "30.00", tax: "0.00", restock: "RETURN" }] }] }),
  // VAT inside, a 6.00 line discount, one unit refunded: subtotal 54.00 then 27.00, shipping 6.00 with its 1.00 VAT.
  "9602": base({ taxesIncluded: true, lines: [{ unit: "30.00", quantity: 2, tax: "9.00", discount: "6.00" }], shippingLine: { price: "6.00", tax: "1.00" },
    totalShipping: "6.00", totalDiscounts: "6.00", totalTax: "10.00", total: "60.00", subtotal: "54.00",
    refunds: [{ amount: "27.00", lines: [{ line: 0, quantity: 1, subtotal: "27.00", tax: "4.50" }] }] }),
  // VAT inside with a 5.00 tip the tax lines do not explain: stored as listed, so its refund preview reads the history's shipping tax lines and refunds.
  "9603": base({ taxesIncluded: true, lines: [{ unit: "30.00", quantity: 2, tax: "10.00" }], shippingLine: { price: "6.00", tax: "1.00" },
    totalShipping: "6.00", totalTax: "11.00", total: "71.00", subtotal: "60.00",
    refunds: [{ amount: "33.00", lines: [{ line: 0, quantity: 1, subtotal: "30.00", tax: "5.00" }], shipping: { subtotal: "3.00", tax: "0.50" } }] }),
  // VAT inside, a unit returned for 3.00, less than its stated VAT: the history holds the tax the refund stated beyond what it paid.
  "9604": base({ taxesIncluded: true, lines: [{ unit: "25.00", quantity: 2, tax: "8.33" }], shippingLine: { price: "6.00", tax: "1.00" },
    totalShipping: "6.00", totalTax: "9.33", total: "78.00", subtotal: "50.00",
    refunds: [{ amount: "3.00", lines: [{ line: 0, quantity: 1, subtotal: "25.00", tax: "4.17", restock: "RETURN" }] }] }),
  // Free shipping counted in the discounts, no stated subtotal: only the shipping line says the discount was the shipping's.
  "9605": base({ lines: [{ unit: "50.00", quantity: 1, tax: "5.00" }], shippingLine: { price: "10.00", discounted: "0.00", tax: "0.00" },
    totalShipping: "10.00", totalDiscounts: "10.00", totalTax: "5.00", total: "55.00" }),
  // A discount that is part the line's own and part the shipping's, with a stated subtotal.
  "9606": base({ lines: [{ unit: "30.00", quantity: 2, tax: "5.40", discount: "6.00" }], shippingLine: { price: "10.00", discounted: "0.00", tax: "0.00" },
    totalShipping: "10.00", totalDiscounts: "16.00", totalTax: "5.40", total: "59.40", subtotal: "54.00" }),
  // VAT inside, shipped, nothing refunded.
  "9607": base({ taxesIncluded: true, lines: [{ unit: "26.88", quantity: 2, tax: "8.96" }], shippingLine: { price: "13.44", tax: "2.24" },
    totalShipping: "13.44", totalTax: "11.20", total: "67.20", subtotal: "53.76", fulfilled: true }),
  // The same discounts, but the shipping line does not state its price after them: only the stated subtotal says which were the lines'.
  "9609": base({ lines: [{ unit: "30.00", quantity: 2, tax: "5.40", discount: "6.00" }], shippingLine: { price: "10.00", discounted: null, tax: "0.00" },
    totalShipping: "10.00", totalDiscounts: "16.00", totalTax: "5.40", total: "59.40", subtotal: "54.00" }),
  // Partly paid, 20.00 of the 60.00 still owed (records() says so): the export's Financial Status and Outstanding Balance.
  "9608": base({}),
};

/** The bulk records of one order, with words typed by hand wherever the file takes them. */
function records(n: string, f: OrderIn): Json[] {
  const out = shopifyOrder(Number(n), f) as Json[];
  for (const r of out) {
    const id = String(r.id);
    for (const t of (r.taxLines ?? []) as Json[]) t.title = `${MARK} tax`;
    if (id.includes("/ShippingLine/")) r.title = `${MARK} courier`;
    if (id.includes("/OrderTransaction/")) r.gateway = `${MARK} bank`;
    if (id.includes("/Refund/")) r.note = `${MARK} refund note`;
    if (id.includes("/Fulfillment/")) r.trackingInfo = [{ company: `${MARK} post`, number: `${MARK}123`, url: `https://track.example/${MARK}` }];
    if (id.includes("/Order/")) {
      r.sourceName = `${MARK} till`;
      r.note = `${MARK} order note`;
      r.tags = [`${MARK} tag`];
      r.discountApplications = { nodes: [{ __typename: "ManualDiscountApplication", title: `${MARK} goodwill`, targetType: "LINE_ITEM", allocationMethod: "ACROSS", value: { amount: "1.00" } }] };
    }
    if (n === "9608") {
      const owed = (amount: string) => ({ shopMoney: { amount, currencyCode: "USD" }, presentmentMoney: { amount, currencyCode: "USD" } });
      if (id.includes("/Order/")) Object.assign(r, { displayFinancialStatus: "PARTIALLY_PAID", totalOutstandingSet: owed("20.00") });
      if (id.includes("/OrderTransaction/")) r.amountSet = owed("40.00");
    }
  }
  return out;
}

/**
 * Orders through the import API, their refund ids typed as a source would type them (no gid): #9610 listed with its tax inside, so its refund
 * preview reads the history's refunds; #9611 a returned unit with a fee kept, so the history holds what that refund stated beyond what it paid.
 */
const apiOrder = (n: string, over: Json): Json => ({
  sourceIdentifier: `desk-${n}`, name: `#${n}`, email: `buyer${n}@example.com`, currency: "USD", processedAt: "2025-10-04T16:20:00Z",
  financialStatus: "PARTIALLY_REFUNDED", taxesIncluded: true, shippingMinor: 600,
  shippingLines: [{ title: `${MARK} courier`, priceMinor: 600, discountedPriceMinor: 600, taxLines: [{ title: `${MARK} tax`, rate: 0.2, amountMinor: 100 }] }], ...over,
});
const line = (priceMinor: number, taxMinor: number) => ({ title: "Item", quantity: 2, priceMinor, taxMinor, taxLines: [{ title: `${MARK} tax`, rate: 0.2, amountMinor: taxMinor }] });
const API_ORDERS = [
  // Re-import needs the buyer's payment amount to verify the refund above the shop-currency capture.
  apiOrder("9613", { financialStatus: "REFUNDED", lineItems: [line(3000, 1000)], taxMinor: 1100, totalMinor: 6600,
    presentmentCurrency: "GBP", presentmentTotalMinor: 5100,
    transactions: [{ sourceId: MARK, kind: "SALE", status: "SUCCESS", amountMinor: 6600, currency: "USD", presentmentCurrency: "GBP", presentmentAmountMinor: 5100 }],
    refunds: [{ sourceId: "desk refund 9", amountMinor: 6615, presentmentCurrency: "GBP", presentmentAmountMinor: 5100 }] }),
  apiOrder("9610", { lineItems: [line(3000, 1000)], taxMinor: 1100, totalMinor: 7100, refunds: [{ sourceId: "desk refund 7", amountMinor: 3300, note: `${MARK} note`,
    createdAt: "2025-10-10T12:00:00Z", shippingMinor: 300, shippingTaxMinor: 50, lineItems: [{ lineIndex: 0, quantity: 1, subtotalMinor: 3000, taxMinor: 500 }] }] }),
  apiOrder("9611", { lineItems: [line(2500, 833)], taxMinor: 933, totalMinor: 7800, refunds: [{ sourceId: "desk refund 8", amountMinor: 300,
    lineItems: [{ lineIndex: 0, quantity: 1, subtotalMinor: 2500, taxMinor: 417, restockType: "RETURN" }] }] }),
];
/** An order from Shopify's orders CSV, refunded in part: the import names its refund itself (`<id>:csv-refund`). */
const CSV = [
  "Name,Email,Currency,Created at,Financial Status,Subtotal,Shipping,Taxes,Total,Tax 1 Name,Tax 1 Value,Shipping Method,Refunded Amount,Lineitem name,Lineitem quantity,Lineitem price",
  `#9612,buyer9612@example.com,USD,2025-10-04 16:20:00 +0000,partially_refunded,60.00,6.00,6.00,72.00,${MARK} tax,6.00,${MARK} courier,12.00,Item,2,30.00`,
].join("\n");
const IMPORTED = [...Object.keys(ORDERS), "9610", "9611", "9612", "9613"].map((n) => `#${n}`);

/** A line id the order does not have. */
const NO_LINE = "00000000-0000-0000-0000-000000000001";
/** Entries no reader can use: a word where an amount belongs, an amount missing, and no object at all. */
const JUNK: unknown[] = [{ title: MARK, rate: MARK, amountMinor: MARK, priceMinor: MARK }, { title: MARK }, MARK, [MARK]];
/**
 * What no import writes, put into an order's history just before the redaction: keys nobody has decided about, refund ids no refund row holds,
 * and entries without the values their readers need. None of it carries money, so no figure may move when it is removed.
 */
function plant(history: Json): Json {
  const h = structuredClone(history);
  // Into a list with entries only: a list of nothing but junk is removed, and the export made before would still show it empty.
  const add = (list: unknown, ...entries: unknown[]) => (Array.isArray(list) && list.length ? [...list, ...entries] : list);
  h.mystery = `${MARK} mystery`;
  for (const stated of Object.values(h.statedBeyondPaid ?? {}) as Json[]) stated.lines = { ...stated.lines, [NO_LINE]: 0 };
  h.statedBeyondPaid = { ...h.statedBeyondPaid, [`shopify:refund:${MARK} key`]: { shipping: 0, tax: 0, lines: {} } };
  const real = h.refunds?.[0];
  if (real) real.lineItems = add(real.lineItems, ...JUNK, { lineIndex: 0, quantity: 1, subtotalMinor: MARK, taxMinor: 0 });
  h.refunds = add(h.refunds, { sourceId: `${MARK} id`, amountMinor: 0 }, { amountMinor: 0 }, ...JUNK, ...(real ? [{ sourceId: real.sourceId, amountMinor: MARK }] : []));
  h.taxLines = add(h.taxLines, ...JUNK);
  if (h.shippingLines?.[0]) Object.assign(h.shippingLines[0], { courierNote: `${MARK} deep`, taxLines: add(h.shippingLines[0].taxLines, ...JUNK) });
  h.shippingLines = add(h.shippingLines, ...JUNK);
  if (h.lineItems?.[0]) Object.assign(h.lineItems[0], { engraving: `${MARK} deep`, taxLines: add(h.lineItems[0].taxLines, ...JUNK) });
  return h;
}

/** What of a body names the person, or is the row's own bookkeeping: left out of the comparison. Everything else must not move. */
const PERSONAL = new Set([
  "email", "contact_email", "phone", "customer", "billing_address", "shipping_address", "destination", "note", "note_attributes", "updated_at",
  // The channel the file named (free text), which a redaction removes with the rest of the history.
  "source_name",
  "shippingAddress", "billingAddress", "attributes", "shopifyHistory", "updatedAt", "version", "customerName", "customerId", "timeline",
  // A refund's reason, which a redaction replaces.
  "reason",
]);
const strip = (value: unknown): unknown => (Array.isArray(value) ? value.map(strip) : value && typeof value === "object"
  ? Object.fromEntries(Object.entries(value).filter(([key]) => !PERSONAL.has(key)).map(([key, v]) => [key, strip(v)])) : value);

const SET = "{ shopMoney { amount } presentmentMoney { amount } }";
const GRAPHQL = `query($id: ID!) { order(id: $id) {
  totalPriceSet ${SET} currentTotalPriceSet ${SET} subtotalPriceSet ${SET} currentSubtotalPriceSet ${SET} totalTaxSet ${SET}
  totalDiscountsSet ${SET} totalShippingPriceSet ${SET} totalRefundedSet ${SET}
  lineItems(first: 10) { nodes { quantity originalUnitPriceSet ${SET} originalTotalSet ${SET} discountedTotalSet ${SET} totalDiscountSet ${SET} discountedUnitPriceSet ${SET} } }
  refunds { totalRefundedSet ${SET} refundLineItems(first: 10) { nodes { quantity subtotalSet ${SET} totalTaxSet ${SET} } }
    refundShippingLines(first: 5) { nodes { subtotalAmountSet ${SET} taxAmountSet ${SET} } } orderAdjustments(first: 5) { nodes { amountSet ${SET} taxAmountSet ${SET} } } }
} }`;

/** The export's columns that name the person, or that the redaction is known to change: the rest of each row must not move. */
const PERSONAL_COLUMN = /^(Email|Notes|Note Attributes|Phone|Accepts Marketing|Payment Method|Payment Reference|Payment ID|Payment References|Source|Tax \d Name|Archway History|(Billing|Shipping) .+)$/;
/** The history cell's entries that hold words typed by hand or are worked out from the stored rows once those words are gone. */
const PERSONAL_HISTORY = new Set(["title", "note", "email", "phone", "shippingAddress", "billingAddress", "shippingTitle", "transactions", "discountApplications", "fulfillments", "sourceName"]);
const stripHistory = (value: unknown, key = ""): unknown => (Array.isArray(value) ? value.map((v) => stripHistory(v, key)) : value && typeof value === "object"
  ? Object.fromEntries(Object.entries(value)
    // A line's own source id is free text in the import API and goes; a refund's is the id its stored row already holds, and stays.
    .filter(([k]) => !PERSONAL_HISTORY.has(k) && !(key === "lineItems" && k === "sourceId"))
    .map(([k, v]) => [k, stripHistory(v, k)])) : value);

describe("a redaction keeps every money figure of the person's orders", () => {
  let w: OrderWorld;
  const names = [...IMPORTED, "native"];
  const ids = new Map<string, { id: string; legacy: string; number: number; customer: string }>();
  const before_ = new Map<string, Awaited<ReturnType<typeof surfaces>>>();
  const after_ = new Map<string, Awaited<ReturnType<typeof surfaces>>>();
  let beforeShop: Awaited<ReturnType<typeof shopWide>>;
  let afterShop: Awaited<ReturnType<typeof shopWide>>;

  const api = (path: string) => `/admin/v1/orgs/${w.shop.orgId}${path}`;
  const owner = { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } };

  async function surfaces(name: string) {
    const o = ids.get(name)!;
    const rest = (await w.ok("GET", `/orders/${o.number}`, undefined)) as Json;
    const lines = (await w.t.pool.query(`select l.id, l.quantity - coalesce((select sum(rl.quantity) from base.cm__refund_lines rl where rl.org_id = l.org_id and rl.order_line_id = l.id), 0)::int left
      from base.cm__order_lines l where l.org_id = $1 and l.order_id = $2 order by l.shopify_line_position nulls last, l.id`, [w.shop.orgId, o.id])).rows as { id: string; left: number }[];
    const preview = (await suggestRefund(w.db, w.shop.orgId, String(o.number), {
      refundLineItems: lines.filter((l) => l.left > 0).map((l) => ({ lineItemId: l.id, quantity: l.left, restockType: "NO_RESTOCK" as const, locationId: null })),
      shipping: { fullRefund: true },
    })).suggestedRefund;
    return {
      webhook: strip(await webhookOf(w, o.legacy)) as Json,
      graphql: (await adminGraphql(w, GRAPHQL, { id: `gid://shopify/Order/${o.legacy}` })).order as Json,
      rest: strip(rest) as Json,
      preview: preview as unknown as Json,
    };
  }

  async function shopWide() {
    const res = await w.app.request(api("/orders/export.csv"), owner);
    assert.equal(res.status, 200);
    // A row that cannot be written ends the stream with an error, for every order of the shop.
    const csv = await res.text().catch((e: Error) => `the export failed: ${e.message}`);
    const listed = (await w.ok("GET", "/orders?sort=total_desc&limit=50", undefined)) as Json;
    const report = await salesOverTime(w.db, w.shop.orgId, { from: "2025-10-01", to: "2026-12-31", interval: "day", timezone: "UTC" });
    return { csv, listed: strip(listed) as Json, report };
  }

  const rowsOf = (csv: string) => parseCsvRecords(csv).records.map((r) => ({
    columns: Object.fromEntries(Object.entries(r).filter(([k]) => !PERSONAL_COLUMN.test(k))),
    history: r["Archway History"] ? stripHistory(JSON.parse(r["Archway History"])) : null,
  }));

  before(async () => {
    w = await orderWorld("erasemoney");
    // A native order whose cart said its prices hold the tax, beside a gift message of the buyer's. Placed first: the import makes the shop a USD one.
    const placed = await w.place([{ variant: w.shop.A, quantity: 2 }], { email: "native.buyer@example.com" });
    await w.t.pool.query("update base.cm__orders set attributes = $3::jsonb where org_id = $1 and id = $2",
      [w.shop.orgId, placed.id, JSON.stringify([{ key: "gift_message", value: `${MARK} gift` }, { key: "taxes_included", value: "true" }, { key: "taxes_included", value: `${MARK} yes` }])]);
    await importShopify(w, Object.entries(ORDERS).flatMap(([n, f]) => records(n, f)));
    for (const body of API_ORDERS) await w.ok("POST", "/orders/import", body, 201);
    await importOrdersCsv(w, CSV);
    for (const name of names) {
      const [row] = (await w.t.pool.query(`select id, legacy_id::text legacy, number, customer_id customer from base.cm__orders where org_id = $1 and ${name === "native" ? "source is null and id = $2" : "display_name = $2"}`,
        [w.shop.orgId, name === "native" ? placed.id : name])).rows;
      assert.ok(row, `${name} is there`);
      ids.set(name, row);
    }
    for (const name of names) before_.set(name, await surfaces(name));
    beforeShop = await shopWide();
    for (const { id, history } of (await w.t.pool.query("select id, shopify_history history from base.cm__orders where org_id = $1 and source = 'shopify'", [w.shop.orgId])).rows) {
      await w.t.pool.query("update base.cm__orders set shopify_history = $2::jsonb, attributes = attributes || $3::jsonb where id = $1",
        [id, JSON.stringify(plant(history)), JSON.stringify([{ key: "gift_message", value: `${MARK} gift` }])]);
    }
    for (const name of names) await w.ok("POST", `/customers/${ids.get(name)!.customer}/privacy/redact`, { by: "mike", force: true });
    for (const name of names) after_.set(name, await surfaces(name));
    afterShop = await shopWide();
  });
  after(async () => { await settleBackgroundEmails(); await w?.done(); });

  test("the figures the redaction is measured against are Shopify's", () => {
    const hook = (name: string) => before_.get(name)!.webhook;
    assert.equal(hook("#9601").current_total_price, "35.00");
    assert.deepEqual([hook("#9602").subtotal_price, hook("#9602").current_subtotal_price, hook("#9602").total_shipping_price_set.presentment_money.amount], ["54.00", "27.00", "6.00"]);
  });

  for (const name of names) {
    for (const surface of ["webhook", "graphql", "rest", "preview"] as const) {
      test(`${name}: ${surface} is the same`, () => {
        assert.deepEqual(after_.get(name)![surface], before_.get(name)![surface]);
      });
    }
  }

  test("the orders export of the redacted shop answers whole", () => {
    assert.equal(afterShop.csv.split("\r\n")[0], beforeShop.csv.split("\r\n")[0]);
  });
  test("the orders export is the same, but for what names the person", () => {
    assert.deepEqual(rowsOf(afterShop.csv), rowsOf(beforeShop.csv));
  });
  test("the list sorted by total and the sales report are the same", () => {
    assert.deepEqual(afterShop.listed, beforeShop.listed);
    assert.deepEqual(afterShop.report, beforeShop.report);
  });

  test("no word typed by hand stays in an order's history or attributes", async () => {
    const rows = (await w.t.pool.query("select display_name name, coalesce(shopify_history::text, '') history, attributes::text attributes, note, email from base.cm__orders where org_id = $1", [w.shop.orgId])).rows;
    assert.equal(rows.length, names.length);
    for (const r of rows) {
      for (const planted of [MARK, NO_LINE]) assert.equal(`${r.history}${r.attributes}`.includes(planted), false, `${r.name}: ${r.history} ${r.attributes}`);
      assert.equal(r.note, null);
      assert.match(r.email, /@redacted\.invalid$/);
    }
  });

  test("the redacted export imports again, and imports to the same money as the export made before", async () => {
    /** Each order's stored money, in a shop that imported the file. */
    const imported = async (tag: string, csv: string) => {
      const other = await orderWorld(tag);
      try {
        await other.db.update(shops).set({ currency: "USD", country: "US" }).where(eq(shops.orgId, other.shop.orgId));
        await importOrdersCsv(other, csv);
        const rows = (await other.t.pool.query(`select legacy_id::text legacy, display_name name, subtotal_minor::text subtotal, discount_minor::text discount, shipping_minor::text shipping,
          shipping_tax_minor::text "shippingTax", tax_minor::text tax, total_minor::text total, captured_minor::text captured, refunded_minor::text refunded, taxes_included "taxOut"
          from base.cm__orders where org_id = $1 order by display_name`, [other.shop.orgId])).rows as Json[];
        return await Promise.all(rows.map(async ({ legacy, ...stored }) => {
          const hook = await webhookOf(other, legacy);
          return { ...stored, hook: [hook.total_price, hook.current_total_price, hook.subtotal_price, hook.current_subtotal_price, hook.total_tax, hook.current_total_tax, hook.total_discounts, hook.taxes_included] };
        }));
      } finally {
        await settleBackgroundEmails();
        await other.done();
      }
    };
    // The native order is left out: it has no history, and its export is compared above.
    const importedOnly = (csv: string) => {
      const [header, ...rest] = csv.split("\r\n");
      const keep = new Set(IMPORTED);
      return [header, ...rest.filter((line) => keep.has(line.split(",")[0].replaceAll('"', "")))].join("\r\n");
    };
    const was = await imported("erasemoneyb", importedOnly(beforeShop.csv));
    assert.equal(was.length, IMPORTED.length);
    assert.deepEqual(await imported("erasemoneyc", importedOnly(afterShop.csv)), was);
  });
});
