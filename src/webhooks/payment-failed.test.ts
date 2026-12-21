// `payment_intent.payment_failed` on the real Stripe webhook route with a fake Stripe, driven by payloads in the shape Stripe sends
// (fixtures/). A decline is recorded and announced and leaves the checkout open and held; only a cancelled payment intent gives the holds back.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, describe, test } from "node:test";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, levelOf, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { webhookRoutes } from "./stripe.ts";
import type { EmailDeps } from "../email/config.ts";
import { deliverEmails, settleBackgroundEmails } from "../email/deliver.ts";
import type { EmailMessage } from "../email/transport.ts";
import { setLogSink } from "../ops/log.ts";
import type { StripeEvent } from "../checkout/stripe.ts";

const fixture = (name: string, orgId: string, checkoutId: string): StripeEvent =>
  JSON.parse(readFileSync(new URL(`./fixtures/payment_intent.payment_failed.${name}.json`, import.meta.url), "utf8").replaceAll("__ORG__", orgId).replaceAll("__CHECKOUT__", checkoutId));

describe("payment_intent.payment_failed", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: ReturnType<typeof testApp>;
  let restoreLog: () => void;

  const attempts = async () => (await t.pool.query("select * from base.cm__payment_attempts where org_id = $1 order by attempted_at", [shop.orgId])).rows;
  const topics = async () => (await t.pool.query("select payload from base.cm__outbox where org_id = $1 and topic = 'checkouts/payment_failed' order by created_at", [shop.orgId])).rows.map((r) => r.payload);
  const checkoutStatus = async (id: string) => (await t.pool.query("select status from base.cm__checkouts where org_id = $1 and id = $2", [shop.orgId, id])).rows[0].status;
  const healthy = async () => { const v = await checkInvariants(t.pool); assert.equal(v.length, 0, formatViolations(v)); };

  before(async () => { restoreLog = setLogSink(() => {}); t = await testDatabase("opspf"); });
  after(async () => { await t.drop(); restoreLog(); });
  beforeEach(async () => {
    shop = await seedShop(t.db, { stockA: 3 });
    stripe = new FakeStripe();
    app = testApp(t.db, fakeDeps(stripe));
  });

  const recording = (sent: EmailMessage[]): EmailDeps => ({
    onlyOrgId: shop.orgId, from: "Shop <orders@shop.example>", publicUrl: "https://shop.example", allowedRecipients: null,
    transport: { name: "recording", async send(message) { sent.push(message); } },
  });

  const sendNotices = (sent: EmailMessage[], minutes = 11) => deliverEmails(t.db, recording(sent), { now: new Date(Date.now() + minutes * 60_000) });

  test("a decline waits ten minutes, then sends a single generic notice across retries and further declines", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], "buyer@example.com");
    const event = fixture("insufficient_funds", shop.orgId, c.checkout.id);
    await deliver(app, shop.orgId, event);
    await deliver(app, shop.orgId, event);
    const sent: EmailMessage[] = [];
    assert.equal((await sendNotices(sent, 9)).claimed, 0);
    assert.equal(sent.length, 0);
    await Promise.all([sendNotices(sent), sendNotices(sent)]);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "buyer@example.com");
    assert.match(sent[0].text, /try again/);
    assert.doesNotMatch(JSON.stringify(sent), /insufficient|declin|pi_|evt_|card_|funds/i);
    const second = fixture("card_declined", shop.orgId, c.checkout.id);
    await deliver(app, shop.orgId, second);
    await deliver(app, shop.orgId, { ...second, id: "evt_third" });
    assert.equal((await topics()).length, 3);
    assert.equal((await sendNotices(sent)).skipped, 2);
    assert.equal(sent.length, 1);
  });

  test("a sent decline predating the checkout cannot suppress its first notice", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], "buyer@example.com");
    await deliver(app, shop.orgId, fixture("card_declined", shop.orgId, c.checkout.id));
    await t.pool.query(`insert into base.cm__outbox (org_id, id, topic, payload, created_at, delivered_at)
      select org_id, $3, 'checkouts/payment_failed', jsonb_build_object('checkoutId', id),
        created_at - interval '1 microsecond', created_at
      from base.cm__checkouts where org_id = $1 and id = $2`, [shop.orgId, c.checkout.id, randomUUIDv7()]);
    const sent: EmailMessage[] = [];
    await sendNotices(sent);
    assert.deepEqual(sent.map((m) => m.to), ["buyer@example.com"]);
  });

  test("Stripe leaves even due notices to the scheduled worker and racing workers send one per checkout", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], "buyer@example.com");
    const event = fixture("card_declined", shop.orgId, c.checkout.id);
    await deliver(app, shop.orgId, event);
    await deliver(app, shop.orgId, fixture("insufficient_funds", shop.orgId, c.checkout.id));
    // Age the checkout and its email with the declines so the notices are due during inline delivery.
    await t.pool.query("update base.cm__carts set email_written_at = email_written_at - interval '11 minutes' where org_id = $1", [shop.orgId]);
    await t.pool.query("update base.cm__checkouts set created_at = created_at - interval '11 minutes' where org_id = $1", [shop.orgId]);
    await t.pool.query("update base.cm__outbox set created_at = now() - interval '10 minutes' where org_id = $1 and topic = 'checkouts/payment_failed'", [shop.orgId]);
    const sent: EmailMessage[] = [];
    const inline = webhookRoutes(t.db, fakeDeps(stripe), recording(sent));
    assert.equal((await deliver(inline, shop.orgId, event)).status, 200);
    await settleBackgroundEmails();
    assert.equal(sent.length, 0);
    // A different webhook still drains ordinary mail, without picking up the due declines.
    const other = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], "other@example.com");
    const paid = sessionObject({ checkoutId: other.checkout.id, orgId: shop.orgId, sessionId: other.sessionId,
      amountTotal: Number(other.checkout.totalMinor), paymentIntent: "pi_other", email: "other@example.com" });
    assert.equal((await deliver(inline, shop.orgId, stripeEvent("checkout.session.completed", paid))).status, 200);
    await settleBackgroundEmails();
    assert.deepEqual(sent.map((m) => m.to), ["other@example.com"]);
    const drain = () => deliverEmails(t.db, recording(sent), { limit: 1 });
    await Promise.all([drain(), drain()]);
    assert.deepEqual(sent.map((m) => m.to), ["other@example.com", "buyer@example.com"]);
    assert.equal((await drain()).claimed, 0);
  });

  test("a lost transport acknowledgement cannot cause a second decline email", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], "buyer@example.com");
    await deliver(app, shop.orgId, fixture("card_declined", shop.orgId, c.checkout.id));
    const sent: EmailMessage[] = [];
    const deps = recording(sent);
    deps.transport = { name: "smtp", async send(message) {
      sent.push(message);
      throw new Error("connection closed after acceptance");
    } };
    const result = await deliverEmails(t.db, deps, { now: new Date(Date.now() + 11 * 60_000) });
    assert.equal(result.failed, 1);
    await deliver(app, shop.orgId, fixture("insufficient_funds", shop.orgId, c.checkout.id));
    await sendNotices(sent, 60);
    assert.equal(sent.length, 1);
  });

  test("a malformed checkout UUID is skipped without a retry", async () => {
    await t.pool.query(`insert into base.cm__outbox (org_id, id, topic, payload)
      values ($1, $2, 'checkouts/payment_failed', '{"checkoutId":"invalid"}')`, [shop.orgId, randomUUIDv7()]);
    assert.deepEqual(await sendNotices([]), { claimed: 1, sent: 0, skipped: 1, failed: 0 });
    assert.equal((await sendNotices([], 60)).claimed, 0);
  });

  test("payment before delivery suppresses the stale decline notice", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], "buyer@example.com");
    await deliver(app, shop.orgId, fixture("card_declined", shop.orgId, c.checkout.id));
    const paid = sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId,
      amountTotal: Number(c.checkout.totalMinor), paymentIntent: "pi_retry", email: "buyer@example.com" });
    assert.equal((await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", paid))).status, 200);
    const sent: EmailMessage[] = [];
    const result = await sendNotices(sent);
    assert.equal(result.skipped, 1);
    assert.equal(sent.length, 1);
    assert.doesNotMatch(sent[0].text, /try again/);
  });

  test("a declined card is recorded with its codes and announced; the checkout stays open and its stock held", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
    const res = await deliver(app, shop.orgId, fixture("card_declined", shop.orgId, c.checkout.id));
    assert.deepEqual([res.status, ((await res.json()) as { receipt: string }).receipt], [200, "processed"]);

    const [row, ...rest] = await attempts();
    assert.equal(rest.length, 0);
    assert.deepEqual(
      [row.checkout_id, row.order_id, row.event_id, row.stripe_payment_intent_id, row.error_code, row.decline_code, row.error_message, row.amount_minor, row.currency, row.terminal],
      [c.checkout.id, null, "evt_1QfDeclinedGeneric0001", "pi_3QfDeclinedGeneric0001", "card_declined", "generic_decline", "Your card was declined.", "1500", "CAD", false],
    );
    assert.deepEqual(await topics(), [{
      checkoutId: c.checkout.id, orderId: null, orderNumber: null, paymentIntent: "pi_3QfDeclinedGeneric0001", attempt: 1, errorCode: "card_declined", declineCode: "generic_decline",
      message: "Your card was declined.", amountMinor: "1500", currency: "CAD", terminal: false, released: false, occurredAt: new Date(1_800_000_100 * 1000).toISOString(),
    }]);
    assert.equal((await sendNotices([])).skipped, 1, "no email on the cart");
    assert.equal(await checkoutStatus(c.checkout.id), "open");
    assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).reserved, 1, "the unit stays held");
    await healthy();
  });

  test("a redelivery and a second decline on the same intent: one row per event, the attempt count rises", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
    const first = fixture("card_declined", shop.orgId, c.checkout.id);
    const second = fixture("insufficient_funds", shop.orgId, c.checkout.id);
    await deliver(app, shop.orgId, first);
    assert.equal(((await (await deliver(app, shop.orgId, first)).json()) as { receipt: string }).receipt, "duplicate");
    await deliver(app, shop.orgId, second);
    assert.deepEqual((await attempts()).map((r) => r.decline_code), ["generic_decline", "insufficient_funds"]);
    assert.deepEqual((await topics()).map((p) => [p.attempt, p.declineCode, p.terminal]), [[1, "generic_decline", false], [2, "insufficient_funds", false]]);
    assert.equal(await checkoutStatus(c.checkout.id), "open");
  });

  test("a cancelled payment intent is terminal: the checkout and its stock are released once, and the event says so", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
    const event = fixture("canceled", shop.orgId, c.checkout.id);
    assert.equal((await deliver(app, shop.orgId, event)).status, 200);
    assert.equal(await checkoutStatus(c.checkout.id), "expired");
    assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).reserved, 0);
    const [payload] = await topics();
    assert.deepEqual([payload.terminal, payload.released], [true, true]);
    assert.equal((await attempts())[0].terminal, true);

    assert.equal((await deliver(app, shop.orgId, event)).status, 200, "a redelivery changes nothing");
    assert.equal((await attempts()).length, 1);
    assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).reserved, 0);
    await healthy();
  });

  test("a failed attempt after the checkout paid is history on the order: nothing is released or voided", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
    await deliver(app, shop.orgId, fixture("card_declined", shop.orgId, c.checkout.id));
    const paid = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: "pi_second_try" }));
    assert.equal((await deliver(app, shop.orgId, paid)).status, 200);
    const late = fixture("canceled", shop.orgId, c.checkout.id);
    assert.equal((await deliver(app, shop.orgId, late)).status, 200);
    const rows = await attempts();
    assert.equal(rows.length, 2);
    assert.notEqual(rows[1].order_id, null, "the attempt names the order the checkout made");
    const order = (await t.pool.query("select financial_status, status from base.cm__orders where org_id = $1", [shop.orgId])).rows[0];
    assert.deepEqual([order.financial_status, order.status], ["paid", "open"]);
    assert.deepEqual((await topics()).map((p) => p.released), [false, false]);
    await healthy();
  });

  test("a payment intent of another shop or app is acknowledged and not recorded", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
    const other = fixture("card_declined", randomUUIDv7(), c.checkout.id);
    const res = await deliver(app, shop.orgId, other);
    assert.deepEqual([res.status, ((await res.json()) as { receipt: string }).receipt], [200, "ignored"]);
    const unknown = fixture("insufficient_funds", shop.orgId, randomUUIDv7());
    assert.equal(((await (await deliver(app, shop.orgId, unknown)).json()) as { receipt: string }).receipt, "ignored");
    assert.deepEqual([(await attempts()).length, (await topics()).length], [0, 0]);
  });
});
