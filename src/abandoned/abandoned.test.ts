// The abandoned-checkout reminder against a real Postgres: which carts count, that exactly one reminder is queued per cart even when the
// job runs twice or at once, that it stops when the shopper pays, that the email goes through the same recipient allowlist, and the cron route.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { checkoutRoutes } from "../checkout/routes.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, newCart, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { outbox } from "../db/schema.ts";
import { deliverEmails } from "../email/deliver.ts";
import type { EmailDeps } from "../email/config.ts";
import type { EmailMessage, EmailTransport } from "../email/transport.ts";
import { setLogSink } from "../ops/log.ts";
import { STOREFRONT_TOPICS } from "../webhooks/outbox.ts";
import { webhookRoutes } from "../webhooks/stripe.ts";
import { abandonedConfigFromEnv } from "./config.ts";
import { queueAbandonedReminders } from "./queue.ts";
import { abandonedRoutes } from "./routes.ts";
import { renderAbandonedCheckout } from "./template.ts";

class Recording implements EmailTransport {
  readonly name = "recording";
  sent: { message: EmailMessage; key: string }[] = [];
  async send(message: EmailMessage, key: string) { this.sent.push({ message, key }); }
}
const deps = (transport: EmailTransport, over: Partial<EmailDeps> = {}): EmailDeps => ({
  from: "Shop <orders@shop.example>", transport, allowedRecipients: null, publicUrl: "http://archway.test", storefrontUrl: "http://shop.test", ...over,
});
const HOUR = 3_600_000;

