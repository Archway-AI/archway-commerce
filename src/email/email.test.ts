// Order confirmation and refund emails against a real Postgres: the outbox rows checkout and the refund code write, the
// deliverer that turns them into messages, the non-production allowlist, and the templates. The provider is a recording fake.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { checkoutRoutes } from "../checkout/routes.ts";
import { FakeStripe, beginCheckout, chargeObject, deliver, fakeDeps, refundHistory, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { checkouts, orders, outbox } from "../db/schema.ts";
import { HoldError, resolveHold } from "../orders/holds.ts";
import { setLogSink } from "../ops/log.ts";
import { deliverOutbox } from "../webhooks/outbox.ts";
import { webhookRoutes } from "../webhooks/stripe.ts";
import { EmailNotConfigured, emailDepsFromEnv, isProduction, parseAllowlist, recipientAllowed } from "./config.ts";
import type { EmailDeps } from "./config.ts";
import { deliverEmails, deliverEmailsInBackground, emailRoutes, settleBackgroundEmails } from "./deliver.ts";
import { addressLines, esc, formatMoney, renderOrderConfirmation, renderRefundNotice, renderShippingConfirmation } from "./templates.ts";
import type { OrderMail } from "./templates.ts";
import type { EmailMessage, EmailTransport } from "./transport.ts";
import { mailingAddress } from "../orders/address.ts";

/** Records every send. `failNext` makes the next sends throw; `delayMs` holds each send open so deliverers overlap. */
class RecordingTransport implements EmailTransport {
  readonly name = "recording";
  sent: { message: EmailMessage; key: string }[] = [];
  attempts: string[] = [];
  failNext = 0;
  delayMs = 0;
  async send(message: EmailMessage, key: string) {
    this.attempts.push(key);
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.failNext > 0) { this.failNext--; throw new Error("provider is down"); }
    this.sent.push({ message, key });
  }
}

const readyDeps = (transport: EmailTransport, over: Partial<EmailDeps> = {}): EmailDeps => ({
  from: "Test Shop <orders@shop.example>", transport, allowedRecipients: null, publicUrl: "http://archway.test", ...over,
});

