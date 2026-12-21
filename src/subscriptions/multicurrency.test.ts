// CORE-SUB-2: a subscription bought in a market is sold, paid for and renewed in the market's currency, end to end, through the real cart, Storefront
// API, checkout route, Stripe webhooks, refund route and reports over a real Postgres. A US shop (USD) sells in Canada (CAD, 1.36, prices on .99, the
// Large Tee at a fixed CAD 15.00), the United Kingdom (GBP, 0.79, whole units, prices include tax) and Germany (EUR, 0.92, no rounding). Each market buys
// two Small Tees and one Large Tee on the monthly plan (5.00 USD off each unit), and the test follows that cart through:
//   the Storefront API's sellingPlanAllocations and cart lines   ==  the checkout's lines  ==  the Stripe session's recurring unit amounts  ==  the contract's lines;
//   checkout.session.completed + the first invoice.paid           ->  the origin order, in the market's currency, with its shop-currency (USD) amounts;
//   a subscription_cycle invoice.paid after the rate moved        ->  a renewal order in the market's currency, with its USD amounts at the new rate;
//   a refund of the renewal and the sales report                  ->  in USD, the orders' USD amounts less the refund's USD share, reconciling with the ledger.
// And the guards: an invoice in another currency than its contract's books nothing, and a renewal dated before any stored rate takes the origin's.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { deliver, setTestOnHand, stripeEvent } from "../checkout/test-support.ts";
import type { SnapshotLine } from "../checkout/start.ts";
import { withOrg } from "../db/org-scope.ts";
import { registerTaxAccount } from "../payments/accounts.ts";
import { noneTaxProvider, type TaxProviderPort } from "../tax/port.ts";
import { attachMitContract } from "./contract-create.ts";
import { claimMitCycle, dispatchMitClaim } from "./mit-scheduler.ts";
import { fixture } from "./p2c-support.ts";
import { carts, checkouts, orderLines, orders, products, sellingPlans, shops, subscriptionBillingAttempts, subscriptionContracts } from "../db/schema.ts";
import type { ContractLine } from "../db/schema.ts";
import { API_VERSION } from "../http/api-version.ts";
import { exponentsOf, parseRate, shopMoneyOf, shopShare } from "../markets/convert.ts";
import { writeCart } from "../cart/cart.ts";
import { marketWorld, startCheckout, type MarketWorld } from "../markets/test-support.ts";
import { storedExponent } from "../money/currencies.ts";
import { createShopApp } from "../server.ts";
import { GROUP_BODY, invoiceObject, registerBillingRoute, STOREFRONT_TOKEN, subscriptionSessionEvent, type Json, type World } from "./test-support.ts";

/** A Storefront API amount ("20.19", "8.2") as minor units of a currency of `exponent` decimals. */
function minorOf(amount: string, currency: string): bigint {
  const exponent = storedExponent(currency);
  const [whole, fraction = ""] = amount.split(".");
  assert.ok(fraction.length <= exponent || /^0*$/.test(fraction.slice(exponent)), `${amount} ${currency} has more decimals than ${currency} takes`);
  return BigInt(whole) * 10n ** BigInt(exponent) + BigInt((fraction.slice(0, exponent) || "0").padEnd(exponent, "0"));
}

type Market = {
  country: string; currency: string; address: { country: string; postalCode?: string };
  /** The Small Tee on the monthly plan in the market, written out by hand: the market price less 5.00 USD converted at the market's rate. */
  smallMonthly: bigint;
  /** The rate stored before the renewal is billed. */
  renewalRate: string;
};
const MARKETS: Market[] = [
  // 26.99 - 6.80 = 20.19 (5.00 USD at 1.36); the Large Tee's fixed 15.00 - 6.80 = 8.20.
  { country: "CA", currency: "CAD", address: { country: "CA", postalCode: "M5V 1A1" }, smallMonthly: 2019n, renewalRate: "1.4" },
  // 16.00 - 3.95 = 12.05 (5.00 USD at 0.79).
  { country: "GB", currency: "GBP", address: { country: "GB", postalCode: "SW1A 1AA" }, smallMonthly: 1205n, renewalRate: "0.8" },
  // 18.40 - 4.60 = 13.80 (5.00 USD at 0.92). A zero-decimal market (JPY) cannot be made: the checkout takes no such currency yet (money/currencies.ts).
  { country: "DE", currency: "EUR", address: { country: "DE", postalCode: "10115" }, smallMonthly: 1380n, renewalRate: "0.95" },
];

