// Market pricing, currency conversion and checkout rules.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { marketPrices } from "../db/schema.ts";
import { UserError } from "../admin/input.ts";
import { parsePrices, setMarketPrices } from "./admin.ts";
import { marketWorld } from "./test-support.ts";
import type { MarketWorld } from "./test-support.ts";

let w: MarketWorld;
before(async () => { w = await marketWorld("pre5"); });
after(async () => { await w.done(); });

describe("a currency change cannot relabel fixed prices", () => {
  test("a market with fixed prices refuses a new currency and keeps its CAD 15.00", async () => {
    const res = await w.admin("PATCH", `/markets/${w.ca.uuid}`, { expectedVersion: (await w.ok("GET", `/markets/${w.ca.uuid}`, undefined)).market.version, currencySettings: { baseCurrency: "GBP" } });
    assert.equal(res.status, 409, JSON.stringify(res.json));
    assert.equal(res.json.userErrors[0].code, "FIXED_PRICES_EXIST");
    assert.deepEqual(res.json.userErrors[0].field, ["currencySettings", "baseCurrency"]);
    const [row] = await w.db.select().from(marketPrices).where(and(eq(marketPrices.orgId, w.shop.orgId), eq(marketPrices.marketId, w.ca.uuid)));
    assert.equal(row.priceMinor, 1500n);
    const market = (await w.ok("GET", `/markets/${w.ca.uuid}`, undefined)).market;
    assert.equal(market.currencySettings.baseCurrency, "CAD");
  });

  test("a price write planned in one currency is refused when the market has changed currency by the time it runs", async () => {
    const au = (await w.ok("POST", "/markets", { name: "Australia", regions: [{ countryCode: "AU" }], currencySettings: { baseCurrency: "AUD" }, exchangeRate: { rate: "1.5" } }, 201)).market;
    const prices = parsePrices([{ variantId: w.shop.A.gid, price: { amount: "9.00", currencyCode: "AUD" } }], "AUD");
    // The market moves to GBP (it has no fixed prices, so that is allowed) before the planned write runs.
    await w.ok("PATCH", `/markets/${au.uuid}`, { expectedVersion: au.version, currencySettings: { baseCurrency: "GBP" } });
    await assert.rejects(
      w.db.transaction((tx) => setMarketPrices(tx, w.shop.orgId, au.uuid, prices, "AUD")),
      (e: unknown) => e instanceof UserError && e.status === 409 && e.code === "CURRENCY_CHANGED",
    );
    const rows = await w.db.select().from(marketPrices).where(and(eq(marketPrices.orgId, w.shop.orgId), eq(marketPrices.marketId, au.uuid)));
    assert.equal(rows.length, 0);
  });
});