describe("abandoned checkout reminders", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: Hono;
  let transport: Recording;
  let restoreLog: () => void;
  let seq = 0;

  const reminders = async () => (await t.db.select().from(outbox).where(and(eq(outbox.orgId, shop.orgId), eq(outbox.topic, "checkouts/abandoned")))).map((r) => ({ ...r, payload: r.payload as Record<string, string> }));
  /** A checkout started by a shopper who gave an email, then left `hoursAgo` hours ago. */
  async function abandon(hoursAgo: number, email: string | null = `shopper${++seq}@example.com`) {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 2 }], [], email ?? undefined);
    const at = new Date(Date.now() - hoursAgo * HOUR);
    await t.pool.query("update base.cm__checkouts set created_at = $1 where id = $2", [at, c.checkout.id]);
    await t.pool.query("update base.cm__carts set updated_at = $1 where id = $2", [at, c.cart.id]);
    return { ...c, email };
  }
  const run = (afterHours = 4, extra: { now?: Date } = {}) => queueAbandonedReminders(t.db, { afterHours, orgId: shop.orgId, ...extra });
  async function pay(c: Awaited<ReturnType<typeof abandon>>) {
    const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: `pi_test_ab_${++seq}`, ...(c.email ? { email: c.email } : {}) }));
    assert.equal((await deliver(app, shop.orgId, event)).status, 200);
  }

  before(async () => { restoreLog = setLogSink(() => {}); t = await testDatabase("abnd"); });
  after(async () => { restoreLog(); await t.drop(); });
  beforeEach(async () => {
    await t.pool.query("delete from base.cm__outbox");
    shop = await seedShop(t.db, { stockA: 5 });
    await t.pool.query("update base.cm__inventory_levels set on_hand = 1000 where org_id = $1", [shop.orgId]);
    stripe = new FakeStripe();
    transport = new Recording();
    app = new Hono().route("/", checkoutRoutes(t.db, fakeDeps(stripe))).route("/", webhookRoutes(t.db, fakeDeps(stripe)));
  });

  test("a checkout left for N hours with an email gets one reminder row; a younger one gets none; the row holds ids, not the address", async () => {
    const fresh = await abandon(1);
    const old = await abandon(5);
    assert.deepEqual(await run(4), { found: 1, queued: 1 });
    const [row] = await reminders();
    const payload = row.payload as Record<string, string>;
    assert.deepEqual([payload.cartId, payload.checkoutId], [old.cart.id, old.checkout.id]);
    assert.ok(!JSON.stringify(payload).includes("@"), "no address in the outbox row");
    assert.equal((await run(4)).queued, 0, "a second run queues nothing");
    // The younger cart is found once it has been quiet for the time.
    assert.deepEqual(await run(4, { now: new Date(Date.now() + 4 * HOUR) }), { found: 1, queued: 1 });
    assert.deepEqual((await reminders()).map((r) => r.payload.cartId).sort(), [fresh.cart.id, old.cart.id].sort());
  });

  test("one reminder per cart even when the job runs several times at once", async () => {
    await abandon(6);
    await abandon(6);
    const results = await Promise.all([run(), run(), run(), run(), run()]);
    assert.equal(results.reduce((n, r) => n + r.queued, 0), 2);
    assert.equal((await reminders()).length, 2);
  });

  test("not queued: no email, no checkout, a cart changed since, a checkout older than a week, an erased customer", async () => {
    await abandon(6, null); // started a checkout without giving an email
    await newCart(shop, [{ variant: shop.B, quantity: 1 }], [], "never-started@example.com"); // a cart that never reached checkout
    const touched = await abandon(6);
    await t.pool.query("update base.cm__carts set updated_at = now() where id = $1", [touched.cart.id]); // still being edited
    await abandon(24 * 8);
    const erased = await abandon(6, "gone@example.com");
    await t.pool.query(
      "insert into base.cm__customers (org_id, id, legacy_id, email, redacted_at) values ($1, gen_random_uuid(), 990001, $2, now())", [shop.orgId, erased.email]);
    assert.deepEqual(await run(4), { found: 0, queued: 0 });
  });

  test("an opt-out skips a reminder both before queueing and before delivery", async () => {
    const waiting = await abandon(6);
    assert.equal((await run()).queued, 1);
    const optedOut = await abandon(6);
    for (const [i, cart] of [waiting, optedOut].entries()) {
      await t.pool.query("insert into base.cm__customers (org_id,id,legacy_id,email,marketing_consent_at,accepts_marketing) values ($1,gen_random_uuid(),$2,$3,now(),false)", [shop.orgId, 990010+i, cart.email]);
    }
    assert.equal((await run()).queued, 0);
    await deliverEmails(t.db, deps(transport));
    assert.equal(transport.sent.length, 0);
    assert.match((await reminders())[0].lastError ?? "", /opted out/);
  });

  test("stop on order: a paid cart is not found, and a reminder already queued is skipped (not sent) once the shopper pays", async () => {
    const paid = await abandon(6);
    await pay(paid);
    const waiting = await abandon(6);
    assert.deepEqual(await run(4), { found: 1, queued: 1 });
    assert.deepEqual((await reminders()).map((r) => r.payload.cartId), [waiting.cart.id]);

    await pay(waiting); // pays after the reminder was queued, before it is sent
    const result = await deliverEmails(t.db, deps(transport), { now: new Date(Date.now() + 60_000) });
    const abandonedMail = transport.sent.filter((s) => s.message.subject.startsWith("You left"));
    assert.equal(abandonedMail.length, 0, "no reminder for a shopper who paid");
    assert.ok(result.skipped >= 1);
    const [row] = await reminders();
    assert.ok(row.deliveredAt && /order was placed|cart was completed/.test(row.lastError ?? ""), row.lastError ?? "");
  });

  test("the same address buying another way also stops the reminder", async () => {
    const left = await abandon(6, "twice@example.com");
    const other = await abandon(0, "twice@example.com");
    await pay(other);
    assert.deepEqual(await run(4), { found: 0, queued: 0 });
    void left;
  });

  test("the email is sent once, to the cart's address, through the allowlist: an address not on the list gets nothing", async () => {
    const mine = await abandon(6, "listed@example.com");
    const theirs = await abandon(6, "stranger@elsewhere.test");
    assert.equal((await run(4)).queued, 2);
    const result = await deliverEmails(t.db, deps(transport, { allowedRecipients: ["*@example.com"] }), { now: new Date(Date.now() + 60_000) });
    assert.deepEqual([result.claimed, result.sent, result.skipped, result.failed], [2, 1, 1, 0]);
    assert.equal(transport.sent.length, 1);
    const { message } = transport.sent[0];
    assert.equal(message.to, mine.email);
    assert.match(message.subject, /^You left something in your cart/);
    assert.match(message.text, /Large/);
    assert.match(message.text, /Return to your cart: http:\/\/shop\.test\/cart/);
    assert.ok(!message.text.includes("key="), "the cart key is never in the mail");
    const rows = await reminders();
    const skipped = rows.find((r) => r.payload.cartId === theirs.cart.id)!;
    assert.match(skipped.lastError ?? "", /EMAIL_ALLOWED_RECIPIENTS/);
    // Running the deliverer again sends nothing more.
    await deliverEmails(t.db, deps(transport), { now: new Date(Date.now() + 120_000) });
    assert.equal(transport.sent.length, 1);
  });

  test("the storefront webhook deliverer never claims the topic", () => {
    assert.ok(!(STOREFRONT_TOPICS as readonly string[]).includes("checkouts/abandoned"));
  });

  test("the cron route: needs the secret, does nothing until configured, reports a bad setting, queues when set", async () => {
    await abandon(6);
    const call = (config: Parameters<typeof abandonedRoutes>[1], auth?: string) =>
      abandonedRoutes(t.db, config, "cron-secret").request("/internal/abandoned/queue", { method: "POST", headers: auth ? { authorization: auth } : {} });
    assert.equal((await call({})).status, 401);
    assert.equal((await call({}, "Bearer wrong")).status, 401);
    assert.deepEqual(await (await call({}, "Bearer cron-secret")).json(), { enabled: false, found: 0, queued: 0 });
    assert.equal((await call({ problem: "bad" }, "Bearer cron-secret")).status, 503);
    assert.equal((await reminders()).length, 0);
    // The route serves every shop in the database, so carts left by other tests count too: this shop's cart is among those queued.
    const done = await (await call({ afterHours: 4 }, "Bearer cron-secret")).json() as { enabled: boolean; afterHours: number; queued: number };
    assert.deepEqual([done.enabled, done.afterHours, done.queued >= 1], [true, 4, true]);
    assert.equal((await reminders()).length, 1);
    assert.equal((await abandonedRoutes(t.db, { afterHours: 4 }, undefined).request("/internal/abandoned/queue", { method: "POST" })).status, 401, "no secret configured: nobody gets in");
  });
});

