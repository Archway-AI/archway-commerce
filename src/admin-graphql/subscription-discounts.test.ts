// CORE-SUB-2 item 3: a shop discount code on a subscription contract, through the real Admin GraphQL route, against a contract made by the real
// checkout and Stripe events (FakeStripe). The figures are worked out by hand from the setup:
//   the contract: the Tee in Large at 10.00 CAD on the weekly plan at 10 percent off = 9.00, two of them = 18.00 a cycle; the shop ships free; no tax.
//   PCT20   (20 percent, recurringCycleLimit 2): 20% of 18.00 = 3.60 off -> renewals 1 and 2 bill 14.40; renewal 3 bills 18.00.
//   TAKE5   (5.00 CAD off, recurringCycleLimit 2): 18.00 - 5.00 = 13.00     -> renewals 1 and 2 bill 13.00; renewal 3 bills 18.00.
// Stripe carries each as an amount_off coupon of what the code takes off a cycle (360 and 500 minor units, CAD, duration forever) on the subscription,
// and loses it (discounts: "") once the code has discounted its two cycles, keyed by the contract discount.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { stripeEvent } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { orderDiscounts, orderLines, orders, outbox, sellingPlans, subscriptionContracts, subscriptionDiscounts } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, NEXT_PERIOD_END, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

const WEEK = 7 * 86400;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

