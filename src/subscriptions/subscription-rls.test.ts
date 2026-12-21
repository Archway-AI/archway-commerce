// CORESUB5 items 4 and 9: the subscription functions that run outside a request's own transaction bind the shop's org on every read and write, so
// under hosted row-level security (a NOSUPERUSER NOBYPASSRLS app role, db/activation/tenant_rls.sql) they see the shop's rows. Unbound, the orphan
// backstop saw no contract holding a live subscription and cancelled it at Stripe. The shipped functions are called with the restricted role's
// handle; the contract is made by the real checkout and Stripe events on the admin handle (FakeStripe): two Tees at 9.00 CAD weekly, free shipping.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { and, eq } from "drizzle-orm";
import { stripeEvent } from "../checkout/test-support.ts";
import { grantAppRole, restrictedConnection } from "../db/rls-test-support.ts";
import { sellingPlans, subscriptionContracts, subscriptionDiscounts } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { setLogSink } from "../ops/log.ts";
import { unskipContract } from "./contracts.ts";
import { detachSpentDiscounts } from "./discounts.ts";
import { abandonSubscription, settleOrphanSubscription } from "./drafts.ts";
import { ADMIN_TOKEN, GROUP_BODY, IDS, NEXT_PERIOD_END, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "./test-support.ts";
import type { Json, World } from "./test-support.ts";

describe("subscription functions under row-level security: the shop's org is bound", () => {
  let w: World;
  let restoreLog: () => void;
  let checkoutId: string;
  let app: ReturnType<typeof restrictedConnection>;
  const role = `cm_subrls_${randomBytes(6).toString("hex")}`;
  const cancels = () => w.stripe.subscriptionCalls.filter((c) => c.kind === "cancel").map((c) => c.id);
  const gql = async (document: string, variables: Json = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query: document, variables }),
    });
    const body = (await res.json()) as { data?: any; errors?: any[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subrls", { flatShippingMinor: 0n });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], "lee@example.com"));
    checkoutId = started.checkout.id;
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "lee@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", checkoutId))).status, 200);
    // Stripe's subscription keeps the checkout's items: a commit that adds a coupon replaces them.
    w.stripe.subscriptionObjects.set(IDS.subscription, { ...w.stripe.subscriptionObjects.get(IDS.subscription)!, status: "active", metadata: {} });
    const password = randomBytes(24).toString("hex");
    await w.t.pool.query(`create role ${role} login nosuperuser nobypassrls password '${password}'`);
    app = restrictedConnection(w.t.url, role, password, 2);
    await grantAppRole(w.t.pool, role);
    await settleBackgroundEmails();
    await w.t.pool.query(readFileSync(new URL("../../db/activation/tenant_rls.sql", import.meta.url), "utf8"));
  });
  after(async () => {
    await settleBackgroundEmails();
    await app.pool.end();
    await w.t.pool.query(`reassign owned by ${role} to current_user; drop owned by ${role}; drop role ${role}`);
    restoreLog();
    await w.t.drop();
  });

  test("a failed commit's handling never cancels a subscription a contract holds", async () => {
    await abandonSubscription(app.db, w.stripe, w.shop.orgId, randomUUID(), { asked: { attempt: 0 }, subscriptionId: IDS.subscription });
    assert.deepEqual(cancels(), []);
  });

  test("the orphan backstop sees the live contract that holds a subscription, and cancels only a subscription no contract holds", async () => {
    const metadata = { org_id: w.shop.orgId, subscription_draft_id: randomUUID() };
    assert.equal(await settleOrphanSubscription(app.db, w.stripe, w.shop.orgId, IDS.subscription, metadata), false);
    assert.deepEqual(cancels(), [], "the live contract's subscription is not cancelled");
    w.stripe.subscriptionObjects.set("sub_orphan_rls", { id: "sub_orphan_rls", object: "subscription", status: "trialing", metadata });
    assert.equal(await settleOrphanSubscription(app.db, w.stripe, w.shop.orgId, "sub_orphan_rls", metadata), true);
    assert.deepEqual(cancels(), ["sub_orphan_rls"]);
  });

  test("a spent discount's coupon is taken off Stripe by the app role", async () => {
    await gql(`mutation($input: DiscountCodeBasicInput!) { discountCodeBasicCreate(basicCodeDiscount: $input) { userErrors { message } } }`,
      { input: { code: "ONCE10", customerGets: { value: { percentage: 0.1 }, items: { all: true } }, recurringCycleLimit: 1 } });
    const [contract] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId));
    const draft = (await gql(`mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } } }`, { id: `gid://shopify/SubscriptionContract/${contract.legacyId}` })).subscriptionContractUpdate.draft.id;
    await gql(`mutation($d: ID!) { subscriptionDraftDiscountCodeApply(draftId: $d, redeemCode: "ONCE10") { userErrors { message } } }`, { d: draft });
    assert.deepEqual((await gql(`mutation($d: ID!) { subscriptionDraftCommit(draftId: $d) { userErrors { message } } }`, { d: draft })).subscriptionDraftCommit.userErrors, []);
    // One discounted renewal spends the code; the webhook (admin handle) takes the coupon off. The row is put back to owe that removal.
    const inv = { ...invoiceObject(w, checkoutId, { id: "in_rls_1", total: 1620, periodEnd: NEXT_PERIOD_END + 7 * 86400 }), total_discount_amounts: [{ amount: 180, discount: "di_rls" }] };
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", inv))).status, 200);
    const t = subscriptionDiscounts;
    const [spent] = await w.t.db.select().from(t).where(and(eq(t.orgId, w.shop.orgId), eq(t.code, "ONCE10")));
    assert.ok(spent.spentAt);
    await w.t.db.update(t).set({ stripeDetachedAt: null }).where(eq(t.id, spent.id));

    // Stripe is asked again with the same key (it answers with its first answer), and the removal is recorded.
    await detachSpentDiscounts(app.db, w.stripe, w.shop.orgId, IDS.subscription);
    const [after] = await w.t.db.select().from(t).where(eq(t.id, spent.id));
    assert.ok(after.stripeDetachedAt, "the removal is recorded");
  });

  test("an unskip by the app role gives the skipped cycle back", async () => {
    const [contract] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId));
    const skipped = await w.admin(`/subscription-contracts/${contract.id}/skip`, { by: "rls test" });
    assert.equal(skipped.status, 200, await skipped.clone().text());
    const [held] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.id, contract.id));
    assert.equal(held.skippedDates.length, 1);
    await unskipContract(app.db, w.stripe, w.shop.orgId, { contractId: contract.id, skippedAt: held.skippedDates[0].toISOString(), requestId: randomUUID() });
    const [after] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.id, contract.id));
    assert.deepEqual([after.skippedDates, after.nextBillingAt?.toISOString()], [[], held.skippedDates[0].toISOString()]);
  });
});
