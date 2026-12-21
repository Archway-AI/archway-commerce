// CORE-SUB-4: the subscription_billing_attempts/success, /failure and /challenged webhooks, and subscription_contracts/pause, /activate and /fail,
// in Shopify's REST shape. A contract is made by the real checkout (FakeStripe); Stripe's events go through the real webhook route; the bodies are
// rendered and signed by the real outbox delivery run. Expected bodies are written out by hand. Shopify's docs publish no sample for the three attempt
// topics, so their shape is the one stated here: Shopify's REST SubscriptionBillingAttempt (id, admin_graphql_api_id, idempotency_key, order_id,
// admin_graphql_api_order_id, subscription_contract_id, admin_graphql_api_subscription_contract_id, ready, error_message, error_code).
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { stripeEvent } from "../checkout/test-support.ts";
import { customers, orders, outbox, sellingPlans, subscriptionBillingAttempts, subscriptionContracts } from "../db/schema.ts";
import { assertMatchesSample, webhookProbe } from "../events/shopify/contract-support.ts";
import type { Delivered } from "../events/shopify/contract-support.ts";
import { hasRenderer } from "../events/shopify/render.ts";
import { parityTable } from "../events/shopify/topics.ts";
import "../events/shopify/register.ts";
import { signingSecret } from "../events/webhooks.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "./test-support.ts";
import type { Json, World } from "./test-support.ts";

const KEY = "test-webhook-key-not-a-secret";
const config: EventsConfig = { key: KEY, allowInsecure: false, shopDomain: "mock.example", inline: false };
const ATTEMPT_TOPICS = ["subscription_billing_attempts/success", "subscription_billing_attempts/failure", "subscription_billing_attempts/challenged"];
const CONTRACT_TOPICS = ["subscription_contracts/pause", "subscription_contracts/activate", "subscription_contracts/fail"];
const HOSTED = "https://invoice.stripe.com/i/acct_test/secret_link_do_not_send";
/** What no body may carry: a Stripe key or signing secret, a Stripe object or its ids other than the invoice (the attempt's idempotency key), a signed link. */
const FORBIDDEN = ["\"sk_", "\"rk_", "whsec_", "\"pi_", "\"pm_", "\"cus_", "\"sub_", "client_secret", "\"object\"", "hosted_invoice_url", "invoice.stripe.com", "next_action", "secret_link", "4242424242424242"];

