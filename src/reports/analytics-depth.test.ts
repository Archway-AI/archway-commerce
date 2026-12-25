import assert from "node:assert/strict";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { world, type World } from "../bundles/test-support.ts";
import { seedShop, setTestOnHand } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { isPolicyViolation, restrictedTestDatabase } from "../db/rls-test-support.ts";
import { customReports, events, inventoryLevels, orderLines, orders, products, refundLines, refunds, variants } from "../db/schema.ts";
import { parseCsvRecords } from "../importer/csv.ts";
import { parseCustomSpec, runCustomReport } from "./custom.ts";
import { rateBps } from "./reports.ts";

const RANGE = "from=2026-03-01&to=2026-03-10";
const spec = (over: Record<string, unknown> = {}) => ({
  dimensions: [], metrics: ["orders"], filters: [], dateRange: { preset: "custom", from: "2026-03-01", to: "2026-03-10" }, ...over,
});

describe("conversion funnel, COGS profit, sell-through and custom reports", () => {
  let w: World;
  let orgId: string;
  let other: Awaited<ReturnType<typeof seedShop>>;
  const ids = {} as Record<string, string>;

  const get = async (path: string) => {
    const res = await w.api("GET", "/reports/" + path);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  };
  const run = async (dataset: string, s: Record<string, unknown>) => {
    const res = await w.api("POST", "/reports/custom/run", { dataset, spec: s });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  };

  before(async () => {
    w = await world("analyticsdepth");
    const { db } = w.t;
    orgId = w.shop.orgId;
    other = await seedShop(db);
    const [tee] = await db.select().from(products).where(eq(products.orgId, orgId));
    // Tee/Small (A) costs 800, Tee/Large (B) has no cost and no sales. Hat/H costs 200. Mug/M has no cost.
    await db.update(variants).set({ costMinor: 800n }).where(eq(variants.id, w.shop.A.id));
    const product = async (title: string, legacy: bigint, price: bigint, cost: bigint | null, stock: number) => {
      const productId = randomUUIDv7(), variantId = randomUUIDv7();
      await db.insert(products).values({ orgId, id: productId, legacyId: legacy, handle: title.toLowerCase(), title });
      await db.insert(variants).values({ orgId, id: variantId, legacyId: legacy + 1n, productId, title: "Default", position: 1, priceMinor: price, currency: "CAD", costMinor: cost });
      await db.insert(inventoryLevels).values({ orgId, variantId, locationId: w.shop.locationId, onHand: 0 });
      await setTestOnHand(db, orgId, variantId, w.shop.locationId, stock);
      return { productId, variantId };
    };
    const hat = await product("Hat", 200n, 500n, 200n, 20);
    const mug = await product("Mug", 300n, 1000n, null, 0);
    Object.assign(ids, { tee: tee.id, hat: hat.productId, mug: mug.productId, hatV: hat.variantId, mugV: mug.variantId });

    const order = (number: number, at: string, over: Partial<typeof orders.$inferInsert> = {}): typeof orders.$inferInsert => ({
      orgId, number, id: randomUUID(), legacyId: BigInt(number), email: `b${number}@example.com`, placedAt: new Date(at), currency: "CAD",
      financialStatus: "paid", stripeCheckoutSessionId: randomUUID(), subtotalMinor: 0n, shippingMinor: 500n, totalMinor: 500n, stripeAmountTotalMinor: over.totalMinor ?? 500n, ...over,
    });
    const o1 = order(1, "2026-03-02T12:00Z", { subtotalMinor: 6000n, totalMinor: 6500n, stripeAmountTotalMinor: 6500n });
    const o2 = order(2, "2026-03-05T12:00Z", { subtotalMinor: 5000n, totalMinor: 5500n, stripeAmountTotalMinor: 5500n });
    const o3 = order(3, "2026-03-09T12:00Z", { subtotalMinor: 1000n, discountMinor: 100n, totalMinor: 1400n, stripeAmountTotalMinor: 1400n });
    const cancelled = order(4, "2026-03-04T12:00Z", { status: "cancelled", subtotalMinor: 20000n, totalMinor: 20500n });
    const foreign = order(5, "2026-03-04T12:00Z", { orgId: other.orgId, subtotalMinor: 777n, totalMinor: 1277n });
    const outside = order(6, "2026-04-04T12:00Z", { subtotalMinor: 500n, totalMinor: 1000n });
    await db.insert(orders).values([o1, o2, o3, cancelled, foreign, outside]);
    const line = (o: { id?: string; orgId?: string }, variantId: string, productId: string, title: string, qty: number, price: bigint, discount = 0n) => ({
      orgId: o.orgId!, id: randomUUID(), orderId: o.id!, variantId, productId, productTitle: title, variantTitle: "Default", quantity: qty, unitPriceMinor: price, discountMinor: discount,
    });
    const lines = {
      a1: line(o1, w.shop.A.id, tee.id, "Tee", 2, 2000n), h1: line(o1, hat.variantId, hat.productId, "Hat", 4, 500n),
      m2: line(o2, mug.variantId, mug.productId, "Mug", 3, 1000n), a2: line(o2, w.shop.A.id, tee.id, "Tee", 1, 2000n),
      h3: line(o3, hat.variantId, hat.productId, "Hat", 2, 500n, 100n),
      ax: line(cancelled, w.shop.A.id, tee.id, "Tee", 10, 2000n),
      f: line(foreign, w.shop.A.id, tee.id, "Tee", 1, 777n),
    };
    await db.insert(orderLines).values(Object.values(lines));
    // One unit of Hat comes back from order 1, refunded 500 on 2026-03-06.
    const refundId = randomUUID();
    await db.insert(refunds).values({ orgId, id: refundId, orderId: o1.id!, amountMinor: 500n, status: "succeeded", createdAt: new Date("2026-03-06T12:00Z") });
    await db.insert(refundLines).values({ orgId, refundId, orderId: o1.id!, orderLineId: lines.h1.id, quantity: 1, amountMinor: 500n });

    let e = 0;
    const ev = (session: string, name: string, at: string, context: Record<string, unknown> = {}) => ({
      orgId, id: randomUUID(), eventId: `e${++e}`, name, source: "browser" as const, sessionId: session, occurredAt: new Date(at), context, data: {},
    });
    await db.insert(events).values([
      ev("s1", "page_viewed", "2026-03-02T10:00Z"), ev("s1", "product_added_to_cart", "2026-03-02T10:01Z"), ev("s1", "checkout_started", "2026-03-02T10:02Z"),
      ev("s2", "page_viewed", "2026-03-02T11:00Z"), ev("s2", "product_added_to_cart", "2026-03-02T11:01Z"), ev("s2", "checkout_started", "2026-03-02T11:02Z"),
      ev("s3", "page_viewed", "2026-03-02T12:00Z"), ev("s3", "product_added_to_cart", "2026-03-02T12:01Z"), ev("s3", "checkout_started", "2026-03-02T12:02Z"),
      ev("bot", "page_viewed", "2026-03-02T13:00Z", { navigator: { userAgent: "Googlebot/2.1 (+http://www.google.com/bot.html)" } }),
      ev("s5", "page_viewed", "2026-03-05T10:00Z"),
      { ...ev("o1", "page_viewed", "2026-03-04T10:00Z"), orgId: other.orgId },
    ]);
  });
  after(async () => { await w.t.drop(); });

  test("rateBps rounds half up and never divides by zero", () => {
    assert.equal(rateBps(1, 3), 3333);
    assert.equal(rateBps(2, 3), 6667);
    assert.equal(rateBps(5, 0), null);
    assert.equal(rateBps(0, 4), 0);
  });

  describe("conversion funnel", () => {
    test("counts bot-free session stages and completed orders with stage drop-off", async () => {
      const r = await get("conversion-funnel?" + RANGE);
      assert.deepEqual(r.totals, {
        sessions: 4, added_to_cart: 3, reached_checkout: 3, completed_orders: 3,
        add_to_cart_bps: 7500, cart_to_checkout_bps: 10000, checkout_to_purchase_bps: 10000, conversion_bps: 7500,
      });
      assert.deepEqual(r.stages.map((s: { stage: string; count: number; drop_off_bps: number | null }) => [s.stage, s.count, s.drop_off_bps]), [
        ["sessions", 4, null], ["added_to_cart", 3, 2500], ["reached_checkout", 3, 0], ["completed_orders", 3, 0],
      ]);
    });

    test("the daily series is zero-safe: a stage with no previous stage has a null rate", async () => {
      const r = await get("conversion-funnel?" + RANGE);
      const byDate = Object.fromEntries(r.rows.map((x: { date: string }) => [x.date, x]));
      assert.equal(byDate["2026-03-02"].sessions, 3);
      assert.equal(byDate["2026-03-02"].completed_orders, 1);
      assert.equal(byDate["2026-03-05"].added_to_cart, 0);
      assert.equal(byDate["2026-03-05"].add_to_cart_bps, 0);
      assert.equal(byDate["2026-03-05"].cart_to_checkout_bps, null);
      assert.equal(byDate["2026-03-05"].checkout_to_purchase_bps, null);
      assert.equal(byDate["2026-03-09"].sessions, 0);
      assert.equal(byDate["2026-03-09"].conversion_bps, null);
      const empty = await get("conversion-funnel?from=2025-01-01&to=2025-01-02");
      assert.deepEqual(empty.rows, []);
      assert.equal(empty.totals.conversion_bps, null);
      assert.ok(empty.stages.every((s: { count: number; rate_from_sessions_bps: number | null }) => s.count === 0 && s.rate_from_sessions_bps === null));
    });

    test("interval=total gives one row, and the CSV matches the JSON", async () => {
      const r = await get("conversion-funnel?interval=total&" + RANGE);
      assert.equal(r.rows.length, 1);
      assert.equal(r.rows[0].sessions, 4);
      const csv = await w.apiRaw("GET", "/reports/conversion-funnel.csv?" + RANGE);
      assert.equal(csv.status, 200);
      assert.match(csv.contentType ?? "", /text\/csv/);
      const { records } = parseCsvRecords(csv.text);
      assert.equal(records.length, 3);
      assert.deepEqual(records[0], {
        date: "2026-03-02", sessions: "3", added_to_cart: "3", reached_checkout: "3", completed_orders: "1",
        add_to_cart_bps: "10000", cart_to_checkout_bps: "10000", checkout_to_purchase_bps: "3333", conversion_bps: "3333",
      });
      assert.equal(csv.text, (await w.apiRaw("GET", "/reports/conversion-funnel?format=csv&" + RANGE)).text);
    });
  });

  describe("profit by product", () => {
    test("costed products get COGS, profit and margin; an uncosted one gets nulls, not a 100% margin", async () => {
      const r = await get("profit-by-product?" + RANGE);
      const by = Object.fromEntries(r.rows.map((x: { product_title: string }) => [x.product_title, x]));
      assert.equal(by.Tee.net_sales, 6000);
      assert.equal(by.Tee.cogs, 2400);
      assert.equal(by.Tee.gross_profit, 3600);
      assert.equal(by.Tee.gross_margin_bps, 6000);
      assert.equal(by.Tee.cost_recorded, true);
      // Hat: 5 net units; net 3000 - 100 discount - 500 returned = 2400; cost 200 on the 6 units ordered.
      assert.equal(by.Hat.units_sold, 5);
      assert.equal(by.Hat.net_sales, 2400);
      assert.equal(by.Hat.cogs, 1200);
      assert.equal(by.Hat.gross_profit, 1200);
      assert.equal(by.Hat.gross_margin_bps, 5000);
      assert.equal(by.Mug.net_sales, 3000);
      assert.equal(by.Mug.cost_recorded, false);
      assert.equal(by.Mug.cost_minor, null);
      assert.equal(by.Mug.cogs, null);
      assert.equal(by.Mug.gross_profit, null);
      assert.equal(by.Mug.gross_margin_bps, null);
      assert.equal(by.Mug.units_uncosted, 3);
      assert.equal(r.rows.at(-1).product_title, "Mug", "uncosted products sort last");
    });

    test("totals leave uncosted sales out of profit and margin and reconcile to the sales report", async () => {
      const r = await get("profit-by-product?" + RANGE);
      assert.deepEqual(r.totals, {
        units_sold: 11, net_sales: 11400, costed_net_sales: 8400, uncosted_net_sales: 3000, uncosted_products: 1,
        cogs: 3600, gross_profit: 4800, gross_margin_bps: 5714,
      });
      assert.equal(r.reconciliation.reconciles, true);
      const sales = await get("sales-over-time?interval=total&" + RANGE);
      assert.equal(sales.totals.net_sales, r.totals.net_sales);
      assert.deepEqual(await get("profit-by-product?from=2025-01-01&to=2025-01-02").then((x) => x.totals.gross_margin_bps), null);
    });

    test("CSV carries the money as decimals and an empty profit for the uncosted product", async () => {
      const csv = await w.apiRaw("GET", "/reports/profit-by-product.csv?" + RANGE);
      const { records } = parseCsvRecords(csv.text);
      const hat = records.find((r) => r.product_title === "Hat")!;
      assert.equal(hat.net_sales, "24.00");
      assert.equal(hat.gross_profit, "12.00");
      assert.equal(hat.gross_margin_bps, "5000");
      const mug = records.find((r) => r.product_title === "Mug")!;
      assert.equal(mug.cost_recorded, "false");
      assert.equal(mug.cogs, "");
      assert.equal(mug.gross_profit, "");
      assert.equal(mug.gross_margin_bps, "");
    });
  });

  describe("inventory sell-through", () => {
    test("sell-through, average daily units and days of inventory remaining per variant", async () => {
      const r = await get("inventory-sell-through?" + RANGE);
      assert.equal(r.days, 10);
      const by = Object.fromEntries(r.rows.map((x: { product_title: string; variant_title: string }) => [`${x.product_title}/${x.variant_title}`, x]));
      assert.deepEqual(
        { ...by["Tee/Small"], variant_id: undefined },
        { variant_id: undefined, product_title: "Tee", variant_title: "Small", sku: null, starting_inventory: 8, units_sold: 3, ending_inventory: 5, on_hand: 5, sell_through_bps: 3750, avg_daily_units: 0.3, days_of_inventory_remaining: 16.7 },
      );
      assert.equal(by["Hat/Default"].units_sold, 5);
      assert.equal(by["Hat/Default"].sell_through_bps, 2000);
      assert.equal(by["Hat/Default"].days_of_inventory_remaining, 40);
      assert.equal(by["Mug/Default"].sell_through_bps, 10000);
      assert.equal(by["Mug/Default"].days_of_inventory_remaining, 0);
      // No sales: a rate of 0, and no days figure (null, never Infinity).
      assert.equal(by["Tee/Large"].units_sold, 0);
      assert.equal(by["Tee/Large"].sell_through_bps, 0);
      assert.equal(by["Tee/Large"].days_of_inventory_remaining, null);
      assert.deepEqual(r.totals, {
        starting_inventory: 8 + 25 + 3 + 10, units_sold: 11, ending_inventory: 35, on_hand: 35, sell_through_bps: 2391, avg_daily_units: 1.1, days_of_inventory_remaining: 31.8,
        units_sold_without_stock_level: 0,
      });
    });

    test("a period with no sales has null days remaining and a null rate for an empty shelf", async () => {
      const r = await get("inventory-sell-through?from=2025-01-01&to=2025-01-10");
      assert.equal(r.totals.units_sold, 0);
      assert.equal(r.totals.days_of_inventory_remaining, null);
      assert.equal(r.totals.sell_through_bps, 0);
    });

    test("CSV and catalog entries exist for all three reports", async () => {
      const csv = await w.apiRaw("GET", "/reports/inventory-sell-through.csv?" + RANGE);
      const { records } = parseCsvRecords(csv.text);
      const hat = records.find((r) => r.product_title === "Hat")!;
      assert.equal(hat.sell_through_bps, "2000");
      assert.equal(hat.days_of_inventory_remaining, "40");
      assert.equal(records.find((r) => r.variant_title === "Large")!.days_of_inventory_remaining, "");
      const catalog = (await w.api("GET", "/reports")).body;
      for (const slug of ["conversion-funnel", "profit-by-product", "inventory-sell-through"]) {
        const def = catalog.reports.find((r: { slug: string }) => r.slug === slug);
        assert.equal(def.endpoint, "/reports/" + slug);
        assert.equal(def.csvEndpoint, def.endpoint + ".csv");
        assert.equal((await w.api("GET", def.endpoint + "?from=2026-02-30")).status, 400);
      }
    });
  });

  describe("custom reports", () => {
    test("the fields endpoint lists what a builder may pick", async () => {
      const r = (await w.api("GET", "/reports/custom/fields")).body;
      assert.deepEqual(r.datasets.map((d: { dataset: string }) => d.dataset), ["sales", "orders", "products", "inventory"]);
      assert.ok(r.datasets[0].metrics.some((m: { key: string }) => m.key === "gross_profit"));
      assert.equal(r.limits.rows, 1000);
    });

    test("an ad-hoc sales run per day, and its totals match the built-in sales report", async () => {
      const metrics = ["orders", "units_sold", "gross_sales", "discounts", "returns", "net_sales", "shipping", "taxes", "total_sales", "average_order_value", "gross_profit"];
      const day = await run("sales", spec({ dimensions: ["day"], metrics }));
      assert.deepEqual(day.rows, [
        { day: "2026-03-02", orders: 1, units_sold: 5, gross_sales: 6000, discounts: 0, returns: 500, net_sales: 5500, shipping: 500, taxes: 0, total_sales: 6000, average_order_value: 6000, gross_profit: 3100 },
        { day: "2026-03-05", orders: 1, units_sold: 4, gross_sales: 5000, discounts: 0, returns: 0, net_sales: 5000, shipping: 500, taxes: 0, total_sales: 5500, average_order_value: 5500, gross_profit: 1200 },
        { day: "2026-03-09", orders: 1, units_sold: 2, gross_sales: 1000, discounts: 100, returns: 0, net_sales: 900, shipping: 500, taxes: 0, total_sales: 1400, average_order_value: 1400, gross_profit: 500 },
      ]);
      const total = (await run("sales", spec({ metrics }))).rows[0];
      const built = (await get("sales-over-time?interval=total&" + RANGE)).totals;
      for (const k of ["orders", "units_sold", "gross_sales", "discounts", "returns", "net_sales", "shipping", "taxes", "total_sales"]) assert.equal(total[k], built[k], k);
      assert.equal(total.gross_profit, 4800);
      assert.equal(total.gross_profit, (await get("profit-by-product?" + RANGE)).totals.gross_profit, "custom profit agrees with the profit report");
    });

    test("products and inventory datasets, with null profit for uncosted products", async () => {
      const p = await run("products", spec({ dimensions: ["product_title"], metrics: ["orders", "units_sold", "net_sales", "gross_profit"], sortBy: "net_sales" }));
      assert.deepEqual(p.rows, [
        { product_title: "Tee", orders: 2, units_sold: 3, net_sales: 6000, gross_profit: 3600 },
        { product_title: "Mug", orders: 1, units_sold: 3, net_sales: 3000, gross_profit: null },
        { product_title: "Hat", orders: 2, units_sold: 5, net_sales: 2400, gross_profit: 1200 },
      ].sort((a, b) => b.net_sales - a.net_sales));
      const inv = await run("inventory", { dimensions: ["product_title"], metrics: ["on_hand", "available", "inventory_value"], sortBy: "product_title", sortDir: "asc" });
      assert.deepEqual(inv.rows, [
        { product_title: "Hat", on_hand: 20, available: 20, inventory_value: 10000 },
        { product_title: "Mug", on_hand: 0, available: 0, inventory_value: 0 },
        { product_title: "Tee", on_hand: 15, available: 15, inventory_value: 20000 + 10000 },
      ].map((x) => x.product_title === "Tee" ? { ...x, inventory_value: 5 * 2000 + 10 * 1000 } : x));
    });

    test("filters are bound parameters: eq, neq, in, gte, lte, and an injection string is just a value", async () => {
      const count = async (filters: unknown[]) => (await run("sales", spec({ metrics: ["orders"], filters }))).rows[0].orders;
      assert.equal(await count([{ field: "financial_status", op: "eq", value: "paid" }]), 3);
      assert.equal(await count([{ field: "financial_status", op: "neq", value: "paid" }]), 0);
      assert.equal(await count([{ field: "financial_status", op: "in", value: ["paid", "refunded"] }]), 3);
      assert.equal(await count([{ field: "day", op: "gte", value: "2026-03-05" }]), 2);
      assert.equal(await count([{ field: "day", op: "gte", value: "2026-03-03" }, { field: "day", op: "lte", value: "2026-03-05" }]), 1);
      assert.equal(await count([{ field: "channel", op: "eq", value: "online_store" }]), 3);
      const hostile = "paid'; drop table base.cm__orders; --";
      assert.equal(await count([{ field: "financial_status", op: "eq", value: hostile }]), 0);
      assert.equal((await w.t.pool.query("select count(*)::int as n from base.cm__orders where org_id = $1", [orgId])).rows[0].n, 5);
    });

    test("anything off the allowlist is a 400 before a query is built", async () => {
      const bad = async (dataset: unknown, s: unknown, match: RegExp) => {
        const res = await w.api("POST", "/reports/custom/run", { dataset, spec: s });
        assert.equal(res.status, 400, JSON.stringify(res.body));
        assert.match(res.body.error, match);
      };
      await bad("sales", spec({ dimensions: ["day; drop table base.cm__orders"] }), /Unknown dimension/);
      await bad("sales", spec({ dimensions: ["customer_email"] }), /Unknown dimension/);
      await bad("sales", spec({ metrics: ["orders) from base.cm__orders; --"] }), /Unknown metric/);
      await bad("sales", spec({ metrics: ["constructor"] }), /Unknown metric/);
      await bad("sales", spec({ metrics: [] }), /metrics must hold/);
      await bad("sales", spec({ filters: [{ field: "email", op: "eq", value: "x" }] }), /Unknown filter field/);
      await bad("sales", spec({ filters: [{ field: "day", op: "like", value: "x" }] }), /op must be one of/);
      await bad("sales", spec({ filters: [{ field: "channel", op: "gte", value: "x" }] }), /day, week and month only/);
      await bad("sales", spec({ filters: [{ field: "day", op: "eq", value: "tomorrow" }] }), /YYYY-MM-DD/);
      await bad("sales", spec({ filters: [{ field: "channel", op: "in", value: [] }] }), /1 to 50 values/);
      await bad("sales", spec({ filters: [{ field: "channel", op: "eq", value: "a", extra: 1 }] }), /extra/i);
      await bad("sales", spec({ sortBy: "net_sales" }), /sortBy must be one of the chosen/);
      await bad("sales", spec({ sortBy: "orders; select 1" }), /sortBy must be one of the chosen/);
      await bad("sales", spec({ limit: 1001 }), /limit must be/);
      await bad("sales", spec({ dimensions: ["day", "week", "month", "channel"] }), /dimensions must hold/);
      await bad("sales", spec({ timezone: "Mars/Olympus" }), /time zone/);
      await bad("sales", spec({ dateRange: { preset: "forever" } }), /preset must be one of/);
      await bad("products", spec({ metrics: ["shipping"] }), /Unknown metric/);
      await bad("inventory", spec({ metrics: ["orders"] }), /Unknown metric/);
      await bad("customers", spec(), /dataset must be one of/);
      await bad("sales; drop table x", spec(), /dataset must be one of/);
      assert.throws(() => parseCustomSpec("sales", { ...spec(), sql: "select 1" }), /sql/);
    });

    test("saved reports: create, list, read, run, export, update, delete", async () => {
      const created = await w.api("POST", "/reports/custom", {
        name: "Daily sales", description: "per day", dataset: "sales", spec: spec({ dimensions: ["day"], metrics: ["orders", "net_sales"], sortDir: "asc" }),
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const id = created.body.report.id as string;
      assert.equal(created.body.report.dataset, "sales");
      assert.equal(created.body.report.spec.limit, 100, "the stored spec is the normalized one");
      assert.equal((await w.api("GET", "/reports/custom")).body.reports.length, 1);
      assert.equal((await w.api("GET", `/reports/custom/${id}`)).body.report.name, "Daily sales");

      const ran = (await w.api("GET", `/reports/custom/${id}/run`)).body;
      assert.deepEqual(ran.result.rows.map((r: { day: string; net_sales: number }) => [r.day, r.net_sales]), [["2026-03-02", 5500], ["2026-03-05", 5000], ["2026-03-09", 900]]);
      const csv = await w.apiRaw("GET", `/reports/custom/${id}/run.csv`);
      assert.equal(csv.status, 200);
      assert.match(csv.disposition ?? "", /Daily-sales\.csv/);
      assert.deepEqual(parseCsvRecords(csv.text).records[0], { day: "2026-03-02", currency: "CAD", orders: "1", net_sales: "55.00" });
      assert.equal(csv.text, (await w.apiRaw("GET", `/reports/custom/${id}/run?format=csv`)).text);

      const renamed = await w.api("PATCH", `/reports/custom/${id}`, { name: "Sales by month", spec: spec({ dimensions: ["month"], metrics: ["net_sales"] }) });
      assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
      assert.equal(renamed.body.report.name, "Sales by month");
      assert.deepEqual((await w.api("GET", `/reports/custom/${id}/run`)).body.result.rows, [{ month: "2026-03-01", net_sales: 11400 }]);
      assert.equal((await w.api("PATCH", `/reports/custom/${id}`, { dataset: "inventory" })).status, 400, "a spec that no longer fits its dataset is refused");
      assert.equal((await w.api("PATCH", `/reports/custom/${id}`, { spec: spec({ metrics: ["bogus"] }) })).status, 400);
      assert.equal((await w.api("PATCH", `/reports/custom/${id}`, { nope: 1 })).status, 400);
      assert.equal((await w.api("POST", "/reports/custom", { name: "x", dataset: "sales", spec: spec({ metrics: ["bogus"] }) })).status, 400);
      assert.equal((await w.api("POST", "/reports/custom", { name: "", dataset: "sales", spec: spec() })).status, 400);

      assert.equal((await w.api("DELETE", `/reports/custom/${id}`)).status, 200);
      assert.equal((await w.api("GET", `/reports/custom/${id}`)).status, 404);
      assert.equal((await w.api("GET", `/reports/custom/${id}/run`)).status, 404);
      assert.equal((await w.api("DELETE", `/reports/custom/${id}`)).status, 404);
    });

    test("a limit cuts the rows and says so", async () => {
      const r = await run("sales", spec({ dimensions: ["day"], metrics: ["orders"], limit: 2 }));
      assert.equal(r.rows.length, 2);
      assert.equal(r.truncated, true);
      assert.equal((await run("sales", spec({ dimensions: ["day"], metrics: ["orders"], limit: 3 }))).truncated, false);
    });
  });
});

test("custom reports are isolated per shop under forced row-level security", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "custom_reports_rls");
  const one = await seedShop(admin.db);
  const two = await seedShop(admin.db);
  const row = (orgId: string, name: string) => ({ orgId, id: randomUUIDv7(), name, dataset: "sales" as const, spec: parseCustomSpec("sales", spec()) });
  await withOrg(one.orgId, () => app.db.insert(customReports).values(row(one.orgId, "mine")));
  await withOrg(two.orgId, () => app.db.insert(customReports).values(row(two.orgId, "theirs")));
  const names = async (orgId: string) => (await withOrg(orgId, () => app.db.select().from(customReports))).map((r) => r.name);
  assert.deepEqual(await names(one.orgId), ["mine"]);
  assert.deepEqual(await names(two.orgId), ["theirs"]);
  // Writing a row for another shop is refused by the policy, and an update or delete of another shop's row touches nothing.
  await assert.rejects(withOrg(one.orgId, () => app.db.insert(customReports).values(row(two.orgId, "smuggled"))), (e) => isPolicyViolation((e as Error).cause));
  const [theirs] = await admin.db.select().from(customReports).where(eq(customReports.orgId, two.orgId));
  await withOrg(one.orgId, () => app.db.delete(customReports).where(eq(customReports.id, theirs.id)));
  assert.equal((await admin.db.select().from(customReports).where(eq(customReports.orgId, two.orgId))).length, 1);
  // A run reads only the bound shop's orders.
  const ran = await withOrg(one.orgId, () => runCustomReport(app.db, one.orgId, "sales", parseCustomSpec("sales", spec({ metrics: ["orders", "net_sales"] }))));
  assert.deepEqual(ran.rows, [{ orders: 0, net_sales: 0 }]);
});

