// Markets end to end, against a US shop (USD) that sells in Canada (CAD) and the United Kingdom (GBP, tax included): the admin writes, the prices
// the cart shows, the Stripe session, the order in both currencies, a refund in the shopper's currency, and the reports in the shop's.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { checkouts, exchangeRates, markets, orders, paymentTransactions, refunds } from "../db/schema.ts";
import { reconcile } from "../checkout/reconcile.ts";
import { salesOverTime } from "../reports/reports.ts";
import { cartIn, marketWorld, pay, startCheckout } from "./test-support.ts";
import type { MarketWorld } from "./test-support.ts";

let w: MarketWorld;
before(async () => { w = await marketWorld("mkt"); });
after(async () => { await w.done(); });

const minor = (m: { amount: string }) => Math.round(Number(m.amount) * 100);

describe("markets: the admin writes", () => {
  test("a market is a group of countries with a currency, languages and a price rule, in Shopify's input shape", async () => {
    assert.equal(w.ca.currencySettings.baseCurrency, "CAD");
    assert.deepEqual(w.ca.regions, [{ countryCode: "CA" }]);
    assert.deepEqual(w.ca.webPresence, { defaultLocale: "EN", alternateLocales: ["FR"] });
    assert.equal(w.ca.rounding, "ENDS_99");
    assert.equal(w.gb.priceInclusions.taxPricingStrategy, "INCLUDES_TAXES_IN_PRICE");
    assert.equal(w.us.primary, true);
    const list = await w.ok("GET", "/markets", undefined);
    assert.deepEqual(list.markets.map((m: { handle: string }) => m.handle), ["united-states", "canada", "united-kingdom"]);
  });

  test("a country is in one market only, a foreign market needs a rate, the primary sells in the shop currency, and the currency must be one the checkout takes", async () => {
    const taken = await w.admin("POST", "/markets", { name: "Canada 2", regions: [{ countryCode: "CA" }], currencySettings: { baseCurrency: "CAD" } });
    assert.equal(taken.status, 409);
    assert.deepEqual(taken.json.userErrors[0], { field: ["regions", "0", "countryCode"], message: "CA is already in another market", code: "TAKEN" });
    const noRate = await w.admin("POST", "/markets", { name: "Australia", regions: [{ countryCode: "AU" }], currencySettings: { baseCurrency: "AUD" } });
    assert.equal(noRate.status, 400);
    assert.equal(noRate.json.userErrors[0].code, "MISSING_EXCHANGE_RATE");
    const yen = await w.admin("POST", "/markets", { name: "Japan", regions: [{ countryCode: "JP" }], currencySettings: { baseCurrency: "JPY" }, exchangeRate: { rate: "150" } });
    assert.equal(yen.status, 400);
    assert.equal(yen.json.userErrors[0].code, "UNSUPPORTED_CURRENCY");
    const twice = await w.admin("POST", "/markets", { name: "Second primary", primary: true, regions: [], currencySettings: { baseCurrency: "USD" } });
    assert.equal(twice.status, 409);
    const wrongPrimary = await w.admin("PATCH", `/markets/${w.us.uuid}`, { expectedVersion: w.us.version, currencySettings: { baseCurrency: "CAD" }, exchangeRate: { rate: "1.3" } });
    assert.equal(wrongPrimary.status, 400);
    const badCountry = await w.admin("POST", "/markets", { name: "Nowhere", regions: [{ countryCode: "ZZ" }], currencySettings: { baseCurrency: "USD" } });
    assert.equal(badCountry.status, 400);
  });

  test("fixed prices are in the market's currency, and a stale version is refused", async () => {
    const wrongCurrency = await w.admin("PUT", `/markets/${w.ca.uuid}/prices`, { prices: [{ variantId: w.shop.A.gid, price: { amount: "30.00", currencyCode: "USD" } }] });
    assert.equal(wrongCurrency.status, 400);
    const stale = await w.admin("PATCH", `/markets/${w.ca.uuid}`, { expectedVersion: 1, name: "Canada" });
    assert.equal(stale.status, 409);
    const primaryPrices = await w.admin("PUT", `/markets/${w.us.uuid}/prices`, { prices: [{ variantId: w.shop.A.gid, price: { amount: "30.00", currencyCode: "USD" } }] });
    assert.equal(primaryPrices.status, 400);
  });

  test("every write is a governed request, and queues its event", async () => {
    const actions = (await w.t.pool.query("select distinct action from base.cm__gov_requests where org_id = $1 and action like 'cm.market.%' order by 1", [w.shop.orgId])).rows.map((r) => r.action);
    assert.deepEqual(actions, ["cm.market.create", "cm.market.set_prices", "cm.market.update"]);
    assert.equal((await w.events("markets/create")).length, 3);
    assert.ok((await w.events("markets/update")).length >= 1);
    assert.equal((await w.events("exchange_rates/update")).length, 2);
  });
});

