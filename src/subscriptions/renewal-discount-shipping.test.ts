// A contract's discount code reaches only the lines it is for at Stripe, never the shipping, as a Shopify line-item discount never reaches shipping.
// Real routes (Admin GraphQL for the code, the signed invoice.paid webhook, REST returns and refunds), Postgres and
// FakeStripe, which bills each cycle from what it holds: the items, and each coupon spread over the items its applies_to.products lists.
// Figures by hand, 10 percent tax added on top unless a test says otherwise:
//   the contract: two Tee in Large at 9.00 on the weekly plan = 18.00 a cycle, shipped by Courier at 5.00.
//   PCT10:  1.80 off the Tees. Tee tax 10% of 16.20 = 1.62, shipping tax 0.50, total 16.20 + 1.62 + 5.00 + 0.50 = 23.32.
//           Shipping refunded: 5.50. The Tees refunded: 17.82.   Shipping untaxed: tax 1.62, total 22.82.
//   FIX5:   5.00 off the Tees. Tee tax 1.30, shipping tax 0.50, total 13.00 + 1.30 + 5.50 = 19.80. Shipping refunded: 5.50.
//   FIX5 on three Tees (27.00): 5.00 off still, a new set of items at Stripe. Tee tax 2.20, total 22.00 + 2.20 + 5.50 = 29.70.
//   FIX18 (18.00 off), no tax: the Tees bill 0.00, the shipping 5.00; total 5.00, and the shipping refunds 5.00.
//   Two Tees and one Mug (12.00 at 10 percent off = 10.80), MUG50 (half off the Mug only): 5.40 off the Mug line. Tax: Tees 1.80, Mug 0.54,
//           shipping 0.50; total 18.00 + 10.80 - 5.40 + 5.00 + 2.84 = 31.24.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { stripeEvent } from "../checkout/test-support.ts";
import { inventoryAdjustments, inventoryLevels, orderLines, orders, products, sellingPlans, shippingRates, shippingZones, subscriptionContracts, variants } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "./test-support.ts";
import type { Json, World } from "./test-support.ts";

