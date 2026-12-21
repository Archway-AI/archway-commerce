// P2-9: a subscription draft commit and a checkout's order that take the same once-per-customer code for the same customer at the same moment.
// The commit judges the code under the code's row lock; the order must take the same lock before it counts the customer's uses, so whichever comes
// second sees the first. Here the commit is paused inside its Stripe call (after its check, holding the lock) while the order is paid; the order
// must then wait for the commit and be held, not slip through. Real cart, checkout, Admin GraphQL and signed Stripe events; Postgres; FakeStripe.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { discountCodes, inventoryLevels, orders, sellingPlans, subscriptionContracts } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, deliver, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "./test-support.ts";
import type { Json, World } from "./test-support.ts";

const HELD = (code: string) => `Discount ${code} is once per customer and dee@example.com has used it before`;

describe("once per customer: a contract commit and an order racing for the same code", () => {
  let w: World;
  let restoreLog: () => void;
  let contractGid: string;
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("oncerace", { flatShippingMinor: 0n });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], "dee@example.com"));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "dee@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id))).status, 200);
    const [contract] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId));
    contractGid = `gid://shopify/SubscriptionContract/${contract.legacyId}`;
  });
  after(async () => { restoreLog(); await settleBackgroundEmails(); await w.t.drop(); });

  const gql = async (document: string, variables: Json = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query: document, variables }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data?: any; errors?: any[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  const ERRORS = "userErrors { field message code }";
  const createOnce = async (code: string) => {
    const input = { code, appliesOncePerCustomer: true, customerGets: { value: { percentage: 0.1 }, items: { all: true } }, recurringCycleLimit: 2 };
    assert.deepEqual((await gql(`mutation($input: DiscountCodeBasicInput!) { discountCodeBasicCreate(basicCodeDiscount: $input) { ${ERRORS} } }`, { input })).discountCodeBasicCreate.userErrors, []);
  };
  /** Commits `code` on Dee's contract, in place of the discount it had (a contract takes one; the one removed stays a use). */
  const onContract = async (code: string) => {
    const draft = (await gql(`mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } ${ERRORS} } }`, { id: contractGid })).subscriptionContractUpdate.draft.id;
    for (const { id } of (await gql(`query($id: ID!) { subscriptionDraft(id: $id) { discounts(first: 5) { nodes { ... on SubscriptionManualDiscount { id } } } } }`, { id: draft })).subscriptionDraft.discounts.nodes) {
      assert.deepEqual((await gql(`mutation($d: ID!, $id: ID!) { subscriptionDraftDiscountRemove(draftId: $d, discountId: $id) { ${ERRORS} } }`, { d: draft, id })).subscriptionDraftDiscountRemove.userErrors, []);
    }
    assert.deepEqual((await gql(`mutation($d: ID!, $c: String!) { subscriptionDraftDiscountCodeApply(draftId: $d, redeemCode: $c) { ${ERRORS} } }`, { d: draft, c: code })).subscriptionDraftDiscountCodeApply.userErrors, []);
    assert.deepEqual((await gql(`mutation($d: ID!) { subscriptionDraftCommit(draftId: $d) { ${ERRORS} } }`, { d: draft })).subscriptionDraftCommit.userErrors, []);
  };
  /** A one-time checkout of Small x1 with `code`; the cart knows `cartEmail` (null: a guest). */
  const checkout = async (code: string, cartEmail: string | null) => {
    const input = { lines: [{ merchandiseId: w.shop.A.gid, quantity: 1 }], discountCodes: [code], ...(cartEmail ? { buyerIdentity: { email: cartEmail } } : {}) };
    const { cart, userErrors } = await writeCart(w.shop.ctx, { kind: "create", input });
    assert.ok(cart, JSON.stringify(userErrors));
    const started = await startCheckout(w, { token: cart.credentials.token, key: cart.credentials.key, id: cart.cart.id });
    assert.equal(started.checkout.discountMinor, 200n, "the checkout takes the code: 10 percent of 20.00");
    return started;
  };
  /** Stripe's page is paid with `email`: the order the checkout makes, its discount and why it waits for a person. */
  let n = 0;
  const pay = async (started: Awaited<ReturnType<typeof checkout>>, email: string) => {
    const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId,
      amountTotal: Number(started.checkout.totalMinor), email, paymentIntent: `pi_once_${++n}` }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, started.checkout.id)));
    return { discount: order.discountMinor, hold: order.holdReason };
  };

  test("the order paid while the commit holds the code waits for it and is held", async () => {
    await createOnce("RACE1");
    const started = await checkout("RACE1", null);
    let reached!: () => void;
    const atStripe = new Promise<void>((resolve) => { reached = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const original = w.stripe.createCoupon.bind(w.stripe);
    w.stripe.createCoupon = async (params, key, ...rest) => {
      if (key?.startsWith("sub-draft-")) { reached(); await gate; }
      return original(params, key, ...rest);
    };
    try {
      const committing = onContract("RACE1");
      await atStripe;
      const paying = pay(started, "dee@example.com");
      // The order gets every chance to finish while the commit waits at Stripe; one that is correct waits for the commit's lock instead. The wait
      // stays under the 5 s lock timeout (db/client.ts), past which the webhook answers 409 and Stripe sends the event again.
      await Promise.race([paying, new Promise((resolve) => setTimeout(resolve, 2000))]);
      release();
      await committing;
      assert.deepEqual(await paying, { discount: 200n, hold: HELD("RACE1") });
    } finally {
      release();
      w.stripe.createCoupon = original;
    }
  });

  test("the order takes the code before stock, like checkout start, expiry and cancellation", async () => {
    // Block the code and probe stock from the blocker. A reversed lock order would fail NOWAIT.
    await createOnce("LOCK1");
    const started = await checkout("LOCK1", "dee@example.com");
    const [code] = await w.t.db.select({ id: discountCodes.id }).from(discountCodes).where(and(eq(discountCodes.orgId, w.shop.orgId), eq(discountCodes.code, "LOCK1")));
    const holder = await w.t.pool.connect();
    let paying: ReturnType<typeof pay> | undefined;
    try {
      const holderPid = (await holder.query("select pg_backend_pid() as pid")).rows[0].pid as number;
      await holder.query("begin");
      await holder.query("select 1 from base.cm__discount_codes where org_id = $1 and id = $2 for no key update", [w.shop.orgId, code.id]);
      paying = pay(started, "dee@example.com");
      paying.catch(() => {});
      // Until the order's transaction waits for the code this one holds.
      for (let i = 0; ; i++) {
        const { rows } = await w.t.pool.query("select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))", [holderPid]);
        if (rows.length) break;
        assert.ok(i < 100, "the order never waited for the code");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await holder.query("savepoint probe");
      const taken = await holder.query("select 1 from base.cm__inventory_levels where org_id = $1 and variant_id = $2 for no key update nowait", [w.shop.orgId, w.shop.A.id]).then(() => true, () => false);
      assert.ok(taken, "the order held stock while it waited for the code");
      await holder.query("rollback to savepoint probe");
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    assert.equal((await paying!).discount, 200n);
  });
});