describe("customer transaction receipts carry both frozen amounts", () => {
  test("a CAD order shows its CAD amount as presentment money and its USD amount as shop money, for the sale and for partial refunds", async () => {
    const { orderNode } = await import("../customer/account.ts");
    const { cartIn, pay, startCheckout } = await import("./test-support.ts");
    const { orders } = await import("../db/schema.ts");
    const cart = await cartIn(w, "CA", [{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 1 }]);
    const order = await pay(w, (await startCheckout(w, cart)).checkout, 201);
    assert.equal(order.currency, "CAD");
    assert.ok(order.shopTotalMinor && order.shopTotalMinor !== order.totalMinor);
    for (const amountMinor of [2699, 1000]) { const r = await w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor, reason: "test" }); assert.equal(r.status, 201, JSON.stringify(r.json)); }
    const [fresh] = await w.db.select().from(orders).where(eq(orders.id, order.id));
    const ctx = { db: w.db, deps: w.c.deps, secret: "s".repeat(32), principal: { orgId: w.shop.orgId, customerId: "00000000-0000-0000-0000-000000000000" }, memo: new Map() };
    const rows = await (orderNode(ctx as never, fresh).transactions as () => Promise<{ kind: string; transactionAmount: { presentmentMoney: { amount: string; currencyCode: string }; shopMoney: { amount: string; currencyCode: string } } }[]>)();
    const cents = (m: { amount: string }) => Math.round(Number(m.amount) * 100);
    const sale = rows.find((r) => r.kind === "SALE")!.transactionAmount;
    assert.deepEqual([sale.presentmentMoney.currencyCode, cents(sale.presentmentMoney)], ["CAD", Number(order.totalMinor)]);
    assert.deepEqual([sale.shopMoney.currencyCode, cents(sale.shopMoney)], ["USD", Number(order.shopTotalMinor)]);
    const refunds = rows.filter((r) => r.kind === "REFUND").map((r) => r.transactionAmount);
    assert.deepEqual(refunds.map((r) => [r.presentmentMoney.currencyCode, cents(r.presentmentMoney)]), [["CAD", 2699], ["CAD", 1000]]);
    const total = Number(order.totalMinor), shop = Number(order.shopTotalMinor);
    assert.deepEqual(refunds.map((r) => [r.shopMoney.currencyCode, cents(r.shopMoney)]), [["USD", Math.round(2699 * shop / total)], ["USD", Math.round(3699 * shop / total) - Math.round(2699 * shop / total)]]);
  });

  test("an order in the shop currency keeps the same amount in both halves", async () => {
    const { orderNode } = await import("../customer/account.ts");
    const { cartIn, pay, startCheckout } = await import("./test-support.ts");
    const order = await pay(w, (await startCheckout(w, await cartIn(w, "US", [{ variant: w.shop.B, quantity: 1 }]))).checkout, 202);
    const ctx = { db: w.db, deps: w.c.deps, secret: "s".repeat(32), principal: { orgId: w.shop.orgId, customerId: "00000000-0000-0000-0000-000000000000" }, memo: new Map() };
    const [sale] = await (orderNode(ctx as never, order).transactions as () => Promise<{ transactionAmount: { presentmentMoney: unknown; shopMoney: unknown } }[]>)();
    assert.deepEqual(sale.transactionAmount.shopMoney, sale.transactionAmount.presentmentMoney);
  });
});

describe("the scheduled rate refresh is a governed action", () => {
  let r: MarketWorld;
  before(async () => { r = await marketWorld("pre5rates"); });
  after(async () => { await r.done(); });

  const runtimeWith = async (port: import("./rates.ts").RatesPort) => {
    const { runtimeFor } = await import("../governance/runtime.ts");
    const { standaloneGovernance } = await import("../governance/standalone.ts");
    return runtimeFor(r.db, standaloneGovernance(r.db), { rates: port });
  };
  const requests = async () => (await r.t.pool.query("select idempotency_key, status, requester->>'id' as who from base.cm__gov_requests where org_id = $1 and action = 'cm.exchange_rate.refresh' order by created_at", [r.shop.orgId])).rows;
  const rateRows = async () => Number((await r.t.pool.query("select count(*) from base.cm__exchange_rates where org_id = $1", [r.shop.orgId])).rows[0].count);

  test("each shop's refresh is one request with a stable key, a receipt and an event for the changed rate", async () => {
    const { fixedRates, refreshAll } = await import("./rates.ts");
    const T = new Date(Date.now() + 7 * 3_600_000);
    const port = fixedRates({ CAD: "1.41", GBP: "0.80" }, "sched", () => T);
    const rt = await runtimeWith(port);
    const before = await rateRows();
    const first = await refreshAll(rt, { now: T });
    assert.deepEqual([first.shops, first.stored, first.denied, first.failed], [1, 2, 0, 0]);
    assert.equal(await rateRows(), before + 2);
    const [req] = await requests();
    assert.equal(req.status, "executed");
    assert.match(req.idempotency_key, new RegExp(`^cm\\.exchange_rate\\.refresh:${r.shop.orgId}:`));
    assert.ok(req.who.startsWith("system:"), "the scheduler acts as a named system actor, not as a person");
    const receipts = (await r.t.pool.query("select event from base.cm__gov_receipts where org_id = $1 and action = 'cm.exchange_rate.refresh' order by created_at", [r.shop.orgId])).rows.map((x) => x.event);
    assert.ok(receipts.includes("requested") && receipts.includes("executed"), receipts.join());
    assert.ok((await r.events("exchange_rates/update")).some((e) => e.rate === "1.41" && e.source === "sched"));
    // The same tick again: the shop is fresh now, so there is no second request and no second rate.
    const again = await refreshAll(rt, { now: T });
    assert.equal(again.stored, 0);
    assert.equal((await requests()).length, 1);
  });

  test("a shop whose policy refuses the action keeps its rates", async () => {
    const { fixedRates, refreshAll } = await import("./rates.ts");
    await r.t.pool.query("insert into base.cm__gov_policy (org_id, rules) values ($1, $2) on conflict (org_id) do update set rules = excluded.rules", [r.shop.orgId, JSON.stringify({ "cm.exchange_rate.refresh": { level: 0 } })]);
    try {
      const T = new Date(Date.now() + 20 * 3_600_000);
      const before = await rateRows();
      const out = await refreshAll(await runtimeWith(fixedRates({ CAD: "1.45", GBP: "0.81" }, "denied", () => T)), { now: T });
      assert.deepEqual([out.stored, out.denied], [0, 1]);
      assert.equal(await rateRows(), before);
    } finally {
      await r.t.pool.query("delete from base.cm__gov_policy where org_id = $1", [r.shop.orgId]);
    }
  });
});