describe("order and refund emails", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let transport: RecordingTransport;
  let app: Hono;

  const rowsOf = (...topics: string[]) => t.db.select().from(outbox).where(and(eq(outbox.orgId, shop.orgId), inArray(outbox.topic, topics)));
  /** Makes a paid order through the real checkout and webhook routes. Resolves the order's outbox row. */
  async function placeOrder(email = "Shopper@Example.com", paymentIntent = "pi_test_1") {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }, { variant: shop.B, quantity: 2 }], ["SAVE10"], email);
    const res = await deliver(app, shop.orgId, stripeEvent("checkout.session.completed",
      sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), email, paymentIntent })));
    assert.equal(res.status, 200);
    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripePaymentIntentId, paymentIntent)));
    return order;
  }
  let listFor = refundHistory();
  const refund = (paymentIntent: string, amountRefunded: number) =>
    deliver(app, shop.orgId, stripeEvent("charge.refunded", chargeObject({ paymentIntent, amountRefunded, orgId: shop.orgId, refunds: listFor(paymentIntent, amountRefunded) })));

  before(async () => { t = await testDatabase("eml"); });
  after(async () => { await t.drop(); });
  beforeEach(async () => {
    await t.db.delete(outbox); // the deliverer serves every org, so each test starts with an empty outbox
    listFor = refundHistory();
    shop = await seedShop(t.db, { stockA: 5 });
    stripe = new FakeStripe();
    transport = new RecordingTransport();
    app = new Hono().route("/", checkoutRoutes(t.db, fakeDeps(stripe))).route("/", webhookRoutes(t.db, fakeDeps(stripe)));
  });

  test("a second shop's mailer leaves the first shop's confirmation waiting", async () => {
    await placeOrder();
    const other = await seedShop(t.db);
    assert.equal((await deliverEmails(t.db, readyDeps(transport, { onlyOrgId: other.orgId }))).claimed, 0);
    assert.equal(transport.sent.length, 0);
    assert.equal((await deliverEmails(t.db, readyDeps(transport, { onlyOrgId: shop.orgId }))).sent, 1);
  });

  test("an order sends exactly one confirmation, even with two deliverers at once and a later retry", async () => {
    const order = await placeOrder();
    const [row] = await rowsOf("orders/create");
    transport.delayMs = 40; // long enough that both deliverers are inside a send together if both claimed the row

    const results = await Promise.all([deliverEmails(t.db, readyDeps(transport)), deliverEmails(t.db, readyDeps(transport))]);
    assert.equal(results.reduce((n, r) => n + r.claimed, 0), 1, "one deliverer claimed the row");
    assert.equal(results.reduce((n, r) => n + r.sent, 0), 1);
    assert.deepEqual(await deliverEmails(t.db, readyDeps(transport), { now: new Date(Date.now() + 3_600_000) }), { claimed: 0, sent: 0, skipped: 0, failed: 0 }, "a sent row is never claimed again");

    assert.equal(transport.sent.length, 1);
    const [{ message, key }] = transport.sent;
    assert.equal(key, row.id, "the provider's idempotency key is the outbox row id");
    assert.equal(message.to, "shopper@example.com");
    assert.equal(message.from, "Test Shop <orders@shop.example>");
    assert.equal(message.subject, `Order #${order.number} confirmed`);
    const [after] = await rowsOf("orders/create");
    assert.ok(after.deliveredAt);
    assert.equal(after.lastError, null);
  });

  test("the confirmation shows the order: lines, variants, quantities, discount, shipping, tax, total with currency, address and thanks link", async () => {
    const order = await placeOrder();
    await deliverEmails(t.db, readyDeps(transport));
    const { message } = transport.sent[0];
    for (const part of [message.html, message.text]) {
      assert.match(part, /Test shop/);
      assert.match(part, new RegExp(`#${order.number}`));
      assert.match(part, /Tee/);
      assert.match(part, /Small/);
      assert.match(part, /Large/);
      assert.match(part, /SAVE10/);
      assert.match(part, /\$40\.00 CAD/, "subtotal");
      assert.match(part, /\$4\.00 CAD/, "discount");
      assert.match(part, /\$5\.00 CAD/, "shipping");
      assert.match(part, /\$0\.00 CAD/, "tax");
      assert.match(part, /\$41\.00 CAD/, "total");
      assert.match(part, /1 Main St/);
      assert.match(part, /Toronto, ON M5V 1A1/);
      assert.ok(part.includes(`http://archway.test/orders/thanks?session_id=${order.stripeCheckoutSessionId}`));
    }
    assert.match(message.text, /quantity 2/);
    assert.match(message.html, /Quantity: 2/);
  });

  test("a failed send is retried later with the same key and still sends once", async () => {
    await placeOrder();
    const [row] = await rowsOf("orders/create");
    const now = new Date();
    transport.failNext = 1;

    assert.deepEqual(await deliverEmails(t.db, readyDeps(transport), { now }), { claimed: 1, sent: 0, skipped: 0, failed: 1 });
    const [failed] = await rowsOf("orders/create");
    assert.equal(failed.deliveredAt, null);
    assert.match(failed.lastError ?? "", /provider is down/);
    assert.deepEqual(await deliverEmails(t.db, readyDeps(transport), { now: new Date(now.getTime() + 10_000) }), { claimed: 0, sent: 0, skipped: 0, failed: 0 }, "not due yet");

    assert.deepEqual(await deliverEmails(t.db, readyDeps(transport), { now: new Date(now.getTime() + 31_000) }), { claimed: 1, sent: 1, skipped: 0, failed: 0 });
    assert.deepEqual(await deliverEmails(t.db, readyDeps(transport), { now: new Date(now.getTime() + 3_600_000) }), { claimed: 0, sent: 0, skipped: 0, failed: 0 });
    assert.deepEqual(transport.attempts, [row.id, row.id]);
    assert.equal(transport.sent.length, 1);
  });

  test("a deliverer that died after claiming leaves a row that comes due again after the lease, not before", async () => {
    await placeOrder();
    const now = new Date();
    // What a claim does before it sends: attempts + 1 and the lease. The claimer then dies, so nothing else happens.
    await t.db.update(outbox).set({ attempts: 1, nextAttemptAt: new Date(now.getTime() + 60_000) }).where(eq(outbox.orgId, shop.orgId));
    assert.equal((await deliverEmails(t.db, readyDeps(transport), { now: new Date(now.getTime() + 30_000) })).claimed, 0);
    assert.deepEqual(await deliverEmails(t.db, readyDeps(transport), { now: new Date(now.getTime() + 61_000) }), { claimed: 1, sent: 1, skipped: 0, failed: 0 });
  });

  test("each recorded refund sends one notice, and a repeated event sends nothing more", async () => {
    const order = await placeOrder();
    await deliverEmails(t.db, readyDeps(transport));
    transport.sent = [];

    await refund("pi_test_1", 400);
    await refund("pi_test_1", 400); // Stripe resends the same cumulative amount
    assert.equal((await rowsOf("refunds/create")).length, 1);
    await deliverEmails(t.db, readyDeps(transport));
    await deliverEmails(t.db, readyDeps(transport), { now: new Date(Date.now() + 3_600_000) });
    assert.equal(transport.sent.length, 1);
    const [{ message }] = transport.sent;
    assert.equal(message.subject, `Refund for order #${order.number}`);
    assert.equal(message.to, "shopper@example.com");
    assert.match(message.text, /We refunded \$4\.00 CAD for order #1001/);
    assert.match(message.text, /Refunded in total: \$4\.00 CAD/);
    assert.match(message.html, /\$4\.00 CAD/);

    await refund("pi_test_1", 4100); // the rest: 37.00
    await deliverEmails(t.db, readyDeps(transport));
    assert.equal(transport.sent.length, 2);
    assert.match(transport.sent[1].message.text, /We refunded \$37\.00 CAD/);
    assert.match(transport.sent[1].message.text, /Refunded in total \(the whole order\): \$41\.00 CAD/);
    assert.notEqual(transport.sent[0].key, transport.sent[1].key);
  });

  describe("a held order", () => {
    /** An order whose payment Stripe took 113 over the total: held. */
    async function heldOrder() {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }, { variant: shop.B, quantity: 2 }], ["SAVE10"], "shopper@example.com");
      await deliver(app, shop.orgId, stripeEvent("checkout.session.completed",
        sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor) + 113, email: "shopper@example.com", paymentIntent: "pi_test_held" })));
      const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripePaymentIntentId, "pi_test_held")));
      assert.ok(order.holdReason);
      return order;
    }
    const noViolations = async () => {
      const found = await checkInvariants(t.pool);
      assert.deepEqual(found, [], formatViolations(found));
    };
    const ended = { by: "mike", note: "checked the payment in Stripe" };

    test("releasing the hold clears it, records who and why, and the confirmation then goes out once", async () => {
      const order = await heldOrder();
      assert.equal((await deliverEmails(t.db, readyDeps(transport))).claimed, 0, "nothing goes out while held");
      const after = await resolveHold(t.db, shop.orgId, String(order.number), { resolution: "released", ...ended });
      assert.deepEqual([after.holdReason, after.holdResolution, after.holdResolvedBy, after.holdResolutionNote], [null, "released", "mike", "checked the payment in Stripe"]);
      assert.ok(after.holdResolvedAt);
      assert.equal((await deliverEmails(t.db, readyDeps(transport))).sent, 1);
      assert.equal(transport.sent.length, 1);
      await assert.rejects(resolveHold(t.db, shop.orgId, String(order.number), { resolution: "released", ...ended }), (e) => e instanceof HoldError && e.status === 409);
      await noViolations();
    });

    const committed = async () => (await t.pool.query("select sum(committed)::int as c from base.cm__inventory_levels where org_id = $1", [shop.orgId])).rows[0].c as number;
    const refundInStripe = async (order: typeof orders.$inferSelect, amount: number, id: string) => {
      stripe.refundsByCharge.set("ch_test_1", [...(stripe.refundsByCharge.get("ch_test_1") ?? []), { id, amount, created: 1_800_000_100 + (stripe.refundsByCharge.get("ch_test_1")?.length ?? 0) }]);
      const total = stripe.refundsByCharge.get("ch_test_1")!.reduce((sum, r) => sum + r.amount, 0);
      assert.equal((await deliver(app, shop.orgId, stripeEvent("charge.refunded", chargeObject({ paymentIntent: order.stripePaymentIntentId!, amountRefunded: total, orgId: shop.orgId })))).status, 200);
    };
    const orderOf = async (id: string) => (await t.db.select().from(orders).where(eq(orders.id, id)))[0];

    test("marking it refunded needs the money back first: with nothing or only part refunded the order is left exactly as it was", async () => {
      const order = await heldOrder();
      const held = await committed();
      const refuse = () => assert.rejects(resolveHold(t.db, shop.orgId, order.id, { resolution: "refunded", ...ended }), (e) => e instanceof HoldError && e.status === 409 && /refunded in full/.test(e.message));
      await refuse();
      await refundInStripe(order, 400, "re_part");
      await refuse();
      const after = await orderOf(order.id);
      assert.deepEqual([after.status, after.holdResolution, after.financialStatus], ["open", null, "partially_refunded"]);
      assert.equal(await committed(), held, "its stock is still committed: nothing was cancelled or restocked");
      await noViolations();
    });

    test("marking it refunded after the full refund cancels the order and gives its stock and discount back, keeps the hold, and no confirmation is ever sent", async () => {
      const before = await committed();
      const order = await heldOrder();
      assert.ok((await committed()) > before);
      await refundInStripe(order, Number(order.stripeAmountTotalMinor), "re_held");
      assert.deepEqual([(await orderOf(order.id)).financialStatus, (await orderOf(order.id)).status], ["refunded", "open"], "the refund is on the order; the person has not ended the hold yet");
      const after = await resolveHold(t.db, shop.orgId, order.id, { resolution: "refunded", ...ended });
      assert.deepEqual([after.status, after.holdResolution, after.financialStatus], ["cancelled", "refunded", "refunded"]);
      assert.ok(after.holdReason, "the hold stays: this order is not one to confirm");
      assert.equal(await committed(), before, "stock is back");
      const result = await deliverEmails(t.db, readyDeps(transport));
      assert.deepEqual([result.claimed, result.sent, result.skipped], [3, 2, 1], "the waiting confirmation is skipped; the refund and cancellation notices go out");
      assert.deepEqual(transport.sent.map(s => s.message.subject).sort(), [`Order #${order.number} was canceled`, `Refund for order #${order.number}`]);
      await noViolations();
    });

    test("a held order whose payment is still processing cannot be marked refunded: the success would land on a cancelled order", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], "shopper@example.com");
      await deliver(app, shop.orgId, stripeEvent("checkout.session.completed",
        sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor) + 113, email: "shopper@example.com", paymentIntent: "pi_test_slow", paymentStatus: "unpaid" })));
      const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripePaymentIntentId, "pi_test_slow")));
      assert.ok(order.holdReason);
      assert.equal(order.financialStatus, "pending");
      await assert.rejects(resolveHold(t.db, shop.orgId, order.id, { resolution: "refunded", ...ended }), (e) => e instanceof HoldError && e.status === 409 && /still processing/.test(e.message));
      assert.deepEqual([(await orderOf(order.id)).status, (await orderOf(order.id)).holdResolution], ["open", null]);
    });

    test("a held order that captured nothing and is not processing has nothing to refund, so it can be marked refunded", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], "shopper@example.com");
      await deliver(app, shop.orgId, stripeEvent("checkout.session.completed",
        sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: 0, email: "shopper@example.com", paymentIntent: "pi_test_zero" })));
      const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripePaymentIntentId, "pi_test_zero")));
      assert.deepEqual([order.holdReason !== null, order.capturedMinor], [true, 0n]);
      const after = await resolveHold(t.db, shop.orgId, order.id, { resolution: "refunded", ...ended });
      assert.deepEqual([after.status, after.holdResolution, after.capturedMinor], ["cancelled", "refunded", 0n]);
    });

    test("it needs an order that exists and is held", async () => {
      const order = await heldOrder();
      const unheld = await placeOrder("other@example.com", "pi_test_plain");
      const bad = async (ref: string, body: unknown, status: number) =>
        assert.rejects(resolveHold(t.db, shop.orgId, ref, body as never), (e) => e instanceof HoldError && e.status === status, JSON.stringify(body));
      await bad(String(unheld.number), { resolution: "released", ...ended }, 409);
      await bad("999999", { resolution: "released", ...ended }, 404);
      assert.equal((await t.db.select().from(orders).where(eq(orders.id, order.id)))[0].holdResolution, null);
    });
  });

  test("a refund the order cannot hold writes no row and sends nothing", async () => {
    await placeOrder();
    await refund("pi_test_1", 999_999);
    assert.deepEqual(await rowsOf("refunds/create"), []);
  });

  test("outside production only allowlisted addresses get mail; the rest are logged, skipped and never retried", async () => {
    await placeOrder("stranger@example.net", "pi_test_1");
    await placeOrder("Ada@Example.com", "pi_test_2");
    const deps = readyDeps(transport, { allowedRecipients: parseAllowlist("*@example.com, qa@example.org") });

    const lines: string[] = [];
    const restore = setLogSink((line) => lines.push(line));
    let result: Awaited<ReturnType<typeof deliverEmails>>;
    try { result = await deliverEmails(t.db, deps); } finally { restore(); }
    assert.deepEqual([result.claimed, result.sent, result.skipped], [2, 1, 1]);
    assert.deepEqual(transport.sent.map((s) => s.message.to), ["ada@example.com"]);
    // The skip is one structured log line with the recipient masked.
    assert.equal(lines.length, 1);
    const logged = JSON.parse(lines[0]);
    assert.deepEqual([logged.level, logged.event, logged.to], ["info", "email.skipped", "st***@example.net"]);
    assert.ok(!lines[0].includes("stranger"));
    const rows = await rowsOf("orders/create");
    const blocked = rows.find((r) => (r.payload as { email: string }).email === "stranger@example.net")!;
    assert.ok(blocked.deliveredAt, "done, so it is not retried");
    assert.match(blocked.lastError ?? "", /skipped: recipient is not on EMAIL_ALLOWED_RECIPIENTS/);
    assert.equal(transport.attempts.length, 1);
    assert.equal((await deliverEmails(t.db, deps, { now: new Date(Date.now() + 3_600_000) })).claimed, 0);
  });

  test("the allowlist rules: addresses and *@domain, any case, exact domain only; production sends to anyone", () => {
    const list = parseAllowlist(" *@Example.com, qa@example.org,not-an-entry, *, @x.com ,*@");
    assert.deepEqual(list, ["*@example.com", "qa@example.org"]);
    assert.ok(recipientAllowed(list, "Alex@example.COM"));
    assert.ok(recipientAllowed(list, "qa@example.org"));
    assert.ok(!recipientAllowed(list, "other@example.org"));
    assert.ok(!recipientAllowed(list, "alex@sub.example.com"));
    assert.ok(!recipientAllowed(list, "alex@example.com.evil.test"));
    assert.ok(!recipientAllowed([], "alex@example.com"), "no list means no mail outside production");
    assert.ok(recipientAllowed(null, "anyone@example.com"));

    assert.equal(isProduction({ VERCEL_ENV: "production" }), true);
    assert.equal(isProduction({ VERCEL_ENV: "preview", NODE_ENV: "production" }), false, "a preview build runs with NODE_ENV=production");
    assert.equal(isProduction({ VERCEL_ENV: "development" }), false);
    assert.equal(isProduction({}), false);
    // The same rule as the checkout's environment tag (environmentName): ARCHWAY_ENV first.
    assert.equal(isProduction({ ARCHWAY_ENV: "staging", VERCEL_ENV: "production" }), false, "a staging deployment on its own Vercel project is not production");
    assert.equal(isProduction({ ARCHWAY_ENV: "production" }), true);
    assert.equal(isProduction({ NODE_ENV: "production" }), false, "NODE_ENV says how the code was built, not where it runs");
    const staging = emailDepsFromEnv({ ARCHWAY_ENV: "staging", VERCEL_ENV: "production", EMAIL_ALLOWED_RECIPIENTS: "*@archway.example" });
    assert.deepEqual(staging.allowedRecipients, ["*@archway.example"]);
    assert.equal(emailDepsFromEnv({ ARCHWAY_ENV: "production" }).allowedRecipients, null);
    assert.equal(emailDepsFromEnv({ VERCEL_ENV: "production", EMAIL_ALLOWED_RECIPIENTS: "*@archwayai.com" }).allowedRecipients, null);
    assert.deepEqual(emailDepsFromEnv({ VERCEL_ENV: "preview", EMAIL_ALLOWED_RECIPIENTS: "*@archwayai.com" }).allowedRecipients, ["*@archwayai.com"]);
    assert.deepEqual(emailDepsFromEnv({}).allowedRecipients, []);
  });

  test("without EMAIL_FROM nothing is sent, nothing is claimed, and the order still goes through", async () => {
    await placeOrder();
    const noFrom = readyDeps(transport, { from: undefined });
    await assert.rejects(deliverEmails(t.db, noFrom), (error: Error) => error instanceof EmailNotConfigured && /EMAIL_FROM/.test(error.message));
    assert.equal(transport.attempts.length, 0);
    const [row] = await rowsOf("orders/create");
    assert.deepEqual([row.attempts, row.deliveredAt], [0, null]);

    const routes = emailRoutes(t.db, noFrom, "cron-secret");
    assert.equal((await routes.request("/internal/email/deliver")).status, 401);
    assert.equal((await routes.request("/internal/email/deliver", { headers: { authorization: "Bearer cron-secret" } })).status, 503);

    // Once EMAIL_FROM is set, the waiting row goes out.
    assert.equal((await deliverEmails(t.db, readyDeps(transport))).sent, 1);
  });

  test("with nothing set, the default log provider records one line per order and sends nothing", async () => {
    await placeOrder("ada@example.com");
    const lines: string[] = [];
    const restore = setLogSink((line) => lines.push(line));
    try {
      const deps = emailDepsFromEnv({ EMAIL_ALLOWED_RECIPIENTS: "*@example.com" });
      assert.equal(deps.from, undefined);
      assert.deepEqual(await deliverEmails(t.db, deps), { claimed: 1, sent: 1, skipped: 0, failed: 0 });
    } finally {
      restore();
    }
    assert.equal(lines.length, 1);
    const logged = JSON.parse(lines[0]);
    assert.deepEqual([logged.event, logged.to, logged.subject], ["email.log_only", "ad***@example.com", undefined]);
    assert.ok((await rowsOf("orders/create"))[0].deliveredAt);
  });

  test("one outbox row with a malformed order id does not stop the other emails", async () => {
    await placeOrder("ada@example.com");
    // An order that waits for its payment makes the claim query compare ids as numbers; without one the comparison is never run.
    const waiting = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }], [], "bo@example.com");
    await deliver(app, shop.orgId, stripeEvent("checkout.session.completed",
      sessionObject({ checkoutId: waiting.checkout.id, orgId: shop.orgId, sessionId: waiting.sessionId, amountTotal: Number(waiting.checkout.totalMinor), paymentStatus: "unpaid", email: "bo@example.com", paymentIntent: "pi_test_9" })));
    await t.db.insert(outbox).values({ orgId: shop.orgId, id: crypto.randomUUID(), topic: "orders/create", payload: { id: "not-a-number" } });
    await t.db.insert(outbox).values({ orgId: shop.orgId, id: crypto.randomUUID(), topic: "refunds/create", payload: { id: "12abc" } });
    const result = await deliverEmails(t.db, readyDeps(transport));
    assert.deepEqual([result.claimed, result.sent, result.failed], [3, 1, 2], "the bad rows fail and are retried later; the good one is sent");
    assert.deepEqual(transport.sent.map((s) => s.message.to), ["ada@example.com"]);
  });

  test("a refund notice still goes out for a cancelled order; a confirmation does not", async () => {
    const order = await placeOrder();
    await refund("pi_test_1", 400);
    await t.db.update(orders).set({ status: "cancelled" }).where(and(eq(orders.orgId, shop.orgId), eq(orders.id, order.id)));
    const result = await deliverEmails(t.db, readyDeps(transport));
    assert.deepEqual([result.claimed, result.sent, result.skipped], [2, 1, 1]);
    assert.match(transport.sent[0].message.subject, /^Refund for order/);
  });

  test("settings: the default provider only logs, and a bad provider or missing key is reported, not thrown at startup", () => {
    assert.equal(emailDepsFromEnv({ EMAIL_FROM: "a@b.co" }).transport?.name, "log");
    assert.equal(emailDepsFromEnv({ EMAIL_FROM: "a@b.co", EMAIL_PROVIDER: "resend", RESEND_API_KEY: "re_x" }).transport?.name, "resend");
    assert.equal(emailDepsFromEnv({ EMAIL_FROM: "a@b.co", EMAIL_PROVIDER: "smtp", SMTP_HOST: "email-smtp.us-east-1.amazonaws.com" }).transport?.name, "smtp");
    assert.match(emailDepsFromEnv({ EMAIL_PROVIDER: "resend" }).problem ?? "", /RESEND_API_KEY/);
    assert.match(emailDepsFromEnv({ EMAIL_PROVIDER: "smtp" }).problem ?? "", /SMTP_HOST/);
    assert.match(emailDepsFromEnv({ EMAIL_PROVIDER: "smtp", SMTP_HOST: "h", SMTP_SECURITY: "ssl" }).problem ?? "", /SMTP_SECURITY/);
    assert.match(emailDepsFromEnv({ EMAIL_PROVIDER: "sendgrid" }).problem ?? "", /resend, smtp or log/);
    assert.match(emailDepsFromEnv({ EMAIL_FROM: "a@b.co\nBcc: x@y.z" }).problem ?? "", /one line/);
  });

  describe("delivery starts after every commit that queued mail", () => {
    const inlineApp = (closeBudgetMs?: number) => new Hono().route("/", checkoutRoutes(t.db, fakeDeps(stripe))).route("/", webhookRoutes(t.db, fakeDeps(stripe), readyDeps(transport), { closeBudgetMs }));
    /** A cart whose first checkout expired before its payment arrived, and whose second checkout is open with a session. */
    const lateAndNewer = async (inline: Hono) => {
      const c = await beginCheckout(inline, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], "ada@example.com");
      await t.db.update(checkouts).set({ status: "expired" }).where(eq(checkouts.id, c.checkout.id));
      assert.ok([200, 303].includes((await inline.request(`/checkout/${c.cart.token}?key=${c.cart.key}`)).status));
      const [newer] = await t.db.select().from(checkouts).where(and(eq(checkouts.cartId, c.cart.id), eq(checkouts.status, "open")));
      assert.ok(newer?.stripeSessionId);
      const paid = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), email: "ada@example.com" }));
      return { c, newer, paid };
    };

    test("a sibling closure that never answers does not hold up the response or the confirmation: closing is bounded, mail starts first", { timeout: 15_000 }, async () => {
      const inline = inlineApp(100);
      const { newer, paid } = await lateAndNewer(inline);
      const asked: (number | undefined)[] = [];
      stripe.expireSession = (async (_id: string, options?: { timeoutMs?: number }) => { asked.push(options?.timeoutMs); await new Promise(() => {}); }) as never;
      const res = await deliver(inline, shop.orgId, paid);
      assert.equal(res.status, 200, "the order is recorded and the webhook answered although Stripe never did");
      await settleBackgroundEmails();
      assert.equal(transport.sent.length, 1, "the confirmation went out");
      assert.equal(asked.length, 1);
      assert.ok(asked[0] !== undefined && asked[0] <= 100, "the Stripe call itself was given what is left of the budget");
      const [row] = await t.db.select().from(checkouts).where(eq(checkouts.id, newer.id));
      assert.deepEqual([row.status, row.closeRequestedAt !== null], ["open", true], "the sibling stays marked, with its hold, for the sweeper");
    });

    test("a redelivered webhook whose receipt was already processed still starts delivery of what is queued", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], "ada@example.com");
      const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), email: "ada@example.com" }));
      assert.equal((await deliver(app, shop.orgId, event)).status, 200); // this process had no mailer, or died before it started: the row waits
      assert.equal(transport.sent.length, 0);
      const res = await deliver(inlineApp(), shop.orgId, event);
      assert.deepEqual(await res.json(), { received: true, receipt: "duplicate" });
      await settleBackgroundEmails();
      assert.equal(transport.sent.length, 1);
    });
  });

  test("a Stripe webhook sends the confirmation right after it commits, and a down provider does not fail the webhook", async () => {
    const deps = readyDeps(transport);
    const inline = new Hono().route("/", checkoutRoutes(t.db, fakeDeps(stripe))).route("/", webhookRoutes(t.db, fakeDeps(stripe), deps));
    transport.failNext = 1;
    const c = await beginCheckout(inline, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], "ada@example.com");
    const res = await deliver(inline, shop.orgId, stripeEvent("checkout.session.completed",
      sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), email: "ada@example.com" })));
    assert.equal(res.status, 200, "the order is recorded whatever the mail provider does");
    // Wait for the inline job to finish, failure write included. Waiting for the send to start left that write racing with the
    // test's own update of next_attempt_at below, which made this test fail about one run in twenty-five.
    await settleBackgroundEmails();
    assert.equal(transport.attempts.length, 1);
    assert.equal(transport.sent.length, 0);

    // The backstop (the cron route) picks the row up once its backoff has passed.
    const routes = emailRoutes(t.db, readyDeps(transport), "cron-secret");
    await t.db.update(outbox).set({ nextAttemptAt: new Date(Date.now() - 1000) }).where(eq(outbox.orgId, shop.orgId));
    const cron = await routes.request("/internal/email/deliver", { method: "POST", headers: { authorization: "Bearer cron-secret" } });
    assert.deepEqual(await cron.json(), { claimed: 1, sent: 1, skipped: 0, failed: 0 });
    assert.deepEqual(transport.sent.map((s) => s.message.to), ["ada@example.com"]);
    await deliverEmailsInBackground(t.db, deps);
    assert.equal(transport.sent.length, 1);
  });

  test("email rows and storefront rows are separate: each deliverer leaves the other's rows alone", async () => {
    await placeOrder();
    await refund("pi_test_1", 400);
    await t.db.insert(outbox).values({ orgId: shop.orgId, id: crypto.randomUUID(), topic: "products/update", payload: { id: 1 } });
    const fetched: string[] = [];
    await deliverOutbox(t.db, { url: "http://store.test/hook", secret: "s", shopDomain: "x" }, { fetch: async (url) => { fetched.push(String(url)); return new Response(null, { status: 200 }); } });
    assert.equal(fetched.length, 1);
    const email = await deliverEmails(t.db, readyDeps(transport));
    assert.equal(email.claimed, 2);
    const rows = await t.db.select().from(outbox).where(eq(outbox.orgId, shop.orgId));
    // orders/paid, orders/risk_assessment_changed and the fulfilment orders' routing event are for the webhook subscriptions and the server-events dispatcher: neither deliverer here touches it.
    assert.deepEqual(rows.map((r) => [r.topic, r.deliveredAt !== null]).sort(), [["fulfillment_orders/order_routing_complete", false], ["orders/create", true], ["orders/paid", false], ["orders/risk_assessment_changed", false], ["products/update", true], ["refunds/create", true]]);
  });

  /** An order whose payment has not settled: Stripe says the session is complete but unpaid (an async payment method). */
  async function placeUnpaidOrder() {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], "ada@example.com");
    const session = (over: Partial<Parameters<typeof sessionObject>[0]> = {}) =>
      sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), email: "ada@example.com", ...over });
    await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", session({ paymentStatus: "unpaid" })));
    const [order] = await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId));
    assert.equal(order.financialStatus, "pending");
    return { order, session };
  }

  test("a confirmation waits while payment is pending, untouched, and goes out once when the payment succeeds", async () => {
    const { session } = await placeUnpaidOrder();
    const far = new Date(Date.now() + 3 * 3_600_000);
    assert.deepEqual(await deliverEmails(t.db, readyDeps(transport), { now: far }), { claimed: 0, sent: 0, skipped: 0, failed: 0 });
    const [waiting] = await rowsOf("orders/create");
    assert.deepEqual([waiting.attempts, waiting.deliveredAt, waiting.lastError], [0, null, null], "no attempt counted, nothing marked");
    assert.equal(transport.attempts.length, 0);

    await deliver(app, shop.orgId, stripeEvent("checkout.session.async_payment_succeeded", session()));
    const results = await Promise.all([deliverEmails(t.db, readyDeps(transport)), deliverEmails(t.db, readyDeps(transport))]);
    assert.equal(results.reduce((n, r) => n + r.sent, 0), 2);
    assert.ok(transport.sent.every(({ message }) => message.to === "ada@example.com"));
    assert.equal(transport.sent.filter(({ message }) => /confirmed/.test(message.subject)).length, 1);
    assert.equal(transport.sent.filter(({ message }) => /Payment cleared/.test(message.subject)).length, 1);
    assert.equal((await rowsOf("orders/create"))[0].attempts, 1);
  });

  test("the payment webhook that settles the order sends the confirmation right away", async () => {
    const inline = new Hono().route("/", checkoutRoutes(t.db, fakeDeps(stripe))).route("/", webhookRoutes(t.db, fakeDeps(stripe), readyDeps(transport)));
    const c = await beginCheckout(inline, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], "ada@example.com");
    const session = (over: Partial<Parameters<typeof sessionObject>[0]> = {}) =>
      sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), email: "ada@example.com", ...over });
    await deliver(inline, shop.orgId, stripeEvent("checkout.session.completed", session({ paymentStatus: "unpaid" })));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(transport.attempts.length, 0, "unpaid: nothing sent");
    await deliver(inline, shop.orgId, stripeEvent("checkout.session.async_payment_succeeded", session()));
    await waitFor(() => transport.sent.length === 2);
  });

  test("a held order (its payment did not match) sends no confirmation, counts no attempt, and sends once a person clears the hold", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], "ada@example.com");
    await deliver(app, shop.orgId, stripeEvent("checkout.session.completed",
      sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor) + 113, email: "ada@example.com" })));
    const [held] = await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId));
    assert.match(held.holdReason ?? "", /Stripe charged/);
    assert.deepEqual(await deliverEmails(t.db, readyDeps(transport)), { claimed: 0, sent: 0, skipped: 0, failed: 0 });
    assert.deepEqual([transport.attempts.length, (await rowsOf("orders/create"))[0].attempts], [0, 0]);

    await t.db.update(orders).set({ holdReason: null, updatedAt: new Date() }).where(eq(orders.id, held.id));
    assert.deepEqual(await deliverEmails(t.db, readyDeps(transport)), { claimed: 1, sent: 1, skipped: 0, failed: 0 });
  });

  test("a payment that fails sends no confirmation and the row is marked skipped", async () => {
    const { session } = await placeUnpaidOrder();
    await deliver(app, shop.orgId, stripeEvent("checkout.session.async_payment_failed", session()));
    const result = await deliverEmails(t.db, readyDeps(transport));
    assert.deepEqual([result.claimed, result.sent, result.skipped, result.failed], [2, 1, 1, 0]);
    assert.match(transport.sent[0].message.subject, /did not clear/);
    const [row] = await rowsOf("orders/create");
    assert.ok(row.deliveredAt);
    assert.match(row.lastError ?? "", /skipped: order was cancelled/);
  });

  test("the 7-day cutoff counts from the payment for a confirmation that waited, and from creation otherwise", async () => {
    const { session } = await placeUnpaidOrder();
    const day = 24 * 3_600_000;
    await t.db.update(outbox).set({ createdAt: new Date(Date.now() - 10 * day) }).where(eq(outbox.orgId, shop.orgId)); // waited 10 days
    await deliver(app, shop.orgId, stripeEvent("checkout.session.async_payment_succeeded", session()));
    await t.db.update(orders).set({ updatedAt: new Date() }).where(eq(orders.orgId, shop.orgId)); // paid just now
    assert.equal((await deliverEmails(t.db, readyDeps(transport))).sent, 2);

    // An order that was paid long ago and never got its email is past the cutoff.
    shop = await seedShop(t.db, { stockA: 5 });
    await placeOrder();
    await t.db.update(outbox).set({ createdAt: new Date(Date.now() - 10 * day) }).where(eq(outbox.orgId, shop.orgId));
    await t.db.update(orders).set({ updatedAt: new Date(Date.now() - 10 * day) }).where(eq(orders.orgId, shop.orgId));
    assert.equal((await deliverEmails(t.db, readyDeps(transport))).claimed, 0);
  });

  test("a cancelled order gets no confirmation", async () => {
    const order = await placeOrder();
    await t.db.update(orders).set({ status: "cancelled" }).where(and(eq(orders.orgId, shop.orgId), eq(orders.id, order.id)));
    const result = await deliverEmails(t.db, readyDeps(transport));
    assert.deepEqual([result.sent, result.skipped], [0, 1]);
    assert.equal(transport.attempts.length, 0);
  });
});

