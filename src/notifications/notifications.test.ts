// Integration tests for Shopify-shaped notification templates: override, revert, version history,
// governance (cm.notification.update / cm.notification.revert), outbox events, preview, test email,
// disableable toggle, multi-shop isolation, and render-error fallback with ops notices.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { WriteError } from "../admin/input.ts";
import { adminRoutes } from "../admin/routes.ts";
import { govRequests, notificationOpsNotices, outbox, shops } from "../db/schema.ts";
import { deliverEmails, DISPATCHED_TOPICS, settleBackgroundEmails } from "../email/deliver.ts";
import { logTransport } from "../email/transport.ts";
import type { EmailMessage } from "../email/transport.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { seedShop } from "../checkout/test-support.ts";
import { NOTIFICATION_HANDLES } from "./catalogue.ts";
import { setCustomBodiesForTests, updateNotification } from "./service.ts";

// Custom email bodies are off in the product; this file keeps their checks covered for when they are turned on again.
setCustomBodiesForTests(true);

describe("notification templates admin API and live delivery", () => {
  let w: OrderWorld;

  before(async () => {
    w = await orderWorld("ntf");
  });

  after(async () => {
    await settleBackgroundEmails();
    await w.done();
  });

  const flush = async () => {
    await settleBackgroundEmails();
    await deliverEmails(w.db, w.email);
  };

  test("lists the full Shopify-shaped catalogue, enforces canDisable, and isolates overrides per shop", async () => {
    const listed = await w.ok("GET", "/notifications", undefined);
    assert.equal(listed.notifications.length, NOTIFICATION_HANDLES.length);
    const handles = new Set(listed.notifications.map((n: { handle: string }) => n.handle));
    for (const required of [
      "order_confirmation",
      "order_edited",
      "order_cancelled",
      "order_refund",
      "shipping_confirmation",
      "shipping_update",
      "out_for_delivery",
      "delivered",
      "local_pickup_ready",
      "gift_card_created",
      "customer_account_invite",
      "customer_account_welcome",
      "customer_password_reset",
      "abandoned_checkout",
      "draft_order_invoice",
      "return_request_confirmation",
      "return_received",
      "exchange_created",
      "staff_new_order",
      "staff_new_return_request",
      "staff_low_stock",
    ]) {
      assert.ok(handles.has(required), `missing notification handle ${required}`);
    }

    // Disabling order_confirmation (not disableable in Shopify) is refused with Shopify userErrors
    const refused = await w.admin("PATCH", "/notifications/order_confirmation", { enabled: false });
    assert.equal(refused.status, 400);
    assert.equal(refused.json.userErrors[0].code, "NOT_DISABLEABLE");

    // Customizing shop A does not affect shop B
    const otherShop = await seedShop(w.db);
    const otherKey = await createKey(w.db, { orgId: otherShop.orgId, kind: "person", role: "owner", display: "other@shop.test" });
    await w.ok("PATCH", "/notifications/order_cancelled", {
      subject: "Shop A cancelled {{ name }}",
      body: "<p>Custom cancellation for {{ name }}</p>",
    });
    const otherRes = await w.app.request(`/admin/v1/orgs/${otherShop.orgId}/notifications/order_cancelled`, {
      headers: { authorization: `Bearer ${otherKey.key}` },
    });
    assert.equal(otherRes.status, 200);
    const otherBody = await otherRes.json() as { notification: { customized: boolean; subject: string } };
    assert.equal(otherBody.notification.customized, false);
    assert.equal(otherBody.notification.subject, "Order {{ name }} was canceled");

    // Clean up order_cancelled override
    await w.ok("POST", "/notifications/order_cancelled/revert", {});
  });

  test("override, optimistic concurrency, version history, revert, governance L2, and outbox events", async () => {
    const first = await w.ok("PATCH", "/notifications/order_confirmation", {
      subject: "Thanks from {{ shop.name }} for {{ name }}!",
      body: "<p>Custom receipt for <strong>{{ name }}</strong> totaling {{ total_price | money_with_currency }}.</p>",
      expectedVersion: 0,
    });
    assert.equal(first.notification.customized, true);
    assert.equal(first.notification.version, 1);
    assert.deepEqual(first.userErrors, []);

    // Stale version is refused with 409
    const conflict = await w.admin("PATCH", "/notifications/order_confirmation", {
      subject: "Stale write",
      expectedVersion: 0,
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.userErrors[0].code, "CONFLICT");

    // Second update bumps to version 2
    const second = await w.ok("PATCH", "/notifications/order_confirmation", {
      subject: "Confirmed {{ name }} at {{ shop.name }}",
      expectedVersion: 1,
    });
    assert.equal(second.notification.version, 2);

    // Real order delivery uses the merchant's Liquid override
    const order1 = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "override-buyer@example.test" });
    await flush();
    const sentOverride = w.mailbox.sent.filter((m) => m.to === "override-buyer@example.test");
    assert.equal(sentOverride.length, 1);
    assert.equal(sentOverride[0].subject, `Confirmed #${order1.number} at Test shop`);
    assert.match(sentOverride[0].html, /Custom receipt for <strong>#1001<\/strong>/);

    // Revert restores defaults and records version 3 in history
    const reverted = await w.ok("POST", "/notifications/order_confirmation/revert", { expectedVersion: 2 });
    assert.equal(reverted.notification.customized, false);
    assert.equal(reverted.notification.version, 3);
    assert.equal(reverted.notification.subject, "Order {{ name }} confirmed");

    const detail = await w.ok("GET", "/notifications/order_confirmation", undefined);
    assert.deepEqual(
      detail.versions.map((v: { version: number; action: string }) => [v.version, v.action]),
      [[3, "revert"], [2, "update"], [1, "update"]],
    );

    // Real order after revert uses default template again
    const order2 = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "default-buyer@example.test" });
    await flush();
    const sentDefault = w.mailbox.sent.filter((m) => m.to === "default-buyer@example.test");
    assert.equal(sentDefault.length, 1);
    assert.equal(sentDefault[0].subject, `Order #${order2.number} confirmed`);
    assert.match(sentDefault[0].html, /Thank you for your order/);

    // Verify governance ledger recorded L1 (a person's change; the owner's own request is approved by them), movesMoney=false for both actions
    const govRows = await w.db
      .select({ action: govRequests.action, level: govRequests.level, movesMoney: govRequests.movesMoney, status: govRequests.status })
      .from(govRequests)
      .where(eq(govRequests.orgId, w.shop.orgId));
    const updates = govRows.filter((r) => r.action === "cm.notification.update");
    const reverts = govRows.filter((r) => r.action === "cm.notification.revert");
    assert.ok(updates.filter((r) => r.status === "executed").length >= 2);
    assert.ok(updates.some((r) => r.status === "failed"), "stale-version conflict recorded as failed");
    assert.ok(reverts.filter((r) => r.status === "executed").length >= 1);
    for (const r of [...updates, ...reverts]) {
      assert.equal(r.level, 1);
      assert.equal(r.movesMoney, false);
    }

    // Verify outbox topics notifications/update and notifications/revert were emitted
    const topics = await w.db.select({ topic: outbox.topic }).from(outbox).where(eq(outbox.orgId, w.shop.orgId));
    const topicSet = new Set(topics.map((r) => r.topic));
    assert.ok(topicSet.has("notifications/update"));
    assert.ok(topicSet.has("notifications/revert"));
  });

  test("disabling a disableable notification suppresses delivery without failing", async () => {
    await w.db.update(shops).set({ staffNotificationAddresses: ["ops-staff@shop.test"] }).where(eq(shops.orgId, w.shop.orgId));
    await w.ok("PATCH", "/notifications/staff_new_order", { enabled: false });

    const beforeCount = w.mailbox.sent.filter((m) => m.to === "ops-staff@shop.test").length;
    await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "buyer-staff-off@example.test" });
    await flush();
    const afterCount = w.mailbox.sent.filter((m) => m.to === "ops-staff@shop.test").length;
    assert.equal(afterCount, beforeCount, "disabled staff_new_order sends no staff alert");
    assert.equal(w.mailbox.sent.filter((m) => m.to === "buyer-staff-off@example.test").length, 1, "customer confirmation still sends");

    // Re-enable and clean up (revert keeps the on/off setting, so turn it back on)
    await w.ok("PATCH", "/notifications/staff_new_order", { enabled: true });
    await w.db.update(shops).set({ staffNotificationAddresses: [] }).where(eq(shops.orgId, w.shop.orgId));
  });

  test("a broken merchant override never blocks delivery: falls back to default and raises an ops notice", async () => {
    const logged: Record<string, unknown>[] = [];
    const restore = setLogSink((line) => logged.push(JSON.parse(line) as Record<string, unknown>));

    try {
      // Case 1: Liquid syntax error
      await w.ok("PATCH", "/notifications/order_confirmation", {
        subject: "Broken {{ name }}",
        body: "{% if name %}missing endif",
      });
      const orderSyntax = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "fallback-syntax@example.test" });
      await flush();

      const syntaxMail = w.mailbox.sent.filter((m) => m.to === "fallback-syntax@example.test");
      assert.equal(syntaxMail.length, 1, "delivery succeeded via fallback despite broken syntax");
      assert.equal(syntaxMail[0].subject, `Order #${orderSyntax.number} confirmed`);
      assert.match(syntaxMail[0].html, /Thank you for your order/);

      // Case 2: Sandbox limit exceeded (infinite/huge loop)
      await w.ok("PATCH", "/notifications/order_confirmation", {
        subject: "Loop {{ name }}",
        body: "{% for i in (1..100000) %}x{% endfor %}",
      });
      const orderLoop = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "fallback-loop@example.test" });
      await flush();

      const loopMail = w.mailbox.sent.filter((m) => m.to === "fallback-loop@example.test");
      assert.equal(loopMail.length, 1, "delivery succeeded via fallback despite sandbox limit breach");
      assert.equal(loopMail[0].subject, `Order #${orderLoop.number} confirmed`);
    } finally {
      restore();
    }

    // Ops notices recorded both in structured logs and in DB / API
    const fallbackLogs = logged.filter((l) => l.event === "ops.notification_template_fallback");
    assert.equal(fallbackLogs.length, 2);

    const dbNotices = await w.db
      .select()
      .from(notificationOpsNotices)
      .where(and(eq(notificationOpsNotices.orgId, w.shop.orgId), eq(notificationOpsNotices.handle, "order_confirmation")));
    assert.equal(dbNotices.length, 2);

    const detail = await w.ok("GET", "/notifications/order_confirmation", undefined);
    assert.equal(detail.opsNotices.length, 2);
    assert.ok(detail.notification.recentOpsNotice);

    await w.ok("POST", "/notifications/order_confirmation/revert", {});
  });

  test("preview renders drafts against a sample order and send test email delivers to the signed-in staff address", async () => {
    // Live preview: valid draft
    const good = await w.ok("POST", "/notifications/order_confirmation/preview", {
      subject: "Preview for {{ name }} at {{ shop.name }}",
      body: "<p>Hello {{ customer.first_name }}, total {{ total_price | money_with_currency }}</p>",
    });
    assert.equal(good.ok, true);
    assert.equal(good.subject, "Preview for #1001 at Test shop");
    assert.match(good.html, /Hello Alex, total \$205\.23 CAD/);

    // Live preview: broken draft returns error + default fallback
    const bad = await w.ok("POST", "/notifications/order_confirmation/preview", {
      subject: "Bad preview",
      body: '{% include "/etc/passwd" %}',
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, "SANDBOX_VIOLATION");
    assert.ok(bad.fallback.html.includes("Thank you for your order"));

    // Test email goes to signed-in staff email address (fake recording transport in tests)
    const staffKey = await createKey(w.db, {
      orgId: w.shop.orgId,
      kind: "person",
      role: "staff",
      display: "staff-tester@shop.test",
    });
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/notifications/shipping_confirmation/test-email`, {
      method: "POST",
      headers: { authorization: `Bearer ${staffKey.key}`, "content-type": "application/json" },
      body: JSON.stringify({
        subject: "Shipped {{ name }} via {{ fulfillment.tracking_company }}",
        body: "<p>Track {{ fulfillment.tracking_number }}</p>",
      }),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as { sent: boolean; to: string; subject: string };
    assert.equal(body.sent, true);
    assert.equal(body.to, "staff-tester@shop.test");
    assert.equal(body.subject, "[Test] Shipped #1001 via UPS");

    const received = w.mailbox.sent.filter((m) => m.to === "staff-tester@shop.test");
    assert.equal(received.length, 1);
    assert.match(received[0].html, /Track 1Z999AA10123456784/);
  });

  test("a test email is a governed staff write: read-only tokens cannot send, only the signed-in person's address receives it, a retry sends once", async () => {
    await w.db.update(shops).set({ contactEmail: "store-contact@shop.test" }).where(eq(shops.orgId, w.shop.orgId));
    const toContact = () => w.mailbox.sent.filter((m) => m.to === "store-contact@shop.test").length;
    const path = `/admin/v1/orgs/${w.shop.orgId}/notifications/order_confirmation/test-email`;
    const post = (app: Hono, bearer: string, headers: Record<string, string> = {}) =>
      app.request(path, { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", ...headers }, body: "{}" });
    const send = w.mailbox.send.bind(w.mailbox);
    const deliveryKeys: string[] = [];
    w.mailbox.send = async (message: EmailMessage, key?: string) => {
      if (message.to === "retry-staff@shop.test") deliveryKeys.push(String(key));
      return send(message);
    };
    try {
      const readOnly = new Hono();
      readOnly.route("/", adminRoutes(w.db, { token: "read-only-token", tokenOrgId: w.shop.orgId }, w.email));
      assert.equal((await post(readOnly, "read-only-token")).status, 403, "the read-only shared token cannot send mail");

      const unnamed = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Front desk" });
      const noAddress = await post(w.app, unnamed.key);
      assert.equal(noAddress.status, 400);
      assert.equal(((await noAddress.json()) as { userErrors: { code: string }[] }).userErrors[0].code, "MISSING_STAFF_EMAIL");
      assert.equal(toContact(), 0, "no fallback to the store contact");

      const staff = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "retry-staff@shop.test" });
      for (let i = 0; i < 2; i++) assert.equal((await post(w.app, staff.key, { "idempotency-key": "test-send-retry" })).status, 200);
      assert.equal(deliveryKeys.length, 1, "a retry under the same Idempotency-Key sends once");
      const [request] = await w.db.select({ id: govRequests.id, level: govRequests.level, movesMoney: govRequests.movesMoney }).from(govRequests)
        .where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.action, "cm.notification.test_send"), eq(govRequests.idempotencyKey, "test-send-retry")));
      assert.ok(request, "the send is a governed request");
      assert.equal(request.level, 2);
      assert.equal(request.movesMoney, false);
    } finally {
      w.mailbox.send = send;
      await w.db.update(shops).set({ contactEmail: null }).where(eq(shops.orgId, w.shop.orgId));
    }
  });

  test("rendered subjects never reach the logs: they can carry codes the live context holds", async () => {
    const logged: string[] = [];
    const restore = setLogSink((line) => logged.push(line));
    await w.ok("PATCH", "/notifications/order_confirmation", { subject: "Receipt {{ name }} LEAKCHECK" });
    w.email.allowedRecipients = ["*@allowed.test"];
    try {
      await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "not-allowed@example.test" });
      await flush();
      await logTransport().send({ from: "shop@archway.test", to: "buyer@example.test", subject: "Your gift card GC-LEAKCHECK", html: "", text: "" }, "outbox-row-1");
    } finally {
      restore();
      w.email.allowedRecipients = null;
    }
    assert.ok(logged.some((l) => l.includes('"email.skipped"')), "the skipped-recipient line is written");
    assert.ok(logged.some((l) => l.includes('"email.log_only"') && l.includes("outbox-row-1")), "the log-only line keeps the delivery id");
    assert.deepEqual(logged.filter((l) => l.includes("LEAKCHECK")), []);
    await w.ok("POST", "/notifications/order_confirmation/revert", {});
  });

  test("a tracking edit after delivery sends the shipping update, not a second delivered notice", async () => {
    const to = "delivered-once@example.test";
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: to });
    const made = await w.ok("POST", `/orders/${order.number}/fulfillments`, { notifyCustomer: true, trackingNumber: "D1" }, 201);
    await flush();
    const versionOf = async () => (await w.ok("GET", `/fulfillments/${made.fulfillment.id}`, undefined)).fulfillment.version;
    await w.ok("PATCH", `/fulfillments/${made.fulfillment.id}`, { expectedVersion: await versionOf(), shipmentStatus: "delivered", notifyCustomer: true });
    await flush();
    await w.ok("PATCH", `/fulfillments/${made.fulfillment.id}`, { expectedVersion: await versionOf(), trackingNumber: "D2", notifyCustomer: true });
    await flush();
    const shipping = w.mailbox.sent.filter((m) => m.to === to && /shipped|delivered|Shipping update/.test(m.subject)).map((m) => m.subject);
    assert.deepEqual(shipping, [
      `Order #${order.number} has shipped`,
      `Order #${order.number} has been delivered`,
      `Shipping update for order #${order.number}`,
    ]);
  });

  test("reverting a template restores its content and keeps the notification's on/off setting", async () => {
    await w.ok("PATCH", "/notifications/abandoned_checkout", { enabled: false, subject: "Come back to {{ shop.name }}" });
    const reverted = await w.ok("POST", "/notifications/abandoned_checkout/revert", {});
    assert.equal(reverted.notification.customized, false);
    assert.equal(reverted.notification.enabled, false);
    const detail = await w.ok("GET", "/notifications/abandoned_checkout", undefined);
    assert.equal(detail.versions[0].action, "revert");
    assert.equal(detail.versions[0].enabled, false);
    await w.ok("PATCH", "/notifications/abandoned_checkout", { enabled: true });
  });

  test("order email line totals subtract the line's persisted discount", async () => {
    await w.ok("PATCH", "/notifications/order_confirmation", {
      body: "{% for l in line_items %}FINAL={{ l.final_line_price }};ORIGINAL={{ l.original_line_price }};{% endfor %}",
    });
    const to = "line-discount@example.test";
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }], { email: to, codes: ["SAVE10"] });
    await flush();
    const { rows: [line] } = await w.t.pool.query<{ unit_price_minor: string; discount_minor: string }>(
      "select unit_price_minor, discount_minor from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    const original = Number(line.unit_price_minor) * 2;
    const discount = Number(line.discount_minor);
    assert.ok(discount > 0, "SAVE10 put a discount on the line");
    const mail = w.mailbox.sent.filter((m) => m.to === to).at(-1);
    assert.ok(mail?.html.includes(`FINAL=${original - discount};ORIGINAL=${original};`), mail?.html);
    await w.ok("POST", "/notifications/order_confirmation/revert", {});
  });

  test("live mail fills the shop link and customer fields that the preview shows", async () => {
    w.email.storefrontUrl = "https://store.example.test";
    const template = { subject: "Order {{ name }}", body: "URL={{ shop.url }};FIRST={{ customer.first_name }};EMAIL={{ customer.email }};" };
    try {
      const preview = await w.ok("POST", "/notifications/order_confirmation/preview", template);
      assert.ok(preview.html.includes("URL=https://store.example.test;"), preview.html);
      await w.ok("PATCH", "/notifications/order_confirmation", template);
      const to = "live-fields@example.test";
      await w.place([{ variant: w.shop.B, quantity: 1 }], { email: to });
      await flush();
      const mail = w.mailbox.sent.filter((m) => m.to === to).at(-1);
      // The test checkout's billing name is Ada Lovelace (checkout/test-support.ts).
      assert.ok(mail?.html.includes(`URL=https://store.example.test;FIRST=Ada;EMAIL=${to};`), mail?.html);
    } finally {
      delete w.email.storefrontUrl;
      await w.ok("POST", "/notifications/order_confirmation/revert", {});
    }
  });

  test("a notification listed with a topic is one the deliverer sends; the rest are preview and test only", async () => {
    const listed = await w.ok("GET", "/notifications", undefined);
    // DISPATCHED_TOPICS: the indexed email claim's topics plus the decline notice's own claim (checkouts/payment_failed).
    const topics: readonly string[] = DISPATCHED_TOPICS;
    for (const n of listed.notifications as { handle: string; topic: string | null }[]) {
      if (n.topic !== null) assert.ok(topics.includes(n.topic), `${n.handle} promises automatic mail on ${n.topic}, which nothing sends`);
    }
    const byHandle = new Map((listed.notifications as { handle: string; topic: string | null }[]).map((n) => [n.handle, n.topic]));
    assert.equal(byHandle.get("order_edited"), "orders/edited");
    assert.equal(byHandle.get("customer_account_invite"), "customer_invites/create");
    assert.equal(byHandle.get("staff_order_dispute_update"), "disputes/create");
    assert.equal(byHandle.get("payment_error"), "checkouts/payment_failed");
    assert.equal(byHandle.get("local_pickup_picked_up"), "fulfillments/update");
    assert.equal(byHandle.get("local_delivery_missed"), "fulfillments/update");
    assert.equal(byHandle.get("return_request_confirmation"), "returns/request");
    assert.equal(byHandle.get("store_credit_issued"), "store_credit/credit");
    assert.equal(byHandle.get("order_confirmation"), "orders/create");
  });

  test("two first edits of an untouched template: the later one waits and gets the version conflict", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let markSaved!: () => void;
    const saved = new Promise<void>((resolve) => { markSaved = resolve; });
    const first = w.db.transaction(async (tx) => {
      await updateNotification(tx, w.shop.orgId, "order_refund", { subject: "First {{ name }}" }, "first", 0);
      markSaved();
      await gate;
    });
    await saved;
    const second = w.db.transaction((tx) => updateNotification(tx, w.shop.orgId, "order_refund", { subject: "Second {{ name }}" }, "second", 0));
    // Let the second edit reach the row before the first commits.
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();
    await first;
    await assert.rejects(second, (error: unknown) => error instanceof WriteError && error.status === 409);
    await w.ok("POST", "/notifications/order_refund/revert", {});
  });
});