describe("Shopify's market status, manual rate and rounding switch reach the model", () => {
  test("the parser maps status, currencySettings.baseCurrencyManualRate and roundingEnabled", async () => {
    const { parseMarketInput } = await import("./admin.ts");
    const patch = parseMarketInput({ name: "Australia", status: "DRAFT", currencySettings: { baseCurrency: "CAD", baseCurrencyManualRate: "1.37", roundingEnabled: true } }, true);
    assert.equal(patch.enabled, false);
    assert.deepEqual(patch.exchangeRate, { rate: "1.37", source: "manual" });
    assert.equal(patch.rounding, "ends_99");
    assert.equal(parseMarketInput({ status: "ACTIVE" }, false).enabled, true);
    assert.equal(parseMarketInput({ currencySettings: { roundingEnabled: false } }, false).rounding, "none");
    assert.equal(parseMarketInput({ currencySettings: { baseCurrencyManualRate: null } }, false).exchangeRate, undefined);
  });

  test("a draft market in a currency with no stored rate is created with the caller's manual rate, stores it, and is not sold in until it is active", async () => {
    const { cartIn } = await import("./test-support.ts");
    const created = await w.admin("POST", "/markets", {
      name: "Japan", status: "DRAFT", regions: [{ countryCode: "JP" }], currencySettings: { baseCurrency: "JPY", baseCurrencyManualRate: "150", roundingEnabled: false },
    });
    // JPY is not a currency the checkout takes; EUR is.
    assert.equal(created.status, 400);
    assert.equal(created.json.userErrors[0].code, "UNSUPPORTED_CURRENCY");
    const au = await w.admin("POST", "/markets", { name: "Germany draft", status: "DRAFT", regions: [{ countryCode: "DE" }], currencySettings: { baseCurrency: "EUR", baseCurrencyManualRate: "0.92", roundingEnabled: true } });
    assert.equal(au.status, 201, JSON.stringify(au.json));
    assert.equal(au.json.market.status, "DRAFT");
    assert.equal(au.json.market.enabled, false);
    assert.equal(au.json.market.currencySettings.roundingEnabled, true);
    const rate = (await w.t.pool.query("select rate, source from base.cm__exchange_rates where org_id = $1 and quote_currency = 'EUR'", [w.shop.orgId])).rows;
    assert.deepEqual(rate.map((x) => [Number(x.rate), x.source]), [[0.92, "manual"]]);
    const cart = await cartIn(w, "DE", [{ variant: w.shop.A, quantity: 1 }]);
    assert.equal(cart.cart.currency, "USD", "a draft market sells nothing");
    const live = await w.ok("PATCH", `/markets/${au.json.market.uuid}`, { expectedVersion: au.json.market.version, status: "ACTIVE" });
    assert.equal(live.market.status, "ACTIVE");
    assert.equal((await cartIn(w, "DE", [{ variant: w.shop.A, quantity: 1 }])).cart.currency, "EUR");
  });

  test("status and the deprecated enabled flag cannot disagree", async () => {
    const res = await w.admin("POST", "/markets", { name: "Both", status: "ACTIVE", enabled: false, regions: [], currencySettings: { baseCurrency: "USD" } });
    assert.equal(res.status, 400);
    assert.deepEqual(res.json.userErrors[0].field, ["status"]);
  });
});

