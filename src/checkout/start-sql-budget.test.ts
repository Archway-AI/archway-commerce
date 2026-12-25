// CHECKOUT-START-SQL1: how many statements the cart writes and the checkout start send to Postgres, counted on the wire (every pg round trip,
// BEGIN and COMMIT included), and what they produce. A change that adds a statement to these hot paths fails here and has to raise the budget on
// purpose; a change that alters what they price, hold, count or save fails the parity half, whose expected values were taken from the code before
// the round trips were cut (474ccc04). SQL_PROFILE=1 prints each counted statement and its time.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, desc, eq, sql } from "drizzle-orm";
import pg from "pg";
import { writeCart } from "../cart/cart.ts";
import { withOrg } from "../db/org-scope.ts";
import { loadShopSettings, withShopSettings } from "../shop/settings.ts";
import type { ShopSettings } from "../shop/settings.ts";
import { carts, checkouts, exchangeRates, inventoryLevels, inventoryReservations, products, sellingPlans } from "../db/schema.ts";
import { marketWorld, type MarketWorld } from "../markets/test-support.ts";
import { GROUP_BODY, registerBillingRoute } from "../subscriptions/test-support.ts";
import { setTestOnHand } from "./test-support.ts";
import { startCheckout, type SnapshotLine } from "./start.ts";

/** The statement ceilings, as measured on PostgreSQL 18. Lower one when a change removes statements; raising one is a decision, not a fix. */
const BUDGET = {
  cartCreate: 9,
  cartLinesAdd: 8,
  cartLinesUpdate: 8,
  cartDiscountCodesUpdate: 8,
  cartCreateMarket: 12,
  startOneTime: 14, // 16 before SCALE-DISCOUNT-USES1 (db/0878: cart update + code count + stock hold fused into one round trip)
  startOneTimeMarket: 15, // 17 before SCALE-DISCOUNT-USES1
  startSubscriptionMarket: 16, // 17 before SCALE-DISCOUNT-USES1 (cart update + stock hold fused into one round trip)
};
const PROFILE = process.env.SQL_PROFILE === "1";

let log: { text: string; ms: number }[] | null = null;
// Both logins bind withTx's org with the transaction's BEGIN, in one round trip; a BEGIN outside withTx on the owner login can still send it after (src/db/client.ts withTx).
// It is the same transaction either way, so the bind is not counted on its own and the budgets hold on both logins.
const OWNER_BIND = /^select set_config\('app\.org_id'/;
const send = pg.Client.prototype.query;
pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
  const run = () => (send as (...a: unknown[]) => unknown).apply(this, args);
  if (!log) return run();
  const first = args[0] as string | { text?: string };
  const entry = { text: (typeof first === "string" ? first : first?.text ?? "?").replace(/\s+/g, " ").trim(), ms: 0 };
  if (OWNER_BIND.test(entry.text)) return run();
  log.push(entry);
  const started = performance.now();
  const out = run();
  const done = () => { entry.ms = performance.now() - started; };
  if (out && typeof (out as Promise<unknown>).then === "function") (out as Promise<unknown>).then(done, done);
  return out;
} as typeof pg.Client.prototype.query;

/** Runs `run` and counts the statements it sends; nothing else may use the database meanwhile. */
async function counted<T>(name: keyof typeof BUDGET, run: () => Promise<T>): Promise<T> {
  log = [];
  const started = performance.now();
  try {
    return await run();
  } finally {
    const sent = log;
    log = null;
    if (name.startsWith("start")) {
      // Pricing and reservation are separate reads. Count the work inside the pricing query, too:
      // it needs bundle membership without fetching each component's product or display stock.
      const items = sent.find(({ text }) => /\bcm__cart_lines\b/i.test(text) && /\bcm__variants\b/i.test(text) && /"variantId"/.test(text));
      assert.ok(items, "captured the checkout pricing read");
      assert.doesNotMatch(items.text, /\bcm__(?:variant_sellable|inventory_levels|media|variant_option_values)\b/i, "pricing loaded storefront display data");
      assert.equal(items.text.match(/\bcm__products\b/gi)?.length, 1, "pricing also loaded component products");
      const stock = sent.findIndex(({ text }) => text.includes("cm__inventory_levels") && /for (no key )?update/i.test(text));
      assert.ok(stock >= 0, `${name} must update inventory`);
      assert.match(sent[stock + 1].text, /^commit$/i, `${name} must commit immediately after locking stock`);
    }
    if (PROFILE) {
      console.log(`\n## ${name}: ${sent.length} statements, ${(performance.now() - started).toFixed(2)} ms`);
      for (const [i, s] of sent.entries()) console.log(`${String(i + 1).padStart(3)} ${s.ms.toFixed(2).padStart(7)}ms  ${s.text.slice(0, 150)}`);
    }
    if (!PROFILE) assert.ok(sent.length <= BUDGET[name], `${name} sent ${sent.length} statements, budget ${BUDGET[name]}:\n${sent.map((s) => s.text.slice(0, 120)).join("\n")}`);
  }
}