const ALLOCATIONS = `query($country: CountryCode!) @inContext(country: $country) {
  product(handle: "tee") { variants(first: 2) { nodes { id sellingPlanAllocations(first: 4) { nodes {
    sellingPlan { id } priceAdjustments { price { amount currencyCode } perDeliveryPrice { amount currencyCode } } checkoutChargeAmount { amount currencyCode }
  } } } } }
}`;
const CART = `mutation($country: CountryCode!, $lines: [CartLineInput!]!) @inContext(country: $country) {
  cartCreate(input: { lines: $lines }) {
    userErrors { message }
    cart { cost { subtotalAmount { amount currencyCode } } lines(first: 4) { nodes { quantity merchandise { ... on ProductVariant { id } } cost { amountPerQuantity { amount currencyCode } totalAmount { amount currencyCode } } } } }
  }
}`;

describe("CORE-SUB-2: multi-currency subscriptions, from the storefront to the renewal's report", () => {
  let w: MarketWorld;
  let monthlyGid: string;
  let storefront: (query: string, variables: Json) => Promise<Json>;
  const q = (text: string, args: unknown[] = []) => w.t.pool.query(text, [w.shop.orgId, ...args]);
  const orderOf = async (where: ReturnType<typeof eq>) => (await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), where)))[0];
  const contractOf = async (subscription: string) =>
    (await w.db.select().from(subscriptionContracts).where(and(eq(subscriptionContracts.orgId, w.shop.orgId), eq(subscriptionContracts.stripeSubscriptionId, subscription))))[0];
  /** The invoice of a renewal of `contract`: its lines and delivery, as Stripe bills them. */
  const cycleTotal = (c: { lines: ContractLine[]; deliveryPriceMinor: bigint }) => c.lines.reduce((n, l) => n + BigInt(l.unitMinor) * BigInt(l.quantity), 0n) + c.deliveryPriceMinor;

  before(async () => {
    w = await marketWorld("coresub2", { shippingCountries: ["US", "CA", "GB", "DE"] });
    await registerBillingRoute(w.db, w.shop.orgId);
    await w.ok("POST", "/markets", { name: "Germany", regions: [{ countryCode: "DE" }], currencySettings: { baseCurrency: "EUR" }, exchangeRate: { rate: "0.92", source: "test" } }, 201);
    // Every market buys two Small Tees at its checkout and two more at its renewals: enough stock that no quantity is capped.
    await setTestOnHand(w.db, w.shop.orgId, w.shop.A.id, w.shop.locationId, 100);
    const [product] = await w.db.select({ id: products.id }).from(products).where(eq(products.orgId, w.shop.orgId));
    await w.ok("POST", "/selling-plan-groups", GROUP_BODY(product.id), 201);
    const [monthly] = await w.db.select().from(sellingPlans).where(and(eq(sellingPlans.orgId, w.shop.orgId), eq(sellingPlans.adjustmentType, "fixed_amount")));
    monthlyGid = `gid://shopify/SellingPlan/${monthly.legacyId}`;
    await w.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(STOREFRONT_TOKEN).digest("hex") }).where(eq(shops.orgId, w.shop.orgId));
    const server = await createShopApp(w.db, { env: { ARCHWAY_STOREFRONT_CACHE: "0" } });
    storefront = async (query, variables) => {
      const res = await server.request(`/api/${API_VERSION}/graphql.json`, {
        method: "POST", headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": STOREFRONT_TOKEN }, body: JSON.stringify({ query, variables }),
      });
      const body = (await res.json()) as { data: Json; errors?: unknown[] };
      assert.equal(res.status, 200, JSON.stringify(body.errors));
      assert.equal(body.errors, undefined, JSON.stringify(body.errors));
      return body.data;
    };
  });
  after(async () => { await w.done(); });

  for (const [n, m] of MARKETS.entries()) {
    const subscription = `sub_coresub2_${m.country}`;
    const day = `2026-11-${String(10 + n).padStart(2, "0")}`;

    test(`${m.country} (${m.currency}): storefront, checkout, Stripe session and contract agree to the minor unit; origin and renewal orders carry their ${m.currency} and USD amounts; refund and report are in USD`, async () => {
      const lines = [{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 1 }];

      // 1. The Storefront API quotes each variant on the monthly plan in the market's currency, and a cart of them costs what the lines add up to.
      const { product } = await storefront(ALLOCATIONS, { country: m.country });
      const perDelivery = new Map<string, bigint>(product.variants.nodes.map((v: Json) => {
        const a = v.sellingPlanAllocations.nodes.find((x: Json) => x.sellingPlan.id === monthlyGid);
        assert.equal(a.priceAdjustments[0].perDeliveryPrice.currencyCode, m.currency);
        assert.deepEqual(a.checkoutChargeAmount, a.priceAdjustments[0].perDeliveryPrice, "the whole price is charged at checkout");
        return [v.id, minorOf(a.priceAdjustments[0].perDeliveryPrice.amount, m.currency)];
      }));
      assert.equal(perDelivery.get(w.shop.A.gid), m.smallMonthly);
      const { cartCreate } = await storefront(CART, { country: m.country, lines: lines.map((l) => ({ merchandiseId: l.variant.gid, quantity: l.quantity, sellingPlanId: monthlyGid })) });
      assert.deepEqual(cartCreate.userErrors, []);
      for (const line of cartCreate.cart.lines.nodes) {
        assert.equal(line.cost.amountPerQuantity.currencyCode, m.currency);
        assert.equal(minorOf(line.cost.amountPerQuantity.amount, m.currency), perDelivery.get(line.merchandise.id), "the cart line costs the allocation's price");
      }
      const storefrontSubtotal = minorOf(cartCreate.cart.cost.subtotalAmount.amount, m.currency);
      assert.equal(storefrontSubtotal, lines.reduce((s, l) => s + perDelivery.get(l.variant.gid)! * BigInt(l.quantity), 0n));

      // 2. The checkout of the same cart, made by the real cart code in the market: no refusal, the same lines and subtotal, in the market's currency.
      const { cart, userErrors } = await writeCart({ ...w.shop.ctx, country: m.country }, {
        kind: "create", input: {
          lines: lines.map((l) => ({ merchandiseId: l.variant.gid, quantity: l.quantity, sellingPlanId: monthlyGid })),
          buyerIdentity: { email: `${m.country.toLowerCase()}@example.com`, deliveryAddressPreferences: [{ deliveryAddress: { country: m.country, ...(m.address.postalCode ? { zip: m.address.postalCode } : {}) } }] },
        },
      });
      assert.ok(cart, JSON.stringify(userErrors));
      const { checkout, session } = await startCheckout(w, cart);
      assert.equal(checkout.currency, m.currency);
      assert.equal(checkout.shopCurrency?.trim(), "USD");
      assert.equal(checkout.mode, "subscription");
      assert.equal(checkout.subtotalMinor, storefrontSubtotal, "Storefront cart subtotal == hosted checkout subtotal");
      assert.equal(checkout.discountMinor, 0n);
      const snapshot = checkout.lines as { variantId: string; unitMinor: string; quantity: number; sellingPlan?: unknown }[];
      for (const l of snapshot) {
        assert.ok(l.sellingPlan, "every line is on the plan");
        assert.equal(BigInt(l.unitMinor), perDelivery.get(lines.find((x) => x.variant.id === l.variantId)!.variant.gid), "checkout unit == allocation's perDeliveryPrice");
      }

      // 3. The Stripe session: subscription mode, in the market's currency, every line and the shipping recurring monthly at the checkout's amounts.
      const params = session.params;
      assert.equal(params.mode, "subscription");
      const items = (params.line_items ?? []).map((i) => ({ currency: i.price_data!.currency, unit: BigInt(i.price_data!.unit_amount!), quantity: i.quantity!, recurring: i.price_data!.recurring?.interval }));
      for (const item of items) assert.deepEqual([item.currency, item.recurring], [m.currency.toLowerCase(), "month"]);
      const productItems = items.slice(0, snapshot.length);
      assert.deepEqual(productItems.map((i) => [i.unit, i.quantity]), snapshot.map((l) => [BigInt(l.unitMinor), l.quantity]), "Stripe recurring unit amounts == checkout units");
      const shippingItem = items.slice(snapshot.length);
      assert.deepEqual(shippingItem.map((i) => i.unit), (checkout.shippingMinor ?? 0n) > 0n ? [checkout.shippingMinor] : []);
      assert.equal(items.reduce((s, i) => s + i.unit * BigInt(i.quantity), 0n), checkout.totalMinor, "the session bills the checkout's total");
      assert.equal(checkout.totalMinor, checkout.subtotalMinor + (checkout.shippingMinor ?? 0n) + (checkout.taxMinor ?? 0n));

      // 4. checkout.session.completed and the first invoice: the origin order and the contract, in the market's currency.
      const started = { checkout, sessionId: checkout.stripeSessionId!, session };
      const completed = subscriptionSessionEvent(w as unknown as World, started, { subscription, invoice: `in_first_${m.country}`, address: m.address, email: `${m.country.toLowerCase()}@example.com` });
      (completed.data.object as unknown as Json).currency = m.currency.toLowerCase();
      assert.equal((await deliver(w.app, w.shop.orgId, completed)).status, 200);
      const origin = await orderOf(eq(orders.checkoutId, checkout.id));
      assert.equal(origin.currency, m.currency);
      assert.deepEqual([origin.totalMinor, origin.attentionReason, origin.holdReason], [checkout.totalMinor, null, null]);
      const rate = parseRate(checkout.exchangeRate);
      const ex = exponentsOf(m.currency, "USD");
      const originShop = shopMoneyOf({ subtotal: origin.subtotalMinor, discount: origin.discountMinor, shipping: origin.shippingMinor, tax: origin.taxMinor }, rate, ex);
      assert.deepEqual([origin.shopCurrency, origin.exchangeRate, origin.shopSubtotalMinor, origin.shopDiscountMinor, origin.shopShippingMinor, origin.shopTaxMinor, origin.shopTotalMinor],
        ["USD", checkout.exchangeRate, originShop.subtotal, originShop.discount, originShop.shipping, originShop.tax, originShop.total]);
      const contract = await contractOf(subscription);
      assert.equal(contract.taxesIncluded, m.country === "GB");
      assert.equal(contract.taxesIncluded, checkout.taxesIncluded);
      assert.equal(contract.currency, m.currency);
      assert.equal(contract.originOrderId, origin.id);
      assert.deepEqual(contract.lines.map((l) => [l.variantId, BigInt(l.unitMinor), l.quantity]), snapshot.map((l) => [l.variantId, BigInt(l.unitMinor), l.quantity]), "contract lines == checkout lines");
      assert.equal(contract.deliveryPriceMinor, shippingItem[0]?.unit ?? 0n, "the contract bills the shipping the session made recurring");
      assert.equal(cycleTotal(contract), checkout.totalMinor, "a renewal bills what the session billed");
      const first = invoiceObject(w as unknown as World, checkout.id, { id: `in_first_${m.country}`, reason: "subscription_create", total: Number(checkout.totalMinor), intent: `pi_first_${m.country}`, currency: m.currency.toLowerCase(), subscription });
      assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", first))).status, 200);
      const linked = await orderOf(eq(orders.id, origin.id));
      assert.deepEqual([linked.stripeInvoiceId, linked.stripePaymentIntentId, linked.financialStatus, linked.capturedMinor], [`in_first_${m.country}`, `pi_first_${m.country}`, "paid", checkout.totalMinor]);

      // 5. The rate moves; the next cycle's invoice makes a renewal order in the market's currency, with its USD amounts at the rate stored for its date.
      await w.ok("PUT", "/exchange-rates", { quoteCurrency: m.currency, rate: m.renewalRate, source: "test-renewal" });
      const total = cycleTotal(contract);
      const cycle = invoiceObject(w as unknown as World, checkout.id, { id: `in_cycle_${m.country}`, total: Number(total), intent: `pi_cycle_${m.country}`, currency: m.currency.toLowerCase(), subscription });
      assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", cycle))).status, 200);
      const renewal = await orderOf(eq(orders.stripeInvoiceId, `in_cycle_${m.country}`));
      assert.ok(renewal, "the renewal made an order");
      assert.deepEqual([renewal.currency, renewal.subtotalMinor, renewal.shippingMinor, renewal.totalMinor, renewal.capturedMinor, renewal.financialStatus, renewal.attentionReason, renewal.holdReason],
        [m.currency, checkout.subtotalMinor, contract.deliveryPriceMinor, total, total, "paid", null, null]);
      const renewalShop = shopMoneyOf({ subtotal: renewal.subtotalMinor, discount: renewal.discountMinor, shipping: renewal.shippingMinor, tax: renewal.taxMinor }, parseRate(m.renewalRate), ex);
      assert.deepEqual([renewal.shopCurrency, parseRate(renewal.exchangeRate), renewal.shopSubtotalMinor, renewal.shopDiscountMinor, renewal.shopShippingMinor, renewal.shopTaxMinor, renewal.shopTotalMinor],
        ["USD", parseRate(m.renewalRate), renewalShop.subtotal, renewalShop.discount, renewalShop.shipping, renewalShop.tax, renewalShop.total]);
      assert.notEqual(renewal.shopTotalMinor, originShop.total, "the renewal is valued at the rate of its date, not the origin's");
      assert.deepEqual([renewal.marketId, renewal.taxesIncluded], [origin.marketId, origin.taxesIncluded], "the renewal stays in the origin's market and tax inclusion");
      const [bookkeeping] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.id, renewal.checkoutId!)));
      assert.deepEqual([bookkeeping.currency, bookkeeping.shopCurrency, parseRate(bookkeeping.exchangeRate), bookkeeping.rateSource], [m.currency, "USD", parseRate(m.renewalRate), "test-renewal"]);
      const { rows: sales } = await q("select amount_minor::text, currency, provider_currency from base.cm__payment_transactions where org_id = $1 and order_id = $2 and kind = 'sale'", [renewal.id]);
      assert.deepEqual(sales, [{ amount_minor: total.toString(), currency: m.currency, provider_currency: m.currency }]);
      const attempts = await w.db.select().from(subscriptionBillingAttempts).where(and(eq(subscriptionBillingAttempts.orgId, w.shop.orgId), eq(subscriptionBillingAttempts.contractId, contract.id)));
      assert.deepEqual(attempts.map((a) => [a.stripeInvoiceId, a.status, a.currency, a.amountMinor]).sort(),
        [[`in_cycle_${m.country}`, "success", m.currency, total], [`in_first_${m.country}`, "success", m.currency, checkout.totalMinor]]);
      assert.equal((await contractOf(subscription)).cyclesBilled, 2);

      // 6. A refund of part of the renewal, in the market's currency; the sales report counts both orders and the refund in USD, and reconciles.
      const refund = total / 3n;
      const refunded = await w.admin("POST", `/orders/${renewal.number}/refunds`, { amountMinor: Number(refund), reason: "other" });
      assert.equal(refunded.status, 201, JSON.stringify(refunded.json));
      const { rows: refunds } = await q("select amount_minor::text from base.cm__refunds where org_id = $1 and order_id = $2", [renewal.id]);
      assert.deepEqual(refunds, [{ amount_minor: refund.toString() }]);
      const { rows: refundMoney } = await q("select amount_minor::text, currency from base.cm__payment_transactions where org_id = $1 and order_id = $2 and kind = 'refund'", [renewal.id]);
      assert.deepEqual(refundMoney, [{ amount_minor: refund.toString(), currency: m.currency }], "the refund goes back in the currency the renewal was paid in");
      await q("update base.cm__orders set placed_at = $2 where org_id = $1 and id = any($3)", [`${day}T12:00:00Z`, [origin.id, renewal.id]]);
      await q("update base.cm__refunds set created_at = $2 where org_id = $1 and order_id = $3", [`${day}T13:00:00Z`, renewal.id]);
      const report = await w.ok("GET", `/reports/sales-over-time?from=${day}&to=${day}&interval=total&timezone=UTC`, undefined);
      const refundShop = shopShare(refund, renewal.totalMinor, renewal.shopTotalMinor!, renewal.exchangeRate, ex);
      const t = report.totals;
      assert.equal(t.orders, 2);
      assert.equal(BigInt(t.gross_sales), originShop.subtotal + renewalShop.subtotal, "gross sales are the orders' USD subtotals");
      assert.equal(BigInt(t.total_sales), originShop.total + renewalShop.total - refundShop, "total sales are the orders' USD totals less the refund's USD share");
      assert.equal(report.reconciliation.reconciles, true, JSON.stringify(report.reconciliation));
      assert.equal(BigInt(report.reconciliation.order_ledger_charged), originShop.total + renewalShop.total);
      // The database's own money rules (db/0723: currency, shop-money anchors) hold for both orders.
      for (const id of [origin.id, renewal.id]) assert.deepEqual((await q("select rule, detail from base.cm_money_rule_rows($1, $2)", [id])).rows, [], `money rules of ${id}`);
    });
  }

  test("an invoice in another currency than its contract's books nothing: the event fails and the contract is unchanged", async () => {
    const subscription = "sub_coresub2_CA";
    const contract = await contractOf(subscription);
    const usd = invoiceObject(w as unknown as World, contract.checkoutId, { id: "in_cycle_usd", total: Number(cycleTotal(contract)), intent: "pi_cycle_usd", currency: "usd", subscription });
    assert.notEqual((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", usd))).status, 200);
    assert.equal(await orderOf(eq(orders.stripeInvoiceId, "in_cycle_usd")), undefined, "no order");
    const { rows } = await q("select count(*)::int n from base.cm__payment_transactions where org_id = $1 and provider_payment_id = 'pi_cycle_usd'");
    assert.equal(rows[0].n, 0, "no money");
    const after = await contractOf(subscription);
    assert.deepEqual([after.cyclesBilled, after.version], [contract.cyclesBilled, contract.version]);
  });

  test("a renewal dated before any stored rate is valued at the rate its origin order froze", async () => {
    const subscription = "sub_coresub2_GB";
    const contract = await contractOf(subscription);
    const origin = await orderOf(eq(orders.id, contract.originOrderId!));
    const total = cycleTotal(contract);
    const early = { ...invoiceObject(w as unknown as World, contract.checkoutId, { id: "in_cycle_early", total: Number(total), intent: "pi_cycle_early", currency: "gbp", subscription }), created: 1_600_000_000 };
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", early))).status, 200);
    const renewal = await orderOf(eq(orders.stripeInvoiceId, "in_cycle_early"));
    const shop = shopMoneyOf({ subtotal: renewal.subtotalMinor, discount: renewal.discountMinor, shipping: renewal.shippingMinor, tax: renewal.taxMinor }, parseRate(origin.exchangeRate), exponentsOf("GBP", "USD"));
    assert.deepEqual([renewal.currency, renewal.shopCurrency, parseRate(renewal.exchangeRate), renewal.shopTotalMinor, renewal.attentionReason], ["GBP", "USD", parseRate(origin.exchangeRate), shop.total, null]);
    const [bookkeeping] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.id, renewal.checkoutId!)));
    assert.equal(bookkeeping.rateSource, "origin_order");
  });
});

