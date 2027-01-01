// CHK-24: Stripe disputes (chargebacks). A dispute is money the shop may lose and a deadline it may miss, so the webhook records it, flags the order,
// queues Shopify's `disputes/create` and `disputes/update`, tells the shop's staff by email, and books the money when the dispute is lost.
// Shopify: https://help.shopify.com/en/manual/payments/chargebacks and the DisputeWebhook payload (https://shopify.dev/docs/api/admin-rest/latest/resources/dispute).
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { disputes, orders, outbox, paymentTransactions, providerEvents } from "../db/schema.ts";
import { deliverEmails } from "../email/deliver.ts";
import type { EmailDeps } from "../email/config.ts";
import type { EmailMessage, EmailTransport } from "../email/transport.ts";
import { reconcile } from "../checkout/reconcile.ts";
import { getOrder } from "../orders/queries.ts";
import { setLogSink } from "../ops/log.ts";

class Recording implements EmailTransport {
  readonly name = "recording";
  sent: EmailMessage[] = [];
  async send(message: EmailMessage) { this.sent.push(message); }
}

describe("CHK-24 disputes and chargebacks", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: ReturnType<typeof testApp>;
  let restoreLog: () => void;

  before(async () => { restoreLog = setLogSink(() => {}); t = await testDatabase("dsp"); });
  after(async () => { await t.drop(); restoreLog(); });
  beforeEach(async () => {
    await t.db.delete(outbox); // the email deliverer serves every org
    shop = await seedShop(t.db, { stockA: 3 });
    stripe = new FakeStripe();
    app = testApp(t.db, fakeDeps(stripe));
  });

  const DUE = 1_800_086_400;
  /** A paid order of 15.00 whose payment intent is `pi`. */
  async function paidOrder(pi: string) {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    const res = await deliver(app, shop.orgId, stripeEvent("checkout.session.completed",
      sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: pi })));
    assert.equal(res.status, 200);
    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripePaymentIntentId, pi)));
    return order;
  }
  /** What Stripe sends for a dispute: no metadata of ours, the payment intent and charge only. */
  const disputeObject = (pi: string, over: Record<string, unknown> = {}) => ({
    id: "dp_test_1", object: "dispute", amount: 1500, currency: "cad", charge: "ch_test_1", payment_intent: pi, reason: "fraudulent", status: "needs_response",
    created: 1_800_000_000, evidence_details: { due_by: DUE, has_evidence: false, submission_count: 0 }, is_charge_refundable: false, metadata: {}, ...over,
  });
  const send = (type: string, object: unknown) => deliver(app, shop.orgId, stripeEvent(type, object));
  const rows = () => t.db.select().from(disputes).where(eq(disputes.orgId, shop.orgId));
  const topics = async (topic: string) => (await t.db.select().from(outbox).where(and(eq(outbox.orgId, shop.orgId), eq(outbox.topic, topic))).orderBy(asc(outbox.createdAt), asc(outbox.id))).map((r) => r.payload as Record<string, any>);
  const healthy = async () => { const v = await checkInvariants(t.pool); assert.equal(v.length, 0, formatViolations(v)); };
  const reload = async (id: string) => (await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.id, id))))[0];

  test("charge.dispute.created records the dispute, flags the order, queues disputes/create and keeps the payment as it was", async () => {
    const order = await paidOrder("pi_d1");
    const res = await send("charge.dispute.created", disputeObject("pi_d1"));
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { receipt: string }).receipt, "processed");

    const [row] = await rows();
    assert.deepEqual([row.stripeDisputeId, row.orderId, row.amountMinor, row.currency, row.reason, row.status, row.outcome], ["dp_test_1", order.id, 1500n, "CAD", "fraudulent", "needs_response", null]);
    assert.equal(row.evidenceDueBy?.getTime(), DUE * 1000, "the evidence deadline is kept");

    const flagged = await reload(order.id);
    assert.match(flagged.attentionReason ?? "", /Dispute dp_test_1/);
    assert.match(flagged.attentionReason ?? "", /fraudulent/);
    assert.match(flagged.attentionReason ?? "", /respond by 2027-01-1\d/, "the deadline is in the flag");
    assert.deepEqual([flagged.financialStatus, flagged.capturedMinor, flagged.refundedMinor, flagged.holdReason], ["paid", order.capturedMinor, 0n, null]);

    const [event] = await topics("disputes/create");
    assert.deepEqual([event.order_id, event.type, event.amount, event.currency, event.reason, event.status], [Number(order.legacyId), "chargeback", "15.0", "CAD", "fraudulent", "needs_response"]);
    assert.equal(event.evidence_due_by, new Date(DUE * 1000).toISOString());

    const detail = await getOrder(t.db, shop.orgId, String(order.number));
    assert.equal(detail.disputes.length, 1, "the order's timeline shows the dispute");
    assert.deepEqual([detail.disputes[0].status, detail.disputes[0].amountMinor], ["needs_response", "1500"]);
    await healthy();
  });

  test("the same event twice, or a dispute event ahead of its created event, is one dispute and one queued event", async () => {
    const order = await paidOrder("pi_d2");
    const created = stripeEvent("charge.dispute.created", disputeObject("pi_d2"));
    assert.equal(((await (await deliver(app, shop.orgId, created)).json()) as { receipt: string }).receipt, "processed");
    assert.equal(((await (await deliver(app, shop.orgId, created)).json()) as { receipt: string }).receipt, "duplicate");
    assert.equal((await rows()).length, 1);
    assert.equal((await topics("disputes/create")).length, 1);

    // Stripe does not promise order: an update for a dispute never seen makes the row.
    await send("charge.dispute.updated", disputeObject("pi_d2", { id: "dp_test_2", status: "under_review" }));
    const all = await rows();
    assert.deepEqual(all.map((r) => r.stripeDisputeId).sort(), ["dp_test_1", "dp_test_2"]);
    assert.match((await reload(order.id)).attentionReason ?? "", /dp_test_2/);
    await healthy();
  });

  test("charge.dispute.updated moves the status and queues disputes/update; a late update never reopens a closed dispute", async () => {
    const order = await paidOrder("pi_d3");
    await send("charge.dispute.created", disputeObject("pi_d3"));
    await send("charge.dispute.updated", disputeObject("pi_d3", { status: "under_review", evidence_details: { due_by: DUE, has_evidence: true, submission_count: 1 } }));
    assert.equal((await rows())[0].status, "under_review");
    assert.deepEqual((await topics("disputes/update")).map((p) => p.status), ["under_review"]);

    await send("charge.dispute.closed", disputeObject("pi_d3", { status: "won" }));
    await send("charge.dispute.updated", disputeObject("pi_d3", { status: "under_review" })); // a delayed older event
    const [row] = await rows();
    assert.deepEqual([row.status, row.outcome], ["won", "won"]);
    assert.equal((await reload(order.id)).attentionReason, null, "a won dispute clears its flag");
    await healthy();
  });

  test("a lost dispute books the money taken back as a dispute transaction and tells the order; the captured money is not rewritten", async () => {
    const order = await paidOrder("pi_d4");
    await send("charge.dispute.created", disputeObject("pi_d4"));
    assert.equal((await t.db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, shop.orgId), eq(paymentTransactions.kind, "dispute")))).length, 0, "nothing is lost while it is open");

    const closed = stripeEvent("charge.dispute.closed", disputeObject("pi_d4", { status: "lost" }));
    assert.equal((await deliver(app, shop.orgId, closed)).status, 200);
    await deliver(app, shop.orgId, closed); // a redelivery books nothing more

    const [tx] = await t.db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, shop.orgId), eq(paymentTransactions.kind, "dispute")));
    assert.deepEqual([tx.orderId, tx.status, tx.amountMinor, tx.currency, tx.stripeObjectId], [order.id, "succeeded", 1500n, "CAD", "dp_test_1"]);
    const [row] = await rows();
    assert.deepEqual([row.status, row.outcome], ["lost", "lost"]);
    assert.notEqual(row.closedAt, null);

    const after = await reload(order.id);
    assert.match(after.attentionReason ?? "", /lost/i, "the order still asks for a person: money is gone");
    assert.deepEqual([after.capturedMinor, after.financialStatus], [order.capturedMinor, "paid"]);
    assert.deepEqual((await topics("disputes/update")).map((p) => p.status), ["lost"]);
    await healthy();
  });

  test("a dispute that is closed with the charge refunded or accepted is an outcome too; a warning (inquiry) is not a chargeback", async () => {
    await paidOrder("pi_d5");
    await send("charge.dispute.created", disputeObject("pi_d5", { status: "warning_needs_response" }));
    const [inquiry] = await topics("disputes/create");
    assert.equal(inquiry.type, "inquiry");
    await send("charge.dispute.closed", disputeObject("pi_d5", { status: "warning_closed" }));
    assert.deepEqual([(await rows())[0].status, (await rows())[0].outcome], ["warning_closed", "closed"]);
    assert.equal((await t.db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, shop.orgId), eq(paymentTransactions.kind, "dispute")))).length, 0);
  });

  test("a dispute for a payment this shop did not take is acknowledged and not stored", async () => {
    const res = await send("charge.dispute.created", disputeObject("pi_somebody_else"));
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { receipt: string }).receipt, "ignored");
    assert.equal((await rows()).length, 0);
    const [event] = await t.db.select().from(providerEvents).where(and(eq(providerEvents.orgId, shop.orgId), eq(providerEvents.type, "charge.dispute.created")));
    assert.match(event.lastError ?? "", /not in this shop/);
  });

  test("the shop's staff are emailed when a dispute opens, with the amount, the reason and the deadline", async () => {
    await paidOrder("pi_d6");
    await send("charge.dispute.created", disputeObject("pi_d6"));
    const transport = new Recording();
    const deps: EmailDeps = { from: "Test Shop <orders@shop.example>", transport, allowedRecipients: null, publicUrl: "http://archway.test" };
    // The deliverer serves every org; clear the order confirmation first so only the dispute mail is counted.
    await deliverEmails(t.db, deps);
    const mail = transport.sent.filter((m) => /dispute/i.test(m.subject));
    assert.equal(mail.length, 1);
    assert.equal(mail[0].to, "orders@shop.example");
    assert.match(mail[0].text, /15\.0 CAD/);
    assert.match(mail[0].text, /fraudulent/);
    assert.match(mail[0].text, /2027-01-1\d/);
    await deliverEmails(t.db, deps);
    assert.equal(transport.sent.filter((m) => /dispute/i.test(m.subject)).length, 1, "sent once");
  });

  test("cross-currency dispute formats attention_reason using the dispute row currency rather than order currency", async () => {
    const order = await paidOrder("pi_d_fx");
    assert.equal(order.currency, "CAD");
    // JPY has 0 fractional digits while CAD has 2; 1500 minor units in JPY must format as "1500 JPY", not "15.0 JPY".
    const res = await send("charge.dispute.created", disputeObject("pi_d_fx", { id: "dp_fx_1", amount: 1500, currency: "jpy" }));
    assert.equal(res.status, 200);
    const flagged = await reload(order.id);
    assert.match(flagged.attentionReason ?? "", /1500\.0 JPY/);
    assert.doesNotMatch(flagged.attentionReason ?? "", /15\.0 JPY/);
  });
});