describe("rounding is allocated once across lines and refunds, so the reports reconcile", () => {
  let x: MarketWorld;
  before(async () => {
    x = await marketWorld("pre5recon");
    // CAD 2.00 per USD 1.00, and both variants at the fixed price CAD 0.01: a CAD 0.01 line is USD 0.005, which rounds up on its own.
    await x.ok("PUT", "/exchange-rates", { quoteCurrency: "CAD", rate: "2", source: "test" });
    await x.ok("PUT", `/markets/${x.ca.uuid}/prices`, { prices: [A, B].map((v) => ({ variantId: v(x).gid, price: { amount: "0.01", currencyCode: "CAD" } })) });
  });
  after(async () => { await x.done(); });
  const A = (m: MarketWorld) => m.shop.A;
  const B = (m: MarketWorld) => m.shop.B;

  test("two CAD 0.01 lines are USD 0.01 in every report, and a refund in parts takes back exactly what the order holds", async () => {
    const { cartIn, pay, startCheckout } = await import("./test-support.ts");
    const { salesByProduct, salesOverTime } = await import("../reports/reports.ts");
    const order = await pay(x, (await startCheckout(x, await cartIn(x, "CA", [{ variant: x.shop.A, quantity: 1 }, { variant: x.shop.B, quantity: 1 }]))).checkout, 301);
    assert.deepEqual([order.currency, Number(order.totalMinor), Number(order.shopTotalMinor)], ["CAD", 1002, 501]);
    const range = { from: null, to: null, interval: "total" as const, timezone: "UTC" };
    const before = await salesOverTime(x.db, x.shop.orgId, range);
    assert.equal(before.totals.gross_sales, 1);
    for (const by of ["variant", "product"] as const) {
      const report = await salesByProduct(x.db, x.shop.orgId, range, by);
      assert.equal(report.totals.gross_sales, 1, `${by}: the lines add up to the order's USD 0.01`);
      assert.equal(report.reconciliation.gross_sales_reconcile, true, by);
    }
    for (const amountMinor of [1, 1, 1000]) {
      const res = await x.admin("POST", `/orders/${order.number}/refunds`, { amountMinor, reason: "parts" });
      assert.equal(res.status, 201, JSON.stringify(res.json));
    }
    const after = await salesOverTime(x.db, x.shop.orgId, range);
    assert.equal(after.reconciliation.order_ledger_refunded, 501, "refunded in three parts, the whole USD 5.01 comes back, not 5.02");
    assert.equal(after.totals.returns, 501);
    assert.equal(after.reconciliation.reconciles, true);
    assert.equal(after.totals.total_sales, 0);
  });
});