describe("subscription billing attempt and contract lifecycle webhooks in Shopify's shape", () => {
  let w: World;
  let restoreLog: () => void;
  let probe: ReturnType<typeof webhookProbe>;
  let checkoutId: string;
  let contractLegacy: number;
  let customerLegacy: number;
  let originLegacy: number;
  const contractGid = () => `gid://shopify/SubscriptionContract/${contractLegacy}`;
  const admin = async (document: string, variables: Json = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query: document, variables }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data?: any; errors?: any[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  const attemptOf = async (invoice: string) => {
    const rows = await w.t.db.select().from(subscriptionBillingAttempts)
      .where(and(eq(subscriptionBillingAttempts.orgId, w.shop.orgId), eq(subscriptionBillingAttempts.stripeInvoiceId, invoice)));
    assert.equal(rows.length, 1, `one attempt for ${invoice}`);
    return rows[0];
  };
  const contract = async () => (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)))[0];
  const queued = async () => (await w.t.db.select().from(outbox).where(eq(outbox.orgId, w.shop.orgId)).orderBy(asc(outbox.createdAt), asc(outbox.id))).map((r) => r.topic);
  /** Every delivery since the last call: each is signed with the shop's secret over its exact bytes, and none carries anything on the forbidden list. */
  const deliveries = async (): Promise<Delivered[]> => {
    const got = await probe.collect();
    for (const d of got) {
      const expected = createHmac("sha256", signingSecret(KEY, w.shop.orgId)).update(d.raw, "utf8").digest("base64");
      assert.equal(d.headers["x-shopify-hmac-sha256"], expected, `${d.topic} is signed with the shop's secret`);
      for (const needle of FORBIDDEN) assert.ok(!d.raw.includes(needle), `${d.topic} carries ${needle}: ${d.raw}`);
    }
    return got;
  };
  const one = async (topic: string) => {
    const got = await deliveries();
    assert.deepEqual(got.map((d) => d.topic), [topic]);
    return got[0].body;
  };
  const invoice = (id: string, over: Json = {}) => ({ ...invoiceObject(w, checkoutId, { id, total: 1800 }), hosted_invoice_url: HOSTED, ...over });

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subattwh", { flatShippingMinor: 0n });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], "mia@example.com"));
    checkoutId = started.checkout.id;
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "mia@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", checkoutId))).status, 200);
    const c = await contract();
    contractLegacy = Number(c.legacyId);
    const [customer] = await w.t.db.select().from(customers).where(and(eq(customers.orgId, w.shop.orgId), eq(customers.id, c.customerId)));
    customerLegacy = Number(customer.legacyId);
    const [origin] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, c.originOrderId!)));
    originLegacy = Number(origin.legacyId);
    // The shop-wide subscriptions an operator would make; written as rows because this app is made without the events route's key.
    for (const topic of [...ATTEMPT_TOPICS, ...CONTRACT_TOPICS]) {
      await w.t.pool.query(
        "insert into base.cm__webhook_subscriptions (org_id, id, legacy_id, topic, callback_url, personal_data) values ($1, gen_random_uuid(), (select coalesce(max(legacy_id), 0) + 1 from base.cm__webhook_subscriptions where org_id = $1), $2, $3, true)",
        [w.shop.orgId, topic, `https://probe.example.com/${topic.replace("/", "-")}`]);
    }
    probe = webhookProbe({ db: w.t.db } as never, config);
    await probe.collect(); // the checkout's own success attempt (the first invoice is the checkout's), sent before this test's renewals
  });
  after(async () => {
    restoreLog();
    await w.t.drop();
  });

  test("each topic is registered, emitted with Shopify's body, and listed as such in docs/webhooks.md", () => {
    const doc = readFileSync(new URL("../../docs/webhooks.md", import.meta.url), "utf8");
    for (const topic of [...ATTEMPT_TOPICS, ...CONTRACT_TOPICS]) {
      const row = parityTable().find((r) => r.topic === topic)!;
      assert.equal(row.support, "emitted", topic);
      assert.equal(row.via, topic);
      assert.ok(hasRenderer(topic), `${topic} has a renderer`);
      assert.ok(doc.includes(`| \`${row.enum}\` | \`${topic}\` | yes | Shopify | same name |`), `docs/webhooks.md lists ${topic} as sent with Shopify's body`);
    }
  });

  test("a paid renewal: subscription_billing_attempts/success with the order and no error", async () => {
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", invoice("in_renew_2"), "evt_renew_2"))).status, 200);
    const a = await attemptOf("in_renew_2");
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, a.orderId!)));
    assert.deepEqual(await one("subscription_billing_attempts/success"), {
      id: null, admin_graphql_api_id: `gid://shopify/SubscriptionBillingAttempt/${a.id}`, idempotency_key: "in_renew_2",
      order_id: Number(order.legacyId), admin_graphql_api_order_id: `gid://shopify/Order/${order.legacyId}`,
      subscription_contract_id: contractLegacy, admin_graphql_api_subscription_contract_id: contractGid(), ready: true, error_message: null, error_code: null,
    });
  });

  test("a declined renewal: subscription_billing_attempts/failure with the payment intent's code and decline code, and the Admin API agrees", async () => {
    // Stripe keeps the card's error on the invoice's payment intent, not on the invoice.
    w.stripe.paymentErrors.set("pi_in_declined_3", { code: "card_declined", decline_code: "insufficient_funds", message: "Your card has insufficient funds." });
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.payment_failed", invoice("in_declined_3"), "evt_declined_3"))).status, 200);
    const a = await attemptOf("in_declined_3");
    const gid = `gid://shopify/SubscriptionBillingAttempt/${a.id}`;
    assert.deepEqual(await one("subscription_billing_attempts/failure"), {
      id: null, admin_graphql_api_id: gid, idempotency_key: "in_declined_3", order_id: null, admin_graphql_api_order_id: null,
      subscription_contract_id: contractLegacy, admin_graphql_api_subscription_contract_id: contractGid(), ready: true,
      error_message: "Your card has insufficient funds. (code: card_declined, decline_code: insufficient_funds)", error_code: "insufficient_funds",
    });
    const data = await admin(`query($id: ID!) { subscriptionBillingAttempt(id: $id) { id errorCode errorMessage } }`, { id: gid });
    assert.deepEqual(data.subscriptionBillingAttempt, { id: gid, errorCode: "INSUFFICIENT_FUNDS", errorMessage: "Your card has insufficient funds." });
  });

  test("a declined renewal on an API version whose invoice names no payment intent: the intent comes from the invoice's payments", async () => {
    w.stripe.invoicePayment("in_declined_4", { payment: { type: "payment_intent", payment_intent: "pi_open_4" }, amount: 1800, status: "open" });
    w.stripe.paymentErrors.set("pi_open_4", { code: "expired_card", decline_code: null, message: "Your card has expired." });
    const event = stripeEvent("invoice.payment_failed", { ...invoiceObject(w, checkoutId, { id: "in_declined_4", total: 1800, intent: null }), hosted_invoice_url: HOSTED }, "evt_declined_4");
    // While Stripe cannot be read, the event is not processed: nothing is recorded and Stripe sends it again.
    w.stripe.failRetrievePaymentIntent = true;
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 500);
    assert.equal((await w.t.db.select().from(subscriptionBillingAttempts).where(eq(subscriptionBillingAttempts.stripeInvoiceId, "in_declined_4"))).length, 0);
    w.stripe.failRetrievePaymentIntent = false;
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const body = await one("subscription_billing_attempts/failure");
    assert.deepEqual([body.error_code, body.error_message], ["expired_card", "Your card has expired. (code: expired_card)"]);
  });

  test("an invoice that needs 3-D Secure: subscription_billing_attempts/challenged, the contract's payment status unchanged", async () => {
    const before = await contract();
    const topicsBefore = (await queued()).length;
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.payment_action_required", invoice("in_3ds_5"), "evt_3ds_5"))).status, 200);
    const a = await attemptOf("in_3ds_5");
    const gid = `gid://shopify/SubscriptionBillingAttempt/${a.id}`;
    assert.deepEqual(await one("subscription_billing_attempts/challenged"), {
      id: null, admin_graphql_api_id: gid, idempotency_key: "in_3ds_5", order_id: null, admin_graphql_api_order_id: null,
      subscription_contract_id: contractLegacy, admin_graphql_api_subscription_contract_id: contractGid(), ready: true,
      error_message: "The customer must authenticate this payment (3-D Secure). (code: authentication_required)", error_code: "authentication_required",
    });
    const after = await contract();
    assert.deepEqual([after.lastPaymentStatus, after.lastBillingError, after.version, after.status], [before.lastPaymentStatus, before.lastBillingError, before.version, before.status]);
    assert.deepEqual((await queued()).slice(topicsBefore), ["subscription_billing_attempts/challenged"], "only the attempt is queued: the contract did not change");
    const data = await admin(`query($id: ID!) { subscriptionBillingAttempt(id: $id) { errorCode errorMessage } }`, { id: gid });
    assert.deepEqual(data.subscriptionBillingAttempt, { errorCode: "AUTHENTICATION_REQUIRED", errorMessage: "The customer must authenticate this payment (3-D Secure)." });
  });

  test("a redelivered event records nothing and queues nothing", async () => {
    const count = (await queued()).length;
    w.stripe.paymentErrors.set("pi_in_declined_3", { code: "card_declined", decline_code: "insufficient_funds", message: "Your card has insufficient funds." });
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", invoice("in_renew_2"), "evt_renew_2"))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.payment_failed", invoice("in_declined_3"), "evt_declined_3"))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.payment_action_required", invoice("in_3ds_5"), "evt_3ds_5"))).status, 200);
    assert.equal((await queued()).length, count);
    assert.deepEqual(await deliveries(), []);
    for (const id of ["in_renew_2", "in_declined_3", "in_3ds_5"]) await attemptOf(id);
  });

  test("pause, activate and fail: Shopify's contract body for each", async () => {
    const body = (status: string, version: number) => ({
      admin_graphql_api_id: contractGid(), id: contractLegacy,
      billing_policy: { interval: "week", interval_count: 1, min_cycles: null, max_cycles: null }, currency_code: "CAD",
      customer_id: customerLegacy, admin_graphql_api_customer_id: `gid://shopify/Customer/${customerLegacy}`,
      delivery_policy: { interval: "week", interval_count: 1 }, status,
      admin_graphql_api_origin_order_id: `gid://shopify/Order/${originLegacy}`, origin_order_id: originLegacy, revision_id: String(version),
    });
    const steps: [Json, string, string][] = [
      [{ pause_collection: { behavior: "void", resumes_at: null } }, "subscription_contracts/pause", "paused"],
      [{ pause_collection: null }, "subscription_contracts/activate", "active"],
      [{ status: "unpaid" }, "subscription_contracts/fail", "failed"],
    ];
    for (const [over, topic, status] of steps) {
      assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "updated", checkoutId, over))).status, 200);
      const sent = await one(topic);
      assertMatchesSample(topic, sent);
      assert.deepEqual(sent, body(status, (await contract()).version));
    }
  });
});