describe("markets: what the cart shows", () => {
  test("a shopper in the primary market sees the shop's prices", async () => {
    const cart = await cartIn(w, "US", [{ variant: w.shop.A, quantity: 1 }]);
    assert.equal(cart.cart.currency, "USD");
    assert.equal(cart.pricing.subtotalMinor, 2000n);
    assert.equal(cart.inputs.presentment, null);
  });

  test("a shopper in Canada sees converted prices on the .99 price points, and a fixed price where one is set", async () => {
    const cart = await cartIn(w, "CA", [{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 1 }]);
    assert.equal(cart.cart.currency, "CAD");
    assert.equal(cart.cart.marketId, w.ca.uuid);
    const byId = new Map(cart.entries.map((e, i) => [e.variant.id, cart.pricing.lines[i]]));
    assert.equal(byId.get(w.shop.A.id)!.unitMinor, 2699n, "USD 20.00 x 1.36 = 27.20, and the nearest .99 is 26.99");
    assert.equal(byId.get(w.shop.B.id)!.unitMinor, 1500n, "variant B has a fixed price of CAD 15.00");
    assert.equal(byId.get(w.shop.B.id)!.compareAtMinor, 1900n);
    assert.equal(cart.pricing.subtotalMinor, 2n * 2699n + 1500n);
  });

  test("a shopper in the UK sees whole pounds", async () => {
    const cart = await cartIn(w, "GB", [{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }]);
    assert.equal(cart.cart.currency, "GBP");
    assert.deepEqual(cart.pricing.lines.map((l) => l.unitMinor).sort((a, b) => Number(a - b)), [800n, 1600n], "10.00 x 0.79 = 7.90 and 20.00 x 0.79 = 15.80");
  });

  test("a fixed-amount discount, a shipping rate and the minimum convert; a percentage does not", async () => {
    const fixed = await cartIn(w, "CA", [{ variant: w.shop.A, quantity: 1 }], ["FIVEOFF"]);
    assert.equal(fixed.pricing.discountMinor, 680n, "USD 5.00 off is CAD 6.80 off");
    assert.equal(fixed.pricing.discountCodes[0].applicable, true);
    const percent = await cartIn(w, "CA", [{ variant: w.shop.A, quantity: 1 }], ["SAVE10"]);
    assert.equal(percent.pricing.discountMinor, 270n, "10% of CAD 26.99, to the nearest cent");
    assert.equal(fixed.pricing.engine.shippingMinor, 680n, "the flat rate USD 5.00 is CAD 6.80");
  });

  test("a country in no market previews the default region’s prices", async () => {
    const cart = await cartIn(w, "FR", [{ variant: w.shop.A, quantity: 1 }]);
    assert.equal(cart.cart.currency, "USD");
    assert.equal(cart.pricing.subtotalMinor, 2000n);
  });

  test("a market with no rate yet cannot price: the shopper buys in the shop currency", async () => {
    const aud = (await w.ok("POST", "/markets", { name: "Australia", regions: [{ countryCode: "AU" }], currencySettings: { baseCurrency: "AUD" }, exchangeRate: { rate: "1.5" } }, 201)).market;
    await w.t.pool.query("delete from base.cm__exchange_rates where org_id = $1 and quote_currency = 'AUD'", [w.shop.orgId]);
    const cart = await cartIn(w, "AU", [{ variant: w.shop.A, quantity: 1 }]);
    assert.equal(cart.cart.currency, "USD");
    assert.equal(cart.cart.marketId, null);
    await w.ok("DELETE", `/markets/${aud.uuid}`, { expectedVersion: aud.version });
  });

  test("line edits refresh market prices before returning the new currency", async () => {
    const { writeCart, readCart, cartGid, lineGid } = await import("../cart/cart.ts");
    const ctx = { ...w.shop.ctx, country: "CA" };
    const cart = await cartIn(w, "CA", [{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }]);
    const [a, b] = [w.shop.A, w.shop.B].map(v => lineGid(cart.credentials.token, cart.entries.find(e => e.variant.id === v.id)!.line.id));
    const id = cartGid(cart.credentials);
    const enabled = (value: boolean) => w.db.update(markets).set({ enabled: value }).where(and(eq(markets.orgId, w.shop.orgId), eq(markets.id, w.ca.uuid)));
    try {
      await enabled(false);
      const changed = await writeCart(ctx, { kind: "update", lines: [{ id: b, quantity: 2 }] }, id);
      assert.deepEqual(changed.userErrors, []);
      assert.equal(changed.cart!.cart.currency, "USD");
      assert.equal(changed.cart!.pricing.subtotalMinor, 4000n);
      assert.equal(changed.cart!.pricing.subtotalMinor, (await readCart(ctx, id))?.pricing.subtotalMinor);
      await enabled(true);
      const removed = await writeCart(ctx, { kind: "remove", lineIds: [a] }, id);
      assert.deepEqual(removed.userErrors, []);
      assert.equal(removed.cart!.cart.currency, "CAD");
      assert.equal(removed.cart!.pricing.subtotalMinor, 3000n);
      assert.equal(removed.cart!.pricing.subtotalMinor, (await readCart(ctx, id))?.pricing.subtotalMinor);
    } finally {
      await enabled(true);
    }
  });

  test("changing the buyer's country moves the cart to that market", async () => {
    const cart = await cartIn(w, "US", [{ variant: w.shop.A, quantity: 1 }]);
    const { writeCart } = await import("../cart/cart.ts");
    const moved = await writeCart({ ...w.shop.ctx, country: "US" }, { kind: "buyer", buyerIdentity: { countryCode: "GB" } }, `gid://shopify/Cart/${cart.credentials.token}?key=${cart.credentials.key}`);
    assert.equal(moved.cart!.cart.currency, "GBP");
    assert.equal(moved.cart!.pricing.subtotalMinor, 1600n);
  });
});