/** Compares, or with SQL_PROFILE=1 prints what there is to compare (how the expected values were taken). */
const same = (name: string, actual: unknown, expected: unknown) => {
  if (PROFILE) console.log(`PARITY ${name} ${JSON.stringify(actual, (_k, v) => (typeof v === "bigint" ? `${v}n` : v))}`);
  else assert.deepEqual(actual, expected);
};

describe("CHECKOUT-START-SQL1: statement budget and parity of the cart writes and the checkout start", () => {
  let w: MarketWorld;
  let monthlyGid: string;
  let billing: Awaited<ReturnType<typeof registerBillingRoute>> | undefined;
  let shopSettings: ShopSettings;

  before(async () => {
    w = await marketWorld("sqlbudget", { shippingCountries: ["US", "CA", "GB"] });
    await setTestOnHand(w.db, w.shop.orgId, w.shop.A.id, w.shop.locationId, 100);
    const [product] = await w.db.select({ id: products.id }).from(products).where(eq(products.orgId, w.shop.orgId));
    await w.ok("POST", "/selling-plan-groups", GROUP_BODY(product.id), 201);
    const [monthly] = await w.db.select().from(sellingPlans).where(and(eq(sellingPlans.orgId, w.shop.orgId), eq(sellingPlans.adjustmentType, "fixed_amount")));
    monthlyGid = `gid://shopify/SellingPlan/${monthly.legacyId}`;
    // The shop's dispatch (src/server.ts withShop) reads its settings once per request and binds them before any route runs.
    shopSettings = await loadShopSettings(w.db, w.shop.orgId);
  });
  after(async () => { await w.t.drop(); });

  const ctxIn = (country: string) => ({ ...w.shop.ctx, country });
  const name = (id: string) => (id === w.shop.A.id ? "A" : id === w.shop.B.id ? "B" : id);

  /** The priced answer of a cart write, without the ids a run makes fresh. */
  const cartView = (written: Awaited<ReturnType<typeof writeCart>>) => {
    assert.deepEqual(written.userErrors, []);
    const snap = written.cart!;
    return {
      currency: snap.cart.currency, market: snap.cart.marketId === w.ca.uuid ? "CA" : snap.cart.marketId === w.us.uuid ? "US" : snap.cart.marketId,
      status: snap.cart.status, version: snap.cart.version, codes: snap.cart.discountCodes,
      lines: snap.entries.map(({ line, variant, plan }) => [name(variant.id), line.quantity, plan?.plan.name ?? null]),
      subtotal: snap.pricing.subtotalMinor, discount: snap.pricing.discountMinor, total: snap.pricing.totalMinor,
      priced: snap.pricing.lines.map((l) => [l.unitMinor, l.subtotalMinor, l.totalMinor]),
      rate: snap.inputs.presentment?.rateText ?? null,
      warnings: written.warnings.map((x) => x.code),
    };
  };

  /** What a started checkout answered and saved: the answer, its row, its holds, the stock levels, the codes' uses and the cart. */
  const checkoutView = async (cartId: string, created: Extract<Awaited<ReturnType<typeof startCheckout>>, { kind: "page" }>["checkout"]) => {
    const { orgId } = w.shop;
    const [c] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.cartId, cartId), eq(checkouts.status, "open")));
    assert.deepEqual([c.paymentProvider, c.providerAccountId, c.merchantAccountId],
      billing ? ["stripe", billing.providerAccountId, billing.merchantAccountId] : [null, null, null]);
    assert.equal(c.providerSessionId, c.stripeSessionId);
    assert.match(c.checkoutHandle!, /^[a-f0-9]{64}$/);
    const holds = await w.db.select({ variantId: inventoryReservations.variantId, quantity: inventoryReservations.quantity, status: inventoryReservations.status })
      .from(inventoryReservations).where(and(eq(inventoryReservations.orgId, orgId), eq(inventoryReservations.checkoutId, c.id)));
    const levels = await w.db.select({ variantId: inventoryLevels.variantId, reserved: inventoryLevels.reserved }).from(inventoryLevels).where(eq(inventoryLevels.orgId, orgId));
    const { rows: uses } = await w.db.execute<{ code: string | null; used: number }>(sql`
      select d.code,
        (d.used_count + coalesce((select sum(s.used_count)::int from base.cm__discount_code_use_shards s where s.org_id = d.org_id and s.discount_id = d.id), 0))::int as used
      from base.cm__discount_codes d where d.org_id = ${orgId}`);
    const [cart] = await w.db.select({ status: carts.status, version: carts.version, currency: carts.currency }).from(carts).where(and(eq(carts.orgId, orgId), eq(carts.id, cartId)));
    // The rate the checkout froze is the newest stored for its currency, to the microsecond drizzle keeps (a Date's millisecond).
    const [newest] = await w.db.select({ rate: exchangeRates.rate, fetchedAt: exchangeRates.fetchedAt }).from(exchangeRates)
      .where(and(eq(exchangeRates.orgId, orgId), eq(exchangeRates.quoteCurrency, c.currency))).orderBy(desc(exchangeRates.fetchedAt)).limit(1);
    return {
      answer: {
        currency: created.currency, mode: created.mode, totalMinor: created.totalMinor, shipTo: created.shipTo, shippingPhone: created.shippingPhone,
        formSettings: created.formSettings, agentSource: created.agentSource, shopCountry: created.shopCountry, taxMode: created.taxMode,
      },
      checkout: {
        currency: c.currency, mode: c.mode, subtotal: c.subtotalMinor, discount: c.discountMinor, shipping: c.shippingMinor, tax: c.taxMinor, total: c.totalMinor,
        codes: c.discountCodes, rate: c.exchangeRate, rateSource: c.rateSource, rateFetched: c.rateFetchedAt === null ? null : c.rateFetchedAt.getTime() === newest?.fetchedAt.getTime() && c.exchangeRate === newest.rate, shopCurrency: c.shopCurrency,
        taxesIncluded: c.taxesIncluded, taxMode: c.taxMode, cartVersion: c.cartVersion, session: c.stripeSessionId !== null, offer: c.shippingOptions,
        lines: (c.lines as SnapshotLine[]).map((l) => ({
          variant: name(l.variantId), title: l.variantTitle, quantity: l.quantity, unit: l.unitMinor, discount: l.discountMinor, plan: l.sellingPlan?.name ?? null,
          applying: l.discountsApplying?.length ?? null, allocations: l.allocations.map((a) => [a.code, a.kind, a.percentOff, a.amountMinor, a.discountCodeId !== null]),
        })),
      },
      holds: holds.map((h) => [name(h.variantId), h.quantity, h.status]).sort(),
      levels: Object.fromEntries(levels.map((l) => [name(l.variantId), l.reserved])),
      uses: Object.fromEntries(uses.map((u) => [u.code, u.used])),
      cart,
    };
  };

  test("cart writes: create, add lines, update a line, apply a code, and a create in a market", async () => {
    const create = await counted("cartCreate", () => writeCart(ctxIn("US"), {
      kind: "create", input: { lines: [{ merchandiseId: w.shop.A.gid, quantity: 2 }], buyerIdentity: { email: "ada@example.com" } },
    }));
    const { token, key } = create.cart!.credentials;
    const gid = `gid://shopify/Cart/${token}?key=${key}`;
    const add = await counted("cartLinesAdd", () => writeCart(ctxIn("US"), { kind: "add", lines: [{ merchandiseId: w.shop.B.gid, quantity: 1 }] }, gid));
    const lineId = add.cart!.entries.find((e) => e.variant.id === w.shop.B.id)!.line.id;
    const update = await counted("cartLinesUpdate", () => writeCart(ctxIn("US"), { kind: "update", lines: [{ id: `gid://shopify/CartLine/${lineId}?cart=${token}`, quantity: 3 }] }, gid));
    const code = await counted("cartDiscountCodesUpdate", () => writeCart(ctxIn("US"), { kind: "discount", discountCodes: ["SAVE10"] }, gid));
    const market = await counted("cartCreateMarket", () => writeCart(ctxIn("CA"), {
      kind: "create", input: { lines: [{ merchandiseId: w.shop.A.gid, quantity: 1 }, { merchandiseId: w.shop.B.gid, quantity: 1, sellingPlanId: monthlyGid }], discountCodes: ["SAVE10"] },
    }));
    same("cartCreate", cartView(create), EXPECTED.cartCreate);
    same("cartLinesAdd", cartView(add), EXPECTED.cartLinesAdd);
    same("cartLinesUpdate", cartView(update), EXPECTED.cartLinesUpdate);
    same("cartDiscountCodesUpdate", cartView(code), EXPECTED.cartDiscountCodesUpdate);
    same("cartCreateMarket", cartView(market), EXPECTED.cartCreateMarket);
  });

  const start = async (scenario: "startOneTime" | "startOneTimeMarket" | "startSubscriptionMarket", country: string, lines: { merchandiseId: string; quantity: number; sellingPlanId?: string }[], codes: string[]) => {
    const made = await writeCart(ctxIn(country), { kind: "create", input: { lines, discountCodes: codes, buyerIdentity: { email: "ada@example.com" } } });
    assert.deepEqual(made.userErrors, []);
    const { token, key } = made.cart!.credentials;
    // The checkout route binds the shop and its settings before it starts the checkout (row-level security shows the cart only then).
    const started = await counted(scenario, () => withOrg(w.shop.orgId, () => withShopSettings(w.shop.orgId, shopSettings, () => startCheckout(w.db, w.checkout as Parameters<typeof startCheckout>[1], token, key))));
    assert.equal(started.kind, "page");
    same(scenario, await checkoutView(made.cart!.cart.id, (started as Extract<typeof started, { kind: "page" }>).checkout), EXPECTED[scenario]);
  };

  // The tests share one shop and run in order: each checkout's holds and code uses add to the levels and counts the next one reads.
  test("checkout start: one-time, primary market, with a code", async () => {
    await start("startOneTime", "US", [{ merchandiseId: w.shop.A.gid, quantity: 2 }, { merchandiseId: w.shop.B.gid, quantity: 1 }], ["SAVE10"]);
  });

  test("checkout start: one-time, Canada market (a rate and a fixed price), with a code", async () => {
    await start("startOneTimeMarket", "CA", [{ merchandiseId: w.shop.A.gid, quantity: 1 }, { merchandiseId: w.shop.B.gid, quantity: 2 }], ["SAVE10"]);
  });

  test("checkout start: subscription, Canada market", async () => {
    billing = await registerBillingRoute(w.db, w.shop.orgId);
    await start("startSubscriptionMarket", "CA", [{ merchandiseId: w.shop.A.gid, quantity: 2, sellingPlanId: monthlyGid }, { merchandiseId: w.shop.B.gid, quantity: 1, sellingPlanId: monthlyGid }], []);
  });

  // The holds lock every level row in one statement, in (variant, location) order: carts that list the same variants in either order queue on the
  // same first row instead of each holding one and waiting for the other's, and the stock still goes to exactly as many checkouts as it covers.
  test("concurrent checkouts of the same variants in opposite line orders neither deadlock nor oversell", async () => {
    if (PROFILE) return;
    const { orgId, A, B, locationId } = w.shop;
    const reservedOf = async (variantId: string) => (await w.db.select({ n: inventoryLevels.reserved, committed: inventoryLevels.committed }).from(inventoryLevels)
      .where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, variantId), eq(inventoryLevels.locationId, locationId))))[0];
    const deadlocks = async () => Number((await w.t.pool.query("select deadlocks from pg_stat_database where datname = current_database()")).rows[0].deadlocks);
    const a = await reservedOf(A.id);
    await setTestOnHand(w.db, orgId, A.id, locationId, a.n + a.committed + 6);
    const b = await reservedOf(B.id);
    const before = await deadlocks();
    const made = [];
    for (let i = 0; i < 12; i++) {
      const lines = [{ merchandiseId: A.gid, quantity: 1 }, { merchandiseId: B.gid, quantity: 1 }];
      made.push((await writeCart(ctxIn("US"), { kind: "create", input: { lines: i % 2 ? lines.reverse() : lines, buyerIdentity: { email: `c${i}@example.com` } } })).cart!.credentials);
    }
    const results = await Promise.allSettled(made.map(({ token, key }) => withOrg(orgId, () => startCheckout(w.db, w.checkout as Parameters<typeof startCheckout>[1], token, key))));
    const refusals = results.flatMap((r) => (r.status === "rejected" ? [(r.reason as { reason?: string }).reason ?? String(r.reason)] : []));
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 6);
    assert.deepEqual(refusals, Array(6).fill("out_of_stock"));
    assert.equal((await reservedOf(A.id)).n, a.n + 6);
    assert.equal((await reservedOf(B.id)).n, b.n + 6);
    assert.equal(await deadlocks(), before);
  });
});

