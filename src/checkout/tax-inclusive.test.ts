// TAX-02 tax-inclusive checkout (docs/payments-wave3-routing-tax-inclusive-adr.md sections 2.1 to 2.3, P8B steps 2 and 4): the shop default and
// the market's flag, Stripe told the prices hold tax, the order stored net and tax so it still adds up, and the ledger's included-tax rule.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { checkInvariants, formatViolations } from "./invariants.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { checkouts, markets, orderLines, orders, refundLines, refunds, shops } from "../db/schema.ts";
import { codeHash, issueGiftCard } from "../giftcards/store.ts";
import { registerTaxAccount } from "../payments/accounts.ts";
import { anrokTaxProvider } from "../tax/anrok-adapter.ts";
import { avalaraTaxProvider } from "../tax/avalara-adapter.ts";
import { FakeAnrok } from "../tax/fake-anrok.ts";
import { FakeAvalara } from "../tax/fake-avalara.ts";
import type { TaxProviderPort } from "../tax/port.ts";
import { append, readEntries, type Sql } from "../money/append.ts";
import { storedLineGrossMinor, storedLineNetMinor } from "../money/tax-inclusive.ts";
import { legacyLoadPricingInputs } from "../pricing/load-reference.ts";
import { loadPricingInputs } from "../pricing/load.ts";
import { recordSaleTax, reverseRefundTax } from "./tax-sale.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "./test-support.ts";
import type { Shop } from "./test-support.ts";

let t: Awaited<ReturnType<typeof testDatabase>>;
before(async () => { t = await testDatabase("taxincl"); });
after(async () => { await t.drop(); });

const ontario = { country: "Canada", address1: "12 Main", city: "Ottawa", province: "ON", zip: "K1A 0B1" };
const invariantsHold = async () => {
  const found = await checkInvariants(t.pool);
  assert.deepEqual(found, [], formatViolations(found));
};
const orderOf = async (shop: Shop, checkoutId: string) => {
  const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.checkoutId, checkoutId)));
  const lines = await t.db.select().from(orderLines).where(and(eq(orderLines.orgId, shop.orgId), eq(orderLines.orderId, order.id))).orderBy(asc(orderLines.sku), asc(orderLines.unitPriceMinor));
  return { order, lines };
};
const rows = (lines: { sku: string | null; quantity: number; unitPriceMinor: bigint; discountMinor: bigint; taxMinor: bigint }[]) =>
  lines.map((l) => [l.sku, l.quantity, l.unitPriceMinor, l.discountMinor, l.taxMinor]);

describe("which prices hold tax", () => {
  let shop: Shop;
  beforeEach(async () => { shop = await seedShop(t.db); });
  const market = async (taxInclusive: boolean) => {
    const id = randomUUIDv7();
    await t.db.insert(markets).values({ orgId: shop.orgId, id, legacyId: BigInt(Math.floor(Math.random() * 1e9)), handle: `m-${id}`, name: "Canada", currency: "CAD", taxInclusive });
    return id;
  };
  const resolved = async (marketId: string | null) => {
    const cart = { buyerEmail: null, buyerCountry: "CA", deliveryAddress: null, marketId };
    const [current, reference] = [await loadPricingInputs(t.db, shop.orgId, cart), await legacyLoadPricingInputs(t.db, shop.orgId, cart)];
    assert.equal(current.taxInclusive, reference.taxInclusive, "the reference loader resolves it the same way");
    return current.taxInclusive;
  };

  test("a cart without a market takes the shop's prices_include_tax; a market's own flag always wins", async () => {
    const [exclusiveMarket, inclusiveMarket] = [await market(false), await market(true)];
    assert.deepEqual([await resolved(null), await resolved(exclusiveMarket), await resolved(inclusiveMarket)], [false, false, true]);
    await t.db.update(shops).set({ pricesIncludeTax: true }).where(eq(shops.orgId, shop.orgId));
    assert.deepEqual([await resolved(null), await resolved(exclusiveMarket), await resolved(inclusiveMarket)], [true, false, true]);
  });
});

