// The address checks on a shop's own email body have been bypassed round after round. Product decision:
// ship notification templates with custom email content turned off, and harden the checks later. Every way to write a custom body is refused with a
// clear 4xx (REST, the MCP tools, which call REST, and an approval of a request held before the change, which fails with a readable reason), and a
// custom body saved earlier is kept in the table but never sent: delivery, preview and test emails use the default template. The subject (an email
// header, one line, no markup) and the on/off switch stay editable.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { createKey } from "../governance/keys.ts";
import { standaloneGovernance } from "../governance/standalone.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { NOTIFICATION_CATALOGUE } from "./catalogue.ts";
import { renderLiquidTemplate } from "./liquid.ts";
import { sampleContextFor } from "./samples.ts";
import { renderForShop } from "./service.ts";

const CUSTOM = "<p>custom body {{ order.name }}</p>";
const OFF = /not available yet/;

describe("custom notification email content is turned off", () => {
  let w: OrderWorld;
  let owner: string;
  let staff: Awaited<ReturnType<typeof createKey>>;
  before(async () => {
    w = await orderWorld("f6tplof");
    owner = (await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "owner@shop.example" })).key;
    staff = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "sam@shop.example" });
  });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  const row = async (handle: string) => (await w.t.pool.query("select subject, body, version from base.cm__notification_templates where org_id = $1 and handle = $2", [w.shop.orgId, handle])).rows[0];

  test("a PATCH with a body is refused with a clear 400 and changes nothing; a subject and the on/off switch still save", async () => {
    const refused = await w.admin("PATCH", "/notifications/order_confirmation", { body: CUSTOM }, owner);
    assert.equal(refused.status, 400, JSON.stringify(refused.json));
    assert.equal(refused.json.userErrors?.[0]?.code, "CUSTOM_BODY_DISABLED", JSON.stringify(refused.json));
    assert.match(JSON.stringify(refused.json), OFF);
    const both = await w.admin("PATCH", "/notifications/order_confirmation", { subject: "Thanks {{ order.name }}", body: CUSTOM }, owner);
    assert.equal(both.status, 400, "a body alongside a subject is refused as a whole");
    assert.equal(await row("order_confirmation"), undefined, "nothing was saved");

    const saved = await w.admin("PATCH", "/notifications/abandoned_checkout", { subject: "Come back to {{ shop.name }}", enabled: false }, owner);
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal(saved.json.notification.subject, "Come back to {{ shop.name }}");
    assert.equal(saved.json.notification.enabled, false);
    assert.equal(saved.json.notification.bodyEditable, false);
  });

  test("preview and test email refuse a draft body", async () => {
    const preview = await w.admin("POST", "/notifications/order_confirmation/preview", { body: CUSTOM }, owner);
    assert.equal(preview.status, 400, JSON.stringify(preview.json));
    assert.match(JSON.stringify(preview.json), OFF);
    const subjectOnly = await w.admin("POST", "/notifications/order_confirmation/preview", { subject: "Hi" }, owner);
    assert.equal(subjectOnly.status, 200, JSON.stringify(subjectOnly.json));
    const testEmail = await w.admin("POST", "/notifications/order_confirmation/test-email", { body: CUSTOM }, owner);
    assert.equal(testEmail.status, 400, JSON.stringify(testEmail.json));
    assert.match(JSON.stringify(testEmail.json), OFF);
  });

  test("a body change held for approval before this release fails on approval with a readable reason", async () => {
    const gov = standaloneGovernance(w.db);
    const actor = { kind: "person" as const, id: staff.id, display: "sam@shop.example", role: "staff" as const, orgId: w.shop.orgId };
    const held = await gov.submit({ action: "cm.notification.update", params: { handle: "shipping_confirmation", body: { body: CUSTOM }, actorDisplay: "sam@shop.example" }, actor, idempotencyKey: randomUUID() });
    assert.equal(held.status, "pending");
    const approved = await w.admin("POST", `/approvals/${held.id}/approve`, {}, owner);
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    assert.equal(approved.json.approval.status, "failed");
    assert.equal(approved.json.approval.outcome.code, "CUSTOM_BODY_DISABLED");
    assert.match(approved.json.approval.outcome.error, OFF);
    assert.equal(await row("shipping_confirmation"), undefined, "nothing was saved");
  });

  test("a custom body saved earlier stays in the table but is never sent: delivery and the admin view use the default", async () => {
    await w.t.pool.query(`insert into base.cm__notification_templates (org_id, handle, enabled, subject, body, version, updated_by, created_at, updated_at)
      values ($1, 'order_cancelled', true, 'Cancelled {{ order.name }}', $2, 1, 'before', now(), now())`, [w.shop.orgId, CUSTOM]);
    const spec = NOTIFICATION_CATALOGUE.order_cancelled;
    const context = sampleContextFor("order_cancelled");
    const out = await renderForShop(w.db, w.shop.orgId, "order_cancelled", context);
    assert.equal(out.disabled, false);
    if (out.disabled) return;
    const plain = renderLiquidTemplate({ subject: "Cancelled {{ order.name }}", body: spec.defaultBody, ...(spec.defaultText ? { text: spec.defaultText } : {}) }, context);
    assert.equal(out.rendered.html, plain.html, "the default body is sent");
    assert.equal(out.rendered.subject, plain.subject, "the shop's subject is kept");
    assert.ok(!out.rendered.html.includes("custom body"));
    assert.equal((await row("order_cancelled")).body, CUSTOM, "the saved body is kept");

    const view = (await w.admin("GET", "/notifications/order_cancelled", undefined, owner)).json.notification;
    assert.equal(view.body, spec.defaultBody, "the editor shows what is sent");
    assert.equal(view.bodyEditable, false);
    assert.equal(view.customBodyKept, true);
    const preview = await w.admin("POST", "/notifications/order_cancelled/preview", {}, owner);
    assert.ok(!JSON.stringify(preview.json).includes("custom body"), "the preview shows the default body");

    // The editor offers revert for a kept body, so a shop can clear it: the row's body goes, and the view no longer flags it.
    const reverted = await w.admin("POST", "/notifications/order_cancelled/revert", { expectedVersion: 1 }, owner);
    assert.equal(reverted.status, 200, JSON.stringify(reverted.json));
    assert.equal(reverted.json.notification.customBodyKept, false);
    assert.equal((await row("order_cancelled")).body, null);
  });
});
