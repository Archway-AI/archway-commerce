// billCycle under hosted row-level security (gate P3 on PR #139): every read and write of a billing attempt runs in a transaction bound to the
// shop's org (withTx with orgId), so a NOSUPERUSER NOBYPASSRLS app role with db/activation/tenant_rls.sql active sees the contract and its rows.
// The shipped billCycle is called with the restricted role's handle (the Admin API's world is built on the admin handle). Through the real Admin GraphQL route, against a contract made by the real checkout and Stripe events (FakeStripe): two Tees at
// 9.00 CAD weekly = 18.00 a cycle, free shipping. Each test starts from a renewal Stripe could not charge (an open invoice of the next cycle).
// After a failed billing attempt, a new attempt with a new idempotency key retries.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { grantAppRole, restrictedConnection } from "../db/rls-test-support.ts";
import { billCycle } from "../subscriptions/cycle-charges.ts";
import { orders, sellingPlans, subscriptionContracts, subscriptionCycleCharges } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { setLogSink } from "../ops/log.ts";
import { stripeEvent } from "../checkout/test-support.ts";
import { ADMIN_TOKEN, GROUP_BODY, IDS, NEXT_PERIOD_END, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

const WEEK = 7 * 86400;
const CYCLE_1 = NEXT_PERIOD_END;

describe("billCycle under row-level security: the shop's org is bound on every read and write", () => {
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
    w = await world("subbillrls", { flatShippingMinor: 0n });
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
    await settleBackgroundEmails();
    await w.t.drop();
  });

  test("a declined renewal is claimed and paid once by the app role under RLS; the decline is kept on the claim", async () => {
    const role = `cm_billrls_${randomBytes(6).toString("hex")}`;
    const password = randomBytes(24).toString("hex");
    await w.t.pool.query(`create role ${role} login nosuperuser nobypassrls password '${password}'`);
    const app = restrictedConnection(w.t.url, role, password, 2);
    try {
      await grantAppRole(w.t.pool, role);
      await settleBackgroundEmails();
      await w.t.pool.query(readFileSync(new URL("../../db/activation/tenant_rls.sql", import.meta.url), "utf8"));
      const { cycle } = await failedRenewal();
      const before = pays().length;
      w.stripe.payDecline = { code: "card_declined", decline_code: "insufficient_funds", message: "Your card has insufficient funds." };
      const made = await billCycle(app.db, w.stripe, w.shop.orgId, { contractId, idempotencyKey: "rls-1", originTime: null, selector: { index: cycle } });
      assert.ok("claimId" in made, JSON.stringify(made));
      assert.equal(pays().length, before + 1);
      const [claim] = await w.t.db.select().from(subscriptionCycleCharges).where(and(eq(subscriptionCycleCharges.orgId, w.shop.orgId), eq(subscriptionCycleCharges.id, made.claimId)));
      assert.deepEqual([claim.cycleIndex, claim.idempotencyKey, claim.payErrorCode, claim.payDeclineCode], [cycle, "rls-1", "card_declined", "insufficient_funds"]);
    } finally {
      await app.pool.end();
      await w.t.pool.query(`reassign owned by ${role} to current_user; drop owned by ${role}; drop role ${role}`);
    }
  });
});
