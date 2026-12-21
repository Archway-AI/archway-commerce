import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { beforeEach, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { stripePort } from "../checkout/stripe.ts";
import type { CheckoutSession } from "../checkout/stripe.ts";
import { sweepExpiredCheckouts } from "../checkout/sweep.ts";
import { deliver, fakeDeps, sessionObject, stripeEvent, testApp, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { checkouts } from "../db/schema.ts";
import { randomUUIDv7 } from "node:crypto";
import { writeCart } from "../cart/cart.ts";
import { withTx } from "../db/client.ts";
import { codeHash, issueGiftCard } from "../giftcards/store.ts";
import { createApp } from "../server.ts";
import { isRecoveryEvent, recoverCheckout, RecoverError } from "./recover.ts";
import { RecoveryStripe, asAdmin, asCron, opsDeps, recoveryFixture } from "./recovery-test-support.ts";

describe("recovery tools", () => {
  const { current, begin, ordersOf, eventsOf, deps, noViolations } = recoveryFixture();
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: RecoveryStripe;
  let app: ReturnType<typeof testApp>;
  beforeEach(() => { ({ t, shop, stripe, app } = current()); });

  // ---- b. recover ---------------------------------------------------------------------------------------------------------------------

  describe("b. recover a paid checkout that has no order", () => {
    test("creates the order from the session Stripe returns, paid in full, with the stock committed and the checkout completed", async () => {
      const c = await begin(2);
      stripe.pay(c, shop.orgId);
      const result = await recoverCheckout(t.db, deps(), shop.orgId, c.checkout.id);
      assert.equal(result.outcome, "created");
      const [order] = await ordersOf();
      assert.equal(result.order.id, order.id);
      assert.deepEqual([order.financialStatus, order.capturedMinor, order.stripePaymentIntentId, order.stripeCheckoutSessionId], ["paid", c.checkout.totalMinor, `pi_${c.sessionId}`, c.sessionId]);
      assert.equal(order.holdReason, null);
      const [checkout] = await t.db.select().from(checkouts).where(eq(checkouts.id, c.checkout.id));
      assert.equal(checkout.status, "completed");
      const { rows: [level] } = await t.pool.query("select on_hand, committed, reserved from base.cm__inventory_levels where variant_id = $1", [shop.B.id]);
      assert.deepEqual([level.committed, level.reserved], [2, 0]);
      const [event] = await eventsOf();
      assert.deepEqual([event.eventId, event.type, event.processedAt !== null], [`evt_recover_${c.sessionId}`, "checkout.session.async_payment_succeeded", true], "the recovery is on record as an event, of the type that settles whatever order exists");
      assert.equal(isRecoveryEvent(event.payload), true, "and marked as a recovery, not as something Stripe sent");
      await noViolations();
    });

    test("is idempotent: a second call returns the order and neither asks Stripe nor makes another", async () => {
      const c = await begin();
      stripe.pay(c, shop.orgId);
      const first = await recoverCheckout(t.db, deps(), shop.orgId, c.checkout.id);
      stripe.retrieved.length = 0;
      const second = await recoverCheckout(t.db, deps(), shop.orgId, c.checkout.id);
      assert.deepEqual([second.outcome, second.order.id], ["already_ordered", first.order.id]);
      assert.deepEqual(stripe.retrieved, []);
      assert.equal((await ordersOf()).length, 1);
    });

    test("three calls at once make exactly one order", async () => {
      const c = await begin();
      stripe.pay(c, shop.orgId);
      const results = await Promise.all([1, 2, 3].map(() => recoverCheckout(t.db, deps(), shop.orgId, c.checkout.id)));
      assert.equal(results.filter((r) => r.outcome === "created").length, 1);
      assert.equal(new Set(results.map((r) => r.order.id)).size, 1);
      assert.equal((await ordersOf()).length, 1);
    });

    test("accepts the Stripe session id the sweep prints in place of the checkout id", async () => {
      const c = await begin();
      stripe.pay(c, shop.orgId);
      const result = await recoverCheckout(t.db, deps(), shop.orgId, c.sessionId);
      assert.equal(result.outcome, "created");
      assert.equal((await ordersOf()).length, 1);
    });

    const refused = async (c: Awaited<ReturnType<typeof begin>>, status: number, message: RegExp, d = deps(), id = c.checkout.id) => {
      await assert.rejects(recoverCheckout(t.db, d, shop.orgId, id), (e: unknown) => e instanceof RecoverError && e.status === status && message.test(e.message), `${status} ${message}`);
      assert.equal((await ordersOf()).length, 0, "no order");
      assert.deepEqual(await eventsOf(), [], "nothing stored");
    };

    test("no order unless Stripe says the session is complete and paid", async () => {
      const open = await begin();
      await refused(open, 409, /not complete/);
      const delayed = await begin();
      stripe.pay(delayed, shop.orgId, { paymentStatus: "unpaid" });
      await refused(delayed, 409, /unpaid/);
      const expired = await begin();
      stripe.sessions.get(expired.sessionId)!.status = "expired";
      await refused(expired, 409, /not complete/);
      const free = await begin();
      stripe.pay(free, shop.orgId, { paymentStatus: "no_payment_required" });
      await refused(free, 409, /no_payment_required/);
    });

    describe("M3: a zero-due checkout paid entirely by gift card", () => {
      /** A checkout whose whole total is covered by a gift card hold: Stripe's session is for 0. */
      const giftFunded = async (cardMinor = 5000, code = "RECOVER-CARD-00001") => {
        await withTx(t.db, (tx) => issueGiftCard(tx, shop.orgId, {
          initialMinor: cardMinor, currency: "CAD", codeSha256: codeHash(code.replace(/-/g, "")), lastCharacters: code.replace(/-/g, "").slice(-4), expiresAt: null, note: null,
        }, "test", randomUUIDv7()));
        const { cart, userErrors } = await writeCart(shop.ctx, { kind: "create", input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }], giftCardCodes: [code], buyerIdentity: { email: "gift@example.com" } } });
        assert.ok(cart, JSON.stringify(userErrors));
        const res = await app.request(`/checkout/${cart.credentials.token}?key=${cart.credentials.key}`);
        assert.ok(res.status === 200 || res.status === 303, String(res.status));
        const [checkout] = await t.db.select().from(checkouts).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.cartId, cart.cart.id)));
        assert.equal(checkout.giftCardMinor, checkout.totalMinor, "the card covers the whole total");
        return { checkout, sessionId: checkout.stripeSessionId! };
      };
      const payZero = (c: Awaited<ReturnType<typeof giftFunded>>) => stripe.pay({ checkout: { id: c.checkout.id, totalMinor: 0n }, sessionId: c.sessionId }, shop.orgId, { paymentStatus: "no_payment_required", amountTotal: 0, paymentIntent: null, email: "gift@example.com" });

      test("recovery makes the paid order, commits the card and the stock, like the lost webhook would have", async () => {
        const c = await giftFunded();
        payZero(c);
        const result = await recoverCheckout(t.db, deps(), shop.orgId, c.checkout.id);
        assert.equal(result.outcome, "created");
        const [order] = await ordersOf();
        assert.deepEqual([order.financialStatus, order.capturedMinor, order.holdReason], ["paid", c.checkout.totalMinor, null]);
        const entries = (await t.pool.query("select kind from base.cm__gift_card_ledger where org_id=$1 and ref_id=$2 order by id", [shop.orgId, c.checkout.id])).rows.map((r) => r.kind);
        assert.ok(entries.includes("commit") && !entries.includes("release"), entries.join());
        assert.deepEqual((await recoverCheckout(t.db, deps(), shop.orgId, c.checkout.id)).outcome, "already_ordered");
        assert.equal((await ordersOf()).length, 1);
        assert.deepEqual(formatViolations(await checkInvariants(t.pool)), "");
      });

      test("zero due with no gift card behind it is still refused, and so is a session that says zero while the checkout asked for money", async () => {
        const plain = await begin();
        stripe.pay(plain, shop.orgId, { paymentStatus: "no_payment_required", amountTotal: 0, paymentIntent: null });
        await assert.rejects(recoverCheckout(t.db, deps(), shop.orgId, plain.checkout.id), (e: unknown) => e instanceof RecoverError && e.status === 409 && /no_payment_required/.test(e.message));
        const gift = await giftFunded(5000, "RECOVER-CARD-00002");
        stripe.pay({ checkout: { id: gift.checkout.id, totalMinor: 0n }, sessionId: gift.sessionId }, shop.orgId, { paymentStatus: "no_payment_required", amountTotal: 700, paymentIntent: null });
        await assert.rejects(recoverCheckout(t.db, deps(), shop.orgId, gift.checkout.id), (e: unknown) => e instanceof RecoverError && e.status === 409);
        assert.deepEqual(await ordersOf(), []);
      });

      test("a checkout that no longer records the gift tender cannot be recovered as paid", async () => {
        const c = await giftFunded(5000, "RECOVER-CARD-00003");
        await t.pool.query("update base.cm__checkouts set gift_card_minor = 0 where org_id=$1 and id=$2", [shop.orgId, c.checkout.id]);
        payZero(c);
        await assert.rejects(recoverCheckout(t.db, deps(), shop.orgId, c.checkout.id), (e: unknown) => e instanceof RecoverError && e.status === 409);
        assert.deepEqual(await ordersOf(), []);
      });
    });

    test("refuses a session that names another checkout, a checkout with no session, an unknown checkout and a missing Stripe", async () => {
      const c = await begin();
      const other = await begin();
      stripe.pay(c, shop.orgId, { checkoutId: other.checkout.id });
      await refused(c, 409, /names checkout/);
      const bare = await begin();
      await t.db.update(checkouts).set({ stripeSessionId: null }).where(eq(checkouts.id, bare.checkout.id));
      await refused(bare, 409, /no Stripe session/);
      await assert.rejects(recoverCheckout(t.db, deps(), shop.orgId, randomUUID()), (e: unknown) => e instanceof RecoverError && e.status === 404);
      await assert.rejects(recoverCheckout(t.db, deps(), shop.orgId, "not-an-id"), (e: unknown) => e instanceof RecoverError && e.status === 400);
      const paid = await begin();
      stripe.pay(paid, shop.orgId);
      await refused(paid, 503, /Stripe is not configured/, { ...deps(), stripe: undefined });
    });

    test("a Stripe that fails, or a client that returns only part of the session, is an error, not an order", async () => {
      const c = await begin();
      stripe.pay(c, shop.orgId);
      stripe.failRetrieve = true;
      await refused(c, 502, /could not be read/);
      stripe.failRetrieve = false;
      stripe.full.delete(c.sessionId); // the three-field answer of the narrow test double
      await refused(c, 502, /partial session/);
    });

    for (const mode of [true, undefined]) {
      test(`a retrieved session with livemode ${mode} is refused on this test-mode server`, async () => {
        const c = await begin();
        stripe.pay(c, shop.orgId);
        stripe.full.get(c.sessionId)!.livemode = mode;
        await refused(c, 409, /mode/);
      });
    }

    test("a shopper who is charged a different amount gets the order, held for a person, like a webhook would make it", async () => {
      const c = await begin();
      stripe.pay(c, shop.orgId, { amountTotal: Number(c.checkout.totalMinor) + 100 });
      const { order } = await recoverCheckout(t.db, deps(), shop.orgId, c.checkout.id);
      const [row] = await ordersOf();
      assert.equal(row.id, order.id);
      assert.match(row.holdReason ?? "", /Stripe charged/);
    });

    test("the real stripe-node client returns the whole session from retrieve, which is what recovery reads", async () => {
      const c = await begin();
      const body = { ...sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: 123, paymentIntent: "pi_wire" }), status: "complete", livemode: false };
      const requests: string[] = [];
      const server = createServer((req, res) => { requests.push(`${req.method} ${req.url}`); res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const port = stripePort("sk_test_unused", { host: "127.0.0.1", port: (server.address() as AddressInfo).port, protocol: "http" });
        const session = (await port.retrieveSession(c.sessionId, { timeoutMs: 2_000, retries: 0 })) as unknown as CheckoutSession;
        assert.deepEqual(requests, [`GET /v1/checkout/sessions/${c.sessionId}`]);
        assert.equal(session.metadata?.checkout_id, c.checkout.id);
        assert.equal(session.payment_intent, "pi_wire");
        assert.equal(session.customer_details?.email, "Shopper@Example.com");
        assert.equal(session.amount_total, 123);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  // ---- the route ----------------------------------------------------------------------------------------------------------------------

  describe("POST /admin/v1/orgs/:orgId/checkouts/:id/recover", () => {
    const server = (checkout = fakeDeps(stripe)) => createApp(t.db, checkout, opsDeps());
    const post = (a: Awaited<ReturnType<typeof server>>, id: string, headers: Record<string, string> = asAdmin, org: string = shop.orgId) =>
      a.request(`/admin/v1/orgs/${org}/checkouts/${id}/recover`, { method: "POST", headers });

    test("401 without the admin token; the cron secret does not open it", async () => {
      const c = await begin();
      stripe.pay(c, shop.orgId);
      const a = await server();
      assert.equal((await post(a, c.checkout.id, {})).status, 401);
      assert.equal((await post(a, c.checkout.id, asCron)).status, 401);
      assert.equal((await ordersOf()).length, 0);
    });

    test("201 with the order when it creates one, 200 with the same order when it already exists, and the refusals keep their status", async () => {
      const c = await begin();
      stripe.pay(c, shop.orgId);
      const a = await server();
      const created = await post(a, c.checkout.id);
      assert.equal(created.status, 201);
      const body = await created.json() as { outcome: string; order: { id: string; number: number; financialStatus: string } };
      assert.deepEqual([body.outcome, body.order.financialStatus], ["created", "paid"]);
      const again = await post(a, c.sessionId);
      assert.equal(again.status, 200);
      assert.deepEqual(await again.json(), { ...body, outcome: "already_ordered" });
      const open = await begin();
      assert.equal((await post(a, open.checkout.id)).status, 409);
      assert.equal((await post(a, randomUUID())).status, 404);
      assert.equal((await post(a, c.checkout.id, asAdmin, "nope" as never)).status, 401, "a key belongs to a shop: a path with no shop has no key");
      assert.equal((await post(await server({ ...fakeDeps(stripe), stripe: undefined }), open.checkout.id)).status, 503);
      assert.equal((await ordersOf()).length, 1);
    });
  });

  // ---- the drill ----------------------------------------------------------------------------------------------------------------------

  describe("lost-webhook drill", () => {
    test("a shopper pays, the webhook never arrives: the sweep reports it, recovery makes one order, and neither a second recovery nor the late webhook makes another", async () => {
      const c = await begin(2);
      stripe.pay(c, shop.orgId); // paid at Stripe; nothing delivered
      assert.equal((await ordersOf()).length, 0);

      // The checkout's hold lapses. The sweep asks Stripe, finds the session paid, keeps the hold and reports it.
      await t.pool.query("update base.cm__checkouts set expires_at = now() - interval '1 minute' where id = $1", [c.checkout.id]);
      const swept = await sweepExpiredCheckouts(t.db, { stripe });
      assert.deepEqual(swept.paid, [c.sessionId]);
      assert.equal(swept.released, 0);
      assert.equal((await ordersOf()).length, 0);
      assert.equal((await t.db.select().from(checkouts).where(eq(checkouts.id, c.checkout.id)))[0].status, "open", "the hold stays");

      // The operator recovers the session id the sweep printed, over HTTP.
      const a = await createApp(t.db, fakeDeps(stripe), opsDeps());
      const recover = () => a.request(`/admin/v1/orgs/${shop.orgId}/checkouts/${swept.paid[0]}/recover`, { method: "POST", headers: asAdmin });
      assert.equal((await recover()).status, 201);
      assert.equal((await ordersOf()).length, 1, "exactly one order after recovery");
      assert.equal((await recover()).status, 200);
      assert.equal((await ordersOf()).length, 1, "and after a second recovery");

      // Stripe finally delivers the webhook it had lost.
      const late = await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: `pi_${c.sessionId}` })));
      assert.equal(late.status, 200);
      const [order, ...rest] = await ordersOf();
      assert.deepEqual([rest.length, order.financialStatus, order.capturedMinor], [0, "paid", c.checkout.totalMinor], "exactly one order after the late webhook");
      const { rows: [{ n }] } = await t.pool.query("select count(*)::int n from base.cm__payment_transactions where order_id = $1 and kind = 'sale'", [order.id]);
      assert.equal(n, 1, "one sale, not two");
      await noViolations();
      assert.deepEqual((await sweepExpiredCheckouts(t.db, { stripe })).paid, [], "the sweep has nothing left to report");
    });
  });
});
