// Analytics truth test: seed data + scripted orders, partial refunds (line-attributed with shipping + unattributed),
// discounts (percentage SAVE10 + fixed FLAT5), cancelled order, returning customers, agent channel provenance (UCP + ACP),
// comparison period, and pixel collector browser sessions. Every card on GET /reports/overview, every report endpoint,
// and every CSV export is asserted against explicit hand-computed totals written directly in this file.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { world } from "../bundles/test-support.ts";
import type { World } from "../bundles/test-support.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { parseCsvRecords } from "../importer/csv.ts";
import { setLogSink } from "../ops/log.ts";
import { classifyOrderChannel } from "./reports.ts";

describe("analytics & reports truth test", () => {
  let w: World;
  let restoreLog: () => void;
  let mug: Awaited<ReturnType<World["product"]>>;
  let tote: Awaited<ReturnType<World["product"]>>;
  let beanie: Awaited<ReturnType<World["product"]>>;

  const getJson = async (path: string) => {
    const res = await w.api("GET", `/reports${path}`);
    assert.equal(res.status, 200, `${path}: ${JSON.stringify(res.body)}`);
    return res.body;
  };

  const getCsv = async (path: string) => {
    const res = await w.apiRaw("GET", `/reports${path}`);
    assert.equal(res.status, 200, `${path}: ${res.text}`);
    assert.match(res.contentType ?? "", /^text\/csv/i);
    return res.text;
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("truth");

    // Seeded shop already has Variant A (20.00 x 5 = 100.00) and Variant B (10.00 x 10 = 100.00), flat shipping 5.00, SAVE10 (10%).
    mug = await w.product("Espresso Mug", "espresso-mug", { priceMinor: 1500, stock: 40 });
    tote = await w.product("Canvas Tote", "canvas-tote", { priceMinor: 2500, stock: 30 });
    beanie = await w.product("Wool Beanie", "wool-beanie", { priceMinor: 3000, stock: 20 });

    // Add a fixed-amount discount code FLAT5 ($5.00 off order).
    const flat5 = await w.api("POST", "/discounts", {
      method: "code",
      kind: "fixed_amount",
      class: "order",
      code: "FLAT5",
      title: "$5 Off",
      amountOffMinor: 500,
      currency: "CAD",
      active: true,
    });
    assert.equal(flat5.status, 201, JSON.stringify(flat5.body));

    const [m, t, b] = [mug.variants[0], tote.variants[0], beanie.variants[0]];

    // Helper: buy with optional cart attributes (for agent channel provenance).
    const buyWithAttrs = async (
      lines: { gid: string; quantity: number }[],
      email: string,
      discountCodes: string[] = [],
      attributes: { key: string; value: string }[] = [],
    ) => {
      const made = await w.gql(
        `mutation($input: CartInput!) { cartCreate(input: $input) { cart { id checkoutUrl } userErrors { message code } } }`,
        {
          input: {
            lines: lines.map((l) => ({ merchandiseId: l.gid, quantity: l.quantity })),
            buyerIdentity: { email },
            discountCodes,
            attributes,
          },
        },
      );
      assert.deepEqual(made.cartCreate.userErrors, []);
      const url = new URL(made.cartCreate.cart.checkoutUrl);
      const cart = { token: url.pathname.split("/").pop()!, key: url.searchParams.get("key")! };
      const res = await w.checkout.request(`/checkout/${cart.token}?key=${cart.key}`);
      assert.ok(res.status === 200 || res.status === 303);
      const { rows } = await w.t.pool.query(
        "select * from base.cm__checkouts where org_id = $1 order by created_at desc limit 1",
        [w.shop.orgId],
      );
      const c = rows[0];
      return { cart, email, checkoutId: c.id as string, sessionId: c.stripe_session_id as string, totalMinor: Number(c.total_minor) };
    };

    // #1001 Comparison period (2026-11-26): Alice, Online Store, 2 Mugs = 30.00 + 5.00 ship = 35.00
    await w.pay(await buyWithAttrs([{ gid: m.gid, quantity: 2 }], "alice@example.com"));

    // #1002 Comparison period (2026-11-28): Bob, Online Store, 2 Totes + SAVE10 = 50.00 - 5.00 + 5.00 ship = 50.00
    const pi2 = await w.pay(await buyWithAttrs([{ gid: t.gid, quantity: 2 }], "bob@example.com", ["SAVE10"]));

    // #1003 Current period (2026-12-01): Alice (returning!), Online Store, 3 Mugs + 1 Beanie + SAVE10 = 75.00 - 7.50 + 5.00 ship = 72.50
    await w.pay(await buyWithAttrs([{ gid: m.gid, quantity: 3 }, { gid: b.gid, quantity: 1 }], "alice@example.com", ["SAVE10"]));

    // #1004 Current period (2026-12-02): Carol, UCP Agent provenance, 2 Beanies + FLAT5 = 60.00 - 5.00 + 5.00 ship = 60.00
    const pi4 = await w.pay(
      await buyWithAttrs(
        [{ gid: b.gid, quantity: 2 }],
        "carol@example.com",
        ["FLAT5"],
        [
          { key: "sales_channel", value: "ucp" },
          { key: "ucp_agent_profile", value: "https://shop-bot.example/profile.json" },
        ],
      ),
    );

    // #1005 Current period (2026-12-04): Dave, ACP Agent provenance, 1 Tote + 1 Mug = 40.00 + 5.00 ship = 45.00
    await w.pay(
      await buyWithAttrs(
        [{ gid: t.gid, quantity: 1 }, { gid: m.gid, quantity: 1 }],
        "dave@example.com",
        [],
        [{ key: "agent_channel", value: "ACP Agent (ChatGPT)" }],
      ),
    );

    // #1006 Current period (2026-12-06): Eve, cancelled order (must be excluded from sales, counted in orders-over-time)
    await w.pay(await buyWithAttrs([{ gid: m.gid, quantity: 2 }], "eve@example.com"));

    // Partial refund on #1002 (25.00 total: 22.50 for 1 Tote + 2.50 shipping), dated 2026-12-03 (Current period!)
    await w.refund(pi2, 2500);
    const r2Row = (
      await w.t.pool.query(
        `select f.id as refund_id, f.order_id, l.id as line_id
         from base.cm__refunds f
         join base.cm__orders o on o.org_id = f.org_id and o.id = f.order_id
         join base.cm__order_lines l on l.org_id = o.org_id and l.order_id = o.id
         where f.org_id = $1 and o.number = 1002`,
        [w.shop.orgId],
      )
    ).rows[0];
    await w.t.pool.query(
      "update base.cm__refunds set shipping_minor = 250, created_at = '2026-12-03T10:00:00Z' where org_id = $1 and id = $2",
      [w.shop.orgId, r2Row.refund_id],
    );
    await w.t.pool.query(
      "insert into base.cm__refund_lines (org_id, refund_id, order_id, order_line_id, quantity, amount_minor, restock) values ($1, $2, $3, $4, 1, 2250, false)",
      [w.shop.orgId, r2Row.refund_id, r2Row.order_id, r2Row.line_id],
    );

    // Partial unattributed goodwill refund on #1004 (10.00, no refund_lines), dated 2026-12-05 (Current period)
    await w.refund(pi4, 1000);
    await w.t.pool.query(
      `update base.cm__refunds f set created_at = '2026-12-05T16:00:00Z'
       from base.cm__orders o where f.org_id = o.org_id and f.order_id = o.id and f.org_id = $1 and o.number = 1004`,
      [w.shop.orgId],
    );

    // Assign exact order timestamps and cancel #1006.
    const dated = (num: number, iso: string) =>
      w.t.pool.query("update base.cm__orders set placed_at = $3 where org_id = $1 and number = $2", [w.shop.orgId, num, iso]);
    await dated(1001, "2026-11-26T12:00:00Z");
    await dated(1002, "2026-11-28T15:00:00Z");
    await dated(1003, "2026-12-01T10:00:00Z");
    await dated(1004, "2026-12-02T14:00:00Z");
    await dated(1005, "2026-12-04T09:00:00Z");
    await dated(1006, "2026-12-06T11:00:00Z");
    await w.t.pool.query("update base.cm__orders set status = 'cancelled' where org_id = $1 and number = 1006", [w.shop.orgId]);

    // Seed browser pixel session events in cm__events (+ server events that must not add a session: one the browser also reported, one in a browser session).
    const events: [string, "browser" | "server", string, string][] = [
      ["ev-c1", "browser", "sess-1", "2026-11-26T08:00:00Z"],
      ["ev-c2", "browser", "sess-1", "2026-11-26T08:05:00Z"], // duplicate session same day -> 1 session-day
      ["ev-c3", "browser", "sess-2", "2026-11-26T14:00:00Z"],
      ["ev-1", "browser", "sess-a", "2026-12-01T09:00:00Z"],
      ["ev-2", "browser", "sess-a", "2026-12-01T09:10:00Z"], // same session same day
      ["ev-3", "browser", "sess-b", "2026-12-01T11:00:00Z"],
      ["ev-4", "browser", "sess-a", "2026-12-02T10:00:00Z"], // same session on a new day -> new session-day
      ["ev-5", "browser", "sess-c", "2026-12-02T15:00:00Z"],
      ["ev-6", "browser", "sess-d", "2026-12-04T12:00:00Z"],
      ["ev-6", "server", "srv-twin", "2026-12-04T12:05:00Z"], // the server's report of an event the browser reported -> the browser's session counts, not this
      ["ev-srv", "server", "sess-d", "2026-12-04T12:06:00Z"], // a server event in a browser session -> the same session, counted once
    ];
    for (const [eventId, source, sessionId, occurredAt] of events) {
      await w.t.pool.query(
        `insert into base.cm__events (org_id, id, event_id, name, source, client_id, session_id, occurred_at)
         values ($1, $2, $3, 'page_viewed', $4, $5, $6, $7)`,
        [w.shop.orgId, randomUUIDv7(), eventId, source, `cli-${sessionId}`, sessionId, occurredAt],
      );
    }
  });

  after(async () => {
    await w.t.drop();
    restoreLog();
  });

  test("frozen order totals match the hand calculation", async () => {
    const rows = (
      await w.t.pool.query(
        "select number, subtotal_minor::int s, discount_minor::int d, shipping_minor::int sh, tax_minor::int tx, total_minor::int t from base.cm__orders where org_id = $1 order by number",
        [w.shop.orgId],
      )
    ).rows;
    assert.deepEqual(
      rows.map((r) => [r.number, r.s, r.d, r.sh, r.tx, r.t]),
      [
        [1001, 3000, 0, 500, 0, 3500],
        [1002, 5000, 500, 500, 0, 5000],
        [1003, 7500, 750, 500, 0, 7250],
        [1004, 6000, 500, 500, 0, 6000],
        [1005, 4000, 0, 500, 0, 4500],
        [1006, 3000, 0, 500, 0, 3500],
      ],
    );
  });

  test("overview dashboard: every card, comparison period, and delta equals hand-computed totals", async () => {
    const ov = await getJson("/overview?from=2026-12-01&to=2026-12-07&compare=previous_period&interval=day");

    assert.equal(ov.money, "minor_units");
    assert.equal(ov.currency, "CAD");
    assert.deepEqual(ov.period, { from: "2026-12-01", to: "2026-12-07" });
    assert.deepEqual(ov.comparison_period, { mode: "previous_period", from: "2026-11-24", to: "2026-11-30" });

    // Current period semantic-layer metrics (hand-computed):
    // gross_sales = 7500 + 6000 + 4000 = 17500
    // discounts = 750 + 500 + 0 = 1250
    // returns = 2250 (#1002 Dec 3 item refund) + 1000 (#1004 Dec 5 unattributed refund) = 3250
    // net_sales = 17500 - 1250 - 3250 = 13000
    // shipping = 1500 - 250 (#1002 Dec 3 shipping refund) = 1250
    // taxes = 0
    // total_sales = 13000 + 1250 + 0 = 14250
    // orders = 3 (#1003, #1004, #1005; #1006 is cancelled)
    // average_order_value = 14250 / 3 = 4750
    // returning_customer_rate = 1 (Alice) / 3 (Alice, Carol, Dave) = 0.3333
    // units_sold = (4 + 2 + 2) - 1 (Tote returned on Dec 3) = 7
    // sessions = 2 (Dec 1) + 2 (Dec 2) + 1 (Dec 4) = 5
    assert.deepEqual(ov.metrics, {
      gross_sales: 17500,
      discounts: 1250,
      returns: 3250,
      net_sales: 13000,
      shipping: 1250,
      taxes: 0,
      total_sales: 14250,
      orders: 3,
      average_order_value: 4750,
      returning_customer_rate: 0.3333,
      units_sold: 7,
      sessions: 5,
    });

    // Comparison period semantic-layer metrics (2026-11-24..2026-11-30):
    // #1001 + #1002 (refund on #1002 happened Dec 3, NOT in Nov!)
    assert.deepEqual(ov.comparison_metrics, {
      gross_sales: 8000,
      discounts: 500,
      returns: 0,
      net_sales: 7500,
      shipping: 1000,
      taxes: 0,
      total_sales: 8500,
      orders: 2,
      average_order_value: 4250,
      returning_customer_rate: 0,
      units_sold: 4,
      sessions: 2,
    });

    // Hand-computed comparison deltas:
    assert.deepEqual(ov.deltas.total_sales, { current: 14250, previous: 8500, diff: 5750, pct_change: 0.6765 });
    assert.deepEqual(ov.deltas.gross_sales, { current: 17500, previous: 8000, diff: 9500, pct_change: 1.1875 });
    assert.deepEqual(ov.deltas.discounts, { current: 1250, previous: 500, diff: 750, pct_change: 1.5 });
    assert.deepEqual(ov.deltas.returns, { current: 3250, previous: 0, diff: 3250, pct_change: null });
    assert.deepEqual(ov.deltas.net_sales, { current: 13000, previous: 7500, diff: 5500, pct_change: 0.7333 });
    assert.deepEqual(ov.deltas.shipping, { current: 1250, previous: 1000, diff: 250, pct_change: 0.25 });
    assert.deepEqual(ov.deltas.orders, { current: 3, previous: 2, diff: 1, pct_change: 0.5 });
    assert.deepEqual(ov.deltas.average_order_value, { current: 4750, previous: 4250, diff: 500, pct_change: 0.1176 });
    assert.deepEqual(ov.deltas.units_sold, { current: 7, previous: 4, diff: 3, pct_change: 0.75 });
    assert.deepEqual(ov.deltas.sessions, { current: 5, previous: 2, diff: 3, pct_change: 1.5 });

    // Card 1: Total sales over time
    assert.equal(ov.cards.total_sales_over_time.total_sales, 14250);
    assert.equal(ov.cards.total_sales_over_time.comparison_total_sales, 8500);
    assert.deepEqual(ov.cards.total_sales_over_time.series, [
      { date: "2026-12-01", total_sales: 7250, net_sales: 6750, gross_sales: 7500 },
      { date: "2026-12-02", total_sales: 6000, net_sales: 5500, gross_sales: 6000 },
      { date: "2026-12-03", total_sales: -2500, net_sales: -2250, gross_sales: 0 },
      { date: "2026-12-04", total_sales: 4500, net_sales: 4000, gross_sales: 4000 },
      { date: "2026-12-05", total_sales: -1000, net_sales: -1000, gross_sales: 0 },
    ]);

    // Card 2: Sales breakdown
    assert.deepEqual(
      ov.cards.sales_breakdown.rows.map((r: any) => [r.metric, r.amount, r.comparison]),
      [
        ["gross_sales", 17500, 8000],
        ["discounts", 1250, 500],
        ["returns", 3250, 0],
        ["net_sales", 13000, 7500],
        ["shipping", 1250, 1000],
        ["taxes", 0, 0],
        ["total_sales", 14250, 8500],
      ],
    );

    // Card 3: Orders over time
    assert.equal(ov.cards.orders_over_time.orders, 3);
    assert.equal(ov.cards.orders_over_time.units_sold, 7);
    assert.deepEqual(ov.cards.orders_over_time.series, [
      { date: "2026-12-01", orders: 1, units_sold: 4 },
      { date: "2026-12-02", orders: 1, units_sold: 2 },
      { date: "2026-12-03", orders: 0, units_sold: -1 },
      { date: "2026-12-04", orders: 1, units_sold: 2 },
      { date: "2026-12-05", orders: 0, units_sold: 0 },
    ]);

    // Card 4: Average order value
    assert.equal(ov.cards.average_order_value.average_order_value, 4750);
    assert.equal(ov.cards.average_order_value.comparison_average_order_value, 4250);

    // Card 5: Top products by units sold
    assert.equal(ov.cards.top_products.sort_by, "units_sold");
    assert.deepEqual(
      ov.cards.top_products.rows.map((r: any) => [r.product_title, r.units_sold, r.quantity_ordered, r.quantity_returned, r.gross_sales, r.discounts, r.returns, r.net_sales]),
      [
        ["Espresso Mug", 4, 4, 0, 6000, 450, 0, 5550],
        ["Wool Beanie", 3, 3, 0, 9000, 800, 0, 8200],
        ["Canvas Tote", 0, 1, 1, 2500, 0, 2250, 250],
      ],
    );

    // Card 6: Sales by channel (including agent channels from order provenance)
    assert.deepEqual(
      ov.cards.sales_by_channel.rows.map((r: any) => [r.channel, r.channel_type, r.orders, r.units_sold, r.gross_sales, r.discounts, r.returns, r.net_sales, r.shipping, r.total_sales]),
      [
        ["UCP Agent (shop-bot.example)", "agent", 1, 2, 6000, 500, 1000, 4500, 500, 5000],
        ["Online Store", "storefront", 1, 3, 7500, 750, 2250, 4500, 250, 4750],
        ["ACP Agent (ChatGPT)", "agent", 1, 2, 4000, 0, 0, 4000, 500, 4500],
      ],
    );

    // Card 7: Returning customer rate
    assert.equal(ov.cards.returning_customer_rate.returning_customer_rate, 0.3333);
    assert.equal(ov.cards.returning_customer_rate.customers, 3);
    assert.equal(ov.cards.returning_customer_rate.returning_customers, 1);
    assert.equal(ov.cards.returning_customer_rate.first_time_customers, 2);

    // Card 8: Sessions
    assert.equal(ov.cards.sessions.sessions, 5);
    assert.equal(ov.cards.sessions.comparison_sessions, 2);
    assert.deepEqual(ov.cards.sessions.series, [
      { date: "2026-12-01", sessions: 2 },
      { date: "2026-12-02", sessions: 2 },
      { date: "2026-12-04", sessions: 1 },
    ]);

    // Order ledger reconciliation
    assert.deepEqual(ov.reconciliation, {
      order_ledger_charged: 17750,
      order_ledger_refunded: 3500,
      order_ledger_total: 14250,
      total_sales: 14250,
      reconciles: true,
    });
  });

  test("individual reports match the exact hand-computed numbers and reconcile with overview", async () => {
    const q = "?from=2026-12-01&to=2026-12-07";

    // 1. Report catalog lists all 5 featured Shopify reports
    const catalog = await getJson("");
    const featuredSlugs = catalog.reports.filter((r: any) => r.featured).map((r: any) => r.slug);
    assert.deepEqual(featuredSlugs, ["sales-by-product", "sales-over-time", "sales-by-discount", "orders-over-time", "inventory-value"]);

    // 2. Sales over time (semantic)
    const sot = await getJson(`/sales-over-time${q}`);
    assert.deepEqual(sot.totals, {
      orders: 3, units_sold: 7, gross_sales: 17500, discounts: 1250, returns: 3250, net_sales: 13000, shipping: 1250, taxes: 0, total_sales: 14250,
    });
    assert.equal(sot.reconciliation.reconciles, true);

    // 3. Sales by product (refund from #1002 counts in Dec because refund happened Dec 3!)
    const sbp = await getJson(`/sales-by-product${q}`);
    assert.deepEqual(sbp.totals, {
      quantity_ordered: 8, quantity_returned: 1, units_sold: 7, gross_sales: 17500, discounts: 1250, returns: 2250, net_sales: 14000,
    });
    assert.equal(sbp.reconciliation.unattributed_returns, 1000);
    assert.equal(sbp.reconciliation.gross_sales_reconcile, true);
    assert.equal(sbp.reconciliation.discounts_reconcile, true);

    // 4. Sales by discount
    const sbd = await getJson(`/sales-by-discount${q}`);
    assert.deepEqual(
      sbd.rows.map((r: any) => [r.code, r.kind, r.method, r.orders, r.units_sold, r.gross_sales, r.discounts, r.returns, r.net_sales, r.shipping, r.total_sales]),
      [
        ["SAVE10", "percentage", "code", 1, 3, 7500, 750, 2250, 4500, 250, 4750],
        ["FLAT5", "fixed_amount", "code", 1, 2, 6000, 500, 1000, 4500, 500, 5000],
      ],
    );
    assert.deepEqual(sbd.totals, {
      orders: 2, units_sold: 5, gross_sales: 13500, discounts: 1250, returns: 3250, net_sales: 9000, shipping: 750, taxes: 0, total_sales: 9750,
    });
    assert.equal(sbd.reconciliation.discounts_reconcile, true);

    // 5. Sales by channel
    const sbc = await getJson(`/sales-by-channel${q}`);
    assert.equal(sbc.reconciliation.reconciles, true);
    assert.equal(sbc.totals.total_sales, 14250);
    assert.equal(sbc.totals.orders, 3);

    // 6. Orders over time (includes cancelled #1006 in `orders`, nets Dec 3 return in `units_sold`)
    const oot = await getJson(`/orders-over-time${q}`);
    assert.deepEqual(oot.totals, {
      orders: 4, cancelled_orders: 1, active_orders: 3, paid_orders: 2, units_ordered: 8, units_sold: 7,
    });
    assert.equal(oot.reconciliation.reconciles, true);

    // 7. Inventory value (seeded 5*2000 + 10*1000 + Mug 40*1500 + Tote 30*2500 + Beanie 20*3000 = 215000)
    const inv = await getJson("/inventory-value");
    assert.equal(inv.totals.on_hand, 105);
    assert.equal(inv.totals.inventory_value, 215000);
  });

  test("CSV exports for every featured report return exact decimal shop-currency totals", async () => {
    const q = "?from=2026-12-01&to=2026-12-07";

    const sotCsv = parseCsvRecords(await getCsv(`/sales-over-time.csv${q}`));
    assert.equal(sotCsv.records.length, 5);
    assert.equal(sotCsv.records[0].date, "2026-12-01");
    assert.equal(sotCsv.records[0].total_sales, "72.50");
    assert.equal(sotCsv.records[2].date, "2026-12-03");
    assert.equal(sotCsv.records[2].returns, "22.50");
    assert.equal(sotCsv.records[2].shipping, "-2.50");
    assert.equal(sotCsv.records[2].total_sales, "-25.00");

    // Also verify ?format=csv works identically
    const sotCsvAlt = await getCsv(`/sales-over-time${q}&format=csv`);
    assert.equal(sotCsvAlt, await getCsv(`/sales-over-time.csv${q}`));

    const sbpCsv = parseCsvRecords(await getCsv(`/sales-by-product.csv${q}`));
    assert.equal(sbpCsv.records.length, 3);
    const mugRow = sbpCsv.records.find((r) => r.product_title === "Espresso Mug")!;
    assert.equal(mugRow.units_sold, "4");
    assert.equal(mugRow.gross_sales, "60.00");
    assert.equal(mugRow.discounts, "4.50");
    assert.equal(mugRow.net_sales, "55.50");

    const sbdCsv = parseCsvRecords(await getCsv(`/sales-by-discount.csv${q}`));
    assert.equal(sbdCsv.records.length, 2);
    assert.equal(sbdCsv.records[0].code, "SAVE10");
    assert.equal(sbdCsv.records[0].discounts, "7.50");
    assert.equal(sbdCsv.records[1].code, "FLAT5");
    assert.equal(sbdCsv.records[1].discounts, "5.00");

    const ootCsv = parseCsvRecords(await getCsv(`/orders-over-time.csv${q}`));
    const dec6 = ootCsv.records.find((r) => r.date === "2026-12-06")!;
    assert.equal(dec6.orders, "1");
    assert.equal(dec6.cancelled_orders, "1");
    assert.equal(dec6.active_orders, "0");

    const invCsv = parseCsvRecords(await getCsv("/inventory-value.csv"));
    const beanieInv = invCsv.records.find((r) => r.product_title === "Wool Beanie")!;
    assert.equal(beanieInv.on_hand, "20");
    assert.equal(beanieInv.price, "30.00");
    assert.equal(beanieInv.inventory_value, "600.00");
  });

  test("channel provenance classifier handles UCP, ACP, custom agent, draft, subscription, import, and storefront", () => {
    assert.deepEqual(classifyOrderChannel({ agentChannel: "Claude Shopping", ucpProfile: null, acpAgent: null, salesChannel: null, provenance: null, hasDraft: false, hasSubscription: false, source: null }), { channel: "Claude Shopping", channel_type: "agent" });
    assert.deepEqual(classifyOrderChannel({ agentChannel: null, ucpProfile: "https://www.agent.example/ucp.json", acpAgent: null, salesChannel: "ucp", provenance: null, hasDraft: false, hasSubscription: false, source: null }), { channel: "UCP Agent (agent.example)", channel_type: "agent" });
    assert.deepEqual(classifyOrderChannel({ agentChannel: null, ucpProfile: null, acpAgent: "openai", salesChannel: null, provenance: null, hasDraft: false, hasSubscription: false, source: null }), { channel: "ACP Agent (openai)", channel_type: "agent" });
    assert.deepEqual(classifyOrderChannel({ agentChannel: null, ucpProfile: null, acpAgent: null, salesChannel: null, provenance: null, hasDraft: true, hasSubscription: false, source: null }), { channel: "Draft Orders", channel_type: "draft" });
    assert.deepEqual(classifyOrderChannel({ agentChannel: null, ucpProfile: null, acpAgent: null, salesChannel: null, provenance: null, hasDraft: false, hasSubscription: true, source: null }), { channel: "Subscriptions", channel_type: "subscription" });
    assert.deepEqual(classifyOrderChannel({ agentChannel: null, ucpProfile: null, acpAgent: null, salesChannel: null, provenance: null, hasDraft: false, hasSubscription: false, source: "shopify" }), { channel: "Shopify Import", channel_type: "import" });
    assert.deepEqual(classifyOrderChannel({ agentChannel: null, ucpProfile: null, acpAgent: null, salesChannel: null, provenance: null, hasDraft: false, hasSubscription: false, source: null }), { channel: "Online Store", channel_type: "storefront" });
  });

  test("all database money and stock invariants hold after scripted orders and refunds", async () => {
    const violations = await checkInvariants(w.t.pool);
    assert.equal(violations.length, 0, formatViolations(violations));
  });

  test("overview and CSV routes validate bad parameters and unknown slugs", async () => {
    for (const q of ["compare=bogus", "compare=custom", "from=2026-12-10&to=2026-12-01", "topProductsLimit=0", "interval=minute"]) {
      assert.equal((await w.api("GET", `/reports/overview?${q}`)).status, 400, q);
    }
    assert.equal((await w.api("GET", "/reports/sales-over-time?format=xml")).status, 400);
    assert.equal((await w.apiRaw("GET", "/reports/nonexistent.csv")).status, 404);
  });

  test("shop iana_timezone is used as default when timezone query parameter is omitted", async () => {
    await w.t.pool.query("update base.cm__shops set iana_timezone = 'Pacific/Auckland' where org_id = $1", [w.shop.orgId]);
    try {
      const ov = await getJson("/overview?from=2026-12-01&to=2026-12-07&compare=none");
      assert.equal(ov.timezone, "Pacific/Auckland");
      // #1003 placed at 2026-12-01T10:00:00Z is 2026-12-01 23:00 in Auckland (still Dec 1)
      // #1004 placed at 2026-12-02T14:00:00Z is 2026-12-03 03:00 in Auckland (moves to Dec 3!)
      const dec3 = ov.cards.orders_over_time.series.find((s: any) => s.date === "2026-12-03");
      assert.equal(dec3.orders, 1);
    } finally {
      await w.t.pool.query("update base.cm__shops set iana_timezone = null where org_id = $1", [w.shop.orgId]);
    }
  });

  test("report routes load shopMeta at most once per request without duplicate cm__shops queries", async () => {
    const countShopQueries = async (path: string) => {
      let shopQueries = 0;
      const original = pg.Client.prototype.query;
      pg.Client.prototype.query = new Proxy(original, {
        apply(query, client, args) {
          const text = typeof args[0] === "string" ? args[0] : args[0]?.text ?? "";
          if (/\bfrom\s+base\.cm__shops\b/i.test(text)) shopQueries++;
          return Reflect.apply(query, client, args);
        },
      });
      try {
        await getJson(path);
      } finally {
        pg.Client.prototype.query = original;
      }
      return shopQueries;
    };

    const q = "?from=2026-12-01&to=2026-12-07";
    for (const path of [
      `/overview${q}&compare=none`,
      `/sales${q}`,
      `/sales-over-time${q}`,
      `/sales-by-product${q}`,
      `/sales-by-variant${q}`,
      `/sales-by-discount${q}`,
      `/sales-by-channel${q}`,
      `/average-order-value${q}`,
      `/customer-cohorts${q}`,
      `/profit-by-product${q}`,
      `/inventory-sell-through${q}`,
    ]) {
      assert.equal(await countShopQueries(path), 1, `${path} should query base.cm__shops once`);
    }

    assert.equal(await countShopQueries(`/orders${q}&timezone=UTC`), 0, "orders with explicit timezone skips shopMeta");
    assert.equal(await countShopQueries(`/sessions${q}&timezone=UTC`), 0, "sessions with explicit timezone skips shopMeta");
  });
});