/** Taken from the code before CHECKOUT-START-SQL1 (474ccc04), on the same shop and carts (SQL_PROFILE=1 prints them). */
const EXPECTED: Record<string, unknown> = {
  cartCreate: { currency: "USD", market: "US", status: "open", version: 1, codes: [], lines: [["A", 2, null]], subtotal: 4000n, discount: 0n, total: 4000n, priced: [[2000n, 4000n, 4000n]], rate: null, warnings: [] },
  cartLinesAdd: { currency: "USD", market: "US", status: "open", version: 2, codes: [], lines: [["B", 1, null], ["A", 2, null]], subtotal: 5000n, discount: 0n, total: 5000n, priced: [[1000n, 1000n, 1000n], [2000n, 4000n, 4000n]], rate: null, warnings: [] },
  cartLinesUpdate: { currency: "USD", market: "US", status: "open", version: 3, codes: [], lines: [["B", 3, null], ["A", 2, null]], subtotal: 7000n, discount: 0n, total: 7000n, priced: [[1000n, 3000n, 3000n], [2000n, 4000n, 4000n]], rate: null, warnings: [] },
  cartDiscountCodesUpdate: { currency: "USD", market: "US", status: "open", version: 4, codes: ["SAVE10"], lines: [["B", 3, null], ["A", 2, null]], subtotal: 7000n, discount: 700n, total: 6300n, priced: [[1000n, 3000n, 2700n], [2000n, 4000n, 3600n]], rate: null, warnings: [] },
  cartCreateMarket: { currency: "CAD", market: "CA", status: "open", version: 1, codes: ["SAVE10"], lines: [["B", 1, "Every month"], ["A", 1, null]], subtotal: 3519n, discount: 352n, total: 3167n, priced: [[820n, 820n, 738n], [2699n, 2699n, 2429n]], rate: "1.36", warnings: [] },
  startOneTime: { answer: { currency: "USD", mode: "payment", totalMinor: 5000n, shipTo: ["US"], shippingPhone: "DONT_INCLUDE", formSettings: { emailMarketingLabel: "Email me with news and offers", emailMarketingPreselectCountries: [], fullNameRequirement: "FIRST_AND_LAST", companyField: "DONT_INCLUDE", addressLine2Field: "OPTIONAL" }, agentSource: null, shopCountry: "US", taxMode: "none" }, checkout: { currency: "USD", mode: "payment", subtotal: 5000n, discount: 500n, shipping: 500n, tax: 0n, total: 5000n, codes: ["SAVE10"], rate: "1.0000000000", rateSource: null, rateFetched: null, shopCurrency: null, taxesIncluded: false, taxMode: "none", cartVersion: 1, session: true, offer: { options: [{ id: "standard", kind: "flat", title: "Standard shipping", listMinor: "500", amountMinor: "500" }], regions: [], countries: [], discounts: [], destination: { region: null, country: "US" } }, lines: [{ variant: "B", title: "Large", quantity: 1, unit: "1000", discount: "100", plan: null, applying: 1, allocations: [["SAVE10", "percentage", "10.00", "100", true]] }, { variant: "A", title: "Small", quantity: 2, unit: "2000", discount: "400", plan: null, applying: 1, allocations: [["SAVE10", "percentage", "10.00", "400", true]] }] }, holds: [["A", 2, "active"], ["B", 1, "active"]], levels: { A: 2, B: 1 }, uses: { FIVEOFF: 0, FREE: 0, SAVE10: 1 }, cart: { status: "checking_out", version: 2, currency: "USD" } },
  startOneTimeMarket: { answer: { currency: "CAD", mode: "payment", totalMinor: 5809n, shipTo: ["CA"], shippingPhone: "DONT_INCLUDE", formSettings: { emailMarketingLabel: "Email me with news and offers", emailMarketingPreselectCountries: [], fullNameRequirement: "FIRST_AND_LAST", companyField: "DONT_INCLUDE", addressLine2Field: "OPTIONAL" }, agentSource: null, shopCountry: "US", taxMode: "none" }, checkout: { currency: "CAD", mode: "payment", subtotal: 5699n, discount: 570n, shipping: 680n, tax: 0n, total: 5809n, codes: ["SAVE10"], rate: "1.3600000000", rateSource: "test", rateFetched: true, shopCurrency: "USD", taxesIncluded: false, taxMode: "none", cartVersion: 1, session: true, offer: { options: [{ id: "standard", kind: "flat", title: "Standard shipping", listMinor: "680", amountMinor: "680" }], regions: [], countries: [], discounts: [], destination: { region: null, country: "CA" } }, lines: [{ variant: "B", title: "Large", quantity: 2, unit: "1500", discount: "300", plan: null, applying: 1, allocations: [["SAVE10", "percentage", "10.00", "300", true]] }, { variant: "A", title: "Small", quantity: 1, unit: "2699", discount: "270", plan: null, applying: 1, allocations: [["SAVE10", "percentage", "10.00", "270", true]] }] }, holds: [["A", 1, "active"], ["B", 2, "active"]], levels: { A: 3, B: 3 }, uses: { FIVEOFF: 0, FREE: 0, SAVE10: 2 }, cart: { status: "checking_out", version: 2, currency: "CAD" } },
  startSubscriptionMarket: { answer: { currency: "CAD", mode: "subscription", totalMinor: 5538n, shipTo: ["CA"], shippingPhone: "DONT_INCLUDE", formSettings: { emailMarketingLabel: "Email me with news and offers", emailMarketingPreselectCountries: [], fullNameRequirement: "FIRST_AND_LAST", companyField: "DONT_INCLUDE", addressLine2Field: "OPTIONAL" }, agentSource: null, shopCountry: "US", taxMode: "none" }, checkout: { currency: "CAD", mode: "subscription", subtotal: 4858n, discount: 0n, shipping: 680n, tax: 0n, total: 5538n, codes: [], rate: "1.3600000000", rateSource: "test", rateFetched: true, shopCurrency: "USD", taxesIncluded: false, taxMode: "none", cartVersion: 1, session: true, offer: { options: [{ id: "standard", kind: "flat", title: "Standard shipping", listMinor: "680", amountMinor: "680" }], regions: [], countries: [], discounts: [], destination: { region: null, country: "CA" } }, lines: [{ variant: "B", title: "Large", quantity: 1, unit: "820", discount: "0", plan: "Every month", applying: 0, allocations: [] }, { variant: "A", title: "Small", quantity: 2, unit: "2019", discount: "0", plan: "Every month", applying: 0, allocations: [] }] }, holds: [["A", 2, "active"], ["B", 1, "active"]], levels: { A: 5, B: 4 }, uses: { FIVEOFF: 0, FREE: 0, SAVE10: 2 }, cart: { status: "checking_out", version: 2, currency: "CAD" } },
};