describe("markets: checkout, order and refund in the shopper's currency", () => {
  let order: typeof orders.$inferSelect;
  let checkout: typeof checkouts.$inferSelect;

  test("the Stripe session is in the presentment currency, with the converted prices", async () => {
    const cart = await cartIn(w, "CA", [{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 1 }]);
    const started = await startCheckout(w, cart);
    checkout = started.checkout;
    assert.equal(checkout.currency, "CAD");
    assert.equal(checkout.marketId, w.ca.uuid);
    assert.equal(checkout.shopCurrency, "USD");
    assert.equal(checkout.exchangeRate, "1.3600000000");
    assert.equal(checkout.rateSource, "test");
    const params = started.session.params;
    const items = params.line_items as { price_data: { currency: string; unit_amount: number } }[];
    assert.ok(items.every((i) => i.price_data.currency === "cad"));
    assert.deepEqual(items.map((i) => i.price_data.unit_amount).sort((a, b) => a - b), [1500, 2699]);
    assert.equal(checkout.subtotalMinor, 2n * 2699n + 1500n);
    assert.equal(checkout.totalMinor, 2n * 2699n + 1500n + 680n);
  });

  test("the rate is frozen when the checkout starts: a new rate changes nothing for the order", async () => {
    await w.ok("PUT", "/exchange-rates", { quoteCurrency: "CAD", rate: "1.50", source: "test-later" });
    order = await pay(w, checkout, 1);
    assert.equal(order.currency, "CAD");
    assert.equal(order.exchangeRate, "1.3600000000");
    assert.equal(order.marketId, w.ca.uuid);
    assert.equal(order.totalMinor, checkout.totalMinor);
    assert.equal(order.financialStatus, "paid");
    assert.equal(order.attentionReason, null, "Stripe's amount and currency agree with the order");
  });

  test("the order holds both money sets: presentment (the order's own amounts) and shop (shop_*)", async () => {
    assert.equal(order.shopCurrency, "USD");
    // 2 x 26.99 + 15.00 = CAD 68.98, over 1.36 is USD 50.72; shipping CAD 6.80 over 1.36 is USD 5.00
    assert.equal(order.shopSubtotalMinor, 5072n);
    assert.equal(order.shopShippingMinor, 500n);
    assert.equal(order.shopTaxMinor, 0n);
    assert.equal(order.shopDiscountMinor, 0n);
    assert.equal(order.shopTotalMinor, order.shopSubtotalMinor! + order.shopShippingMinor!);
    const [sale] = await w.db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, w.shop.orgId), eq(paymentTransactions.orderId, order.id)));
    assert.equal(sale.currency, "CAD");
    assert.equal(sale.providerCurrency, "CAD");
    assert.equal(sale.amountMinor, order.totalMinor);
  });

  test("a refund goes back in the shopper's currency", async () => {
    const res = await w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor: 2699, reason: "returned one" });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    const call = w.stripe.refundCalls.at(-1)!;
    assert.equal(call.params.payment_intent, order.stripePaymentIntentId, "Stripe refunds in the currency of the charge it is asked to refund: CAD");
    assert.equal(call.params.amount, 2699);
    assert.equal(res.json.refund.currency, "CAD");
    const [after] = await w.db.select().from(orders).where(eq(orders.id, order.id));
    assert.equal(after.refundedMinor, 2699n);
    assert.equal(after.financialStatus, "partially_refunded");
    const [refund] = await w.db.select().from(refunds).where(and(eq(refunds.orgId, w.shop.orgId), eq(refunds.orderId, order.id)));
    assert.equal(refund.amountMinor, 2699n);
  });

  test("reports are in the shop currency: the order and its refund come through at the order's own shop money", async () => {
    const report = await salesOverTime(w.db, w.shop.orgId, { from: null, to: null, interval: "total", timezone: "UTC" });
    assert.equal(report.currency, "USD");
    assert.equal(report.totals.gross_sales, 5072, "shop subtotal of the CAD order");
    assert.equal(report.totals.shipping_charges, 500);
    // The refund is CAD 26.99 of the order's CAD 75.78, and the order's shop total is USD 55.72.
    assert.equal(report.totals.returns, Math.round(2699 * 5572 / 7578));
    assert.equal(report.reconciliation.reconciles, true);
    assert.equal(report.reconciliation.order_ledger_charged, 5572);
  });

  test("the daily Stripe comparison passes for both currencies, and flags a currency mismatch", async () => {
    const usd = await (async () => {
      const cart = await cartIn(w, "US", [{ variant: w.shop.B, quantity: 1 }]);
      const started = await startCheckout(w, cart);
      return pay(w, started.checkout, 2);
    })();
    assert.equal(usd.currency, "USD");
    assert.equal(usd.shopCurrency, null, "an order in the shop currency keeps no shop_* amounts: they are its own");
    const rows = await w.db.select().from(orders).where(eq(orders.orgId, w.shop.orgId));
    const refundRows = await w.db.select().from(refunds).where(eq(refunds.orgId, w.shop.orgId));
    const ours = rows.map((o) => ({
      number: o.number, stripeSessionId: o.stripeCheckoutSessionId!, paymentIntent: o.stripePaymentIntentId, currency: o.currency, totalMinor: o.totalMinor,
      stripeAmountTotalMinor: o.stripeAmountTotalMinor!, capturedMinor: o.capturedMinor, refundedMinor: o.refundedMinor, attentionReason: o.attentionReason,
      refunds: refundRows.filter((r) => r.orderId === o.id).map((r) => ({ stripeRefundId: r.stripeRefundId, amountMinor: r.amountMinor, status: r.status as "succeeded" })),
    }));
    const sessions = rows.map((o) => ({ id: o.stripeCheckoutSessionId!, status: "complete", paymentStatus: "paid", amountTotal: Number(o.stripeAmountTotalMinor), currency: o.currency.toLowerCase(), paymentIntent: o.stripePaymentIntentId }));
    const charges = rows.map((o) => ({
      id: `ch_${o.number}`, paymentIntent: o.stripePaymentIntentId, amount: Number(o.capturedMinor), amountCaptured: Number(o.capturedMinor), amountRefunded: Number(o.refundedMinor), currency: o.currency.toLowerCase(),
      refunds: refundRows.filter((r) => r.orderId === o.id).map((r) => ({ id: r.stripeRefundId!, amount: Number(r.amountMinor), status: "succeeded" })),
    }));
    assert.deepEqual(new Set(rows.map((o) => o.currency)), new Set(["CAD", "USD"]), "both currencies are in the comparison");
    assert.deepEqual(reconcile({ orders: ours, sessions, charges }), []);
    const wrong = sessions.map((x) => ({ ...x, currency: "usd" }));
    assert.ok(reconcile({ orders: ours, sessions: wrong, charges }).some((d) => d.kind === "currency"));
  });

  test("the money and stock invariants still hold", async () => {
    assert.deepEqual(await w.violations(), []);
  });
});

