// A discount code on a contract of more than 10 Stripe items. Stripe takes at most 20
// item entries in one update and holds at most 20 items on a classic-billing subscription; a retrieve embeds the first 10 items only (has_more).
// FakeStripe refuses as Stripe does. Real routes (Admin GraphQL, the signed invoice.paid webhook, REST refunds), Postgres and FakeStripe.
// Figures by hand, 10 percent tax added on top:
//   the contract: eleven products at 10.00, each 9.00 on the weekly plan (10 percent off) = 99.00 a cycle, shipped by Courier at 5.00: 12 items.
//   PCT10:  9.90 off the lines, 0.90 off each. Each line's tax 10% of 8.10 = 0.81, 8.91 in all; shipping tax 0.50.
//           Total 99.00 - 9.90 + 8.91 + 5.00 + 0.50 = 103.51. Shipping refunded: 5.50.
//   PCT10 with the first line at two: 108.00, 10.80 off (1.80 off the first line, 0.90 off each other). Tax 1.62 + 10 x 0.81 = 9.72.
//           Total 108.00 - 10.80 + 9.72 + 5.50 = 112.42.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { stripeEvent } from "../checkout/test-support.ts";
import { inventoryAdjustments, inventoryLevels, orders, products, sellingPlans, shippingRates, shippingZones, subscriptionContracts, subscriptionDrafts, variants } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "./test-support.ts";
import type { Json, World } from "./test-support.ts";

const LINES = 11;

