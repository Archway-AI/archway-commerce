// What a draft's commit must refuse or undo before a discount code reaches Stripe (gate findings on PR #139), through the real Admin GraphQL route,
// against a contract made by the real checkout and Stripe events (FakeStripe). The contract: two Tees at 9.00 CAD on the weekly plan = 18.00 a cycle,
// the shop ships free, no tax.
//   LIM1  20 percent, usageLimit 1, recurringCycleLimit 2: a shopper's checkout takes its one use between the draft's apply and its commit.
//   PCT10 10 percent, recurringCycleLimit 2: the commit's connection dies right after Stripe took its coupon.
//   ONCE, ONCE2, ONCE3  10 percent, once per customer, recurringCycleLimit 2: Dee (the contract's customer) uses them at a paid checkout or on the contract.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, asc, eq, sql } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { withTx } from "../db/client.ts";
import { discountCodes, orders, sellingPlans, subscriptionContracts, subscriptionDiscounts } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, NEXT_PERIOD_END, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";
import { sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { checkInvariants } from "../checkout/invariants.ts";
import { usedCount } from "../checkout/test-support.ts";

const WEEK = 7 * 86400;

describe("Admin GraphQL: a discount code's commit checks the code and undoes Stripe on a failure", () => {
  let w: World;
  let restoreLog: () => void;
  let checkoutId: string;
  let contractGid: string;
  let renewals = 0;
  /** Every updateSubscription call that reached FakeStripe, before its idempotency key is looked at. */
  const rawUpdates: { key: string; params: Json }[] = [];
  /** An update's parameters as these tests read them: each item deleted, or added with its quantity and unit price. */
  /** A commit's key without its run's token (drafts.ts commitDraft: each run of a request has keys of its own). */
  const keyOf = (key: string) => key.replace(/-\d{13}(-restore)?$/, "$1");
  const shown = (params: Json) => ({ ...params, ...(params.items ? { items: params.items.map((i: Json) => (i.deleted ? "deleted" : [i.quantity, i.price_data.unit_amount])) } : {}) });
  /** Runs after FakeStripe took an update, before the answer reaches Archway. */
  let afterUpdate: ((key: string) => Promise<void>) | null = null;

  const gql = async (document: string, variables: Json = {}, headers: Record<string, string> = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN, ...headers }, body: JSON.stringify({ query: document, variables }),
    });
    assert.equal(res.status, 200);
    return { body: (await res.json()) as { data?: any; errors?: any[] }, request: res.headers.get("x-governance-request") };
  };
  const ok = async (document: string, variables: Json = {}, headers: Record<string, string> = {}) => {
    const { body, request } = await gql(document, variables, headers);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return { data: body.data, request };
  };
  const ERRORS = "userErrors { field message code }";
  const contractRow = async () => (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)))[0];
  const ordersOf = () => w.t.db.select().from(orders).where(eq(orders.orgId, w.shop.orgId)).orderBy(asc(orders.number));
  const codeRow = async (code: string) => (await w.t.db.select().from(discountCodes).where(and(eq(discountCodes.orgId, w.shop.orgId), eq(discountCodes.code, code))))[0];
  const discountRows = () => w.t.db.select({ code: subscriptionDiscounts.code, status: subscriptionDiscounts.status, coupon: subscriptionDiscounts.stripeCouponId })
    .from(subscriptionDiscounts).where(eq(subscriptionDiscounts.orgId, w.shop.orgId)).orderBy(asc(subscriptionDiscounts.createdAt));
  const openDraft = async () => (await ok(`mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } ${ERRORS} } }`, { id: contractGid })).data.subscriptionContractUpdate.draft.id as string;
  const apply = async (draft: string, code: string) =>
    (await ok(`mutation($d: ID!, $code: String!) { subscriptionDraftDiscountCodeApply(draftId: $d, redeemCode: $code) { appliedDiscount { id } ${ERRORS} } }`, { d: draft, code })).data.subscriptionDraftDiscountCodeApply;
  const COMMIT = `mutation($d: ID!) { subscriptionDraftCommit(draftId: $d) { contract { discounts(first: 5) { nodes { title usageCount } } } ${ERRORS} } }`;
  const createCode = async (input: Json) => {
    const { data } = await ok(`mutation($input: DiscountCodeBasicInput!) { discountCodeBasicCreate(basicCodeDiscount: $input) { ${ERRORS} } }`, { input });
    assert.deepEqual(data.discountCodeBasicCreate.userErrors, []);
  };
  /** Stripe's invoice.paid for the next weekly renewal, billing `total` minor units, with the discount Stripe applied (`discount`). */
  const renew = async (total: number, discount = 0) => {
    renewals++;
    const inv = { ...invoiceObject(w, checkoutId, { id: `in_guard_${renewals}`, total, periodEnd: NEXT_PERIOD_END + renewals * WEEK }),
      total_discount_amounts: discount ? [{ amount: discount, discount: `di_guard_${renewals}` }] : [] };
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", inv))).status, 200);
    const order = (await ordersOf()).at(-1)!;
    assert.equal(order.stripeInvoiceId, inv.id);
    return [order.subtotalMinor, order.discountMinor, order.totalMinor, order.holdReason];
  };
  /** Ends the one connection that is inside a transaction now (the commit's), as a crash or a network cut would. */
  const killOpenTransaction = async () => {
    const { rows } = await w.t.db.execute(sql`select pid from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and state like 'idle in transaction%'`);
    assert.equal(rows.length, 1, "one transaction is open: the commit's");
    await w.t.db.execute(sql`select pg_terminate_backend(${(rows[0] as { pid: number }).pid})`);
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subdiscguard", { flatShippingMinor: 0n });
    const update = w.stripe.updateSubscription.bind(w.stripe);
    w.stripe.updateSubscription = async (id, params, key) => {
      rawUpdates.push({ key, params: params as Json });
      const out = await update(id, params, key);
      await afterUpdate?.(key);
      return out;
    };
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], "dee@example.com"));
    checkoutId = started.checkout.id;
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "dee@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", checkoutId))).status, 200);
    contractGid = `gid://shopify/SubscriptionContract/${(await contractRow()).legacyId}`;
    const all = { items: { all: true } };
    await createCode({ code: "LIM1", usageLimit: 1, customerGets: { value: { percentage: 0.2 }, ...all }, recurringCycleLimit: 2 });
    await createCode({ code: "PCT10", customerGets: { value: { percentage: 0.1 }, ...all }, recurringCycleLimit: 2 });
  });
  after(async () => {
    restoreLog();
    await w.t.drop();
  });

  test("LIM1 (usageLimit 1) used up by a shopper's checkout between the apply and the commit: the commit is refused before Stripe, and renewals bill 18.00", async () => {
    const draft = await openDraft();
    assert.deepEqual((await apply(draft, "LIM1")).userErrors, []);
    // A shopper's checkout takes the code's one use (start.ts counts it when the checkout starts).
    const { cart, userErrors } = await writeCart(w.shop.ctx, { kind: "create", input: { lines: [{ merchandiseId: w.shop.A.gid, quantity: 1 }], discountCodes: ["LIM1"], buyerIdentity: { email: "eve@example.com" } } });
    assert.deepEqual(userErrors, []);
    await startCheckout(w, { token: cart!.credentials.token, key: cart!.credentials.key, id: cart!.cart.id });
    assert.equal((await codeRow("LIM1")).usedCount, 1);

    const [coupons, updates, contract] = [w.stripe.coupons.length, rawUpdates.length, await contractRow()];
    const out = (await ok(COMMIT, { d: draft })).data.subscriptionDraftCommit;
    assert.deepEqual(out, { contract: null, userErrors: [{ field: ["draftId"], message: "This discount code has reached its usage limit", code: "INVALID" }] });
    assert.deepEqual([w.stripe.coupons.length, rawUpdates.length], [coupons, updates], "no coupon is made and Stripe's subscription is not touched");
    assert.equal((await codeRow("LIM1")).usedCount, 1, "the commit takes no use past the limit");
    assert.deepEqual(await discountRows(), [{ code: "LIM1", status: "pending", coupon: null }]);
    assert.deepEqual(await contractRow(), contract);
    // Renewals bill the contract's full price, accepted as it is.
    assert.deepEqual(await renew(1800), [1800n, 0n, 1800n, null]);
    assert.deepEqual(await renew(1800), [1800n, 0n, 1800n, null]);
  });

  test("PCT10: the commit's connection dies right after Stripe took the coupon; Stripe is put back to the contract (no coupon), the use is not taken, and the retry applies it once", async () => {
    const draft = await openDraft();
    assert.deepEqual((await apply(draft, "PCT10")).userErrors, []);
    const updates = rawUpdates.length;
    afterUpdate = async (key) => {
      if (!key.startsWith("sub-draft-commit-")) return;
      afterUpdate = null;
      await killOpenTransaction();
    };
    const failed = await gql(COMMIT, { d: draft }, { "idempotency-key": "guard-commit-1" });
    assert.equal(failed.body.data?.subscriptionDraftCommit?.contract ?? null, null, JSON.stringify(failed.body));
    const coupon = `coupon_${w.stripe.coupons.length}`;
    assert.deepEqual(rawUpdates.slice(updates).map((u) => shown(u.params)), [
      { discounts: [{ coupon }], proration_behavior: "none" },
      { discounts: "", proration_behavior: "none" },
    ], "Stripe took the coupon (a discount alone changes no item), then is put back to what the contract has: no discount");
    assert.equal((await codeRow("PCT10")).usedCount, 0, "the failed commit took no use");
    assert.deepEqual((await discountRows()).at(-1), { code: "PCT10", status: "pending", coupon: null });

    // The same request again answers its stored failure (failed is final in governance) and asks Stripe nothing; a new request commits.
    const again = await gql(COMMIT, { d: draft }, { "idempotency-key": "guard-commit-1" });
    assert.deepEqual(again.body.data.subscriptionDraftCommit.userErrors.map((e: { code: string }) => e.code), ["GOVERNANCE_DENIED"]);
    assert.equal(rawUpdates.length, updates + 2);
    const retried = await ok(COMMIT, { d: draft });
    assert.deepEqual(retried.data.subscriptionDraftCommit, { contract: { discounts: { nodes: [{ title: "PCT10", usageCount: 0 }] } }, userErrors: [] });
    const last = rawUpdates.at(-1)!;
    assert.deepEqual(shown(last.params), { discounts: [{ coupon: `coupon_${w.stripe.coupons.length}` }], proration_behavior: "none" });
    assert.equal(keyOf(last.key), `sub-draft-commit-${retried.request}`);
    assert.equal((await codeRow("PCT10")).usedCount, 1);
    assert.deepEqual(await renew(1620, 180), [1800n, 180n, 1620n, null]);
  });

  test("a commit that removes PCT10 dies after Stripe dropped the coupon and its restore fails too: the contract's next commit, a note alone, puts the coupon and the items back", async () => {
    const [live] = (await ok(`query($id: ID!) { subscriptionContract(id: $id) { discounts(first: 5) { nodes { id } } } }`, { id: contractGid })).data.subscriptionContract.discounts.nodes;
    const liveCoupon = (await discountRows()).find((r) => r.status === "active")!.coupon;
    const draft = await openDraft();
    assert.deepEqual((await ok(`mutation($d: ID!, $id: ID!) { subscriptionDraftDiscountRemove(draftId: $d, discountId: $id) { ${ERRORS} } }`, { d: draft, id: live.id })).data.subscriptionDraftDiscountRemove.userErrors, []);
    const updates = rawUpdates.length;
    afterUpdate = async (key) => {
      if (!key.startsWith("sub-draft-commit-")) return;
      afterUpdate = async () => { throw new Error("stripe is down"); };
      await killOpenTransaction();
    };
    const failed = await gql(COMMIT, { d: draft });
    afterUpdate = null;
    assert.equal(failed.body.data?.subscriptionDraftCommit?.contract ?? null, null);
    assert.deepEqual(rawUpdates.slice(updates).map((u) => u.params.discounts), ["", [{ coupon: liveCoupon }]], "the commit dropped the coupon; the restore was sent and failed");
    assert.deepEqual((await discountRows()).find((r) => r.status === "active")?.coupon, liveCoupon, "the contract keeps PCT10");

    // The next commit of the contract, a note alone, asks Stripe nothing as a rule; here it owes Stripe the contract's state and sends it all.
    const items = [{ id: "si_test_0", object: "subscription_item", quantity: 2, price: { id: "price_test_0", product: "prod_session_0", unit_amount: 900, currency: "cad", tax_behavior: "unspecified" } }];
    w.stripe.subscriptionObjects.set("sub_test_1", { id: "sub_test_1", object: "subscription", status: "active", items: { object: "list", data: items, has_more: false } });
    const note = await openDraft();
    assert.deepEqual((await ok(`mutation($d: ID!) { subscriptionDraftUpdate(draftId: $d, input: { note: "Ring twice" }) { ${ERRORS} } }`, { d: note })).data.subscriptionDraftUpdate.userErrors, []);
    const productsBefore = w.stripe.products.length;
    const done = await ok(COMMIT, { d: note });
    assert.deepEqual(done.data.subscriptionDraftCommit.userErrors, []);
    const sent = rawUpdates.at(-1)!;
    assert.equal(keyOf(sent.key), `sub-draft-commit-${done.request}`);
    // New items, so PCT10's coupon is made again for the Tee's new product: the one it had names a product Stripe no longer bills.
    const remade = `coupon_${w.stripe.coupons.length}`;
    assert.notEqual(remade, liveCoupon);
    // The item Stripe bills is changed in place (one entry, its id kept), to the contract's line on a product of its own.
    assert.deepEqual(shown(sent.params), { items: [[2, 900]], discounts: [{ coupon: remade }], proration_behavior: "none" });
    assert.equal(sent.params.items[0].id, "si_test_0");
    assert.deepEqual([w.stripe.coupons.at(-1)!.amount_off, w.stripe.coupons.at(-1)!.applies_to], [180, { products: [w.stripe.products[productsBefore].id] }]);
    assert.equal((await discountRows()).find((r) => r.status === "active")?.coupon, remade);
    // The failed run's mark stands until governance takes the run for dead (its run may still be in flight), so the commit after it, within that
    // window, sends the contract's state once more.
    const after = rawUpdates.length;
    const again = await openDraft();
    assert.deepEqual((await ok(`mutation($d: ID!) { subscriptionDraftUpdate(draftId: $d, input: { note: "Ring once" }) { ${ERRORS} } }`, { d: again })).data.subscriptionDraftUpdate.userErrors, []);
    assert.deepEqual((await ok(COMMIT, { d: again })).data.subscriptionDraftCommit.userErrors, []);
    assert.equal(rawUpdates.length, after + 1);
    const active = (await discountRows()).find((r) => r.status === "active")?.coupon;
    assert.deepEqual(shown(rawUpdates.at(-1)!.params), { items: [[2, 900]], discounts: [{ coupon: active }], proration_behavior: "none" });
  });

  test("once per customer: a code Dee used at a paid checkout, or that her contract had, is refused on her contract at the apply and at the commit; every use is counted once", async () => {
    // The contract's PCT10 goes first: one discount at a time.
    const [live] = (await ok(`query($id: ID!) { subscriptionContract(id: $id) { discounts(first: 5) { nodes { id } } } }`, { id: contractGid })).data.subscriptionContract.discounts.nodes;
    const off = await openDraft();
    assert.deepEqual((await ok(`mutation($d: ID!, $id: ID!) { subscriptionDraftDiscountRemove(draftId: $d, discountId: $id) { ${ERRORS} } }`, { d: off, id: live.id })).data.subscriptionDraftDiscountRemove.userErrors, []);
    assert.deepEqual((await ok(COMMIT, { d: off })).data.subscriptionDraftCommit.userErrors, []);
    const all = { items: { all: true } };
    for (const code of ["ONCE", "ONCE2", "ONCE3"]) await createCode({ code, appliesOncePerCustomer: true, customerGets: { value: { percentage: 0.1 }, ...all }, recurringCycleLimit: 2 });
    /** Dee pays a checkout of one Tee in Small with the code. */
    const paidCheckout = async (code: string, n: number) => {
      const { cart, userErrors } = await writeCart(w.shop.ctx, { kind: "create", input: { lines: [{ merchandiseId: w.shop.A.gid, quantity: 1 }], discountCodes: [code], buyerIdentity: { email: "dee@example.com" } } });
      assert.deepEqual(userErrors, []);
      const started = await startCheckout(w, { token: cart!.credentials.token, key: cart!.credentials.key, id: cart!.cart.id });
      const session = sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email: "dee@example.com", paymentIntent: `pi_once_${n}` });
      assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", session))).status, 200);
      const order = (await ordersOf()).at(-1)!;
      assert.equal(order.checkoutId, started.checkout.id);
      assert.equal(order.customerId, (await contractRow()).customerId, "Dee's order");
    };
    const used = { field: ["redeemCode"], message: "This discount code is for one use per customer, and this customer has used it", code: "INVALID" };

    await paidCheckout("ONCE", 1);
    const draft = await openDraft();
    assert.deepEqual((await apply(draft, "ONCE")).userErrors, [used], "a code Dee used at a paid checkout");

    // ONCE2 is applied first and used at Dee's checkout before the commit: the commit is refused before Stripe.
    assert.deepEqual((await apply(draft, "ONCE2")).userErrors, []);
    await paidCheckout("ONCE2", 2);
    const [coupons, updates] = [w.stripe.coupons.length, rawUpdates.length];
    assert.deepEqual((await ok(COMMIT, { d: draft })).data.subscriptionDraftCommit.userErrors, [{ ...used, field: ["draftId"] }]);
    assert.deepEqual([w.stripe.coupons.length, rawUpdates.length], [coupons, updates]);

    // A contract's own use counts: ONCE3 committed on the contract, then removed, cannot be applied again.
    const third = await openDraft();
    assert.deepEqual((await apply(third, "ONCE3")).userErrors, []);
    const on = (await ok(COMMIT, { d: third })).data.subscriptionDraftCommit;
    assert.deepEqual(on.userErrors, []);
    const [once3] = (await ok(`query($id: ID!) { subscriptionContract(id: $id) { discounts(first: 5) { nodes { id } } } }`, { id: contractGid })).data.subscriptionContract.discounts.nodes;
    const gone = await openDraft();
    assert.deepEqual((await ok(`mutation($d: ID!, $id: ID!) { subscriptionDraftDiscountRemove(draftId: $d, discountId: $id) { ${ERRORS} } }`, { d: gone, id: once3.id })).data.subscriptionDraftDiscountRemove.userErrors, []);
    assert.deepEqual((await ok(COMMIT, { d: gone })).data.subscriptionDraftCommit.userErrors, []);
    assert.deepEqual((await apply(await openDraft(), "ONCE3")).userErrors, [used], "the contract's own earlier use");

    // Every code's used_count is its open or paid checkouts plus the contract discounts a commit made (db/0742): scripts/check-invariants.sql.
    const counts = Object.fromEntries(await Promise.all(["LIM1", "PCT10", "ONCE", "ONCE2", "ONCE3"].map(async (c) => [c, await usedCount(w.t.db, w.shop.orgId, c)])));
    assert.deepEqual(counts, { LIM1: 1, PCT10: 1, ONCE: 1, ONCE2: 1, ONCE3: 1 });
    assert.deepEqual((await checkInvariants(w.t.pool)).filter((v) => v.invariant === "discount_uses_equal_live_checkouts"), []);
  });
});
