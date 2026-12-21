// A billing attempt can be retried after it failed, and never charges a paid cycle (gate finding B-P2-1 on PR #139; the design is in the lane's
// DESIGN-retry.md). Through the real Admin GraphQL route, against a contract made by the real checkout and Stripe events (FakeStripe): two Tees at
// 9.00 CAD weekly = 18.00 a cycle, free shipping. Each test starts from a renewal Stripe could not charge (an open invoice of the next cycle).
// After a failed billing attempt, a new attempt with a new idempotency key retries.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { orders, sellingPlans, subscriptionContracts } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { stripeEvent } from "../checkout/test-support.ts";
import { ADMIN_TOKEN, GROUP_BODY, IDS, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

const WEEK = 7 * 86400;
const JAN_6 = Math.floor(Date.UTC(2027, 0, 6) / 1000);

describe("Admin GraphQL: a billing attempt after a failed one retries the cycle's invoice, never a paid one", () => {
  let w: World;
  let restoreLog: () => void;
  let checkoutId: string;
  let contractGid: string;
  let contractId: string;
  let renewals = 0;
  /** What the next payInvoice does before it reaches FakeStripe, once: the call never lands (no answer). */
  let payFault: "unanswered" | null = null;

  const gql = async (document: string, variables: Json = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query: document, variables }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data?: any; errors?: any[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  const ATTEMPT = "id idempotencyKey ready errorCode order { id }";
  const bill = async (key: string, index?: number) => (await gql(`mutation($id: ID!, $input: SubscriptionBillingAttemptInput!) { subscriptionBillingAttemptCreate(subscriptionContractId: $id, subscriptionBillingAttemptInput: $input) {
    subscriptionBillingAttempt { ${ATTEMPT} } userErrors { field message code } } }`, { id: contractGid, input: { idempotencyKey: key, ...(index === undefined ? {} : { billingCycleSelector: { index } }) } })).subscriptionBillingAttemptCreate;
  const shown = async (id: string) => (await gql(`query($id: ID!) { subscriptionBillingAttempt(id: $id) { ${ATTEMPT} } }`, { id })).subscriptionBillingAttempt;
  const contractRow = async () => (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)))[0];
  const ordersOf = () => w.t.db.select().from(orders).where(eq(orders.orgId, w.shop.orgId)).orderBy(asc(orders.number));
  const ordersFor = async (invoice: string) => (await ordersOf()).filter((o) => o.stripeInvoiceId === invoice);
  const pays = () => w.stripe.payCalls.map((p) => p.key);
  const cycleKey = (index: number) => `bill-cycle-${contractId}-${index}`;

  /** Stripe could not charge the next renewal: the invoice stays open. Returns its id and the cycle it bills. */
  const failedRenewal = async () => {
    renewals++;
    const id = `in_retry_${renewals}`;
    const cycle = (await contractRow()).cyclesBilled;
    w.stripe.paymentErrors.set(`pi_${id}`, { code: "card_declined", decline_code: "insufficient_funds", message: "Your card has insufficient funds." });
    w.stripe.invoiceObjects.set(id, { id, object: "invoice", status: "open", billing_reason: "subscription_cycle", currency: "cad", parent: { subscription_details: { subscription: IDS.subscription } } });
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.payment_failed", invoice(id)))).status, 200);
    return { id, cycle };
  };
  const invoice = (id: string) => invoiceObject(w, checkoutId, { id, reason: "subscription_cycle", total: 1800, periodEnd: JAN_6 + renewals * WEEK });
  /** Stripe's invoice.paid for an invoice a pay call charged. */
  const paidEvent = async (id: string) => {
    (w.stripe.invoiceObjects.get(id) as Json).status = "paid";
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", invoice(id)))).status, 200);
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subbillretry", { flatShippingMinor: 0n });
    const pay = w.stripe.payInvoice.bind(w.stripe);
    w.stripe.payInvoice = async (id, key) => {
      const fault = payFault;
      payFault = null;
      if (fault === "unanswered") {
        w.stripe.payCalls.push({ id, key });
        throw Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });
      }
      return pay(id, key);
    };
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], "rae@example.com"));
    checkoutId = started.checkout.id;
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "rae@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", checkoutId))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", invoiceObject(w, checkoutId, { id: IDS.firstInvoice, reason: "subscription_create", total: 1800 })))).status, 200);
    const c = await contractRow();
    contractId = c.id;
    contractGid = `gid://shopify/SubscriptionContract/${c.legacyId}`;
  });
  after(async () => {
    restoreLog();
    await w.t.drop();
  });

  test("S1: the pay call gets no answer; a retry with any key sends the same pay again with the same Stripe key; the paid cycle is then never paid again", async () => {
    const { id, cycle } = await failedRenewal();
    const before = pays().length;
    payFault = "unanswered";
    const first = await bill("s1-a");
    assert.deepEqual(first.userErrors, []);
    assert.equal(first.subscriptionBillingAttempt.ready, false);
    const retried = await bill("s1-b");
    assert.deepEqual(retried.userErrors, []);
    assert.equal(retried.subscriptionBillingAttempt.id, first.subscriptionBillingAttempt.id, "the same attempt: its pay had no answer, so it is sent again");
    assert.deepEqual(pays().slice(before), [cycleKey(cycle), cycleKey(cycle)], "one key: Stripe charges it at most once");
    await paidEvent(id);
    assert.equal((await ordersFor(id)).length, 1);
    // Paid: the next call names the cycle by its index (with no selector it would be the next cycle, weeks ahead).
    const after = await bill("s1-c", cycle);
    assert.equal(after.subscriptionBillingAttempt.id, first.subscriptionBillingAttempt.id);
    assert.equal(after.subscriptionBillingAttempt.ready, true);
    assert.equal(pays().length, before + 2, "a paid cycle is never paid again");
  });

  test("S2: the pay call is declined; a retry with a new key is a new attempt that pays the open invoice with a new Stripe key; the same key again returns it", async () => {
    const { id, cycle } = await failedRenewal();
    const before = pays().length;
    w.stripe.payDecline = { code: "card_declined", decline_code: "insufficient_funds", message: "Your card has insufficient funds." };
    const first = await bill("s2-a");
    assert.deepEqual([first.subscriptionBillingAttempt.ready, first.subscriptionBillingAttempt.errorCode], [true, "INSUFFICIENT_FUNDS"]);
    const second = await bill("s2-b");
    assert.deepEqual(second.userErrors, []);
    const attempt = second.subscriptionBillingAttempt;
    assert.notEqual(attempt.id, first.subscriptionBillingAttempt.id, "a new attempt");
    assert.deepEqual([attempt.idempotencyKey, attempt.ready, attempt.errorCode], ["s2-b", false, null]);
    const claimId = first.subscriptionBillingAttempt.id.split("/").at(-1);
    assert.deepEqual(pays().slice(before), [cycleKey(cycle), `bill-cycle-${claimId}-1`]);
    await paidEvent(id);
    assert.equal((await ordersFor(id)).length, 1);
    const done = await shown(attempt.id);
    assert.deepEqual([done.ready, done.errorCode, done.order?.id !== undefined], [true, null, true]);
    const declined = await shown(first.subscriptionBillingAttempt.id);
    assert.deepEqual([declined.ready, declined.errorCode, declined.order], [true, "INSUFFICIENT_FUNDS", null], "the first attempt keeps its decline");
    // The same key again returns its attempt; a new key on a paid cycle returns the paid attempt. No pay call either way.
    assert.equal((await bill("s2-b", cycle)).subscriptionBillingAttempt.id, attempt.id);
    assert.equal((await bill("s2-a", cycle)).subscriptionBillingAttempt.id, first.subscriptionBillingAttempt.id);
    assert.equal((await bill("s2-c", cycle)).subscriptionBillingAttempt.id, attempt.id);
    assert.equal(pays().length, before + 2);
  });

  test("S3: a failure Stripe reports after the attempt (its charge failed later); a retry with a new key pays the invoice again", async () => {
    const { id, cycle } = await failedRenewal();
    const before = pays().length;
    const first = await bill("s3-a");
    assert.deepEqual(pays().slice(before), [cycleKey(cycle)]);
    // The pay was answered, then Stripe reports the charge failed: the invoice stays open.
    (w.stripe.invoiceObjects.get(id) as Json).status = "open";
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.payment_failed", invoice(id), `evt_s3_failed`))).status, 200);
    assert.equal((await shown(first.subscriptionBillingAttempt.id)).errorCode, "INSUFFICIENT_FUNDS");
    const second = await bill("s3-b");
    assert.notEqual(second.subscriptionBillingAttempt.id, first.subscriptionBillingAttempt.id);
    assert.equal(pays().length, before + 2);
    await paidEvent(id);
    assert.equal((await ordersFor(id)).length, 1);
  });

  test("ten calls at once for a declined cycle, five keys and five of one key: one new attempt and one pay call", async () => {
    const { id } = await failedRenewal();
    w.stripe.payDecline = { code: "card_declined", decline_code: "generic_decline", message: "Your card was declined." };
    const first = await bill("ten-0");
    const before = pays().length;
    const keys = ["ten-1", "ten-2", "ten-3", "ten-4", "ten-5", "ten-x", "ten-x", "ten-x", "ten-x", "ten-x"];
    const outs = await Promise.all(keys.map((k) => bill(k)));
    assert.deepEqual(outs.map((o) => o.userErrors), keys.map(() => []));
    const ids = new Set(outs.map((o) => o.subscriptionBillingAttempt.id));
    assert.equal(ids.size, 1, "one new attempt");
    assert.ok(!ids.has(first.subscriptionBillingAttempt.id));
    assert.equal(pays().length, before + 1, "one pay call");
    await paidEvent(id);
    assert.equal((await ordersFor(id)).length, 1);
  });
  test("S4: Stripe voided the invoice after a decline: a retry is refused and says so, and nothing is paid", async () => {
    const { id } = await failedRenewal();
    w.stripe.payDecline = { code: "card_declined", decline_code: "generic_decline", message: "Your card was declined." };
    await bill("s4-a");
    const before = pays().length;
    (w.stripe.invoiceObjects.get(id) as Json).status = "void";
    const out = await bill("s4-b");
    assert.deepEqual(out, { subscriptionBillingAttempt: null, userErrors: [{ field: ["subscriptionContractId"], message: "Stripe voided this billing cycle's invoice: it is not paid from here", code: "INVALID" }] });
    assert.equal(pays().length, before);
  });
});