describe("CHK-24 the reconcile script compares disputes", () => {
  const order = { number: 1001, stripeSessionId: "cs_1", paymentIntent: "pi_1", currency: "CAD", totalMinor: 1500n, stripeAmountTotalMinor: 1500n, capturedMinor: 1500n, refundedMinor: 0n, attentionReason: null };
  const session = { id: "cs_1", status: "complete", paymentStatus: "paid", amountTotal: 1500, currency: "cad", paymentIntent: "pi_1" };
  const charge = { id: "ch_1", paymentIntent: "pi_1", amount: 1500, amountCaptured: 1500, amountRefunded: 0, currency: "cad" };
  const stripeDispute = { id: "dp_1", paymentIntent: "pi_1", amount: 1500, status: "needs_response" };
  const run = (disputes: Parameters<typeof reconcile>[0]["disputes"], o: object = {}) => reconcile({ sessions: [session], charges: [charge], orders: [{ ...order, ...o }], disputes }).filter((d) => d.kind === "dispute").map((d) => d.detail);

  test("a dispute Stripe has and the order does not know is a difference", () => {
    assert.match(run([stripeDispute]).join("\n"), /dp_1.*no dispute row/);
  });
  test("matching records, and a closed won dispute, have none", () => {
    assert.deepEqual(run([stripeDispute], { disputes: [{ stripeDisputeId: "dp_1", status: "needs_response", outcome: null, amountMinor: 1500n }], disputeLossMinor: 0n }), []);
    assert.deepEqual(run([{ ...stripeDispute, status: "won" }], { disputes: [{ stripeDisputeId: "dp_1", status: "won", outcome: "won", amountMinor: 1500n }], disputeLossMinor: 0n }), []);
  });
  test("a status that differs, a lost dispute with no money booked, and a booked loss that Stripe did not take are differences", () => {
    assert.match(run([stripeDispute], { disputes: [{ stripeDisputeId: "dp_1", status: "under_review", outcome: null, amountMinor: 1500n }], disputeLossMinor: 0n }).join("\n"), /Stripe says needs_response/);
    assert.match(run([{ ...stripeDispute, status: "lost" }], { disputes: [{ stripeDisputeId: "dp_1", status: "lost", outcome: "lost", amountMinor: 1500n }], disputeLossMinor: 0n }).join("\n"), /lost.*no dispute transaction|booked 0/);
    assert.match(run([{ ...stripeDispute, status: "won" }], { disputes: [{ stripeDisputeId: "dp_1", status: "won", outcome: "won", amountMinor: 1500n }], disputeLossMinor: 1500n }).join("\n"), /booked 1500/);
  });
});