describe("abandoned checkout settings and template", () => {
  test("ABANDONED_CHECKOUT_AFTER_HOURS: unset is off, a number from 1 to 168 is on, anything else is a problem", () => {
    assert.deepEqual(abandonedConfigFromEnv({}), {});
    assert.deepEqual(abandonedConfigFromEnv({ ABANDONED_CHECKOUT_AFTER_HOURS: "4" }), { afterHours: 4 });
    assert.deepEqual(abandonedConfigFromEnv({ ABANDONED_CHECKOUT_AFTER_HOURS: "0.5" }).afterHours, undefined);
    for (const bad of ["0", "169", "-1", "soon", "NaN"]) assert.match(abandonedConfigFromEnv({ ABANDONED_CHECKOUT_AFTER_HOURS: bad }).problem ?? "", /must be a number from 1 to 168/, bad);
  });

  test("the template escapes what shoppers and catalogs can write and omits the link without a shop address", () => {
    const mail = renderAbandonedCheckout({ shopName: "A & B <Shop>", currency: "CAD", lines: [{ title: "<b>Tee</b>", variantTitle: "Default Title", quantity: 2, unitMinor: 1000n }], subtotalMinor: 2000n });
    assert.ok(!mail.html.includes("<b>Tee</b>") && mail.html.includes("&lt;b&gt;Tee&lt;/b&gt;"));
    assert.ok(!mail.html.includes("Return to your cart") && !mail.text.includes("Return to your cart"));
    assert.match(mail.text, /Subtotal: \$20\.00 CAD/);
  });
});