test("MIT quotes and charges the inclusive contract gross once, then stores split net units and net shipping", async t => {
  const { db, admin, orgId, contract, gateway, requests, customerId, route, now, signup } = await fixture(t);
  const item = contract.lines[0];
  const line: SnapshotLine = {
    ...item, lineId: randomUUID(), quantity: 2, requiresShipping: true, discountMinor: "0", allocations: [],
    sellingPlan: { id: item.sellingPlanId, name: item.sellingPlanName, groupName: "Monthly", trialDays: 14,
      billingInterval: "MONTH", billingIntervalCount: 1, deliveryInterval: "MONTH", deliveryIntervalCount: 1 },
  };
  const id = randomUUID(), cartId = randomUUID(), checkoutId = randomUUID();
  const common = { orgId, currency: "CAD", paymentProvider: route.paymentProvider, providerAccountId: route.accountId,
    merchantAccountId: route.merchantAccountId, subtotalMinor: 4000n, providerSessionId: randomUUID(), taxesIncluded: true };
  await admin.insert(carts).values({ orgId, id: cartId, currency: "CAD", token: randomUUID(), keySha256: randomUUID(), status: "completed" });
  await admin.insert(checkouts).values({ ...common, id: checkoutId, cartId, cartVersion: 0, mode: "subscription", status: "completed",
    billingEngine: "archway_mit", shippingMinor: 500n, taxMinor: 0n, totalMinor: 4500n, lines: [line], expiresAt: now });
  await admin.insert(orders).values({ ...common, id, legacyId: 1n, number: 1, checkoutId, customerId, placedAt: signup, totalMinor: 0n,
    shippingAddress: contract.deliveryMethod!.address, providerAmountTotalMinor: 0n, capturedMinor: 0n, financialStatus: "paid", discountMinor: 4000n });
  const recurring = await withOrg(orgId, () => db.transaction(tx => attachMitContract(tx, orgId, id, contract.customerPaymentMethodId!, signup)));
  assert.deepEqual([recurring.taxesIncluded, recurring.deliveryPriceMinor], [true, 500n]);
  const account = await registerTaxAccount(admin, orgId, { taxProvider: "avalara", accountRef: "test" });
  await admin.update(shops).set({ taxProvider: "avalara", taxAccountId: account.id, pricesIncludeTax: false }).where(eq(shops.orgId, orgId));
  const calls: string[] = [];
  const tax: TaxProviderPort = {
    ...noneTaxProvider, id: "avalara",
    async calculateTax({ lines, shippingMinor, inclusive }) {
      calls.push("quote");
      assert.deepEqual([inclusive, lines[0].amountMinor, shippingMinor], [true, 4000n, 500n]);
      return { ok: true, value: { calculationId: "quote", taxMinor: 750n, expiresAt: null, lineTaxes: { [lines[0].reference]: 667n } } };
    },
    async commitSaleTax({ quote, calculationId }) {
      calls.push("commit");
      assert.deepEqual([calculationId, quote?.inclusive, quote?.lines[0].amountMinor, quote?.shippingMinor], ["quote", true, 4000n, 500n]);
      return { ok: true, value: { transactionId: "sale", taxMinor: 750n } };
    },
  };
  const claim = await claimMitCycle(db, orgId, recurring.id, now, tax);
  assert.ok(claim?.snapshotId);
  await dispatchMitClaim(db, gateway, orgId, claim.id, now, tax);
  assert.deepEqual(requests.map(r => r.amount), [{ minor: 4500n, currency: "CAD" }]);
  assert.deepEqual(calls, ["quote", "commit"]);
  const [order] = await admin.select().from(orders).where(eq(orders.mitClaimId, claim.id));
  const [checkout] = await admin.select().from(checkouts).where(eq(checkouts.id, order.checkoutId!));
  assert.deepEqual([checkout.taxesIncluded, checkout.totalMinor, checkout.taxTransactionId], [true, 4500n, "sale"]);
  assert.deepEqual([order.taxesIncluded, order.subtotalMinor, order.shippingMinor, order.shippingTaxMinor, order.taxMinor, order.totalMinor],
    [true, 3333n, 417n, 83n, 750n, 4500n]);
  const rows = await admin.select().from(orderLines).where(eq(orderLines.orderId, order.id)).orderBy(orderLines.unitPriceMinor);
  assert.deepEqual(rows.map(l => [l.quantity, l.unitPriceMinor, l.taxMinor]), [[1, 1666n, 334n], [1, 1667n, 333n]]);
});