async function waitFor(condition: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("templates", () => {
  const base: OrderMail = {
    shopName: "Shop", number: 1001, currency: "CAD",
    lines: [{ title: "Tee", variantTitle: "Large", quantity: 2, unitMinor: 1000n }],
    discounts: [], subtotalMinor: 2000n, discountMinor: 0n, shippingMinor: 500n, taxMinor: 0n, totalMinor: 2500n,
    shippingAddress: null, thanksUrl: "http://archway.test/orders/thanks?session_id=cs_1",
  };

  test("hostile names are escaped in the HTML part and cannot add a header line to the subject", () => {
    const evil = `<script>alert("x")</script>`;
    const { html, text, subject } = renderOrderConfirmation({
      ...base,
      shopName: `Shop "&" <b>bold</b>`,
      lines: [{ title: evil, variantTitle: `<img src=x onerror=alert(1)>`, quantity: 1, unitMinor: 1000n }],
      discounts: [{ code: `'><svg onload=alert(2)>`, amountMinor: 100n }], discountMinor: 100n,
      shippingAddress: mailingAddress({ name: `Ada <i>L</i>`, address1: `1 "Main" & St`, address2: `<u>`, city: "Toronto", provinceCode: "ON", zip: "M5V", countryCode: "CA" }),
      thanksUrl: `http://archway.test/orders/thanks?session_id="><script>x</script>`,
    });
    for (const raw of ["<script", "<img", "<svg", "<b>", "<i>", "<u>", 'onerror=alert(1)>', `"><script`]) assert.ok(!html.includes(raw), `html must not contain ${raw}`);
    for (const escaped of ["&lt;script&gt;", "&lt;img src=x onerror=alert(1)&gt;", "&lt;svg onload=alert(2)&gt;", "&quot;&amp;&quot;", "1 &quot;Main&quot; &amp; St", "&quot;&gt;&lt;script&gt;"]) {
      assert.ok(html.includes(escaped), `html should contain ${escaped}`);
    }
    assert.ok(text.includes(evil), "the text part is plain text and keeps the characters as they are");
    assert.ok(!/[\r\n]/.test(subject));
    const crlf = renderRefundNotice({ shopName: "S\r\nBcc: x@y.z", number: 7, currency: "CAD", refundMinor: 100n, refundedTotalMinor: 100n, orderTotalMinor: 500n, thanksUrl: "u" });
    assert.ok(!/[\r\n]/.test(crlf.subject));
    assert.ok(!crlf.html.includes("<script"));
  });

  test("an order with no discount, no variant title and no address leaves those parts out", () => {
    const { html, text } = renderOrderConfirmation({ ...base, lines: [{ title: "Mug", variantTitle: "Default Title", quantity: 1, unitMinor: 1500n }] });
    assert.ok(!/Discount/.test(html + text));
    assert.ok(!/Default Title/.test(html + text));
    assert.ok(!/Shipping address/.test(html + text));
    assert.match(html, /<html lang="en">/);
    assert.match(html, /<th scope="col"/);
  });

  test("a line's visible properties show under the variant, escaped in HTML and as they are in text; hidden ones never show", () => {
    const attributes = [
      { key: "Character", value: `Conrad <script>x</script>` }, { key: "_avatarId", value: "av_hidden" }, { key: "Blank", value: " " }, { key: "Character", value: "Grandpa" },
    ];
    const order = renderOrderConfirmation({ ...base, lines: [{ ...base.lines[0], attributes }] });
    assert.ok(order.html.includes(`Large</span><br><span style="color:#4a4a4a;">Character: Conrad &lt;script&gt;x&lt;/script&gt;</span><br><span style="color:#4a4a4a;">Character: Grandpa</span><br><span style="color:#4a4a4a;">Quantity: 2</span>`), order.html);
    assert.ok(order.text.includes("- Tee (Large), quantity 2: $20.00 CAD\n  Character: Conrad <script>x</script>\n  Character: Grandpa\n"), order.text);
    const ship = { shopName: "Shop", number: 1001, trackingCompany: null, trackingNumber: "1Z", trackingUrl: null };
    const shipped = renderShippingConfirmation({ ...ship, items: [{ title: "Tee", variantTitle: "Large", quantity: 2, attributes }] });
    assert.ok(shipped.html.includes(`Large</span><br><span style="color:#4a4a4a;">Character: Conrad &lt;script&gt;x&lt;/script&gt;</span><br><span style="color:#4a4a4a;">Character: Grandpa</span></td>`), shipped.html);
    assert.ok(shipped.text.includes("- Tee (Large), quantity 2\n  Character: Conrad <script>x</script>\n  Character: Grandpa\n"), shipped.text);
    for (const part of [order.html, order.text, shipped.html, shipped.text]) assert.ok(!part.includes("av_hidden") && !part.includes("_avatarId") && !part.includes("Blank:"));

    const hiddenOnly = [{ key: "_avatarId", value: "av_hidden" }, { key: "Blank", value: "" }];
    assert.deepEqual(renderOrderConfirmation({ ...base, lines: [{ ...base.lines[0], attributes: hiddenOnly }] }), renderOrderConfirmation(base), "no visible property: the same mail as before");
    const plainItems = [{ title: "Tee", variantTitle: "Large", quantity: 2 }];
    assert.deepEqual(renderShippingConfirmation({ ...ship, items: [{ ...plainItems[0], attributes: hiddenOnly }] }), renderShippingConfirmation({ ...ship, items: plainItems }));
  });

  test("money keeps the currency's decimals and always names the currency", () => {
    assert.equal(formatMoney(4100n, "CAD"), "$41.00 CAD");
    assert.equal(formatMoney(1234567n, "USD"), "$12,345.67 USD");
    assert.equal(formatMoney(5000n, "JPY"), "¥5,000 JPY");
    assert.equal(formatMoney(5n, "CAD"), "$0.05 CAD");
    assert.equal(esc(`a&b<c>"d'`), "a&amp;b&lt;c&gt;&quot;d&#39;");
    assert.deepEqual(addressLines(null), []);
    assert.deepEqual(addressLines(mailingAddress({ name: "A", city: "T" })), ["A", "T"]);
    assert.deepEqual(addressLines(mailingAddress({ name: "Ada", address1: "1 Main", city: "Toronto", provinceCode: "on", zip: "M5V", countryCode: "ca" })), ["Ada", "1 Main", "Toronto, ON M5V", "CA"]);
  });
});