describe("a discount code on a contract of more than 10 Stripe items", () => {
  let w: World;
  let restoreLog: () => void;
  let weekly: string;
  const variantGids: string[] = [];
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("discitems");
    const productIds: string[] = [];
    for (let i = 0; i < LINES; i++) {
      const productId = randomUUIDv7();
      await w.t.db.insert(products).values({ orgId: w.shop.orgId, id: productId, legacyId: BigInt(300 + i), handle: `item-${i}`, title: `Item ${i}` });
      const variantId = randomUUIDv7();
      await w.t.db.insert(variants).values({ orgId: w.shop.orgId, id: variantId, legacyId: BigInt(300 + i), productId, title: "Default Title", position: 1, priceMinor: 1000n, currency: "CAD" });
      await w.t.db.insert(inventoryLevels).values({ orgId: w.shop.orgId, variantId, locationId: w.shop.locationId, onHand: 100 });
      await w.t.db.insert(inventoryAdjustments).values({ orgId: w.shop.orgId, id: randomUUIDv7(), variantId, locationId: w.shop.locationId, onHandDelta: 100, reason: "seed" });
      productIds.push(productId);
      variantGids.push(`gid://shopify/ProductVariant/${300 + i}`);
    }
    assert.equal((await w.admin("/selling-plan-groups", { ...GROUP_BODY(productIds[0]), productIds })).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    weekly = `gid://shopify/SellingPlan/${plan.legacyId}`;
    const zoneId = randomUUIDv7();
    await w.t.db.insert(shippingZones).values({ orgId: w.shop.orgId, id: zoneId, name: "Canada", countries: ["CA"], regions: [] });
    await w.t.db.insert(shippingRates).values({ orgId: w.shop.orgId, id: randomUUIDv7(), zoneId, name: "Courier", kind: "flat", amountMinor: 500n });
    const data = await ok(`mutation($input: DiscountCodeBasicInput!) { discountCodeBasicCreate(basicCodeDiscount: $input) { ${ERRORS} } }`, {
      input: { code: "PCT10", customerGets: { value: { percentage: 0.1 }, items: { all: true } }, recurringCycleLimit: 0 },
    });
    assert.deepEqual(data.discountCodeBasicCreate.userErrors, []);
  });
  after(async () => { restoreLog(); await settleBackgroundEmails(); await w.t.drop(); });
  beforeEach(() => { w.stripe.beforeSubscriptionUpdate = null; });

  const gql = async (document: string, variables: Json = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query: document, variables }),
    });
    assert.equal(res.status, 200);
    return (await res.json()) as { data?: any; errors?: any[] };
  };
  async function ok(document: string, variables: Json = {}) {
    const body = await gql(document, variables);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  }
  const ERRORS = "userErrors { field message code }";

  /** Eleven lines, one of each product, every week, shipped by Courier, through the real checkout: twelve items at Stripe. */
  const subscribe = async (subscription: string) => {
    const email = `${subscription}@example.com`;
    const started = await startCheckout(w, await planCart(w.shop, variantGids.map((gid) => ({ variant: { gid }, quantity: 1, plan: weekly })), email));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email, subscription, invoice: `in_first_${subscription}` }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id, { id: subscription }))).status, 200);
    const [contract] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.stripeSubscriptionId, subscription));
    assert.deepEqual([contract.lines.length, contract.deliveryPriceMinor], [LINES, 500n]);
    assert.equal(stripeItems(subscription).length, LINES + 1);
    return { gid: `gid://shopify/SubscriptionContract/${contract.legacyId}`, id: contract.id, checkoutId: started.checkout.id, subscription };
  };
  type Sub = Awaited<ReturnType<typeof subscribe>>;
  const stripeItems = (subscription: string) => (w.stripe.subscriptionObjects.get(subscription) as any).items.data as Json[];
  const openDraft = async (s: Sub) => (await ok(`mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } ${ERRORS} } }`, { id: s.gid })).subscriptionContractUpdate.draft.id as string;
  const COMMIT = `mutation($d: ID!) { subscriptionDraftCommit(draftId: $d) { contract { id } ${ERRORS} } }`;
  const codeDraft = async (s: Sub) => {
    const draft = await openDraft(s);
    assert.deepEqual((await ok(`mutation($d: ID!) { subscriptionDraftDiscountCodeApply(draftId: $d, redeemCode: "PCT10") { ${ERRORS} } }`, { d: draft })).subscriptionDraftDiscountCodeApply.userErrors, []);
    return draft;
  };
  const noteCommit = async (s: Sub, note: string) => {
    const draft = await openDraft(s);
    assert.deepEqual((await ok(`mutation($d: ID!, $n: String!) { subscriptionDraftUpdate(draftId: $d, input: { note: $n }) { ${ERRORS} } }`, { d: draft, n: note })).subscriptionDraftUpdate.userErrors, []);
    return ok(COMMIT, { d: draft });
  };

  const productName = (id: string) => ((w.stripe.products.find((p) => p.id === id)?.params ?? w.stripe.sessionProducts.get(id)) as { name?: string } | undefined)?.name;
  /** The coupons Stripe holds, each with the names of the products it applies to. */
  const coupons = (s: Sub) => ((w.stripe.subscriptionObjects.get(s.subscription) as any).discounts ?? []).map((d: { coupon: string }) => {
    const coupon = w.stripe.coupons.find((c, i) => (c.id ?? `coupon_${i + 1}`) === d.coupon)!;
    return [coupon.amount_off, [...(coupon.applies_to?.products?.map(productName) ?? ["(every item)"])].sort()];
  });
  const itemNames = Array.from({ length: LINES }, (_, i) => `Item ${i}`).sort();

  let n = 0;
  /** Stripe bills the next cycle from what it holds, 10 percent tax on every item, and sends invoice.paid. */
  const renew = async (s: Sub) => {
    const id = `in_discitems_${++n}`;
    const bill = w.stripe.cycleInvoice(s.subscription, () => 1000);
    const base = invoiceObject(w, s.checkoutId, { id, subscription: s.subscription, total: bill.total, tax: bill.tax, intent: `pi_${id}` });
    const period = base.lines.data[0].period;
    const inv = { ...base, total_discount_amounts: bill.discount ? [{ amount: bill.discount, discount: "di_fake" }] : [], lines: { data: bill.lines.map((l) => ({ ...l, period })) } };
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", inv))).status, 200);
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeInvoiceId, id)));
    return { order, bill };
  };
  const refundShipping = async (orderId: string) => {
    const r = await w.admin(`/orders/${orderId}/refunds`, { shipping: { fullRefund: true } });
    assert.equal(r.status, 201, await r.clone().text());
    return Number(((await r.json()) as { refund: { amountMinor: number } }).refund.amountMinor);
  };
  const invariantsHold = async () => {
    const found = await checkInvariants(w.t.pool);
    assert.deepEqual(found, [], formatViolations(found));
  };

  test("PCT10 on twelve items: the commit puts the coupon on without changing an item, the renewal is 103.51 with nothing off the shipping, and a later commit runs", async () => {
    const s = await subscribe("sub_di_code");
    const before = stripeItems(s.subscription).map((i) => i.id);
    const calls = w.stripe.subscriptionCalls.length;
    assert.deepEqual((await ok(COMMIT, { d: await codeDraft(s) })).subscriptionDraftCommit.userErrors, []);
    const sent = w.stripe.subscriptionCalls.slice(calls);
    assert.deepEqual(sent.map((c) => [c.params?.items?.length ?? 0, Array.isArray(c.params?.discounts)]), [[0, true]], "one update: the coupon, no item entries");
    assert.deepEqual(stripeItems(s.subscription).map((i) => i.id), before, "Stripe's items are the checkout's");
    assert.deepEqual(coupons(s), [[990, itemNames]]);
    const r = await renew(s);
    assert.deepEqual(r.bill.lines.map((l) => (l as Json).discount_amounts?.[0].amount ?? 0), [...Array(LINES).fill(90), 0], "0.90 off each line, nothing off the shipping");
    assert.deepEqual([r.order.totalMinor, r.order.discountMinor, r.order.taxMinor, r.order.shippingTaxMinor, r.order.attentionReason, r.order.holdReason], [10351n, 990n, 941n, 50n, null, null]);
    assert.equal(await refundShipping(r.order.id), 550);
    await invariantsHold();
    const later = w.stripe.subscriptionCalls.length;
    assert.deepEqual((await noteCommit(s, "Leave at the door")).subscriptionDraftCommit.userErrors, []);
    assert.equal(w.stripe.subscriptionCalls.length, later, "a note asks Stripe nothing");
  });

  test("PCT10 and the first line at two on twelve items: one update of 12 entries, each item changed in place; the renewal is 112.42", async () => {
    const s = await subscribe("sub_di_lines");
    assert.deepEqual((await ok(COMMIT, { d: await codeDraft(s) })).subscriptionDraftCommit.userErrors, []);
    const draft = await openDraft(s);
    const line = (await ok(`query($id: ID!) { subscriptionDraft(id: $id) { lines(first: 1) { nodes { id } } } }`, { id: draft })).subscriptionDraft.lines.nodes[0].id;
    assert.deepEqual((await ok(`mutation($d: ID!, $l: ID!) { subscriptionDraftLineUpdate(draftId: $d, lineId: $l, input: { quantity: 2 }) { ${ERRORS} } }`, { d: draft, l: line })).subscriptionDraftLineUpdate.userErrors, []);
    const before = stripeItems(s.subscription).map((i) => i.id);
    const calls = w.stripe.subscriptionCalls.length;
    assert.deepEqual((await ok(COMMIT, { d: draft })).subscriptionDraftCommit.userErrors, []);
    const sent = w.stripe.subscriptionCalls.slice(calls);
    assert.deepEqual(sent.map((c) => c.params?.items?.length), [LINES + 1], "one update, one entry for each item");
    assert.deepEqual(stripeItems(s.subscription).map((i) => i.id), before, "each item keeps its id");
    assert.deepEqual(coupons(s), [[1080, itemNames]]);
    const r = await renew(s);
    assert.deepEqual(r.bill.lines.map((l) => (l as Json).discount_amounts?.[0].amount ?? 0), [180, ...Array(LINES - 1).fill(90), 0]);
    assert.deepEqual([r.order.totalMinor, r.order.discountMinor, r.order.shippingTaxMinor, r.order.attentionReason, r.order.holdReason], [11242n, 1080n, 50n, null, null]);
    await invariantsHold();
  });

  test("Stripe refuses the commit's update (a 400): Stripe did not change, so the run clears its restore mark and a later commit of a note asks Stripe nothing", async () => {
    const s = await subscribe("sub_di_refused");
    const draft = await codeDraft(s);
    w.stripe.beforeSubscriptionUpdate = async (key) => {
      if (!key.startsWith("sub-draft-commit-")) return;
      w.stripe.beforeSubscriptionUpdate = null;
      throw Object.assign(new Error("This coupon cannot be applied"), { type: "StripeInvalidRequestError", statusCode: 400 });
    };
    const calls = w.stripe.subscriptionCalls.length;
    const failed = await gql(COMMIT, { d: draft });
    assert.equal(failed.data?.subscriptionDraftCommit?.contract ?? null, null, JSON.stringify(failed));
    assert.equal(w.stripe.subscriptionCalls.length, calls, "Stripe changed nothing, so the run sends it no restore");
    const [row] = await w.t.db.select().from(subscriptionDrafts).where(eq(subscriptionDrafts.id, draft.split("/").at(-1)!));
    assert.deepEqual([row.status, row.stripeRestoreDueAt], ["open", null], "no restore is owed");
    assert.deepEqual(coupons(s), []);
    const later = w.stripe.subscriptionCalls.length;
    assert.deepEqual((await noteCommit(s, "Ring twice")).subscriptionDraftCommit.userErrors, []);
    assert.equal(w.stripe.subscriptionCalls.length, later, "nothing is owed to Stripe, so a note asks it nothing");
  });
});