describe("Stripe Tax on prices that hold tax", () => {
  let shop: Shop, stripe: FakeStripe, app: ReturnType<typeof testApp>;
  beforeEach(async () => {
    shop = await seedShop(t.db, { stockA: 50 });
    await t.db.update(shops).set({ taxMode: "stripe_tax", pricesIncludeTax: true }).where(eq(shops.orgId, shop.orgId));
    stripe = new FakeStripe();
    app = testApp(t.db, fakeDeps(stripe));
  });

  test("the session's lines and shipping are inclusive; the order is the gross charged, stored net plus the session's tax, a line whose net unit does not divide in two rows, and the ledger keeps the tax in the included field", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 3 }, { variant: shop.B, quantity: 1 }]);
    assert.equal(c.checkout.taxesIncluded, true);
    assert.deepEqual(c.session.params.line_items?.map((l) => l.price_data?.tax_behavior), ["inclusive", "inclusive"]);
    assert.deepEqual(c.session.params.shipping_options?.map((o) => o.shipping_rate_data?.tax_behavior), ["inclusive"]);
    assert.equal(c.session.params.automatic_tax?.enabled, true);
    // 60.00 of A holds 10.91 (net 49.09: not a multiple of 3), 10.00 of B holds 0.91, 5.00 of shipping holds 0.45.
    const gross = c.checkout.totalMinor;
    assert.equal(gross, 7500n);
    const lines = c.checkout.lines as { lineId: string; variantId: string }[];
    stripe.sessionLineItems.set(c.sessionId, lines.map((l, i) => ({ id: `li_${i}`, metadata: { cart_line_id: l.lineId }, amount_tax: l.variantId === shop.A.id ? 1091 : 91 })));
    const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId,
      amountTotal: Number(gross), tax: { amount: 1227 }, shipping: { amount: 500, tax: 45 }, paymentIntent: "pi_incl_stripe" }));
    assert.equal((await deliver(app, shop.orgId, event)).status, 200);
    const { order, lines: stored } = await orderOf(shop, c.checkout.id);
    assert.deepEqual([order.totalMinor, order.subtotalMinor, order.discountMinor, order.shippingMinor, order.shippingTaxMinor, order.taxMinor, order.taxesIncluded],
      [7500n, 7000n - 1182n, 0n, 455n, 45n, 1227n, true]);
    assert.equal(order.attentionReason, null);
    assert.deepEqual(rows(stored), [[null, 1, 909n, 0n, 91n], [null, 2, 1636n, 0n, 728n], [null, 1, 1637n, 0n, 363n]]);
    assert.deepEqual(stored.map((l) => l.variantId), [shop.B.id, shop.A.id, shop.A.id], "both rows of 49.09 net over 3 units are the one cart line of A");
    assert.deepEqual(stored.map((l) => storedLineGrossMinor(l)), [1000n, 4000n, 2000n], "each row's net plus tax is its share of the gross");
    await invariantsHold();

    // The ledger (LEDGER-DESIGN v3.2) records the placement and Stripe Tax's charge: sale entries carry the tax only in included_tax_minor
    // (P9_tax_mode), and the stripe_tax bucket keeps Stripe's liability in tax_minor.
    const client = await t.pool.connect();
    try {
      await client.query("begin");
      const sql = client as unknown as Sql;
      const placed = await append(sql, shop.orgId, order.id, { type: "place", key: "place",
        lines: stored.map((l) => ({ line: l.id, qty: BigInt(l.quantity), amount: storedLineGrossMinor(l), incl: l.taxMinor })),
        shipping: { amount: order.shippingMinor + order.shippingTaxMinor!, incl: order.shippingTaxMinor! } });
      assert.ok(!("refused" in placed), "refused" in placed ? placed.refused.message : "");
      const { rows: [txn] } = await client.query("select id from base.cm__payment_transactions where org_id = $1 and order_id = $2 and kind = 'sale'", [shop.orgId, order.id]);
      const paid = await append(sql, shop.orgId, order.id, { type: "pay", key: "pay", ref: "pi_incl_stripe", txnId: txn.id as string, amount: order.totalMinor, incl: order.taxMinor, taxOwner: "stripe_kept" });
      assert.ok(!("refused" in paid), "refused" in paid ? paid.refused.message : "");
      const entries = await readEntries(sql, shop.orgId, order.id);
      const sale = entries.filter((e) => e.kind === "sale");
      assert.deepEqual(sale.map((e) => [e.tax_minor, e.included_tax_minor]), [[0n, 91n], [0n, 728n], [0n, 363n], [0n, 45n]]);
      assert.deepEqual(entries.filter((e) => e.kind === "stripe_tax").map((e) => [e.tax_minor, e.included_tax_minor]), [[1227n, 0n]]);
      const { rows: broken } = await client.query("select rule from base.cm_money_rule_rows($1, $2)", [shop.orgId, order.id]);
      assert.deepEqual(broken, [], "no ledger rule fails");
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  test("a gift card checkout takes the order's tax from Stripe's tax_amount_inclusive and charges no tax line on top", async () => {
    stripe.taxRateBps = 1000;
    const code = "INCLCARD00000001";
    await withTx(t.db, (tx) => issueGiftCard(tx, shop.orgId, { initialMinor: 1000, currency: "CAD", codeSha256: codeHash(code), lastCharacters: code.slice(-4), expiresAt: null, note: null }, "test", randomUUIDv7()));
    const made = await writeCart(shop.ctx, { kind: "create", input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }], giftCardCodes: [code],
      buyerIdentity: { deliveryAddressPreferences: [{ deliveryAddress: ontario }] } } });
    assert.deepEqual(made.userErrors, []);
    const { token, key } = made.cart!.credentials;
    const res = await withOrg(shop.orgId, () => app.request(`/checkout/${token}?key=${key}`));
    assert.ok([200, 303].includes(res.status), await res.text());
    const [call] = stripe.taxCalls;
    assert.deepEqual([...call.line_items!.map((l) => l.tax_behavior), call.shipping_cost?.tax_behavior], ["inclusive", "inclusive"]);
    const session = stripe.last();
    const [checkout] = await t.db.select().from(checkouts).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.id, session.key)));
    assert.deepEqual([checkout.taxesIncluded, checkout.totalMinor, checkout.taxMinor], [true, 1500n, 136n], "15.00 holds 1.36 at 10%; the total does not grow");
    assert.ok(!session.params.line_items!.some((l) => l.price_data?.product_data?.name === "Tax"), "no tax line is charged on top of prices that hold it");
    const due = 1500 - 1000;
    assert.equal((await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: session.key, orgId: shop.orgId, sessionId: session.id,
      amountTotal: due, paymentIntent: "pi_incl_gift" })))).status, 200);
    const { order, lines } = await orderOf(shop, checkout.id);
    assert.deepEqual([order.totalMinor, order.taxMinor, order.shippingMinor + order.shippingTaxMinor!, order.taxesIncluded, order.holdReason], [1500n, 136n, 500n, true, null]);
    assert.equal(storedLineGrossMinor(lines[0]), 1000n);
    await invariantsHold();
  });
});