describe("Admin GraphQL: discount codes on a subscription contract", () => {
  let w: World;
  let restoreLog: () => void;
  let checkoutId: string;
  let contractGid: string;
  let renewals = 0;
  /** Every updateSubscription call that reached FakeStripe, before its idempotency key is looked at. */
  const rawUpdates: { key: string; params: Json }[] = [];
  /** An update as these tests read it: each item deleted, or added with its quantity and unit price. */
  /** A commit's key without its run's token (drafts.ts commitDraft: each run of a request has keys of its own). */
  const keyOf = (key: string) => key.replace(/-\d{13}(-restore)?$/, "$1");
  const asSent = (u: { key: string; params: Json }) => ({ key: keyOf(u.key), params: { ...u.params, ...(u.params.items ? { items: u.params.items.map((i: Json) => (i.deleted ? "deleted" : [i.quantity, i.price_data.unit_amount])) } : {}) } });
  /** The coupon a commit makes names the product Stripe bills the Tee line on, the one line the code is for: nothing else at Stripe takes the discount. */
  const tee = () => ({ applies_to: { products: [(w.stripe.subscriptionObjects.get("sub_test_1") as any).items.data[0].price.product] } });

  const gql = async (document: string, variables: Json = {}, headers: Record<string, string> = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN, ...headers }, body: JSON.stringify({ query: document, variables }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data?: any; errors?: any[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return { data: body.data, request: res.headers.get("x-governance-request") };
  };
  const contractRow = async () => (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)))[0];
  const ordersOf = () => w.t.db.select().from(orders).where(eq(orders.orgId, w.shop.orgId)).orderBy(asc(orders.number));
  /** What a refused call or a draft edit must not change: the contract and its discounts, the orders, the outbox, and Stripe. */
  const snapshot = async () => JSON.stringify({
    contracts: await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)),
    discounts: await w.t.db.select().from(subscriptionDiscounts).where(and(eq(subscriptionDiscounts.orgId, w.shop.orgId), eq(subscriptionDiscounts.status, "active"))),
    orders: await ordersOf(),
    outbox: (await w.t.db.select({ id: outbox.id }).from(outbox).where(eq(outbox.orgId, w.shop.orgId))).length,
    coupons: w.stripe.coupons, updates: rawUpdates.length,
  }, (_k, v) => typeof v === "bigint" ? v.toString() : v);

  const ERRORS = "userErrors { field message code }";
  // A contract's discounts are SubscriptionManualDiscounts (SubscriptionContract.discounts is a SubscriptionManualDiscountConnection); a draft's are the
  // SubscriptionDiscount union, where a code applied and not yet committed is a SubscriptionAppliedCodeDiscount.
  const MANUAL = `__typename id title type targetType recurringCycleLimit usageCount rejectionReason entitledLines { all }
      value { __typename ... on SubscriptionDiscountPercentageValue { percentage } ... on SubscriptionDiscountFixedAmountValue { amount { amount currencyCode } appliesOnEachItem } }`;
  const DISCOUNT = `__typename
    ... on SubscriptionAppliedCodeDiscount { id redeemCode rejectionReason }
    ... on SubscriptionManualDiscount { ${MANUAL} }`;
  const CONTRACT_DISCOUNTS = `query($id: ID!) { subscriptionContract(id: $id) { discounts(first: 5) { nodes { ${MANUAL} } } } }`;
  const contractDiscounts = async () => (await gql(CONTRACT_DISCOUNTS, { id: contractGid })).data.subscriptionContract.discounts.nodes;
  const openDraft = async () => (await gql(`mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } ${ERRORS} } }`, { id: contractGid })).data.subscriptionContractUpdate.draft.id as string;
  const APPLY = `mutation($d: ID!, $code: String!) { subscriptionDraftDiscountCodeApply(draftId: $d, redeemCode: $code) {
    appliedDiscount { id redeemCode rejectionReason } draft { discounts(first: 5) { nodes { ${DISCOUNT} } } } ${ERRORS} } }`;
  const REMOVE = `mutation($d: ID!, $id: ID!) { subscriptionDraftDiscountRemove(draftId: $d, discountId: $id) { discountRemoved { ${DISCOUNT} } draft { discounts(first: 5) { nodes { __typename } } } ${ERRORS} } }`;
  const COMMIT = `mutation($d: ID!) { subscriptionDraftCommit(draftId: $d) { contract { discounts(first: 5) { nodes { ${MANUAL} } } } ${ERRORS} } }`;
  const apply = async (draft: string, code: string) => (await gql(APPLY, { d: draft, code })).data.subscriptionDraftDiscountCodeApply;
  const commit = async (draft: string) => { const r = await gql(COMMIT, { d: draft }); return { ...r.data.subscriptionDraftCommit, request: r.request }; };

  /** Stripe's invoice.paid for the next weekly renewal, billing `total` minor units, with the discount Stripe applied (`discount`). */
  const renew = async (total: number, discount = 0) => {
    renewals++;
    const inv = { ...invoiceObject(w, checkoutId, { id: `in_renewal_${renewals}`, total, periodEnd: NEXT_PERIOD_END + renewals * WEEK }),
      total_discount_amounts: discount ? [{ amount: discount, discount: `di_test_${renewals}` }] : [] };
    const event = stripeEvent("invoice.paid", inv);
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const order = (await ordersOf()).at(-1)!;
    assert.equal(order.stripeInvoiceId, inv.id);
    return { order, event };
  };
  const orderMoney = (o: typeof orders.$inferSelect) => [o.subtotalMinor, o.discountMinor, o.totalMinor, o.holdReason];
  const discountRowsOf = async (orderId: string) => (await w.t.db.select({ code: orderDiscounts.code, kind: orderDiscounts.kind, amount: orderDiscounts.amountMinor })
    .from(orderDiscounts).where(and(eq(orderDiscounts.orgId, w.shop.orgId), eq(orderDiscounts.orderId, orderId))));
  const lineDiscountsOf = async (orderId: string) => (await w.t.db.select({ discount: orderLines.discountMinor }).from(orderLines)
    .where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, orderId)))).map((l) => l.discount);

  const createCode = async (input: Json) => {
    const { data } = await gql(`mutation($input: DiscountCodeBasicInput!) { discountCodeBasicCreate(basicCodeDiscount: $input) {
      codeDiscountNode { codeDiscount { ... on DiscountCodeBasic { title recurringCycleLimit } } } ${ERRORS} } }`, { input });
    assert.deepEqual(data.discountCodeBasicCreate.userErrors, []);
    return data.discountCodeBasicCreate.codeDiscountNode.codeDiscount;
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("agqldiscounts", { flatShippingMinor: 0n });
    const update = w.stripe.updateSubscription.bind(w.stripe);
    w.stripe.updateSubscription = async (id, params, key) => {
      rawUpdates.push({ key, params: params as Json });
      return update(id, params, key);
    };
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], "dee@example.com"));
    checkoutId = started.checkout.id;
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "dee@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", checkoutId))).status, 200);
    contractGid = `gid://shopify/SubscriptionContract/${(await contractRow()).legacyId}`;

    const all = { items: { all: true } };
    assert.deepEqual(await createCode({ code: "PCT20", customerGets: { value: { percentage: 0.2 }, ...all }, recurringCycleLimit: 2 }), { title: "PCT20", recurringCycleLimit: 2 });
    assert.deepEqual(await createCode({ code: "TAKE5", customerGets: { value: { discountAmount: { amount: "5.00", appliesOnEachItem: false } }, ...all }, recurringCycleLimit: 2 }),
      { title: "TAKE5", recurringCycleLimit: 2 });
    await createCode({ code: "LATER", startsAt: "2030-01-01T00:00:00Z", customerGets: { value: { percentage: 0.1 }, ...all }, recurringCycleLimit: 2 });
    await createCode({ code: "OLD", startsAt: "2020-01-01T00:00:00Z", endsAt: "2021-01-01T00:00:00Z", customerGets: { value: { percentage: 0.1 }, ...all }, recurringCycleLimit: 2 });
    await createCode({ code: "PASS25", customerGets: { value: { percentage: 0.25 }, ...all }, recurringCycleLimit: 2 });
    assert.deepEqual(await createCode({ code: "NOLIMIT", customerGets: { value: { percentage: 0.1 }, ...all } }), { title: "NOLIMIT", recurringCycleLimit: null });
    // A fixed amount in another currency than the contract's (only the REST admin API takes a currency).
    assert.equal((await w.admin("/discounts", { code: "USD5", kind: "fixed_amount", amountOffMinor: "500", currency: "USD", recurringCycleLimit: 2 })).status, 201);
  });
  after(async () => {
    restoreLog();
    await w.t.drop();
  });

  test("a code that does not exist, is not active, is in another currency or has no cycle limit is refused, and nothing changes", async () => {
    const draft = await openDraft();
    const before = await snapshot();
    const refusal = (message: string, code = "INVALID") => ({ appliedDiscount: null, draft: null, userErrors: [{ field: ["redeemCode"], message, code }] });
    assert.deepEqual(await apply(draft, "NOPE"), refusal("Discount code does not exist"));
    // An entered code is a stored code only when it is that code in both folds, as a cart reads it (cart/store.ts): "paß25" upper-cases to PASS25
    // but is not PASS25.
    assert.deepEqual(await apply(draft, "paß25"), refusal("Discount code does not exist"));
    assert.deepEqual(await apply(draft, "LATER"), refusal("This discount code is not active now"));
    assert.deepEqual(await apply(draft, "OLD"), refusal("This discount code is not active now"));
    assert.deepEqual(await apply(draft, "USD5"), refusal("This discount code takes an amount off in USD; the subscription contract bills in CAD"));
    assert.deepEqual(await apply(draft, "NOLIMIT"),
      refusal("This discount code has no recurring cycle limit: set recurringCycleLimit (0 for every cycle) to use it on a subscription contract"));
    const unknown = await gql(REMOVE, { d: draft, id: `gid://shopify/SubscriptionManualDiscount/00000000-0000-4000-8000-000000000000` });
    assert.deepEqual(unknown.data.subscriptionDraftDiscountRemove, { discountRemoved: null, draft: null, userErrors: [{ field: ["discountId"], message: "This draft has no discount with this id", code: "INVALID" }] });
    assert.equal(await snapshot(), before, "a refused code changes nothing");
  });

  test("an app token is refused a draft it does not own with INVALID and changes nothing", async () => {
    const draft = await openDraft();
    const scopes = ["read_own_subscription_contracts", "write_own_subscription_contracts"];
    const appToken = await withTx(w.t.db, async (tx) => {
      const app = await createApp(tx, w.shop.orgId, { title: "Subscriptions app", kind: "custom", scopes }, "test");
      return (await installApp(tx, w.shop.orgId, app.id, scopes, { display: "test", keyId: null }, { merge: false })).token!.token;
    });
    const before = await snapshot();
    const out = (await gql(APPLY, { d: draft, code: "PCT20" }, { "x-shopify-access-token": appToken })).data.subscriptionDraftDiscountCodeApply;
    assert.equal(out.appliedDiscount, null);
    assert.deepEqual(out.userErrors.map((e: { code: string }) => e.code), ["INVALID"]);
    assert.match(out.userErrors[0].message, /^The app does not own this subscription contract$/);
    assert.equal(await snapshot(), before, "a refused app changes nothing");
  });

  test("PCT20 (20 percent, two cycles): applying changes only the draft; the commit puts a 3.60 coupon on Stripe; renewals 1 and 2 bill 14.40, renewal 3 bills 18.00", async () => {
    const draft = await openDraft();
    const before = await snapshot();
    const applied = await apply(draft, "PCT20");
    assert.deepEqual(applied.userErrors, []);
    assert.match(applied.appliedDiscount.id, new RegExp(`^gid://shopify/SubscriptionAppliedCodeDiscount/${UUID}$`));
    assert.deepEqual(applied.appliedDiscount, { id: applied.appliedDiscount.id, redeemCode: "PCT20", rejectionReason: null });
    assert.deepEqual(applied.draft.discounts.nodes, [{ __typename: "SubscriptionAppliedCodeDiscount", ...applied.appliedDiscount }]);
    assert.equal(await snapshot(), before, "applying a code changes only the draft");
    assert.deepEqual(await contractDiscounts(), [], "the contract has no discount until the commit");

    const done = await commit(draft);
    assert.deepEqual(done.userErrors, []);
    const manual = {
      __typename: "SubscriptionManualDiscount", title: "PCT20", type: "CODE_DISCOUNT", targetType: "LINE_ITEM", recurringCycleLimit: 2, rejectionReason: null,
      entitledLines: { all: true }, value: { __typename: "SubscriptionDiscountPercentageValue", percentage: 20 },
    };
    const [shown] = done.contract.discounts.nodes;
    assert.match(shown.id, new RegExp(`^gid://shopify/SubscriptionManualDiscount/${UUID}$`));
    assert.deepEqual(done.contract.discounts.nodes, [{ ...manual, id: shown.id, usageCount: 0 }]);
    const discountId = shown.id.split("/").at(-1);
    // Stripe: one coupon of what the code takes off a cycle, forever, for the product Stripe bills the Tee on, put on the subscription in the commit's
    // one update; no item changes.
    assert.deepEqual(w.stripe.coupons, [{ amount_off: 360, currency: "cad", duration: "forever", name: "PCT20", metadata: { org_id: w.shop.orgId, subscription_discount_id: discountId }, ...tee() }]);
    assert.deepEqual(asSent(rawUpdates.at(-1)!), { key: `sub-draft-commit-${done.request}`, params: { discounts: [{ coupon: "coupon_1" }], proration_behavior: "none" } });
    const updates = rawUpdates.length;

    // Renewal 1: 18.00 less 3.60 = 14.40. The order shows the code as a checkout's order does: on the line and as the order's discount.
    const r1 = await renew(1440, 360);
    assert.deepEqual(orderMoney(r1.order), [1800n, 360n, 1440n, null]);
    assert.deepEqual(await discountRowsOf(r1.order.id), [{ code: "PCT20", kind: "percentage", amount: 360n }]);
    assert.deepEqual(await lineDiscountsOf(r1.order.id), [360n]);
    assert.deepEqual(await contractDiscounts(), [{ ...manual, id: shown.id, usageCount: 1 }]);
    assert.equal(rawUpdates.length, updates, "one cycle discounted: the coupon stays");

    // Renewal 2: 14.40 again. The code has now discounted its two cycles: Stripe loses the coupon before renewal 3, keyed by the contract discount.
    const r2 = await renew(1440, 360);
    assert.deepEqual(orderMoney(r2.order), [1800n, 360n, 1440n, null]);
    assert.deepEqual(await contractDiscounts(), [{ ...manual, id: shown.id, usageCount: 2 }]);
    assert.deepEqual(rawUpdates.slice(updates), [{ key: `subscription-discount-${discountId}-detach`, params: { discounts: "" } }]);
    // A redelivery of renewal 2's event makes no second order, counts no third use and asks Stripe nothing more.
    const ordersBefore = (await ordersOf()).length;
    assert.equal((await deliver(w.app, w.shop.orgId, r2.event)).status, 200);
    assert.equal((await ordersOf()).length, ordersBefore);
    assert.equal(rawUpdates.length, updates + 1);
    assert.deepEqual(await contractDiscounts(), [{ ...manual, id: shown.id, usageCount: 2 }]);

    // Renewal 3: full price, 18.00, no discount on the order.
    const r3 = await renew(1800);
    assert.deepEqual(orderMoney(r3.order), [1800n, 0n, 1800n, null]);
    assert.deepEqual(await discountRowsOf(r3.order.id), []);
    assert.deepEqual(await lineDiscountsOf(r3.order.id), [0n]);
    assert.deepEqual(await contractDiscounts(), [{ ...manual, id: shown.id, usageCount: 2 }]);

    // A cycle Stripe still discounts after the code is spent is held for a person, never taken as it is; it counts no use.
    const late = await renew(1440, 360);
    assert.deepEqual(orderMoney(late.order), [1800n, 0n, 1800n, "Stripe invoiced 1440 but the subscription's lines come to 1800 (minor units)"]);
    assert.deepEqual(await contractDiscounts(), [{ ...manual, id: shown.id, usageCount: 2 }]);
  });

  test("TAKE5 (5.00 off, two cycles) replaces the spent PCT20: renewals 1 and 2 bill 13.00, renewal 3 bills 18.00; a cycle Stripe bills at full price while the code is live is held and counts no use", async () => {
    const [spent] = await contractDiscounts();
    const draft = await openDraft();
    // One discount at a time: a second code is refused while the first is on the contract.
    assert.deepEqual((await apply(draft, "TAKE5")).userErrors,
      [{ field: ["redeemCode"], message: "A subscription contract takes one discount: remove the one it has first", code: "TOO_MANY_DISCOUNTS" }]);
    const removed = (await gql(REMOVE, { d: draft, id: spent.id })).data.subscriptionDraftDiscountRemove;
    assert.deepEqual(removed.userErrors, []);
    assert.deepEqual([removed.discountRemoved.id, removed.draft.discounts.nodes], [spent.id, []]);
    const applied = await apply(draft, "TAKE5");
    assert.deepEqual(applied.userErrors, []);
    const coupons = w.stripe.coupons.length;
    const done = await commit(draft);
    assert.deepEqual(done.userErrors, []);
    const [shownDiscount] = done.contract.discounts.nodes;
    const manual = {
      __typename: "SubscriptionManualDiscount", id: shownDiscount.id, title: "TAKE5", type: "CODE_DISCOUNT", targetType: "LINE_ITEM", recurringCycleLimit: 2, rejectionReason: null,
      entitledLines: { all: true }, value: { __typename: "SubscriptionDiscountFixedAmountValue", amount: { amount: "5.0", currencyCode: "CAD" }, appliesOnEachItem: false },
    };
    assert.deepEqual(done.contract.discounts.nodes, [{ ...manual, usageCount: 0 }], "the spent PCT20 is gone, TAKE5 is on");
    const discountId = shownDiscount.id.split("/").at(-1);
    assert.deepEqual(w.stripe.coupons.slice(coupons), [{ amount_off: 500, currency: "cad", duration: "forever", name: "TAKE5", metadata: { org_id: w.shop.orgId, subscription_discount_id: discountId }, ...tee() }]);
    assert.deepEqual(asSent(rawUpdates.at(-1)!), { key: `sub-draft-commit-${done.request}`, params: { discounts: [{ coupon: "coupon_2" }], proration_behavior: "none" } });
    const updates = rawUpdates.length;

    // Stripe bills a cycle at full price while TAKE5 is live (an invoice it made before the commit): held, and the code keeps its two cycles.
    const early = await renew(1800);
    assert.deepEqual(orderMoney(early.order), [1800n, 500n, 1300n, "Stripe invoiced 1800 but the subscription's lines come to 1300 (minor units)"]);
    assert.deepEqual(await contractDiscounts(), [{ ...manual, usageCount: 0 }]);

    const r1 = await renew(1300, 500);
    assert.deepEqual(orderMoney(r1.order), [1800n, 500n, 1300n, null]);
    assert.deepEqual(await discountRowsOf(r1.order.id), [{ code: "TAKE5", kind: "fixed_amount", amount: 500n }]);
    assert.deepEqual(await contractDiscounts(), [{ ...manual, usageCount: 1 }]);
    const r2 = await renew(1300, 500);
    assert.deepEqual(orderMoney(r2.order), [1800n, 500n, 1300n, null]);
    assert.deepEqual(await contractDiscounts(), [{ ...manual, usageCount: 2 }]);
    assert.deepEqual(rawUpdates.slice(updates), [{ key: `subscription-discount-${discountId}-detach`, params: { discounts: "" } }]);
    const r3 = await renew(1800);
    assert.deepEqual(orderMoney(r3.order), [1800n, 0n, 1800n, null]);
  });

  test("a code removed before its commit changes nothing; a live code removed after its commit leaves Stripe, and the next renewal bills full price", async () => {
    // Before the commit: applied then removed on the draft; the commit asks Stripe nothing and the contract keeps what it had.
    const [spent] = await contractDiscounts();
    const draft = await openDraft();
    const removedSpent = (await gql(REMOVE, { d: draft, id: spent.id })).data.subscriptionDraftDiscountRemove;
    assert.deepEqual(removedSpent.userErrors, []);
    const applied = await apply(draft, "PCT20");
    assert.deepEqual(applied.userErrors, []);
    const before = await snapshot();
    const gone = (await gql(REMOVE, { d: draft, id: applied.appliedDiscount.id })).data.subscriptionDraftDiscountRemove;
    assert.deepEqual([gone.userErrors, gone.discountRemoved, gone.draft.discounts.nodes],
      [[], { __typename: "SubscriptionAppliedCodeDiscount", id: applied.appliedDiscount.id, redeemCode: "PCT20", rejectionReason: null }, []]);
    assert.equal(await snapshot(), before, "removing a code from a draft changes nothing else");
    const updates = rawUpdates.length;
    const coupons = w.stripe.coupons.length;
    assert.deepEqual((await commit(draft)).contract.discounts.nodes, [], "the spent TAKE5 is removed; the removed PCT20 never reached the contract");
    assert.deepEqual([rawUpdates.length, w.stripe.coupons.length], [updates, coupons], "TAKE5 had left Stripe already: no call");

    // After the commit: PCT20 goes on, then a later draft removes it while live; that commit takes it off Stripe.
    const second = await openDraft();
    assert.deepEqual((await apply(second, "PCT20")).userErrors, []);
    const on = await commit(second);
    assert.deepEqual(asSent(rawUpdates.at(-1)!), { key: `sub-draft-commit-${on.request}`, params: { discounts: [{ coupon: `coupon_${coupons + 1}` }], proration_behavior: "none" } });
    const live = on.contract.discounts.nodes[0];
    assert.equal(live.usageCount, 0);
    const third = await openDraft();
    assert.deepEqual((await gql(REMOVE, { d: third, id: live.id })).data.subscriptionDraftDiscountRemove.userErrors, []);
    const off = await commit(third);
    assert.deepEqual(off.contract.discounts.nodes, []);
    assert.deepEqual(asSent(rawUpdates.at(-1)!), { key: `sub-draft-commit-${off.request}`, params: { discounts: "", proration_behavior: "none" } });
    const r = await renew(1800);
    assert.deepEqual(orderMoney(r.order), [1800n, 0n, 1800n, null]);
  });

  test("a live code stays as it is through a note-only commit, and a line change makes a new coupon: 3 x 9.00 = 27.00, 20% = 5.40, renewal 21.60", async () => {
    const first = await openDraft();
    assert.deepEqual((await apply(first, "PCT20")).userErrors, []);
    await commit(first);
    const [live] = await contractDiscounts();
    // A commit of the note alone asks Stripe nothing and leaves the discount as it was.
    const note = await openDraft();
    assert.deepEqual((await gql(`mutation($d: ID!) { subscriptionDraftUpdate(draftId: $d, input: { note: "Ring twice" }) { ${ERRORS} } }`, { d: note })).data.subscriptionDraftUpdate.userErrors, []);
    const updates = rawUpdates.length;
    const coupons = w.stripe.coupons.length;
    assert.deepEqual((await commit(note)).contract.discounts.nodes, [live]);
    assert.deepEqual([rawUpdates.length, w.stripe.coupons.length], [updates, coupons]);

    // Three Tees instead of two: the code takes 5.40 off a cycle now, a new coupon in the same update as the items.
    const items = [{ id: "si_test_0", object: "subscription_item", quantity: 2, price: { id: "price_test_0", product: "prod_session_0", unit_amount: 900, currency: "cad", tax_behavior: "unspecified" } }];
    w.stripe.subscriptionObjects.set("sub_test_1", { id: "sub_test_1", object: "subscription", status: "active", items: { object: "list", data: items, has_more: false } });
    const more = await openDraft();
    const line = (await gql(`query($id: ID!) { subscriptionDraft(id: $id) { lines(first: 1) { nodes { id } } } }`, { id: more })).data.subscriptionDraft.lines.nodes[0].id;
    assert.deepEqual((await gql(`mutation($d: ID!, $l: ID!) { subscriptionDraftLineUpdate(draftId: $d, lineId: $l, input: { quantity: 3 }) { ${ERRORS} } }`, { d: more, l: line })).data.subscriptionDraftLineUpdate.userErrors, []);
    const done = await commit(more);
    assert.deepEqual(done.userErrors, []);
    assert.deepEqual(w.stripe.coupons.slice(coupons).map((c) => [c.amount_off, c.duration, c.name]), [[540, "forever", "PCT20"]]);
    assert.deepEqual(rawUpdates.at(-1)!.params.discounts, [{ coupon: `coupon_${coupons + 1}` }]);
    assert.equal(keyOf(rawUpdates.at(-1)!.key), `sub-draft-commit-${done.request}`);
    const r = await renew(2160, 540);
    assert.deepEqual(orderMoney(r.order), [2700n, 540n, 2160n, null]);
    assert.deepEqual(await lineDiscountsOf(r.order.id), [540n]);
    assert.equal((await contractDiscounts())[0].usageCount, 1);
  });
});
