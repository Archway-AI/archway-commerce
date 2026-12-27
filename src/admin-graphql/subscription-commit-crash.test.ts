// CORESUB5 item 7: a draft commit whose process dies after Stripe took the code's coupon, before any failure handling runs, leaves Stripe owed the
// contract's state: the contract's next commit sends it. Through the real Admin GraphQL route, against a contract made by the real checkout and
// Stripe events (FakeStripe): two Tees at 9.00 CAD on the weekly plan = 18.00 a cycle, the shop ships free, no tax. CRASH20 takes 20% = 3.60 off.
// A renewal bills what Stripe holds: 14.40 with the coupon, 18.00 without it.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { asc, eq, sql } from "drizzle-orm";
import { stripeEvent } from "../checkout/test-support.ts";
import { orders, sellingPlans, subscriptionContracts } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { settleWebhookDeliveries } from "../events/webhooks.ts";
import { settleBackgroundDeliveries } from "../webhooks/outbox.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, NEXT_PERIOD_END, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

describe("Admin GraphQL: a code commit that dies after Stripe took the coupon", () => {
  let w: World;
  let restoreLog: () => void;
  let checkoutId: string;
  let contractGid: string;
  /** Every updateSubscription call that reached FakeStripe. */
  const rawUpdates: { key: string; params: Json }[] = [];
  let afterUpdate: ((key: string) => Promise<void>) | null = null;
  let releaseDead: (() => void) | null = null;

  const ok = async (document: string, variables: Json = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query: document, variables }),
    });
    const body = (await res.json()) as { data?: any; errors?: any[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  const ERRORS = "userErrors { field message code }";
  const openDraft = async () => (await ok(`mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } ${ERRORS} } }`, { id: contractGid })).subscriptionContractUpdate.draft.id as string;
  const commit = (d: string) => ok(`mutation($d: ID!) { subscriptionDraftCommit(draftId: $d) { contract { id } ${ERRORS} } }`, { d });
  /** The discounts Stripe's subscription holds: the last ones an update set. */
  const stripeDiscounts = () => [...rawUpdates].reverse().find((u) => u.params.discounts !== undefined)?.params.discounts;
  const killOpenTransaction = async () => {
    const { rows } = await w.t.db.execute(sql`select pid from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and state like 'idle in transaction%'`);
    assert.equal(rows.length, 1, "one transaction is open: the commit's");
    await w.t.db.execute(sql`select pg_terminate_backend(${(rows[0] as { pid: number }).pid})`);
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subcommitcrash", { flatShippingMinor: 0n });
    const update = w.stripe.updateSubscription.bind(w.stripe);
    w.stripe.updateSubscription = async (id, params, key) => {
      rawUpdates.push({ key, params: params as Json });
      const out = await update(id, params, key);
      await afterUpdate?.(key);
      return out;
    };
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], "kim@example.com"));
    checkoutId = started.checkout.id;
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "kim@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", checkoutId))).status, 200);
    const [row] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId));
    contractGid = `gid://shopify/SubscriptionContract/${row.legacyId}`;
    const made = await ok(`mutation($input: DiscountCodeBasicInput!) { discountCodeBasicCreate(basicCodeDiscount: $input) { ${ERRORS} } }`,
      { input: { code: "CRASH20", customerGets: { value: { percentage: 0.2 }, items: { all: true } }, recurringCycleLimit: 2 } });
    assert.deepEqual(made.discountCodeBasicCreate.userErrors, []);
  });
  after(async () => {
    releaseDead?.();
    restoreLog();
    await Promise.all([settleBackgroundEmails(), settleBackgroundDeliveries(), settleWebhookDeliveries()]);
    await w.t.drop();
  });

  test("the process dies after Stripe took CRASH20's coupon: the contract's next commit gives Stripe back no discount, and the renewal bills 18.00 with no hold", async () => {
    const draft = await openDraft();
    assert.deepEqual((await ok(`mutation($d: ID!) { subscriptionDraftDiscountCodeApply(draftId: $d, redeemCode: "CRASH20") { ${ERRORS} } }`, { d: draft })).subscriptionDraftDiscountCodeApply.userErrors, []);
    afterUpdate = async (key) => {
      if (!key.startsWith("sub-draft-commit-")) return;
      afterUpdate = null;
      await killOpenTransaction();
      await new Promise<void>((resolve) => { releaseDead = resolve; });
    };
    const dead = commit(draft);
    while (!releaseDead) await new Promise((r) => setTimeout(r, 10));
    try {
      assert.deepEqual(stripeDiscounts(), [{ coupon: "coupon_1" }], "Stripe took the coupon; the database did not");

      // The next commit of the contract, a note alone: Stripe is owed the contract's state, no discount. Stripe holds the checkout's one item.
      const items = [{ id: "si_test_0", object: "subscription_item", quantity: 2, price: { id: "price_test_0", product: "prod_session_0", unit_amount: 900, currency: "cad", tax_behavior: "unspecified" } }];
      w.stripe.subscriptionObjects.set("sub_test_1", { id: "sub_test_1", object: "subscription", status: "active", items: { object: "list", data: items, has_more: false } });
      const next = await openDraft();
      assert.deepEqual((await ok(`mutation($d: ID!) { subscriptionDraftUpdate(draftId: $d, input: { note: "Leave at door" }) { ${ERRORS} } }`, { d: next })).subscriptionDraftUpdate.userErrors, []);
      assert.deepEqual((await commit(next)).subscriptionDraftCommit.userErrors, []);
      assert.equal(stripeDiscounts(), "", "Stripe holds no coupon after the next commit");

      // The renewal bills what Stripe holds.
      const total = stripeDiscounts() === "" ? 1800 : 1440;
      const inv = { ...invoiceObject(w, checkoutId, { id: "in_crash_1", total, periodEnd: NEXT_PERIOD_END + 7 * 86400 }), total_discount_amounts: total === 1800 ? [] : [{ amount: 360, discount: "di_crash" }] };
      assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", inv))).status, 200);
      const order = (await w.t.db.select().from(orders).where(eq(orders.orgId, w.shop.orgId)).orderBy(asc(orders.number))).at(-1)!;
      assert.deepEqual([order.stripeInvoiceId, order.totalMinor, order.holdReason], ["in_crash_1", 1800n, null]);
    } finally {
      releaseDead?.();
      releaseDead = null;
      await dead.catch(() => {});
    }
  });
});
