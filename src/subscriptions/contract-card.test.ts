// The card a subscription contract is billed to (cm__subscription_contracts.stripe_payment_method_id, db/0788), as the Admin GraphQL API's
// SubscriptionContract.customerPaymentMethod reads it. Each test has a contract of its own. Ada has two saved cards on Stripe customer IDS.customer:
// pm_a, a Visa ending 4242, and pm_b, ending 0005. Times are Stripe's (seconds), from T, later than anything a test writes to the database.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { STRIPE_CREATED, stripeEvent } from "../checkout/test-support.ts";
import { customerPaymentMethods, customers, sellingPlans, subscriptionContracts } from "../db/schema.ts";
import { runMigrationFile } from "../db/migration-sql.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, IDS, deliver, invoiceObject, planCart, startCheckout, subscriptionSessionEvent, world } from "./test-support.ts";
import type { Json, World } from "./test-support.ts";

const MIGRATION = readFileSync(new URL("../../db/0788_subscription_contract_payment_method.sql", import.meta.url), "utf8");
const T = STRIPE_CREATED + 1000;
const LAST4: Record<string, string> = { pm_a: "4242", pm_b: "0005" };

describe("the card a subscription contract is billed to", () => {
  let w: World;
  let restoreLog: () => void;
  let planGid: string;
  let adaGid: string;
  let cardGid: string;
  let made = 0;

  const gql = async (query: string, variables: Json = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query, variables }),
    });
    const body = (await res.json()) as { data?: any; errors?: unknown[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  const send = async (event: unknown) => (await deliver(w.app, w.shop.orgId, event as never)).status;
  const contractOf = async (subscriptionId: string) => (await w.t.db.select().from(subscriptionContracts)
    .where(and(eq(subscriptionContracts.orgId, w.shop.orgId), eq(subscriptionContracts.stripeSubscriptionId, subscriptionId))))[0];
  /** The last digits of the contract's card as the Admin API names it, or null. */
  const card = async (subscriptionId: string) => {
    const { legacyId } = await contractOf(subscriptionId);
    const data = await gql(`query($id: ID!) { subscriptionContract(id: $id) { customerPaymentMethod { instrument { ... on CustomerCreditCard { lastDigits } } } } }`,
      { id: `gid://shopify/SubscriptionContract/${legacyId}` });
    return (data.subscriptionContract.customerPaymentMethod?.instrument.lastDigits as string | undefined) ?? null;
  };
  /** Stripe's customer.subscription.updated for the subscription, dated `at`, billed to `pm` (null: no default card). */
  const updated = (subscriptionId: string, pm: string | null, at: number, over: Json = {}) => ({
    ...stripeEvent("customer.subscription.updated", {
      id: subscriptionId, object: "subscription", status: "active", customer: IDS.customer, current_period_end: T + 30 * 86_400,
      metadata: { org_id: w.shop.orgId }, default_payment_method: pm, ...over,
    }),
    created: at,
  });
  /** Stripe's subscription as GET answers it now. */
  const holdAtStripe = (subscriptionId: string, over: Json) =>
    w.stripe.subscriptionObjects.set(subscriptionId, { ...(w.stripe.subscriptionObjects.get(subscriptionId) ?? {}), id: subscriptionId, object: "subscription", status: "active",
      customer: IDS.customer, current_period_end: T + 30 * 86_400, metadata: { org_id: w.shop.orgId }, ...over });

  /** A contract made through the Admin API on pm_a: its Stripe subscription's id. */
  const adminContract = async () => {
    const input = {
      customerId: adaGid, nextBillingDate: new Date(Math.ceil(Date.now() / 1000) * 1000 + 10 * 86_400_000).toISOString(), currencyCode: "CAD",
      contract: {
        paymentMethodId: cardGid, billingPolicy: { interval: "WEEK", intervalCount: 1 }, deliveryPolicy: { interval: "WEEK", intervalCount: 1 }, deliveryPrice: "3.00",
        deliveryMethod: { shipping: { address: { firstName: "Ada", lastName: "Lovelace", address1: "12 King St W", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5H 1A1" }, shippingOption: { title: "Standard" } } },
      },
      lines: [{ line: { productVariantId: w.shop.B.gid, quantity: 1, currentPrice: "9.00", sellingPlanId: planGid } }],
    };
    const data = await gql(`mutation($input: SubscriptionContractAtomicCreateInput!) { subscriptionContractAtomicCreate(input: $input) { contract { id } userErrors { message } } }`, { input });
    assert.deepEqual(data.subscriptionContractAtomicCreate.userErrors, []);
    const subscriptionId = w.stripe.createdSubscriptions[made++].id;
    holdAtStripe(subscriptionId, { default_payment_method: "pm_a" });
    return subscriptionId;
  };

  /** A contract made by a checkout, for the Stripe subscription `subscriptionId`, billed to pm_a since T (its customer.subscription.created). */
  const checkoutContract = async (subscriptionId: string) => {
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: planGid }], "ada@example.com"));
    assert.equal(await send(subscriptionSessionEvent(w, started, { email: "ada@example.com", subscription: subscriptionId, invoice: `in_first_${subscriptionId}` })), 200);
    holdAtStripe(subscriptionId, { default_payment_method: "pm_a" });
    assert.equal(await send({ ...updated(subscriptionId, "pm_a", T), type: "customer.subscription.created" }), 200);
    return subscriptionId;
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("contractcard", { flatShippingMinor: 0n });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    planGid = `gid://shopify/SellingPlan/${plan.legacyId}`;
    // Ada's first contract, by a checkout: a card is saved only for a Stripe customer with a contract in the shop.
    const first = await contractOf(await checkoutContract("sub_card_first"));
    const [ada] = await w.t.db.select().from(customers).where(and(eq(customers.orgId, w.shop.orgId), eq(customers.id, first.customerId)));
    adaGid = `gid://shopify/Customer/${ada.legacyId}`;
    for (const [id, last4] of Object.entries(LAST4)) {
      const attached = stripeEvent("payment_method.attached", { id, object: "payment_method", type: "card", created: T - 100, customer: IDS.customer, card: { brand: "visa", last4, exp_month: 8, exp_year: 2031 } });
      assert.equal(await send({ ...attached, created: T - 100 }), 200);
    }
    const [saved] = await w.t.db.select().from(customerPaymentMethods).where(and(eq(customerPaymentMethods.orgId, w.shop.orgId), eq(customerPaymentMethods.stripePaymentMethodId, "pm_a")));
    assert.ok(saved, "Ada's 4242 is saved");
    cardGid = `gid://shopify/CustomerPaymentMethod/${saved.id}`;
    assert.equal(await card("sub_card_first"), "4242");
  });
  after(async () => { restoreLog(); await w.t.drop(); });

  /** Runs db/0788 again: how many contracts its backfill filled. */
  const backfill = async () => {
    const results = (await w.t.pool.query(MIGRATION)) as unknown as { command: string; rowCount: number | null }[];
    return results.find((r) => r.command === "UPDATE")!.rowCount;
  };

  test("db/0788 fills a contract made through the Admin API before it, once, as of the contract's creation", async () => {
    const sub = await adminContract();
    const { id, createdAt } = await contractOf(sub);
    // As the file finds such a contract: no card and no card time.
    await w.t.db.update(subscriptionContracts).set({ stripePaymentMethodId: null, stripePaymentMethodSyncedAt: null })
      .where(and(eq(subscriptionContracts.orgId, w.shop.orgId), eq(subscriptionContracts.id, id)));
    assert.equal(await card(sub), null);
    assert.equal(await backfill(), 1);
    assert.equal(await card(sub), "4242", "the card its committed draft named");
    assert.equal((await contractOf(sub)).stripePaymentMethodSyncedAt?.getTime(), createdAt.getTime());
    assert.equal(await backfill(), 0, "a replay fills nothing");
  });

  test("a replay of db/0788 leaves a card Stripe has since cleared", async () => {
    const sub = await adminContract();
    assert.equal(await card(sub), "4242", "made on the 4242");
    const client = await w.t.pool.connect();
    try {
      await runMigrationFile(client, MIGRATION);
      assert.equal(await card(sub), "4242", "a replay changes nothing");
      assert.equal(await send(updated(sub, null, T)), 200);
      assert.equal(await card(sub), null, "Stripe cleared the default card");
      await runMigrationFile(client, MIGRATION);
      assert.equal(await card(sub), null, "a replay does not put the 4242 back");
      assert.equal(await backfill(), 0);
    } finally {
      client.release();
    }
  });

  /** Stripe's invoice.payment_failed for a renewal of the subscription, dated `at`. */
  const failed = (subscriptionId: string, invoiceId: string, at: number) =>
    ({ ...stripeEvent("invoice.payment_failed", invoiceObject(w, null, { id: invoiceId, total: 900, paid: 0, intent: null, subscription: subscriptionId })), created: at });
  const paymentState = async (subscriptionId: string) => {
    const c = await contractOf(subscriptionId);
    return { lastPaymentStatus: c.lastPaymentStatus, lastBillingError: c.lastBillingError, version: c.version };
  };

  test("a card change does not make an earlier failed renewal that arrives after it stale", async () => {
    const sub = await checkoutContract("sub_card_failed_late");
    const before = await paymentState(sub);
    assert.equal(before.lastPaymentStatus, "succeeded", "the checkout's payment");
    assert.equal(await send(updated(sub, "pm_b", T + 20)), 200);
    assert.equal(await card(sub), "0005");
    assert.equal(await send(failed(sub, "in_card_failed_late", T + 10)), 200);
    assert.deepEqual(await paymentState(sub), { lastPaymentStatus: "failed", lastBillingError: "payment_failed", version: before.version + 1 });
    assert.equal(await card(sub), "0005", "the card stays the newer one");
  });

  test("a failed renewal does not make an earlier card change that arrives after it stale", async () => {
    const sub = await checkoutContract("sub_card_change_late");
    assert.equal(await send(failed(sub, "in_card_change_late", T + 30)), 200);
    const before = await paymentState(sub);
    assert.equal(before.lastPaymentStatus, "failed");
    assert.equal(await send(updated(sub, "pm_b", T + 20)), 200);
    assert.equal(await card(sub), "0005", "Stripe moved the subscription to the 0005 at T + 20");
    assert.deepEqual(await paymentState(sub), before, "the payment state is the failure's");
  });

  // Stripe dates events to the second, so the
  // second delivery cannot be ordered by its date: Stripe's subscription as it is now decides, as it does a status change of that second.
  test("two card changes of one second, delivered newest first, end at Stripe's current card", async () => {
    const sub = await checkoutContract("sub_card_same_second");
    holdAtStripe(sub, { default_payment_method: "pm_b" });
    assert.equal(await send(updated(sub, "pm_b", T + 40)), 200);
    assert.equal(await card(sub), "0005");
    assert.equal(await send(updated(sub, "pm_a", T + 40)), 200);
    assert.equal(await card(sub), "0005", "Stripe bills the 0005");
  });

  test("a card change after a completed skip is the contract's card; the skip's dates stay", async () => {
    const sub = await checkoutContract("sub_card_after_skip");
    const { id } = await contractOf(sub);
    const res = await w.admin(`/subscription-contracts/${id}/skip`);
    assert.equal(res.status, 200, await res.clone().text());
    const before = await contractOf(sub);
    const held = w.stripe.subscriptionObjects.get(sub) as Json;
    assert.ok(held.pause_collection, "Stripe holds the skip's pause");
    held.default_payment_method = "pm_b";
    assert.equal(await send(updated(sub, "pm_b", T + 120, { pause_collection: held.pause_collection })), 200);
    assert.equal(await card(sub), "0005");
    const after = await contractOf(sub);
    assert.deepEqual([after.nextBillingAt, after.skippedDates, after.version], [before.nextBillingAt, before.skippedDates, before.version]);
  });

  /** Runs `steps` while Stripe answers a subscription read at `at` (the Date header of its answer). */
  const readAt = async (at: number, steps: () => Promise<void>) => {
    w.stripe.clock = at;
    try { await steps(); } finally { w.stripe.clock = null; }
  };
  /** Two changes of the subscription in one second, T + 10, newest (`newest`) first: the second delivery reads Stripe's card at T + 120. */
  const sameSecondPair = async (sub: string, newest: string) => {
    assert.equal(await send(updated(sub, newest, T + 10)), 200);
    assert.equal(await send(updated(sub, newest === "pm_a" ? "pm_b" : "pm_a", T + 10)), 200);
  };

  test("a card read from Stripe has the read's time: an older event delivered after it does not put back a card Stripe cleared", async () => {
    const sub = await checkoutContract("sub_card_read_cleared");
    holdAtStripe(sub, { default_payment_method: null });
    await readAt(T + 120, async () => {
      await sameSecondPair(sub, "pm_b");
      assert.equal(await card(sub), null, "Stripe bills no card");
      assert.equal(await send(updated(sub, "pm_b", T + 20)), 200);
      assert.equal(await card(sub), null, "the change of T + 20 is older than the read");
    });
  });

  test("a change newer than Stripe's read still sets the card", async () => {
    const sub = await checkoutContract("sub_card_after_read");
    holdAtStripe(sub, { default_payment_method: null });
    await readAt(T + 120, async () => {
      await sameSecondPair(sub, "pm_b");
      assert.equal(await card(sub), null);
      assert.equal(await send(updated(sub, "pm_b", T + 130)), 200);
      assert.equal(await card(sub), "0005");
    });
  });

  test("a read that finds the card the contract already has dates it by the read: an older event delivered after it does not replace it", async () => {
    const sub = await checkoutContract("sub_card_read_same");
    holdAtStripe(sub, { default_payment_method: "pm_b" });
    await readAt(T + 120, async () => {
      await sameSecondPair(sub, "pm_b");
      assert.equal(await card(sub), "0005", "Stripe bills the 0005, which the contract has");
      assert.equal(await send(updated(sub, "pm_a", T + 20)), 200);
      assert.equal(await card(sub), "0005", "the change of T + 20 is older than the read");
    });
  });

  test("two card changes of different seconds, delivered newest first, end at the newer card", async () => {
    const sub = await checkoutContract("sub_card_two_seconds");
    holdAtStripe(sub, { default_payment_method: "pm_b" });
    assert.equal(await send(updated(sub, "pm_b", T + 50)), 200);
    assert.equal(await send(updated(sub, "pm_a", T + 45)), 200);
    assert.equal(await card(sub), "0005");
  });
});
