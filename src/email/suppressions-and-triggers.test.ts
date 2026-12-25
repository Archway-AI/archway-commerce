// T1-NOTIF-BOUNCES: signed bounce and complaint webhooks suppress an address by its per-shop hash, deliverEmails stops mailing it, an owner can clear
// it, and each notification that used to be preview-only (topic: null) now sends through its own outbox topic.
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { customerPaymentMethods, customers, emailSuppressions, outbox } from "../db/schema.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { settingsFromEnv, withShopSettings } from "../shop/settings.ts";
import { deliverEmails, DISPATCHED_TOPICS, settleBackgroundEmails, TRIGGERED_TOPICS } from "./deliver.ts";
import { queueNotice } from "./notice-queue.ts";
import { deriveWorkspaceEmailHmac } from "@archwayai/sender-port";
import { deriveKey } from "../shop/secrets.ts";
import { emailWebhookRoutes, normalizeAddress, suppressionHash, verifyForwarded, verifySvix } from "./suppressions.ts";

process.env.ARCHWAY_SECRETS_KEY ??= randomBytes(32).toString("base64");

const SVIX_KEY = randomBytes(24);
const RESEND_SECRET = "whsec_" + SVIX_KEY.toString("base64");
const SES_SECRET = "ses-" + randomBytes(12).toString("hex");