describe("an existing cart does not keep a market that has been disabled", () => {
  let c: MarketWorld;
  before(async () => { c = await marketWorld("pre5cart"); });
  after(async () => { await c.done(); });
  const gidOf = (cart: { credentials: { token: string; key: string } }) => `gid://shopify/Cart/${cart.credentials.token}?key=${cart.credentials.key}`;
  const setEnabled = async (enabled: boolean) => {
    const version = (await c.ok("GET", `/markets/${c.ca.uuid}`, undefined)).market.version;
    await c.ok("PATCH", `/markets/${c.ca.uuid}`, { expectedVersion: version, enabled });
  };

  test("a disabled market falls back for browsing and requires a served destination at checkout", async () => {
    const { cartIn, startCheckout } = await import("./test-support.ts");
    const { readCart, writeCart } = await import("../cart/cart.ts");
    const { carts } = await import("../db/schema.ts");
    const ctx = { ...c.shop.ctx, country: "CA" };
    const read = await cartIn(c, "CA", [{ variant: c.shop.A, quantity: 1 }]);
    assert.equal(read.cart.currency, "CAD");
    const other = await cartIn(c, "CA", [{ variant: c.shop.A, quantity: 1 }]);
    const forCheckout = await cartIn(c, "CA", [{ variant: c.shop.A, quantity: 1 }]);
    await setEnabled(false);
    try {
      const reread = await readCart(ctx, gidOf(read));
      assert.equal(reread!.cart.currency, "USD", "the disabled market's prices are gone");
      assert.equal(reread!.pricing.subtotalMinor, 2000n);
      assert.equal(reread!.inputs.presentment, null);

      const changed = await writeCart(ctx, { kind: "note", note: "hi" }, gidOf(other));
      assert.equal(changed.cart!.cart.currency, "USD");
      const [saved] = await c.db.select().from(carts).where(eq(carts.id, other.cart.id));
      assert.equal(saved.currency, "USD");
      assert.equal(saved.marketId, c.us.uuid);

      const denied = await c.app.request(`/checkout/${forCheckout.credentials.token}?key=${forCheckout.credentials.key}`);
      assert.match(await denied.text(), /Choose a country served by this shop/);
      assert.equal(c.stripe.sessions.size, 0);
      await writeCart(ctx, { kind: "buyer", buyerIdentity: { countryCode: "US" } }, gidOf(forCheckout));
      const started = await startCheckout(c, forCheckout);
      assert.equal(started.checkout.currency, "USD");
      assert.equal(started.checkout.marketId, c.us.uuid);
      assert.equal((started.session.params.line_items as { price_data: { currency: string } }[])[0].price_data.currency, "usd");
    } finally {
      await setEnabled(true);
    }
  });
});

describe("tax-inclusive pricing of the primary market reaches the checkout", () => {
  let t: MarketWorld;
  before(async () => { t = await marketWorld("pre5tax"); });
  after(async () => { await t.done(); });

  test("a primary market that includes taxes in its prices makes a tax-inclusive checkout and order, also with Stripe Tax (TAX-02)", async () => {
    const { cartIn, pay, startCheckout } = await import("./test-support.ts");
    const { shops } = await import("../db/schema.ts");
    const version = (await t.ok("GET", `/markets/${t.us.uuid}`, undefined)).market.version;
    const patched = await t.ok("PATCH", `/markets/${t.us.uuid}`, { expectedVersion: version, priceInclusions: { taxPricingStrategy: "INCLUDES_TAXES_IN_PRICE" } });
    assert.equal(patched.market.priceInclusions.taxPricingStrategy, "INCLUDES_TAXES_IN_PRICE");

    const started = await startCheckout(t, await cartIn(t, "US", [{ variant: t.shop.A, quantity: 1 }]));
    assert.equal(started.checkout.taxesIncluded, true);
    assert.equal((await pay(t, started.checkout, 401)).taxesIncluded, true);

    await t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, t.shop.orgId));
    try {
      const taxed = await startCheckout(t, await cartIn(t, "US", [{ variant: t.shop.A, quantity: 1 }]));
      assert.equal(taxed.checkout.taxesIncluded, true);
      assert.deepEqual(taxed.session.params.line_items?.map((l) => l.price_data?.tax_behavior), ["inclusive"], "Stripe Tax finds the tax inside the prices");
    } finally {
      await t.db.update(shops).set({ taxMode: "none" }).where(eq(shops.orgId, t.shop.orgId));
    }
  });
});
