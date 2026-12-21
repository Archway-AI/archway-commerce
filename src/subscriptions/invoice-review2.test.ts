// Linking an invoice's payment to its order, as engine walks. An intent is linked to an order
// only when the sale that becomes refundable on it is exactly the payment's allocation to this invoice, no other order holds a sale or the order
// column on it, and the decision is made inside the transaction from what the database holds then. Enrichment is recomputed from the raw Stripe
// event on every delivery and every operator replay.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { stripeEvent, sessionObject } from "../checkout/test-support.ts";
import { orders, paymentTransactions, providerEvents, sellingPlans } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { replayStripeEvents } from "../ops/replay.ts";
import { receiveEvent, withInvoicePayment } from "../webhooks/stripe.ts";
import type { StripeEvent } from "../checkout/stripe.ts";
import { ADMIN_TOKEN, GROUP_BODY, deliver, invoiceObject, planCart, startCheckout, subscriptionSessionEvent, world } from "./test-support.ts";
import type { Json, World } from "./test-support.ts";

describe("subscription invoices, second review", () => {
  let w: World;
  let restoreLog: () => void;
  let plan: string;
  let renewalCheckout: string;
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subrev2");
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [row] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    plan = `gid://shopify/SellingPlan/${row.legacyId}`;
    renewalCheckout = (await subscribe("renewals@example.com", "sub_test_1", "in_renewals_first")).checkout.id;
  });
  after(async () => { restoreLog(); await w.t.drop(); });

  /** A paid subscription checkout of one B on the weekly plan, shipped: 900 + 500 = 1400 CAD, one Stripe sale of 1400. */
  async function subscribe(email: string, subscription: string, invoice: string) {
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan }], email));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email, subscription, invoice }))).status, 200);
    return started;
  }
  const post = (event: ReturnType<typeof stripeEvent>) => deliver(w.app, w.shop.orgId, event);
  const orderOf = async (invoice: string) => w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeInvoiceId, invoice)));
  const firstInvoice = (checkoutId: string, id: string, subscription: string, o: { total?: number; paid?: number } = {}) =>
    stripeEvent("invoice.paid", invoiceObject(w, checkoutId, { id, reason: "subscription_create", total: o.total ?? 1400, paid: o.paid, intent: null, subscription }));
  const renewal = (id: string) => stripeEvent("invoice.paid", invoiceObject(w, renewalCheckout, { id, total: 900, intent: null }));
  async function refundRefused(order: { id: string }) {
    const calls = w.stripe.refundCalls.length;
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${order.id}/refunds`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify({ reason: "walk", amountMinor: 1400 }),
    });
    assert.equal(res.status, 409, await res.clone().text());
    assert.equal(w.stripe.refundCalls.length, calls, "nothing was sent to Stripe");
  }
  /** A kept, unprocessed event, as a delivery that failed leaves it, with the payload that delivery stored. */
  const keep = (event: StripeEvent | ReturnType<typeof stripeEvent>, payload: unknown = event) =>
    w.t.db.insert(providerEvents).values({ orgId: w.shop.orgId, provider: "stripe", eventId: event.id, type: event.type, payload, lastError: "kept by the test" });
  const replay = (eventId: string) => replayStripeEvents(w.t.db, { stripe: w.stripe }, { orgId: w.shop.orgId, eventIds: [eventId], cooldownMinutes: 0 });

  describe("P1: the refundable sale must be exactly the payment's allocation", () => {
    test("a first invoice of 1400 of which credit paid 500 and the card 900 links no intent: the 1400 sale cannot be refunded to the card", async () => {
      const started = await subscribe("credit@example.com", "sub_credit", "in_credit");
      w.stripe.invoicePayment("in_credit", { payment: { type: "payment_intent", payment_intent: "pi_credit" }, amount: 900 });
      assert.equal((await post(firstInvoice(started.checkout.id, "in_credit", "sub_credit", { paid: 900 }))).status, 200);
      const [order] = await orderOf("in_credit");
      assert.deepEqual([order.stripePaymentIntentId, order.stripeChargeId, order.capturedMinor], [null, null, 1400n]);
      await refundRefused(order);
    });

    test("the same when the card's intent also paid a renewal (1800 split 900 + 900): no refund can reach the renewal's share", async () => {
      const started = await subscribe("joint@example.com", "sub_joint", "in_joint");
      w.stripe.invoicePayment("in_joint", { payment: { type: "payment_intent", payment_intent: "pi_joint" }, amount: 900 });
      assert.equal((await post(firstInvoice(started.checkout.id, "in_joint", "sub_joint", { paid: 900 }))).status, 200);
      const [order] = await orderOf("in_joint");
      assert.equal(order.stripePaymentIntentId, null);
      await refundRefused(order);
    });

    test("a first invoice paid in full by one card payment equal to the sale is linked, with its charge", async () => {
      const started = await subscribe("whole@example.com", "sub_whole", "in_whole");
      w.stripe.paidInvoice("in_whole", "pi_whole", 1400, "ch_whole");
      assert.equal((await post(firstInvoice(started.checkout.id, "in_whole", "sub_whole"))).status, 200);
      assert.deepEqual((await orderOf("in_whole")).map((o) => [o.stripePaymentIntentId, o.stripeChargeId]), [["pi_whole", "ch_whole"]]);
    });
  });

  describe("an invoice enriched before its contract exists", () => {
    test("enriched before checkout.session.completed commits and applied after: the order gets its intent and charge", async () => {
      const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan }], "early@example.com"));
      w.stripe.paidInvoice("in_early", "pi_early", 1400, "ch_early");
      const enriched = await withInvoicePayment(w.t.db, w.stripe, w.shop.orgId, firstInvoice(started.checkout.id, "in_early", "sub_early") as unknown as StripeEvent);
      assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "early@example.com", subscription: "sub_early", invoice: "in_early" }))).status, 200);
      assert.equal(await receiveEvent(w.t.db, w.shop.orgId, enriched), "processed");
      assert.deepEqual((await orderOf("in_early")).map((o) => [o.stripePaymentIntentId, o.stripeChargeId]), [["pi_early", "ch_early"]]);
    });
  });

  /** An order edit of `orderNumber` up by 20.00 (gift wrap), committed, with a payment link; `pay` delivers the link's paid session on `intent`. */
  async function editLink(orderNumber: number) {
    const call = async (path: string, body: Json, status: number) => {
      const res = await w.admin(path, body);
      const json = (await res.json()) as Json;
      assert.equal(res.status, status, JSON.stringify(json));
      return json;
    };
    const session = (await call(`/orders/${orderNumber}/edit-sessions`, { by: "ann" }, 201)).calculatedOrder as Json;
    await call(`/edit-sessions/${session.id}/custom-items`, { title: "Gift wrap", price: { amount: "20.00", currencyCode: "CAD" }, quantity: 1, requiresShipping: false }, 201);
    const editId = ((await call(`/edit-sessions/${session.id}/commit`, {}, 201)).orderEdit as Json).id as string;
    const res = await w.admin(`/order-edits/${editId}/payment-link`, {});
    assert.ok(res.status < 300, await res.text());
    const [linkId, link] = [...w.stripe.sessions.entries()].find(([, s]) => s.params.metadata?.order_edit_id === editId)!;
    const paidEvent = (intent: string) => stripeEvent("checkout.session.completed", { id: linkId, object: "checkout.session", metadata: link.params.metadata,
      payment_status: "paid", status: "complete", amount_total: 2000, currency: "cad", payment_intent: intent });
    return {
      editId, paidEvent,
      /** Stripe's intent for the link carries the session's payment_intent_data metadata (src/orders/edit-balance.ts). */
      tagIntent: (intent: string) => w.stripe.intentMetadata.set(intent, link.params.payment_intent_data!.metadata as Record<string, string>),
      pay: (intent: string) => post(paidEvent(intent)),
    };
  }
  const salesOn = async (intent: string) => (await w.t.db.select().from(paymentTransactions)
    .where(and(eq(paymentTransactions.providerPaymentId, intent), eq(paymentTransactions.kind, "sale")))).map((s) => [s.amountMinor, s.status]);

  describe("P2: an intent another order holds through a sale (an order edit)", () => {
    /** A one-time order, paid, then edited up by 20.00 and that edit paid on its own intent. Returns the edit's intent. */
    async function editedOrder(email: string) {
      const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.A, quantity: 1 }], email));
      const paid = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId,
        amountTotal: Number(started.checkout.totalMinor), email, paymentIntent: `pi_once_${email}`, shipping: { amount: 500 } }));
      assert.equal((await post(paid)).status, 200);
      const [order] = await w.t.db.select().from(orders).where(eq(orders.checkoutId, started.checkout.id));
      const intent = `pi_edit_${email}`;
      assert.equal((await (await editLink(order.number)).pay(intent)).status, 200);
      assert.deepEqual(await salesOn(intent), [[2000n, "succeeded"]], "the edit's sale is on its own intent");
      return intent;
    }

    test("a renewal of 900 whose payment came from an edit's intent is paid, with 900 captured and no intent", async () => {
      const intent = await editedOrder("edit1@example.com");
      w.stripe.invoicePayment("in_from_edit", { payment: { type: "payment_intent", payment_intent: intent }, amount: 900 });
      assert.equal((await post(renewal("in_from_edit"))).status, 200);
      const [order] = await orderOf("in_from_edit");
      assert.deepEqual([order.stripePaymentIntentId, order.financialStatus, order.capturedMinor], [null, "paid", 900n]);
    });

    test("a first invoice of 1400 paid from an edit's intent answers 200 and links nothing", async () => {
      const intent = await editedOrder("edit2@example.com");
      const started = await subscribe("editfirst@example.com", "sub_editfirst", "in_editfirst");
      w.stripe.invoicePayment("in_editfirst", { payment: { type: "payment_intent", payment_intent: intent }, amount: 1400 });
      assert.equal((await post(firstInvoice(started.checkout.id, "in_editfirst", "sub_editfirst"))).status, 200);
      assert.deepEqual((await orderOf("in_editfirst")).map((o) => o.stripePaymentIntentId), [null]);
    });
  });

  describe("P2: operator replay recomputes the enrichment from the raw event", () => {
    test("the loser of a race, kept with the intent the winner took, is made by replay with no intent, once", async () => {
      w.stripe.paidInvoice("in_race_a", "pi_race", 900, "ch_race");
      w.stripe.paidInvoice("in_race_b", "pi_race", 900, "ch_race");
      assert.equal((await post(renewal("in_race_a"))).status, 200);
      const loser = renewal("in_race_b");
      // What the losing delivery stored: its copy with the intent it had read, before the unique index refused it.
      const object = { ...(loser.data.object as Json), payments: { data: [{ payment: { payment_intent: "pi_race", charge: "ch_race" } }] } };
      await keep(loser, { ...loser, data: { object } });
      for (let i = 0; i < 2; i++) await replay(loser.id);
      assert.deepEqual((await orderOf("in_race_b")).map((o) => [o.stripePaymentIntentId, o.capturedMinor]), [[null, 900n]]);
      assert.deepEqual((await orderOf("in_race_a")).map((o) => o.stripePaymentIntentId), ["pi_race"]);
    });

    test("a list that failed and then recovered: replay links the card payment, once", async () => {
      const event = renewal("in_replay_fail");
      w.stripe.failInvoicePayments = true;
      try {
        assert.equal((await post(event)).status, 500);
      } finally {
        w.stripe.failInvoicePayments = false;
      }
      w.stripe.paidInvoice("in_replay_fail", "pi_replay_fail", 900, "ch_replay_fail");
      for (let i = 0; i < 2; i++) await replay(event.id);
      assert.deepEqual((await orderOf("in_replay_fail")).map((o) => [o.stripePaymentIntentId, o.stripeChargeId]), [["pi_replay_fail", "ch_replay_fail"]]);
    });

    test("a list that was empty and then holds a payment record: replay makes the order with no intent, once", async () => {
      const event = renewal("in_replay_empty");
      assert.equal((await post(event)).status, 500);
      w.stripe.invoicePayment("in_replay_empty", { payment: { type: "payment_record", payment_record: "pr_replay" }, amount: 900 });
      for (let i = 0; i < 2; i++) await replay(event.id);
      assert.deepEqual((await orderOf("in_replay_empty")).map((o) => [o.stripePaymentIntentId, o.capturedMinor]), [[null, 900n]]);
      const [stored] = await w.t.db.select().from(providerEvents).where(eq(providerEvents.eventId, event.id));
      assert.ok(stored.processedAt);
    });
  });

  describe("third review: an edit's intent on the same order, and an edit paid after a renewal listed its intent", () => {
    const sessionSaleOf = async (orderId: string) => (await w.t.db.select().from(paymentTransactions)
      .where(and(eq(paymentTransactions.orderId, orderId), eq(paymentTransactions.kind, "sale")))).map((s) => [s.providerPaymentId, s.amountMinor]).sort();

    test("a delayed first invoice listing the intent of its own order's paid edit answers 200, links nothing, keeps both sales, and stays so", async () => {
      const started = await subscribe("sameorder@example.com", "sub_sameorder", "in_sameorder");
      const [order] = await w.t.db.select().from(orders).where(eq(orders.checkoutId, started.checkout.id));
      assert.equal((await (await editLink(order.number)).pay("pi_same_edit")).status, 200);
      w.stripe.invoicePayment("in_sameorder", { payment: { type: "payment_intent", payment_intent: "pi_same_edit" }, amount: 1400 });
      const event = firstInvoice(started.checkout.id, "in_sameorder", "sub_sameorder");
      assert.equal((await post(event)).status, 200);
      assert.equal((await post({ ...event, id: `${event.id}_again` })).status, 200);
      const [after] = await w.t.db.select().from(orders).where(eq(orders.id, order.id));
      assert.deepEqual([after.stripePaymentIntentId, after.capturedMinor], [null, 3400n]);
      assert.deepEqual(await sessionSaleOf(order.id), [[started.sessionId, 1400n], ["pi_same_edit", 2000n]].sort());
      const [stored] = await w.t.db.select().from(providerEvents).where(eq(providerEvents.eventId, event.id));
      assert.ok(stored.processedAt && !stored.lastError);
    });

    test("a renewal that lists an edit link's intent before the edit's payment arrives does not take it: the edit is booked once", async () => {
      const once = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.A, quantity: 1 }], "linkfirst@example.com"));
      assert.equal((await post(stripeEvent("checkout.session.completed", sessionObject({ checkoutId: once.checkout.id, orgId: w.shop.orgId, sessionId: once.sessionId,
        amountTotal: Number(once.checkout.totalMinor), email: "linkfirst@example.com", paymentIntent: "pi_once_linkfirst", shipping: { amount: 500 } })))).status, 200);
      const [edited] = await w.t.db.select().from(orders).where(eq(orders.checkoutId, once.checkout.id));
      const link = await editLink(edited.number);
      link.tagIntent("pi_link_first");
      w.stripe.invoicePayment("in_link_first", { payment: { type: "payment_intent", payment_intent: "pi_link_first" }, amount: 900 });
      assert.equal((await post(renewal("in_link_first"))).status, 200);
      assert.deepEqual((await orderOf("in_link_first")).map((o) => [o.stripePaymentIntentId, o.capturedMinor]), [[null, 900n]]);
      for (let i = 0; i < 2; i++) assert.equal((await link.pay("pi_link_first")).status, 200);
      assert.deepEqual(await salesOn("pi_link_first"), [[2000n, "succeeded"]]);
      const [after] = await w.t.db.select().from(orders).where(eq(orders.id, edited.id));
      assert.equal(after.capturedMinor, edited.capturedMinor + 2000n);
    });

    test("while the intent's tag cannot be read the renewal is kept, not linked; the edit books once and the renewal's retry stays off its intent", async () => {
      const once = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.A, quantity: 1 }], "blind@example.com"));
      assert.equal((await post(stripeEvent("checkout.session.completed", sessionObject({ checkoutId: once.checkout.id, orgId: w.shop.orgId, sessionId: once.sessionId,
        amountTotal: Number(once.checkout.totalMinor), email: "blind@example.com", paymentIntent: "pi_once_blind", shipping: { amount: 500 } })))).status, 200);
      const [edited] = await w.t.db.select().from(orders).where(eq(orders.checkoutId, once.checkout.id));
      const link = await editLink(edited.number);
      link.tagIntent("pi_blind");
      w.stripe.invoicePayment("in_blind", { payment: { type: "payment_intent", payment_intent: "pi_blind" }, amount: 900 });
      const blind = renewal("in_blind");
      w.stripe.failRetrievePaymentIntent = true;
      try {
        assert.equal((await post(blind)).status, 500);
      } finally {
        w.stripe.failRetrievePaymentIntent = false;
      }
      assert.deepEqual(await orderOf("in_blind"), []);
      assert.equal((await link.pay("pi_blind")).status, 200);
      assert.equal((await post(blind)).status, 200);
      assert.deepEqual((await orderOf("in_blind")).map((o) => [o.stripePaymentIntentId, o.capturedMinor]), [[null, 900n]]);
      assert.deepEqual(await salesOn("pi_blind"), [[2000n, "succeeded"]]);
      const [after] = await w.t.db.select().from(orders).where(eq(orders.id, edited.id));
      assert.equal(after.capturedMinor, edited.capturedMinor + 2000n);
    });

    test("a renewal listing the intent of a one-time checkout whose session has not arrived stays unlinked, and the session then makes its order", async () => {
      const once = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.A, quantity: 1 }], "notyet@example.com"));
      const params = w.stripe.sessions.get(once.sessionId)!.params;
      w.stripe.intentMetadata.set("pi_notyet", params.payment_intent_data!.metadata as Record<string, string>);
      w.stripe.invoicePayment("in_notyet", { payment: { type: "payment_intent", payment_intent: "pi_notyet" }, amount: 900 });
      assert.equal((await post(renewal("in_notyet"))).status, 200);
      assert.deepEqual((await orderOf("in_notyet")).map((o) => [o.stripePaymentIntentId, o.capturedMinor]), [[null, 900n]]);
      assert.equal((await post(stripeEvent("checkout.session.completed", sessionObject({ checkoutId: once.checkout.id, orgId: w.shop.orgId, sessionId: once.sessionId,
        amountTotal: Number(once.checkout.totalMinor), email: "notyet@example.com", paymentIntent: "pi_notyet", shipping: { amount: 500 } })))).status, 200);
      const [made] = await w.t.db.select().from(orders).where(eq(orders.checkoutId, once.checkout.id));
      assert.equal(made.stripePaymentIntentId, "pi_notyet");
    });

    test("metadata with unrelated keys, or an empty order_edit_id, does not stop the link", async () => {
      w.stripe.paidInvoice("in_tagged_other", "pi_tagged_other", 900, "ch_tagged_other");
      w.stripe.intentMetadata.set("pi_tagged_other", { note: "from a plugin", order_edit_id: "", org_id: "" });
      assert.equal((await post(renewal("in_tagged_other"))).status, 200);
      assert.deepEqual((await orderOf("in_tagged_other")).map((o) => [o.stripePaymentIntentId, o.stripeChargeId]), [["pi_tagged_other", "ch_tagged_other"]]);
    });

    // TAXREC1, rule 4 (PR #83's backstop kept through the merge with PR #39): one test per tag withInvoicePayment reads, and recordPayment's sale check.
    for (const tag of ["checkout_id", "order_edit_id", "draft_order_id", "return_settlement_id"]) {
      test(`a renewal listing an intent tagged ${tag} by one of the engine's one-time payments is paid and not linked to it`, async () => {
        const [invoice, intent] = [`in_tag_${tag}`, `pi_tag_${tag}`];
        w.stripe.paidInvoice(invoice, intent, 900, `ch_tag_${tag}`);
        w.stripe.intentMetadata.set(intent, { [tag]: `tagged_${tag}`, org_id: w.shop.orgId });
        assert.equal((await post(renewal(invoice))).status, 200);
        assert.deepEqual((await orderOf(invoice)).map((o) => [o.stripePaymentIntentId, o.capturedMinor]), [[null, 900n]]);
      });
    }

    test("an edit's payment on an intent whose succeeded sale belongs to another order is kept for retry, and books nothing on this order", async () => {
      const intent = await (async () => {
        const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.A, quantity: 1 }], "holder83@example.com"));
        assert.equal((await post(stripeEvent("checkout.session.completed", sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId,
          amountTotal: Number(started.checkout.totalMinor), email: "holder83@example.com", paymentIntent: "pi_holder83", shipping: { amount: 500 } })))).status, 200);
        const [order] = await w.t.db.select().from(orders).where(eq(orders.checkoutId, started.checkout.id));
        assert.equal((await (await editLink(order.number)).pay("pi_held83")).status, 200);
        return "pi_held83";
      })();
      const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.A, quantity: 1 }], "other83@example.com"));
      assert.equal((await post(stripeEvent("checkout.session.completed", sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId,
        amountTotal: Number(started.checkout.totalMinor), email: "other83@example.com", paymentIntent: "pi_other83", shipping: { amount: 500 } })))).status, 200);
      const [other] = await w.t.db.select().from(orders).where(eq(orders.checkoutId, started.checkout.id));
      assert.equal((await (await editLink(other.number)).pay(intent)).status, 500, "not acknowledged: Stripe retries it");
      const [after] = await w.t.db.select().from(orders).where(eq(orders.id, other.id));
      assert.equal(after.capturedMinor, other.capturedMinor, "nothing captured on the second order");
      assert.deepEqual(await salesOn(intent), [[2000n, "succeeded"]], "the intent keeps its one sale");
    });
  });
});
