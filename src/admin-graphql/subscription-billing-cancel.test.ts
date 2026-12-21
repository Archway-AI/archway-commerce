// A billing attempt never pays a contract that was cancelled after the attempt claimed its cycle (gate item 7 on PR #139): the pay step re-reads the
// contract under its lock, refuses CONTRACT_TERMINATED and releases the claim. Through the real Admin GraphQL route, against a contract made by the real checkout and Stripe events (FakeStripe): two Tees at
// 9.00 CAD weekly = 18.00 a cycle, free shipping. Each test starts from a renewal Stripe could not charge (an open invoice of the next cycle).
// After a failed billing attempt, a new attempt with a new idempotency key retries.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { NodePgDatabase } from "drizzle-orm/node-postgres";
import { withTx } from "../db/client.ts";
import { insertClaim } from "../subscriptions/cycle-charges.ts";
import { orders, sellingPlans, subscriptionContracts, subscriptionCycleCharges } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { stripeEvent } from "../checkout/test-support.ts";
import { ADMIN_TOKEN, GROUP_BODY, IDS, NEXT_PERIOD_END, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

const WEEK = 7 * 86400;
const CYCLE_1 = NEXT_PERIOD_END;

describe("Admin GraphQL: a billing attempt racing a cancel pays nothing once the contract is cancelled", () => {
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
  const invoice = (id: string) => invoiceObject(w, checkoutId, { id, reason: "subscription_cycle", total: 1800, periodEnd: CYCLE_1 + renewals * WEEK });
  /** Stripe's invoice.paid for an invoice a pay call charged. */
  const paidEvent = async (id: string) => {
    (w.stripe.invoiceObjects.get(id) as Json).status = "paid";
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", invoice(id)))).status, 200);
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subbillcancel", { flatShippingMinor: 0n });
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

  test("billing attempt x cancel: Stripe's cancel lands between the claim and the pay call; the pay is refused CONTRACT_TERMINATED, the claim is released, nothing is paid", async (t) => {
    const { cycle } = await failedRenewal();
    const before = pays().length;
    // Pause the caller after the real claim commits, before it can start the pay transaction.
    // Counting lock waiters neither identifies the claim nor guarantees which transaction gets the row next.
    const transaction = NodePgDatabase.prototype.transaction;
    let cancelled!: Response;
    const hook = t.mock.method(NodePgDatabase.prototype, "transaction", async function (this: NodePgDatabase, ...args: Parameters<typeof transaction>) {
      const result = await transaction.apply(this, args);
      const [claim] = await w.t.db.select().from(subscriptionCycleCharges).where(and(
        eq(subscriptionCycleCharges.orgId, w.shop.orgId), eq(subscriptionCycleCharges.contractId, contractId),
        eq(subscriptionCycleCharges.cycleIndex, cycle), eq(subscriptionCycleCharges.idempotencyKey, "cancel-race"),
      ));
      if (claim) {
        hook.mock.restore();
        cancelled = await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "deleted", checkoutId, { status: "canceled", canceled_at: Math.floor(Date.now() / 1000) }));
      }
      return result;
    });
    const out = await bill("cancel-race", cycle);
    assert.ok(cancelled, "the claim committed before cancellation");
    assert.equal(cancelled.status, 200);
    assert.equal((await contractRow()).status, "cancelled");
    assert.deepEqual(out, { subscriptionBillingAttempt: null, userErrors: [{ field: ["subscriptionContractId"], message: "This subscription is cancelled", code: "CONTRACT_TERMINATED" }] });
    assert.equal(pays().length, before, "Stripe is asked to pay nothing");
    const claims = await w.t.db.select().from(subscriptionCycleCharges).where(and(eq(subscriptionCycleCharges.orgId, w.shop.orgId), eq(subscriptionCycleCharges.cycleIndex, cycle)));
    assert.deepEqual(claims, [], "the claim is released");
    assert.deepEqual((await bill("cancel-race-2", cycle)).userErrors.map((e: Json) => e.code), ["CONTRACT_TERMINATED"]);
    assert.equal(pays().length, before);
  });

  test("the claim function refuses a second claim of a cycle by itself: the unique key on (contract, cycle index), with no lock and no invoice to collide on", async () => {
    const row = (key: string) => ({ orgId: w.shop.orgId, contractId, cycleIndex: 90, idempotencyKey: key, originTime: null, stripeInvoiceId: null, paySentAt: null, createdAt: new Date() });
    await withTx(w.t.db, (tx) => insertClaim(tx, row("dup-1")));
    await assert.rejects(withTx(w.t.db, (tx) => insertClaim(tx, row("dup-2"))), (e: { cause?: { code?: string; constraint?: string } }) => {
      assert.equal(e.cause?.code, "23505", String(e));
      assert.match((e.cause as { detail?: string }).detail ?? "", /^Key \(org_id, contract_id, cycle_index\)=/, JSON.stringify(e.cause));
      return true;
    });
    const claims = await w.t.db.select().from(subscriptionCycleCharges).where(and(eq(subscriptionCycleCharges.orgId, w.shop.orgId), eq(subscriptionCycleCharges.cycleIndex, 90)));
    assert.deepEqual(claims.map((c) => c.idempotencyKey), ["dup-1"]);
  });
});