test("custom report sorting by a metric is numeric: 999 < 1000 < 25000, and a negative net sales sorts last", async (t) => {
  const w = await world("analyticssort");
  t.after(async () => { await w.t.drop(); });
  const { db } = w.t;
  const orgId = w.shop.orgId;
  const run = async (s: Record<string, unknown>) => {
    const res = await w.api("POST", "/reports/custom/run", { dataset: "sales", spec: s });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  };
  const [tee] = await db.select().from(products).where(eq(products.orgId, orgId));
  const mk = (n: number, day: string): typeof orders.$inferInsert => ({
    orgId, number: n, id: randomUUID(), legacyId: BigInt(n), email: `s${n}@example.com`, placedAt: new Date(`${day}T12:00Z`), currency: "CAD",
    financialStatus: "paid", stripeCheckoutSessionId: randomUUID(), subtotalMinor: 0n, shippingMinor: 0n, totalMinor: 0n, stripeAmountTotalMinor: 0n,
  });
  const days = [[901, "2026-06-01", 999n], [902, "2026-06-02", 1000n], [903, "2026-06-03", 25000n], [904, "2026-06-04", 500n]] as const;
  const os = days.map(([n, d]) => mk(n, d));
  const ls = days.map(([, , amount], i) => ({
    orgId, id: randomUUID(), orderId: os[i].id!, variantId: w.shop.A.id, productId: tee.id, productTitle: "Tee", variantTitle: "Default", quantity: 1, unitPriceMinor: amount, discountMinor: 0n,
  }));
  const rid = randomUUID();
  await db.insert(orders).values(os);
  await db.insert(orderLines).values(ls);
  // Order 904 sold 500 and gave back 1000, so its net sales are -500.
  await db.insert(refunds).values({ orgId, id: rid, orderId: os[3].id!, amountMinor: 1000n, status: "succeeded", createdAt: new Date("2026-06-05T12:00Z") });
  await db.insert(refundLines).values({ orgId, refundId: rid, orderId: os[3].id!, orderLineId: ls[3].id, quantity: 1, amountMinor: 1000n });
  const q = (over: Record<string, unknown>) => run(spec({
    dimensions: ["day"], metrics: ["net_sales"], sortBy: "net_sales", dateRange: { preset: "custom", from: "2026-06-01", to: "2026-06-30" }, ...over,
  }));
  assert.deepEqual((await q({ sortDir: "desc" })).rows.map((r: { net_sales: number }) => r.net_sales), [25000, 1000, 999, -500]);
  assert.deepEqual((await q({ sortDir: "asc" })).rows.map((r: { net_sales: number }) => r.net_sales), [-500, 999, 1000, 25000]);
  const top = await q({ sortDir: "desc", limit: 2 });
  assert.deepEqual(top.rows.map((r: { net_sales: number }) => r.net_sales), [25000, 1000]);
  assert.equal(top.truncated, true);
});