describe("a contract's discount code at Stripe: the entitled lines only, never the shipping", () => {
  let w: World;
  let restoreLog: () => void;
  let weekly: string;
  /** Runs after FakeStripe took an update, before the answer reaches Archway. */
  let afterUpdate: ((key: string) => Promise<void>) | null = null;
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("discship");
    const update = w.stripe.updateSubscription.bind(w.stripe);
    w.stripe.updateSubscription = async (id, params, key) => {
      const out = await update(id, params, key);
      await afterUpdate?.(key);
      return out;
    };
    // A second product on the plan, for a code entitled to it alone.
    const mugId = randomUUIDv7();
    await w.t.db.insert(products).values({ orgId: w.shop.orgId, id: mugId, legacyId: 200n, handle: "mug", title: "Mug" });
    const mugVariant = randomUUIDv7();
    await w.t.db.insert(variants).values({ orgId: w.shop.orgId, id: mugVariant, legacyId: 21n, productId: mugId, title: "Default Title", position: 1, priceMinor: 1200n, currency: "CAD" });
    await w.t.db.insert(inventoryLevels).values({ orgId: w.shop.orgId, variantId: mugVariant, locationId: w.shop.locationId, onHand: 100 });
    await w.t.db.insert(inventoryAdjustments).values({ orgId: w.shop.orgId, id: randomUUIDv7(), variantId: mugVariant, locationId: w.shop.locationId, onHandDelta: 100, reason: "seed" });
    assert.equal((await w.admin("/selling-plan-groups", { ...GROUP_BODY(w.product.id), productIds: [w.product.id, mugId] })).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    weekly = `gid://shopify/SellingPlan/${plan.legacyId}`;
    const zoneId = randomUUIDv7();
    await w.t.db.insert(shippingZones).values({ orgId: w.shop.orgId, id: zoneId, name: "Canada", countries: ["CA"], regions: [] });
    await w.t.db.insert(shippingRates).values({ orgId: w.shop.orgId, id: randomUUIDv7(), zoneId, name: "Courier", kind: "flat", amountMinor: 500n });
    const all = { items: { all: true } };
    await createCode({ code: "PCT10", customerGets: { value: { percentage: 0.1 }, ...all }, recurringCycleLimit: 0 });
    await createCode({ code: "FIX5", customerGets: { value: { discountAmount: { amount: "5.00", appliesOnEachItem: false } }, ...all }, recurringCycleLimit: 0 });
    await createCode({ code: "FIX18", customerGets: { value: { discountAmount: { amount: "18.00", appliesOnEachItem: false } }, ...all }, recurringCycleLimit: 0 });
    await createCode({ code: "MUG50", customerGets: { value: { percentage: 0.5 }, items: { products: { productsToAdd: ["gid://shopify/Product/200"] } } }, recurringCycleLimit: 0 });
  });
  after(async () => { restoreLog(); await settleBackgroundEmails(); await w.t.drop(); });

  const gql = async (document: string, variables: Json = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query: document, variables }),
    });
    assert.equal(res.status, 200);
    return (await res.json()) as { data?: any; errors?: any[] };
  };
  const ok = async (document: string, variables: Json = {}) => {
    const body = await gql(document, variables);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  const ERRORS = "userErrors { field message code }";
  async function createCode(input: Json) {
    const data = await ok(`mutation($input: DiscountCodeBasicInput!) { discountCodeBasicCreate(basicCodeDiscount: $input) { ${ERRORS} } }`, { input });
    assert.deepEqual(data.discountCodeBasicCreate.userErrors, []);
  }

  /** Two Tee in Large every week, shipped by Courier, through the real checkout; the contract's gid and its checkout. */
  const subscribe = async (subscription: string, mug = false) => {
    const email = `${subscription}@example.com`;
    const lines = [{ variant: w.shop.B, quantity: 2, plan: weekly }, ...(mug ? [{ variant: { gid: "gid://shopify/ProductVariant/21" }, quantity: 1, plan: weekly }] : [])];
    const started = await startCheckout(w, await planCart(w.shop, lines, email));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email, subscription, invoice: `in_first_${subscription}` }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id, { id: subscription }))).status, 200);
    const [contract] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.stripeSubscriptionId, subscription));
    assert.equal(contract.deliveryPriceMinor, 500n);
    return { gid: `gid://shopify/SubscriptionContract/${contract.legacyId}`, checkoutId: started.checkout.id, subscription };
  };
  type Sub = Awaited<ReturnType<typeof subscribe>>;
  const openDraft = async (s: Sub) => (await ok(`mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } ${ERRORS} } }`, { id: s.gid })).subscriptionContractUpdate.draft.id as string;
  const COMMIT = `mutation($d: ID!) { subscriptionDraftCommit(draftId: $d) { contract { id } ${ERRORS} } }`;
  const applyCode = async (s: Sub, code: string) => {
    const draft = await openDraft(s);
    assert.deepEqual((await ok(`mutation($d: ID!, $c: String!) { subscriptionDraftDiscountCodeApply(draftId: $d, redeemCode: $c) { ${ERRORS} } }`, { d: draft, c: code })).subscriptionDraftDiscountCodeApply.userErrors, []);
    assert.deepEqual((await ok(COMMIT, { d: draft })).subscriptionDraftCommit.userErrors, []);
  };
  /** A draft of the contract with its one line at `quantity`. */
  const quantityDraft = async (s: Sub, quantity: number) => {
    const draft = await openDraft(s);
    const line = (await ok(`query($id: ID!) { subscriptionDraft(id: $id) { lines(first: 1) { nodes { id } } } }`, { id: draft })).subscriptionDraft.lines.nodes[0].id;
    assert.deepEqual((await ok(`mutation($d: ID!, $l: ID!, $q: Int!) { subscriptionDraftLineUpdate(draftId: $d, lineId: $l, input: { quantity: $q }) { ${ERRORS} } }`, { d: draft, l: line, q: quantity })).subscriptionDraftLineUpdate.userErrors, []);
    return draft;
  };

  const productName = (id: string) => ((w.stripe.products.find((p) => p.id === id)?.params ?? w.stripe.sessionProducts.get(id)) as { name?: string } | undefined)?.name;
  /** What Stripe holds: each item's product name and quantity, and each coupon with the names of the products it applies to (null: every item). */
  const held = (s: Sub) => {
    const sub = w.stripe.subscriptionObjects.get(s.subscription) as any;
    return {
      items: sub.items.data.map((i: Json) => [productName(i.price.product), i.quantity]),
      coupons: (sub.discounts ?? []).map((d: { coupon: string }) => {
        const coupon = w.stripe.coupons.find((c, i) => (c.id ?? `coupon_${i + 1}`) === d.coupon)!;
        return [coupon.amount_off, coupon.applies_to?.products?.map(productName) ?? null];
      }),
    };
  };

  /** Stripe bills the next cycle from what it holds, at `shippingBps` on the Courier item and 10 percent on the rest, and sends invoice.paid. */
  let n = 0;
  const renew = async (s: Sub, shippingBps = 1000, itemBps = 1000) => {
    const id = `in_discship_${++n}`;
    const bill = w.stripe.cycleInvoice(s.subscription, (product) => (productName(product) === "Courier" ? shippingBps : itemBps));
    const base = invoiceObject(w, s.checkoutId, { id, subscription: s.subscription, total: bill.total, tax: bill.tax, intent: `pi_${id}` });
    const period = base.lines.data[0].period;
    const inv = { ...base, total_discount_amounts: bill.discount ? [{ amount: bill.discount, discount: "di_fake" }] : [], lines: { data: bill.lines.map((l) => ({ ...l, period })) } };
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", inv))).status, 200);
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeInvoiceId, id)));
    const [line] = await w.t.db.select().from(orderLines).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id)));
    return { order, line, bill };
  };
  const money = ({ order, line }: Awaited<ReturnType<typeof renew>>) => ({
    total: order.totalMinor, discount: order.discountMinor, lineDiscount: line.discountMinor, lineTax: line.taxMinor, shippingTax: order.shippingTaxMinor, attention: order.attentionReason, hold: order.holdReason,
  });
  const refundShipping = async (orderId: string) => {
    const r = await w.admin(`/orders/${orderId}/refunds`, { shipping: { fullRefund: true } });
    assert.equal(r.status, 201, await r.clone().text());
    return Number(((await r.json()) as { refund: { amountMinor: number } }).refund.amountMinor);
  };
  const refundLines = async (orderId: string, lineId: string, quantity: number) => {
    assert.equal((await w.admin(`/orders/${orderId}/returns`, { returnLineItems: [{ lineItemId: lineId, quantity }] })).status, 201);
    const r = await w.admin(`/orders/${orderId}/refunds`, { refundLineItems: [{ lineItemId: lineId, quantity, restockType: "NO_RESTOCK" }] });
    assert.equal(r.status, 201, await r.clone().text());
    return Number(((await r.json()) as { refund: { amountMinor: number } }).refund.amountMinor);
  };
  const invariantsHold = async () => {
    const found = await checkInvariants(w.t.pool);
    assert.deepEqual(found, [], formatViolations(found));
  };
  /** Ends the one connection that is inside a transaction now (the commit's), as a crash or a network cut would. */
  const killOpenTransaction = async () => {
    const { rows } = await w.t.db.execute(sql`select pid from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and state like 'idle in transaction%'`);
    assert.equal(rows.length, 1, "one transaction is open: the commit's");
    await w.t.db.execute(sql`select pg_terminate_backend(${(rows[0] as { pid: number }).pid})`);
  };

  test("PCT10: Stripe takes 1.80 off the Tees only; the renewal is 23.32, the shipping refunds 5.50 and the Tees 17.82, as Stripe charged them", async () => {
    const s = await subscribe("sub_ds_pct");
    await applyCode(s, "PCT10");
    assert.deepEqual(held(s).coupons, [[180, ["Tee"]]]);
    const r = await renew(s);
    assert.deepEqual(r.bill.lines.map((l) => (l as Json).discount_amounts?.[0].amount ?? 0), [180, 0], "Stripe's discount is on the Tee line alone");
    assert.deepEqual(money(r), { total: 2332n, discount: 180n, lineDiscount: 180n, lineTax: 162n, shippingTax: 50n, attention: null, hold: null });
    assert.equal(await refundShipping(r.order.id), 550);
    assert.equal(await refundLines(r.order.id, r.line.id, 2), 1782);
    const [after] = await w.t.db.select().from(orders).where(eq(orders.id, r.order.id));
    assert.deepEqual([after.refundedMinor, after.attentionReason], [2332n, null]);
    await invariantsHold();
  });

  test("PCT10 with shipping untaxed: the Tees are taxed on 16.20 (1.62), not on a share of the coupon Stripe gave the shipping", async () => {
    const s = await subscribe("sub_ds_untaxed");
    await applyCode(s, "PCT10");
    const r = await renew(s, 0);
    // An untaxed shipping line carries no taxes entry: its tax is left unknown (null), as on m1/v1.
    assert.deepEqual(money(r), { total: 2282n, discount: 180n, lineDiscount: 180n, lineTax: 162n, shippingTax: null, attention: null, hold: null });
    assert.equal(await refundShipping(r.order.id), 500);
    await invariantsHold();
  });

  test("FIX5: 5.00 off the Tees only; the shipping is refunded in full at what Stripe charged for it, 5.50", async () => {
    const s = await subscribe("sub_ds_fix");
    await applyCode(s, "FIX5");
    assert.deepEqual(held(s).coupons, [[500, ["Tee"]]]);
    const r = await renew(s);
    assert.deepEqual(money(r), { total: 1980n, discount: 500n, lineDiscount: 500n, lineTax: 130n, shippingTax: 50n, attention: null, hold: null });
    assert.equal(await refundShipping(r.order.id), 550);
    await invariantsHold();
  });

  test("FIX18, no tax: 18.00 off the Tees only; Stripe bills the shipping at 5.00 and the shipping refunds 5.00", async () => {
    const s = await subscribe("sub_ds_fix18");
    await applyCode(s, "FIX18");
    assert.deepEqual(held(s).coupons, [[1800, ["Tee"]]]);
    const r = await renew(s, 0, 0);
    assert.deepEqual(r.bill.lines.map((l) => [l.amount, (l as Json).discount_amounts?.[0].amount ?? 0]), [[1800, 1800], [500, 0]]);
    assert.deepEqual([r.order.totalMinor, r.order.discountMinor, r.line.discountMinor, r.order.holdReason], [500n, 1800n, 1800n, null]);
    assert.equal(await refundShipping(r.order.id), 500);
    await invariantsHold();
  });

  test("MUG50 on a contract of Tees and a Mug: the coupon names the Mug's product alone; Stripe takes 5.40 off the Mug line, nothing off the Tees or the shipping", async () => {
    const s = await subscribe("sub_ds_mug", true);
    await applyCode(s, "MUG50");
    const now = held(s);
    assert.deepEqual([[...now.items].sort(), now.coupons], [[["Courier", 1], ["Mug", 1], ["Tee", 2]], [[540, ["Mug"]]]]);
    const r = await renew(s);
    const sub = w.stripe.subscriptionObjects.get(s.subscription) as any;
    const nameOfLine = (lineId: string) => productName(sub.items.data.find((i: Json) => `il_${i.id}` === lineId).price.product);
    assert.deepEqual(r.bill.lines.map((l) => [nameOfLine(l.id), (l as Json).discount_amounts?.[0].amount ?? 0]).sort(), [["Courier", 0], ["Mug", 540], ["Tee", 0]]);
    const lines = await w.t.db.select().from(orderLines).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, r.order.id)));
    assert.deepEqual(lines.map((l) => [l.productTitle, l.discountMinor, l.taxMinor]).sort(), [["Mug", 540n, 54n], ["Tee", 0n, 180n]]);
    assert.deepEqual([r.order.totalMinor, r.order.discountMinor, r.order.shippingTaxMinor, r.order.attentionReason, r.order.holdReason], [3124n, 540n, 50n, null, null]);
    assert.equal(await refundShipping(r.order.id), 550);
    await invariantsHold();
  });

  test("FIX5 on three Tees: the commit makes new products at Stripe and a new 5.00 coupon for them in the same update, though the amount is the same", async () => {
    const s = await subscribe("sub_ds_items");
    await applyCode(s, "FIX5");
    const draft = await quantityDraft(s, 3);
    const updates = w.stripe.subscriptionCalls.length;
    assert.deepEqual((await ok(COMMIT, { d: draft })).subscriptionDraftCommit.userErrors, []);
    assert.equal(w.stripe.subscriptionCalls.length, updates + 1, "one update carries the items and the coupon");
    const sub = w.stripe.subscriptionObjects.get(s.subscription) as any;
    const coupon = w.stripe.coupons.find((c, i) => (c.id ?? `coupon_${i + 1}`) === sub.discounts[0].coupon)!;
    assert.deepEqual(coupon.applies_to?.products, [sub.items.data[0].price.product], "the coupon names the Tee product Stripe holds now");
    assert.deepEqual(held(s), { items: [["Tee", 3], ["Courier", 1]], coupons: [[500, ["Tee"]]] });
    const r = await renew(s);
    assert.deepEqual(money(r), { total: 2970n, discount: 500n, lineDiscount: 500n, lineTax: 220n, shippingTax: 50n, attention: null, hold: null });
  });

  test("PCT10, then a line change whose commit dies after Stripe took it: the restore gives Stripe the contract's items with a 1.80 coupon on them", async () => {
    const s = await subscribe("sub_ds_restore");
    await applyCode(s, "PCT10");
    const draft = await quantityDraft(s, 3);
    afterUpdate = async (key) => {
      if (!key.startsWith("sub-draft-commit-") || key.includes("-restore")) return;
      afterUpdate = null;
      await killOpenTransaction();
    };
    const failed = await gql(COMMIT, { d: draft });
    afterUpdate = null;
    assert.equal(failed.data?.subscriptionDraftCommit?.contract ?? null, null, JSON.stringify(failed));
    assert.deepEqual(held(s), { items: [["Tee", 2], ["Courier", 1]], coupons: [[180, ["Tee"]]] });
    const sub = w.stripe.subscriptionObjects.get(s.subscription) as any;
    const coupon = w.stripe.coupons.find((c, i) => (c.id ?? `coupon_${i + 1}`) === sub.discounts[0].coupon)!;
    assert.deepEqual(coupon.applies_to?.products, [sub.items.data[0].price.product], "the restored coupon names the Tee product Stripe holds now");
    const r = await renew(s);
    assert.deepEqual(money(r), { total: 2332n, discount: 180n, lineDiscount: 180n, lineTax: 162n, shippingTax: 50n, attention: null, hold: null });
  });

  test("no discount: a line change sends the items alone, with no discounts parameter, and the renewal bills 27.00 + 5.00 + tax", async () => {
    const s = await subscribe("sub_ds_plain");
    const draft = await quantityDraft(s, 3);
    assert.deepEqual((await ok(COMMIT, { d: draft })).subscriptionDraftCommit.userErrors, []);
    const last = w.stripe.subscriptionCalls.at(-1)!;
    assert.equal("discounts" in last.params!, false);
    assert.deepEqual(held(s), { items: [["Tee", 3], ["Courier", 1]], coupons: [] });
    const r = await renew(s);
    assert.deepEqual(money(r), { total: 3520n, discount: 0n, lineDiscount: 0n, lineTax: 270n, shippingTax: 50n, attention: null, hold: null });
  });
});
