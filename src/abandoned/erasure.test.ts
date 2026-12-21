// M6 (SECURITY-REVIEW.md): erasure covers the cart's contact data and the stored provider payloads, the export lists the cart copies, and the
// abandoned-checkout job and the mail deliverer both honour the suppression hash, because a redacted customer's email is a placeholder, not the old address.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { checkoutRoutes } from "../checkout/routes.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { carts, checkouts, outbox, providerEvents } from "../db/schema.ts";
import { redactCustomer, requestData } from "../customer/privacy.ts";
import { deliverEmails } from "../email/deliver.ts";
import type { EmailMessage, EmailTransport } from "../email/transport.ts";
import { setLogSink } from "../ops/log.ts";
import { webhookRoutes } from "../webhooks/stripe.ts";
import { queueAbandonedReminders } from "./queue.ts";

class Recording implements EmailTransport {
  readonly name = "recording";
  sent: EmailMessage[] = [];
  async send(message: EmailMessage) { this.sent.push(message); }
}
const HOUR = 3_600_000;

describe("erasure and abandoned-checkout reminders (M6)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: Hono;
  let restoreLog: () => void;
  let seq = 0;

  before(async () => { restoreLog = setLogSink(() => {}); t = await testDatabase("erasure"); });
  after(async () => { restoreLog(); await t.drop(); });
  beforeEach(async () => {
    await t.pool.query("delete from base.cm__outbox");
    shop = await seedShop(t.db, { stockA: 5 });
    await t.pool.query("update base.cm__inventory_levels set on_hand = 1000 where org_id = $1", [shop.orgId]);
    stripe = new FakeStripe();
    app = new Hono().route("/", checkoutRoutes(t.db, fakeDeps(stripe))).route("/", webhookRoutes(t.db, fakeDeps(stripe)));
  });

  /** A checkout begun with `email` and left `hoursAgo` hours ago; the cart also holds a phone and a delivery address. */
  async function abandon(email: string, hoursAgo = 6) {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }], [], email);
    const at = new Date(Date.now() - hoursAgo * HOUR);
    await t.pool.query("update base.cm__checkouts set created_at = $1 where id = $2", [at, c.checkout.id]);
    await t.pool.query(
      "update base.cm__carts set updated_at = $1, buyer_phone = '+15550100', delivery_address = '{\"address1\":\"1 Main St\",\"city\":\"Toronto\"}'::jsonb, note = 'leave at door' where id = $2", [at, c.cart.id]);
    return c;
  }
  async function customerFor(email: string) {
    const [row] = (await t.pool.query<{ id: string }>(
      "insert into base.cm__customers (org_id, id, legacy_id, email) values ($1, gen_random_uuid(), $2, $3) returning id", [shop.orgId, 880000 + ++seq, email])).rows;
    return row.id;
  }
  const erase = (customerId: string) => withTx(t.db, (tx) => redactCustomer(tx, shop.orgId, customerId, { by: "test", reason: null }, true, new Date()));
  const reminders = async () => (await t.db.select().from(outbox).where(and(eq(outbox.orgId, shop.orgId), eq(outbox.topic, "checkouts/abandoned")))).length;

  test("erasure clears the cart's contact data, and the export lists it first", async () => {
    // The customer holds the address when the cart is written: the export lists a cart only by its stamp, never by an address nobody held then.
    const customerId = await customerFor("erase-me@example.com");
    const c = await abandon("erase-me@example.com");
    const exported = await withTx(t.db, (tx) => requestData(tx, shop.orgId, customerId, { by: "test", reason: null }, new Date()));
    assert.equal((exported as { carts?: unknown[] }).carts?.length, 1, "the export names the cart copy");
    assert.match(JSON.stringify((exported as { carts?: unknown[] }).carts), /erase-me@example\.com/);
    await erase(customerId);
    const [cart] = await t.db.select().from(carts).where(and(eq(carts.orgId, shop.orgId), eq(carts.id, c.cart.id)));
    assert.deepEqual([cart.buyerEmail, cart.buyerPhone, cart.deliveryAddress, cart.note], [null, null, null, null]);
    const [checkout] = await t.db.select().from(checkouts).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.id, c.checkout.id)));
    assert.equal(checkout.giftDeliveryAddress ?? null, null);
  });

  test("erasure strips the stored provider payloads that name the person and keeps what accounting and lookups need", async () => {
    const c = await abandon("paid-erased@example.com");
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentStatus: "paid", email: "paid-erased@example.com", paymentIntent: "pi_m6",
    }));
    assert.equal((await deliver(app, shop.orgId, event)).status, 200);
    const [customerRow] = (await t.pool.query<{ id: string }>("select id from base.cm__customers where org_id = $1 and email = $2", [shop.orgId, "paid-erased@example.com"])).rows;
    const customerId = customerRow?.id ?? await customerFor("paid-erased@example.com");
    const before = await t.db.select().from(providerEvents).where(eq(providerEvents.orgId, shop.orgId));
    assert.ok(before.some((e) => JSON.stringify(e.payload).includes("paid-erased@example.com")), "the payload names the person before erasure");
    await erase(customerId);
    const after = await t.db.select().from(providerEvents).where(eq(providerEvents.orgId, shop.orgId));
    assert.equal(after.some((e) => JSON.stringify(e.payload).includes("paid-erased@example.com")), false, "no stored payload names the address");
    const kept = after.find((e) => e.eventId === event.id)!;
    assert.equal((kept.payload as { id: string }).id, event.id);
    assert.equal((kept.payload as { data: { object: { payment_intent: string } } }).data.object.payment_intent, "pi_m6", "lookups by payment intent still work");
  });

  test("an erased customer's abandoned checkout is not queued, even though their customer row now holds a placeholder", async () => {
    await abandon("gone-for-good@example.com");
    const customerId = await customerFor("gone-for-good@example.com");
    await erase(customerId);
    assert.deepEqual(await queueAbandonedReminders(t.db, { afterHours: 4, orgId: shop.orgId }), { found: 0, queued: 0 });
  });

  test("the suppression hash blocks a later cart with the erased address, at queueing and again at delivery", async () => {
    const customerId = await customerFor("suppressed@example.com");
    await erase(customerId);
    const c = await abandon("Suppressed@Example.com"); // typed again, in another case
    assert.deepEqual(await queueAbandonedReminders(t.db, { afterHours: 4, orgId: shop.orgId }), { found: 0, queued: 0 });
    // A reminder queued before the erasure (or by an older build) must still not be sent.
    await t.pool.query("insert into base.cm__outbox (org_id, id, topic, payload) values ($1, gen_random_uuid(), 'checkouts/abandoned', $2::jsonb)",
      [shop.orgId, JSON.stringify({ cartId: c.cart.id, checkoutId: c.checkout.id })]);
    const transport = new Recording();
    await deliverEmails(t.db, { from: "Shop <orders@shop.example>", transport, allowedRecipients: null, publicUrl: "http://archway.test", storefrontUrl: "http://shop.test" });
    assert.equal(transport.sent.length, 0);
    assert.equal(await reminders(), 1);
  });
});