describe("email suppression and the notifications that were preview-only", () => {
  let w: OrderWorld;
  let hooks: Hono;
  before(async () => {
    w = await orderWorld("suppress");
    hooks = emailWebhookRoutes(w.db);
  });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  const settings = () => ({ ...settingsFromEnv({}), email: { resendWebhookSecret: RESEND_SECRET, sesWebhookSecret: SES_SECRET } });
  const post = (provider: "resend" | "ses", shop: string, body: string, headers: Record<string, string>) =>
    withOrg(w.shop.orgId, () => withShopSettings(w.shop.orgId, settings(), () =>
      hooks.request(`/webhooks/email/${provider}/${shop}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body })));
  const svix = (body: string, o: { id?: string; at?: number; secretKey?: Buffer } = {}) => {
    const id = o.id ?? "msg_" + randomBytes(6).toString("hex");
    const timestamp = String(o.at ?? Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", o.secretKey ?? SVIX_KEY).update(`${id}.${timestamp}.${body}`).digest("base64");
    return { "svix-id": id, "svix-timestamp": timestamp, "svix-signature": `v1,${signature}` };
  };
  const resend = (type: string, to: string[], bounce?: { type: string }) => JSON.stringify({ type, created_at: new Date().toISOString(), data: { email_id: randomUUID(), to, ...(bounce ? { bounce } : {}) } });
  const flush = async () => { await settleBackgroundEmails(); return deliverEmails(w.db, w.email); };
  const sentTo = (address: string) => w.mailbox.sent.filter((m) => m.to === address);
  const queue = (topic: Parameters<typeof queueNotice>[2], payload: Record<string, unknown>) => withTx(w.db, (tx) => queueNotice(tx, w.shop.orgId, topic, payload), { orgId: w.shop.orgId });
  const rowOf = async (id: string) => (await w.t.pool.query("select delivered_at, last_error from base.cm__outbox where org_id = $1 and id = $2", [w.shop.orgId, id])).rows[0];
  const newCustomer = async (email: string, extra: Record<string, unknown> = {}) => {
    const created = await w.ok("POST", "/customers", { email, firstName: "Ada", ...extra }, 201);
    return { customer: (created.customer ?? created) as { id: string } };
  };
  const legacyOf = async (email: string) => String((await w.t.pool.query("select legacy_id from base.cm__customers where org_id = $1 and email = $2", [w.shop.orgId, email])).rows[0].legacy_id);

  test("a signed Resend bounce and complaint record a hash, and a forged, expired or unsigned call records nothing", async () => {
    const bounced = "Bounced.Buyer@Example.com";
    const body = resend("email.bounced", [bounced], { type: "Permanent" });
    const res = await post("resend", w.shop.orgId, body, svix(body));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, suppressed: 1 });
    const hash = suppressionHash(w.shop.orgId, "bounced.buyer@example.com");
    const { rows } = await w.t.pool.query("select * from base.cm__email_suppressions where org_id = $1", [w.shop.orgId]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].email_hash, hash);
    assert.equal(rows[0].reason, "hard_bounce");
    assert.equal(rows[0].provider, "resend");
    assert.ok(!JSON.stringify(rows).toLowerCase().includes("bounced.buyer"), "the row holds no address");
    assert.notEqual(hash, suppressionHash(randomUUID(), "bounced.buyer@example.com"), "the hash is per shop");

    const complaint = resend("email.complained", ["spam.reporter@example.com"]);
    assert.equal((await post("resend", w.shop.orgId, complaint, svix(complaint))).status, 200);
    const [c] = (await w.t.pool.query("select reason from base.cm__email_suppressions where org_id = $1 and email_hash = $2", [w.shop.orgId, suppressionHash(w.shop.orgId, "spam.reporter@example.com")])).rows;
    assert.equal(c.reason, "complaint");

    const forged = resend("email.bounced", ["forged@example.com"], { type: "Permanent" });
    assert.equal((await post("resend", w.shop.orgId, forged, svix(forged, { secretKey: randomBytes(24) }))).status, 401);
    const stale = resend("email.bounced", ["stale@example.com"], { type: "Permanent" });
    assert.equal((await post("resend", w.shop.orgId, stale, svix(stale, { at: Math.floor(Date.now() / 1000) - 3600 }))).status, 401);
    assert.equal((await post("resend", w.shop.orgId, forged, {})).status, 400);
    const tampered = resend("email.bounced", ["tampered@example.com"], { type: "Permanent" });
    assert.equal((await post("resend", w.shop.orgId, tampered, svix(forged))).status, 401);
    const transient = resend("email.bounced", ["transient@example.com"], { type: "Transient" });
    assert.equal((await post("resend", w.shop.orgId, transient, svix(transient))).status, 200);
    assert.equal((await post("resend", randomUUID(), forged, svix(forged))).status, 404);
    const count = (await w.t.pool.query("select count(*)::int n from base.cm__email_suppressions where org_id = $1", [w.shop.orgId])).rows[0].n;
    assert.equal(count, 2);
  });

  test("an SES permanent bounce and complaint suppress, a transient bounce does not, and the shared-secret header is required", async () => {
    const sign = (body: string, secret = SES_SECRET) => ({ "x-archway-email-signature": createHmac("sha256", secret).update(body).digest("hex") });
    const bounce = JSON.stringify({ Type: "Notification", Message: JSON.stringify({ notificationType: "Bounce", mail: { messageId: "ses-1" }, bounce: { bounceType: "Permanent", bouncedRecipients: [{ emailAddress: "ses.dead@example.com" }] } }) });
    assert.equal((await post("ses", w.shop.orgId, bounce, sign(bounce))).status, 200);
    const complaint = JSON.stringify({ notificationType: "Complaint", mail: { messageId: "ses-2" }, complaint: { complainedRecipients: [{ emailAddress: "ses.angry@example.com" }] } });
    assert.equal((await post("ses", w.shop.orgId, complaint, sign(complaint))).status, 200);
    const soft = JSON.stringify({ notificationType: "Bounce", bounce: { bounceType: "Transient", bouncedRecipients: [{ emailAddress: "ses.soft@example.com" }] } });
    assert.equal((await post("ses", w.shop.orgId, soft, sign(soft))).status, 200);
    assert.equal((await post("ses", w.shop.orgId, bounce, sign(bounce, "wrong"))).status, 401);
    assert.equal((await post("ses", w.shop.orgId, bounce, {})).status, 400);
    const reason = async (e: string) => (await w.t.pool.query("select reason, provider, provider_event_id from base.cm__email_suppressions where org_id = $1 and email_hash = $2", [w.shop.orgId, suppressionHash(w.shop.orgId, e)])).rows[0];
    assert.deepEqual(await reason("ses.dead@example.com"), { reason: "hard_bounce", provider: "ses", provider_event_id: "ses-1" });
    assert.equal((await reason("ses.angry@example.com")).reason, "complaint");
    assert.equal(await reason("ses.soft@example.com"), undefined);
  });

  test("deliverEmails skips a suppressed recipient without calling the transport; clearing the suppression sends again", async () => {
    const address = "bounced.buyer@example.com";
    const { customer } = await newCustomer(address);
    const legacy = await legacyOf(address);
    const before = w.mailbox.sent.length;
    const id = await queue("customers/contacted", { id: legacy, subject: "Hello", message: "We have news", sender_name: "Staff" });
    const result = await deliverEmails(w.db, w.email);
    assert.deepEqual(result, { claimed: 1, sent: 0, skipped: 1, failed: 0 });
    assert.equal(w.mailbox.sent.length, before, "the transport was not called");
    const row = await rowOf(id);
    assert.equal(row.last_error, "suppressed:hard_bounce");
    assert.ok(row.delivered_at, "marked done, so it is not retried forever");
    assert.equal((await deliverEmails(w.db, w.email)).claimed, 0);
    assert.ok(customer.id);

    // The admin sees the hash, never the address, and can check an address.
    const listed = await w.ok("GET", "/email/suppressions", undefined);
    assert.ok((listed.count as number) >= 4);
    assert.ok(!JSON.stringify(listed).includes("example.com"));
    const hash = suppressionHash(w.shop.orgId, address);
    assert.ok((listed.suppressions as { emailHash: string }[]).some((s) => s.emailHash === hash));
    assert.deepEqual(await w.ok("POST", "/email/suppressions/check", { email: "BOUNCED.buyer@example.com" }), { suppressed: true, reason: "hard_bounce" });
    assert.deepEqual(await w.ok("POST", "/email/suppressions/check", { email: "fine@example.com" }), { suppressed: false, reason: null });

    // A governed delete (cm.email.suppression_remove) with its audit row.
    assert.equal((await w.admin("DELETE", "/email/suppressions/not-a-hash")).status, 400);
    assert.equal((await w.admin("DELETE", `/email/suppressions/${"0".repeat(64)}`)).status, 404);
    const removed = await w.ok("DELETE", `/email/suppressions/${hash}`, undefined);
    assert.equal(JSON.stringify(removed).includes(hash), true);
    assert.deepEqual(await w.ok("POST", "/email/suppressions/check", { email: address }), { suppressed: false, reason: null });
    const audit = (await w.t.pool.query("select count(*)::int n from base.cm__gov_requests where org_id = $1 and action = 'cm.email.suppression_remove'", [w.shop.orgId])).rows[0].n;
    assert.ok(audit >= 1, "the removal is in the governance ledger");
    await queue("customers/contacted", { id: legacy, subject: "Back again", message: "Hi again", sender_name: "Staff" });
    assert.deepEqual(await deliverEmails(w.db, w.email), { claimed: 1, sent: 1, skipped: 0, failed: 0 });
    assert.equal(sentTo(address).length, 1);
  });

  test("the seven notifications are dispatched topics, and order_link and payment_reminder go out through their governed routes", async () => {
    assert.equal(TRIGGERED_TOPICS.length, 7);
    for (const topic of TRIGGERED_TOPICS) assert.ok((DISPATCHED_TOPICS as readonly string[]).includes(topic), topic);

    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "link.buyer@example.com" });
    await flush();
    const mails = () => sentTo("link.buyer@example.com");
    const before = mails().length;
    const sent = await w.ok("POST", `/orders/${order.id}/send-status-link`, {});
    assert.equal(sent.queued, true);
    await flush();
    const link = mails().slice(before).find((m) => /Your link to order/.test(m.subject));
    assert.ok(link, "an order_link mail was sent");
    assert.match(link.html, /\/orders\/status\/[0-9a-f-]+\/\d+\?sig=/);

    // A paid order has nothing outstanding, so a reminder is refused; a pending one gets it, with the amount owed.
    assert.equal((await w.admin("POST", `/orders/${order.id}/send-payment-reminder`, {})).status, 409);
    const pending = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "pending.buyer@example.com", paid: false });
    await w.t.pool.query("update base.cm__orders set financial_status = 'pending' where org_id = $1 and id = $2", [w.shop.orgId, pending.id]);
    await w.ok("POST", `/orders/${pending.id}/send-payment-reminder`, {});
    await flush();
    const reminder = sentTo("pending.buyer@example.com").find((m) => /Payment reminder/.test(m.subject));
    assert.ok(reminder, "a payment_reminder mail was sent");
    assert.match(reminder.html, /Amount due/);
    // An unknown order is a 404, and an extra body field is a 400.
    assert.equal((await w.admin("POST", `/orders/${randomUUID()}/send-status-link`, {})).status, 404);
    assert.equal((await w.admin("POST", `/orders/${order.id}/send-status-link`, { to: "x@example.com" })).status, 400);
  });

  test("contact_customer and customer_payment_method_update_request send from the customer's profile", async () => {
    const address = "contact.me@example.com";
    const { customer } = await newCustomer(address);
    const bad = await w.admin("POST", `/customers/${customer.id}/contact`, { subject: "", message: "x" });
    assert.equal(bad.status, 400);
    await w.ok("POST", `/customers/${customer.id}/contact`, { subject: "Your warranty claim", message: "We approved it." });
    await flush();
    const note = sentTo(address).find((m) => m.subject === "Your warranty claim");
    assert.ok(note);
    assert.match(note.text + note.html, /We approved it\./);

    // No saved method yet: refused. With one, the request names its brand and last digits.
    assert.equal((await w.admin("POST", `/customers/${customer.id}/payment-methods/request-update`, {})).status, 409);
    await w.db.insert(customerPaymentMethods).values({
      orgId: w.shop.orgId, id: randomUUID(), customerId: customer.id, stripePaymentMethodId: "pm_notif", stripeCustomerId: "cus_notif",
      brand: "Visa", last4: "4242", expMonth: 3, expYear: 2031, createdAt: new Date(), updatedAt: new Date(),
    });
    await w.ok("POST", `/customers/${customer.id}/payment-methods/request-update`, {});
    await flush();
    const ask = sentTo(address).find((m) => /update your payment method/i.test(m.subject));
    assert.ok(ask);
    assert.match(ask.html, /4242/);
  });

  test("an email change and a marketing opt-in each mail the customer, and an import mails nobody", async () => {
    const first = "old.address@example.com", next = "new.address@example.com";
    const { customer } = await newCustomer(first);
    const created = await w.t.pool.query("select version from base.cm__customers where org_id = $1 and id = $2", [w.shop.orgId, customer.id]);
    await w.ok("PATCH", `/customers/${customer.id}`, { email: next, expectedVersion: created.rows[0].version });
    await flush();
    const changed = sentTo(next).find((m) => /Confirm your new email/.test(m.subject));
    assert.ok(changed, "the new address got the email_change notice");
    assert.match(changed.html, new RegExp(next.replace(".", "\\.")));
    assert.equal(sentTo(first).filter((m) => /Confirm your new email/.test(m.subject)).length, 0);

    await w.ok("POST", `/customers/${customer.id}/marketing-consent`, { state: "subscribed" });
    await flush();
    assert.ok(sentTo(next).some((m) => /confirm your subscription/i.test(m.subject)), "the subscriber got the marketing confirmation");
    const topics = (await w.t.pool.query("select topic from base.cm__outbox where org_id = $1 and topic in ('customers/email_changed', 'customers/marketing_confirmed')", [w.shop.orgId])).rows.map((r) => r.topic);
    assert.deepEqual(topics.sort(), ["customers/email_changed", "customers/marketing_confirmed"]);
    // A withdrawn opt-in is not confirmed: the row is skipped when it is claimed.
    const gone = await queue("customers/marketing_confirmed", { id: await legacyOf(next) });
    await w.t.pool.query("update base.cm__customers set accepts_marketing = false where org_id = $1 and email = $2", [w.shop.orgId, next]);
    await deliverEmails(w.db, w.email);
    assert.match((await rowOf(gone)).last_error, /no longer subscribed/);
  });

  test("gift_card_receipt reaches the buyer of a gift for someone else, and not the code", async () => {
    const buyer = (await newCustomer("gift.buyer@example.com")).customer, recipient = (await newCustomer("gift.recipient@example.com", { firstName: "Rae" })).customer;
    const issued = await w.ok("POST", "/gift-cards", { initialValue: "40.00", recipientAttributes: { id: recipient.id }, buyerCustomerId: buyer.id }, 201);
    assert.ok(issued.giftCard);
    await flush();
    const receipt = sentTo("gift.buyer@example.com").find((m) => /gift card/i.test(m.subject));
    assert.ok(receipt, "the buyer got a receipt");
    assert.match(receipt.html, /gift\.recipient@example\.com/);
    const delivered = sentTo("gift.recipient@example.com");
    assert.equal(delivered.length, 1, "the recipient got the card");
    const code = /[A-Z0-9]{4}(?:-[A-Z0-9]{4}){2,}/.exec(delivered[0].text)?.[0];
    if (code) assert.ok(!receipt.html.includes(code) && !receipt.text.includes(code), "the receipt never holds the code");
    // The buyer is the recipient: no receipt is queued.
    const before = (await w.t.pool.query("select count(*)::int n from base.cm__outbox where org_id = $1 and topic = 'gift_cards/receipt'", [w.shop.orgId])).rows[0].n;
    await w.ok("POST", "/gift-cards", { initialValue: "10.00", recipientAttributes: { id: recipient.id }, buyerCustomerId: recipient.id }, 201);
    assert.equal((await w.t.pool.query("select count(*)::int n from base.cm__outbox where org_id = $1 and topic = 'gift_cards/receipt'", [w.shop.orgId])).rows[0].n, before);
  });

  test("an erased customer's queued notice is skipped, and a suppression row survives the erasure", async () => {
    const address = "erased.person@example.com";
    await newCustomer(address);
    const legacy = await legacyOf(address);
    const hash = suppressionHash(w.shop.orgId, address);
    await withTx(w.db, (tx) => tx.insert(emailSuppressions).values({ orgId: w.shop.orgId, emailHash: hash, reason: "manual", provider: "admin" }), { orgId: w.shop.orgId });
    await w.t.pool.query("update base.cm__customers set redacted_at = now(), email = $3 where org_id = $1 and legacy_id = $2", [w.shop.orgId, legacy, `erased-${legacy}@redacted.invalid`]);
    const id = await queue("customers/contacted", { id: legacy, subject: "x", message: "y", sender_name: "z" });
    await deliverEmails(w.db, w.email);
    assert.match((await rowOf(id)).last_error, /customer unavailable/);
    const survivors = await withTx(w.db, (tx) => tx.select().from(emailSuppressions).where(and(eq(emailSuppressions.orgId, w.shop.orgId), eq(emailSuppressions.emailHash, hash))), { orgId: w.shop.orgId });
    assert.equal(survivors.length, 1);
    assert.ok(customers && outbox && sql);
  });
});

test("forced RLS: a shop never sees or clears another shop's suppression, and db/0884 replays cleanly", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "email_suppress_rls");
  const [a, b] = [randomUUID(), randomUUID()];
  await seedShop(admin.db, { orgId: a });
  await seedShop(admin.db, { orgId: b });
  const migration = readFileSync(new URL("../../db/0884_email_suppressions_and_triggers.sql", import.meta.url), "utf8");
  await admin.pool.query(migration);
  await admin.pool.query(migration);
  const [table] = (await admin.pool.query("select relrowsecurity, relforcerowsecurity from pg_class where oid = 'base.cm__email_suppressions'::regclass")).rows;
  assert.deepEqual(table, { relrowsecurity: true, relforcerowsecurity: true });
  assert.deepEqual((await admin.pool.query("select policyname from pg_policies where schemaname = 'base' and tablename = 'cm__email_suppressions'")).rows.map((r) => r.policyname), ["tenant_org"]);
  assert.deepEqual((await admin.pool.query("select column_name from information_schema.columns where table_schema = 'base' and table_name = 'cm__email_suppressions' order by ordinal_position")).rows.map((r) => r.column_name),
    ["org_id", "email_hash", "reason", "provider", "provider_event_id", "created_at", "updated_at"]);
  const hash = suppressionHash(a, "shared@example.com");
  await withTx(app.db, (tx) => tx.insert(emailSuppressions).values({ orgId: a, emailHash: hash, reason: "complaint", provider: "resend" }), { orgId: a });
  await assert.rejects(admin.pool.query("insert into base.cm__email_suppressions (org_id, email_hash, reason, provider) values ($1, 'x', 'because', 'resend')", [a]), /check/i);
  await withTx(app.db, async (tx) => {
    assert.deepEqual(await tx.select().from(emailSuppressions), []);
    assert.deepEqual((await tx.execute(sql`select 1 from base.cm__email_suppressions where org_id = ${a}`)).rows, []);
    assert.equal((await tx.execute(sql`delete from base.cm__email_suppressions where org_id = ${a}`)).rowCount, 0);
  }, { orgId: b });
  await assert.rejects(withTx(app.db, (tx) => tx.insert(emailSuppressions).values({ orgId: a, emailHash: "smuggled", reason: "manual", provider: "admin" }), { orgId: b }));
  assert.equal((await admin.pool.query("select count(*)::int n from base.cm__email_suppressions where org_id = $1", [a])).rows[0].n, 1);
  assert.equal(suppressionHash(b, "shared@example.com") === hash, false);
});

test("the suppression hash is keyed by the deployment secret and fails closed without one", () => {
  const org = randomUUID();
  const previous = process.env.ARCHWAY_SECRETS_KEY;
  try {
    process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
    const one = suppressionHash(org, "Same@Example.com");
    assert.equal(suppressionHash(org, "same@example.com"), one);
    process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
    assert.notEqual(suppressionHash(org, "same@example.com"), one, "a different deployment secret gives a different hash");
    delete process.env.ARCHWAY_SECRETS_KEY;
    assert.throws(() => suppressionHash(org, "same@example.com"), /key unavailable/);
  } finally {
    process.env.ARCHWAY_SECRETS_KEY = previous;
  }
});

  test("a short or malformed webhook secret is refused with 503, never verified against a weak key", () => {
  const body = Buffer.from("{}");
  const sign = (key: Buffer) => {
    const id = "msg_1", timestamp = String(Math.floor(Date.now() / 1000));
    const sig = createHmac("sha256", key).update(`${id}.${timestamp}.`).update(body).digest("base64");
    return new Headers({ "svix-id": id, "svix-timestamp": timestamp, "svix-signature": `v1,${sig}` });
  };
  assert.deepEqual(verifySvix("whsec_", body, sign(Buffer.alloc(0))), { ok: false, status: 503 });
  assert.deepEqual(verifySvix("", body, sign(Buffer.alloc(0))), { ok: false, status: 503 });
  const short = randomBytes(8);
  assert.deepEqual(verifySvix("whsec_" + short.toString("base64"), body, sign(short)), { ok: false, status: 503 });
  assert.deepEqual(verifySvix("whsec_not base64!!", body, sign(Buffer.alloc(0))), { ok: false, status: 503 });
  const good = randomBytes(24);
  assert.deepEqual(verifySvix("whsec_" + good.toString("base64"), body, sign(good)), { ok: true });
  const fwd = (secret: string) => new Headers({ "x-archway-email-signature": createHmac("sha256", secret).update(body).digest("hex") });
  assert.deepEqual(verifyForwarded("", body, fwd("")), { ok: false, status: 503 });
  assert.deepEqual(verifyForwarded("short", body, fwd("short")), { ok: false, status: 503 });
  assert.deepEqual(verifyForwarded("0123456789abcdef", body, fwd("0123456789abcdef")), { ok: true });
});

test("suppressionHash delegates to @archwayai/sender-port deriveWorkspaceEmailHmac, and verifySvix supports Standard Webhooks headers while rejecting conflicts", () => {
  const org = randomUUID();
  const email = "Alice <Alice.Smith@Example.com>";
  const masterKey = deriveKey("email-suppression").toString("hex");
  assert.equal(suppressionHash(org, email), deriveWorkspaceEmailHmac(masterKey, org, normalizeAddress(email)));

  const good = randomBytes(24);
  const secret = "whsec_" + good.toString("base64");
  const body = Buffer.from(JSON.stringify({ type: "email.bounced", data: { email_id: "em_1", to: ["a@example.com"], bounce: { type: "Permanent" } } }));
  const id = "msg_std_1";
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `v1,${createHmac("sha256", good).update(`${id}.${ts}.`).update(body).digest("base64")}`;

  assert.deepEqual(verifySvix(secret, body, new Headers({ "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": sig })), { ok: true });
  assert.deepEqual(
    verifySvix(secret, body, new Headers({ "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": sig, "svix-id": "msg_other", "svix-timestamp": ts, "svix-signature": sig })),
    { ok: false, status: 401 },
  );
});