describe("no tax calculation on prices that hold tax (Option H)", () => {
  test("the order records no tax and stores the gross as its net, and still says its prices include tax", async () => {
    const shop = await seedShop(t.db, { stockA: 50 });
    await t.db.update(shops).set({ pricesIncludeTax: true }).where(eq(shops.orgId, shop.orgId));
    const stripe = new FakeStripe();
    const app = testApp(t.db, fakeDeps(stripe));
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 3 }]);
    assert.equal(c.session.params.line_items?.[0].price_data?.tax_behavior, undefined, "Stripe calculates nothing");
    assert.equal((await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId,
      amountTotal: Number(c.checkout.totalMinor), shipping: { amount: 500 }, paymentIntent: "pi_incl_none" })))).status, 200);
    const { order, lines } = await orderOf(shop, c.checkout.id);
    assert.deepEqual([order.taxMinor, order.shippingTaxMinor, order.shippingMinor, order.subtotalMinor, order.totalMinor, order.taxesIncluded], [0n, 0n, 500n, 6000n, 6500n, true]);
    assert.deepEqual(rows(lines), [[lines[0].sku, 3, 2000n, 0n, 0n]]);
    await invariantsHold();
  });
});

for (const provider of ["avalara", "anrok"] as const) {
  describe(`${provider} on prices that hold tax`, () => {
    test("the gift card checkout quotes the gross; the sale commits that gross with and without the checkout's snapshot; a refund is credited net with its tax stated", async (tc) => {
      const fake = provider === "avalara" ? new FakeAvalara() : new FakeAnrok();
      const url = await fake.start();
      tc.after(() => fake.stop());
      const port = fake instanceof FakeAvalara ? avalaraTaxProvider({ ...fake.credentials, environment: "sandbox" }, { baseUrl: url, env: {} })
        : anrokTaxProvider({ ...fake.credentials, environment: "sandbox" }, { baseUrl: url, env: {} });
      const quoted: Parameters<TaxProviderPort["calculateTax"]>[0][] = [], committed: Parameters<TaxProviderPort["commitSaleTax"]>[0][] = [];
      const credited: Parameters<TaxProviderPort["reverseTax"]>[0][] = [];
      const tax: TaxProviderPort = { ...port,
        calculateTax: (input, options) => { quoted.push(input); return port.calculateTax(input, options); },
        commitSaleTax: (sale, options) => { committed.push(sale); return port.commitSaleTax(sale, options); },
        reverseTax: (credit, options) => { credited.push(credit); return port.reverseTax(credit, options); } };
      const sent: Record<string, unknown>[] = [];
      const fetch = globalThis.fetch;
      tc.mock.method(globalThis, "fetch", (target: string, init?: RequestInit) => {
        if (typeof init?.body === "string" && String(target).startsWith(url)) sent.push(JSON.parse(init.body));
        return fetch(target, init);
      });
      const included = (body: Record<string, unknown>) => ((body.lines ?? body.lineItems ?? []) as Record<string, unknown>[]).map((l) => l.taxIncluded ?? l.isTaxIncludedInAmount);

      const shop = await seedShop(t.db, { stockA: 50 });
      const account = await registerTaxAccount(t.db, shop.orgId, { taxProvider: provider, accountRef: port.accountRef! });
      await t.db.update(shops).set({ taxProvider: provider, taxAccountId: account.id, pricesIncludeTax: true }).where(eq(shops.orgId, shop.orgId));
      const stripe = new FakeStripe();
      const quoting = testApp(t.db, fakeDeps(stripe, { tax }));
      const place = async (code: string, app: ReturnType<typeof testApp>) => {
        await withTx(t.db, (tx) => issueGiftCard(tx, shop.orgId, { initialMinor: 1000, currency: "CAD", codeSha256: codeHash(code), lastCharacters: code.slice(-4), expiresAt: null, note: null }, "test", randomUUIDv7()));
        const made = await writeCart(shop.ctx, { kind: "create", input: { lines: [{ merchandiseId: shop.A.gid, quantity: 3 }, { merchandiseId: shop.B.gid, quantity: 1 }], giftCardCodes: [code],
          buyerIdentity: { email: "buyer@example.org", deliveryAddressPreferences: [{ deliveryAddress: ontario }] } } });
        assert.deepEqual(made.userErrors, []);
        const { token, key } = made.cart!.credentials;
        const res = await withOrg(shop.orgId, () => quoting.request(`/checkout/${token}?key=${key}`));
        assert.ok([200, 303].includes(res.status), await res.text());
        const session = stripe.last();
        assert.equal((await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: session.key, orgId: shop.orgId, sessionId: session.id,
          amountTotal: 7500 - 1000, paymentIntent: `pi_${code}` })))).status, 200);
        return orderOf(shop, session.key);
      };

      // At the fakes' 10%: 60.00 of A holds 5.45 (54.55 net, not a multiple of 3), 10.00 of B holds 0.91, 5.00 of shipping holds 0.45.
      const first = await place("INCLREST00000001", quoting);
      assert.deepEqual(quoted.map((q) => [q.inclusive, q.lines.toSorted((a, b) => a.quantity - b.quantity).map((l) => l.amountMinor), q.shippingMinor]), [[true, [1000n, 6000n], 500n]], "the quote is of the gross");
      assert.deepEqual([first.order.totalMinor, first.order.taxMinor, first.order.shippingMinor, first.order.shippingTaxMinor, first.order.taxesIncluded, first.order.holdReason],
        [7500n, 681n, 455n, 45n, true, null]);
      assert.deepEqual(rows(first.lines), [[null, 1, 909n, 0n, 91n], [null, 2, 1818n, 0n, 364n], [null, 1, 1819n, 0n, 181n]]);
      assert.deepEqual(first.lines.map((l) => storedLineGrossMinor(l)), [1000n, 4000n, 2000n]);
      assert.deepEqual(committed.map((s) => [s.taxMinor, s.quote?.inclusive, s.quote?.lines.toSorted((a, b) => a.quantity - b.quantity).map((l) => l.amountMinor), s.quote?.shippingMinor]),
        [[681n, true, [1000n, 6000n], 500n]], "Rule (a): the snapshot's lines are the gross, and the shipping is rebuilt gross");
      await invariantsHold();

      const second = await place("INCLREST00000002", testApp(t.db, fakeDeps(stripe)));
      assert.equal(committed.length, 1, "a delivery without the tax provider leaves the sale to commit later");
      await t.db.update(checkouts).set({ lines: [] }).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.id, second.order.checkoutId!)));
      await recordSaleTax(t.db, tax, shop.orgId, second.order.checkoutId!);
      const [, rebuilt] = committed;
      assert.deepEqual([rebuilt.taxMinor, rebuilt.quote?.inclusive, rebuilt.quote?.lines.toSorted((a, b) => a.quantity - b.quantity).map((l) => [l.reference, l.quantity, l.amountMinor]), rebuilt.quote?.shippingMinor],
        [681n, true, [[second.lines[0].taxReference, 1, 1000n], [second.lines[1].taxReference, 3, 6000n]], 500n], "Rule (a) without a snapshot: the stored net rows and shipping are rebuilt gross, one line per tax reference");

      const refundId = randomUUIDv7();
      const [, a1, a2] = first.lines;
      await t.db.insert(refunds).values({ orgId: shop.orgId, orderId: first.order.id, id: refundId, amountMinor: 6000n, taxMinor: 545n, status: "succeeded" });
      await t.db.insert(refundLines).values([a1, a2].map((l) => ({ orgId: shop.orgId, orderId: first.order.id, refundId, orderLineId: l.id, quantity: l.quantity,
        amountMinor: storedLineNetMinor(l), taxMinor: l.taxMinor })));
      sent.length = 0;
      await reverseRefundTax(t.db, tax, shop.orgId, first.order.id);
      assert.deepEqual(credited.map((c) => c.lines.map((l) => [l.netMinor, l.taxMinor])), [[[5455n, 545n]]], "Rule (b): the two rows of A are credited as the one line the sale had");
      assert.deepEqual(sent.map(included), [[false]], "the credit is sent net");
      const [refund] = await t.db.select().from(refunds).where(eq(refunds.id, refundId));
      assert.ok(refund.taxReversalId);
      // The refund rows stand in for a refund the payment provider never made: the next case's invariants are of the whole database.
      await t.db.delete(refundLines).where(eq(refundLines.refundId, refundId));
      await t.db.delete(refunds).where(eq(refunds.id, refundId));
    });
  });
}