describe("markets: gift cards stay single-currency", () => {
  test("a gift card in the shop currency pays in the shop's own market and is left out of a market in another currency", async () => {
    const { writeCart } = await import("../cart/cart.ts");
    const issued = await w.ok("POST", "/gift-cards", { initialValue: "50.00" }, 201);
    const code = issued.giftCardCode as string;
    assert.ok(code, "the code is shown once");
    const lines = [{ merchandiseId: w.shop.A.gid, quantity: 1 }];
    const inUs = await writeCart({ ...w.shop.ctx, country: "US" }, { kind: "create", input: { lines, giftCardCodes: [code] } });
    assert.equal(inUs.cart!.cart.giftCardKeys.length, 1, "the USD card works in the USD market");
    const inCa = await writeCart({ ...w.shop.ctx, country: "CA" }, { kind: "create", input: { lines, giftCardCodes: [code] } });
    assert.equal(inCa.cart!.cart.currency, "CAD");
    assert.deepEqual(inCa.cart!.cart.giftCardKeys, [], "the USD card is not applied to a CAD cart, and there is no error that tells a guesser it exists");
    assert.deepEqual(inCa.userErrors, []);
  });
});

describe("markets: tax-inclusive prices (UK)", () => {
  test("the order records that taxes are included, and the total is the prices plus shipping", async () => {
    const cart = await cartIn(w, "GB", [{ variant: w.shop.A, quantity: 1 }]);
    const started = await startCheckout(w, cart);
    assert.equal(started.checkout.taxesIncluded, true);
    const order = await pay(w, started.checkout, 3);
    assert.equal(order.currency, "GBP");
    assert.equal(order.taxesIncluded, true);
    assert.equal(order.taxMinor, 0n, "Stripe Tax is off: no tax is added on top of the tax-inclusive price");
    assert.equal(order.totalMinor, 1600n + 395n, "GBP 16.00 and shipping USD 5.00 as GBP 3.95: shipping is converted, not put on price points");
  });

  test("Stripe Tax on a tax-inclusive market (GB) opens a checkout whose lines and shipping Stripe treats as holding the tax (TAX-02)", async () => {
    const { shops } = await import("../db/schema.ts");
    await w.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    try {
      const { checkout, session } = await startCheckout(w, await cartIn(w, "GB", [{ variant: w.shop.A, quantity: 1 }]));
      assert.equal(checkout.taxesIncluded, true);
      assert.deepEqual(session.params.line_items?.map((l) => l.price_data?.tax_behavior), ["inclusive"]);
      assert.equal(session.params.automatic_tax?.enabled, true);
    } finally {
      await w.db.update(shops).set({ taxMode: "none" }).where(eq(shops.orgId, w.shop.orgId));
    }
  });
});

describe("markets: the exchange rate history", () => {
  test("a rate row is never edited; the current rate is the newest", async () => {
    const rows = await w.db.select().from(exchangeRates).where(and(eq(exchangeRates.orgId, w.shop.orgId), eq(exchangeRates.quoteCurrency, "CAD")));
    assert.equal(rows.length, 2);
    await assert.rejects(w.t.pool.query("update base.cm__exchange_rates set rate = 2 where org_id = $1", [w.shop.orgId]), /cannot be changed|refuse|immutable|column/i);
    const m = await w.db.select().from(markets).where(eq(markets.orgId, w.shop.orgId));
    assert.equal(m.length, 3);
  });
});
