// Structured email copy through the admin API: PATCH /notifications/:handle takes heading, introText, ctaLabel and footerText as plain text, while the
// body stays the product's own (custom bodies off). The copy is versioned, cleared by revert, shown in the preview and the test email
// (saved or draft), and sent in real mail escaped once.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { deliverEmails, settleBackgroundEmails } from "../email/deliver.ts";
import { createKey } from "../governance/keys.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { customBodiesOn } from "./service.ts";

const COPY = { heading: "Your order is in good hands", introText: "Hi {{ customer.first_name }}, {{ name }} from {{ shop.name }} is confirmed.", ctaLabel: "See it here", footerText: "Made with care & shipped <fast>." };

describe("structured email copy through the admin API", () => {
  let w: OrderWorld;
  before(async () => {
    w = await orderWorld("ntfcopy");
  });
  after(async () => {
    await settleBackgroundEmails();
    await w.done();
  });
  const flush = async () => {
    await settleBackgroundEmails();
    await deliverEmails(w.db, w.email);
  };
  const mailTo = (to: string) => w.mailbox.sent.filter((m) => m.to === to);

  test("the copy saves as a new version, shows in the view, and leaves the body the product's own", async () => {
    assert.equal(customBodiesOn(), false);
    const saved = await w.admin("PATCH", "/notifications/order_confirmation", COPY);
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    const n = saved.json.notification;
    assert.deepEqual(n.copy, COPY);
    assert.equal(n.customized, true);
    assert.equal(n.bodyEditable, false);
    assert.deepEqual(n.copyFields, ["heading", "introText", "ctaLabel", "footerText"]);
    assert.equal(n.defaultCopy.heading, "Thank you for your order");
    assert.equal(n.version, 1);
    const detail = (await w.admin("GET", "/notifications/order_confirmation")).json;
    assert.deepEqual(detail.versions[0].copy, COPY);

    const one = await w.admin("PATCH", "/notifications/order_confirmation", { ctaLabel: "", expectedVersion: 1 });
    assert.equal(one.status, 200);
    assert.deepEqual(one.json.notification.copy, { ...COPY, ctaLabel: null }, "an empty field returns to the default wording; the others stay");
  });

  test("copy that is not plain text, a piece the mail does not have, or a body is refused by field", async () => {
    for (const [body, field, code] of [
      [{ heading: "<b>{{ shop.email }}</b>" }, "heading", "INVALID"],
      [{ introText: "Hi {{ customer.email }}" }, "introText", "INVALID"],
      [{ footerText: "Visit https://elsewhere.example" }, "footerText", "INVALID"],
      [{ heading: "x".repeat(151) }, "heading", "TOO_LONG"],
      [{ ctaLabel: "Open" }, "ctaLabel", "INVALID"],
      [{ body: "<p>mine</p>" }, "body", "CUSTOM_BODY_DISABLED"],
    ] as const) {
      const res = await w.admin("PATCH", "/notifications/order_cancelled", body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.deepEqual(res.json.userErrors[0].field, [field], JSON.stringify(res.json));
      assert.equal(res.json.userErrors[0].code, code);
    }
  });

  test("real mail carries the copy, with the order's values filled in as text", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "copy-buyer@example.test" });
    await flush();
    const [mail] = mailTo("copy-buyer@example.test");
    assert.ok(mail, "the confirmation was sent");
    assert.match(mail.html, /<h1 style="font-size:24px;font-weight:600;margin:0 0 8px;">Your order is in good hands<\/h1>/);
    assert.ok(mail.html.includes(`#${order.number} from Test shop is confirmed.`), mail.html.slice(0, 1600));
    assert.ok(mail.html.includes("Made with care &amp; shipped &lt;fast&gt;."));
    assert.ok(mail.html.includes("View your order confirmation page") || !mail.html.includes("See it here"), "the cleared label is the default again");
    assert.ok(mail.text.includes("Made with care & shipped <fast>."), mail.text);
  });

  test("the preview and the test email show draft copy without saving it", async () => {
    const preview = await w.ok("POST", "/notifications/shipping_confirmation/preview", { heading: "On its way!", ctaLabel: "Follow the parcel" });
    assert.match(preview.html, />On its way!<\/h1>/);
    assert.match(preview.html, />Follow the parcel<\/a>/);
    const badDraft = await w.admin("POST", "/notifications/shipping_confirmation/preview", { heading: "{% raw %}" });
    assert.equal(badDraft.status, 400);
    assert.equal((await w.admin("GET", "/notifications/shipping_confirmation")).json.notification.version, 0, "a preview saves nothing");

    const staff = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "copy-tester@shop.test" });
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/notifications/order_confirmation/test-email`, {
      method: "POST", headers: { authorization: `Bearer ${staff.key}`, "content-type": "application/json" }, body: JSON.stringify({ heading: "Draft heading" }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    const [mail] = mailTo("copy-tester@shop.test");
    assert.match(mail.html, />Draft heading<\/h1>/);
    assert.ok(mail.html.includes("Made with care &amp; shipped &lt;fast&gt;."), "the saved pieces the draft leaves out still show");
  });

  test("revert clears the copy and records it in the history", async () => {
    const before = (await w.admin("GET", "/notifications/order_confirmation")).json.notification.version;
    const reverted = await w.admin("POST", "/notifications/order_confirmation/revert", { expectedVersion: before });
    assert.equal(reverted.status, 200);
    assert.deepEqual(reverted.json.notification.copy, { heading: null, introText: null, ctaLabel: null, footerText: null });
    assert.equal(reverted.json.notification.customized, false);
    const detail = (await w.admin("GET", "/notifications/order_confirmation")).json;
    assert.deepEqual(detail.versions[0].copy, { heading: null, introText: null, ctaLabel: null, footerText: null });
    await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "after-revert@example.test" });
    await flush();
    assert.match(mailTo("after-revert@example.test")[0].html, />Thank you for your order<\/h1>/);
  });

  // A stored value that does not parse (written before the check, or by hand) must never stop delivery: that piece shows the
  // default wording and the mail is sent.
  test("an introText naming an inherited property is refused, and a stored one never stops the mail", async () => {
    for (const name of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      const res = await w.admin("PATCH", "/notifications/order_confirmation", { introText: `Hi {{ ${name} }}` });
      assert.equal(res.status, 400, name);
      assert.deepEqual(res.json.userErrors[0].field, ["introText"], name);
    }
    await w.t.pool.query(
      "update base.cm__notification_templates set heading = $3, intro_text = $4 where org_id = $1 and handle = $2",
      [w.shop.orgId, "order_confirmation", "A heading that still shows", "Hi {{ __proto__ }}, thanks."],
    );
    await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "stored-bad@example.test" });
    await flush();
    const [mail] = mailTo("stored-bad@example.test");
    assert.ok(mail, "the confirmation was sent");
    assert.match(mail.html, />A heading that still shows<\/h1>/);
    assert.ok(mail.html.includes("is confirmed. We will email you again if anything changes."), "the bad piece shows the default wording");
    assert.ok(!mail.html.includes("__proto__"));
  });

  test("an opening line that shows an amount cannot be replaced, and the refusal says why", async () => {
    for (const handle of ["draft_order_invoice", "gift_card_created"]) {
      const res = await w.admin("PATCH", `/notifications/${handle}`, { introText: "Thanks!" });
      assert.equal(res.status, 400, handle);
      assert.deepEqual(res.json.userErrors[0].field, ["introText"]);
      assert.match(res.json.userErrors[0].message, /amount/, handle);
      assert.equal((await w.admin("PATCH", `/notifications/${handle}`, { heading: "Your invoice", footerText: "Thanks!" })).status, 200, handle);
    }
  });

  // The other branch: with a custom subject the mail takes the override path, and a bad stored piece still shows the default wording.
  test("with a custom subject, a stored bad piece of copy still never stops the mail", async () => {
    const saved = await w.admin("PATCH", "/notifications/order_confirmation", { subject: "Your order {{ name }}" });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    await w.t.pool.query("update base.cm__notification_templates set intro_text = $3 where org_id = $1 and handle = $2", [w.shop.orgId, "order_confirmation", "Hi {{ constructor }}"]);
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "override-bad@example.test" });
    await flush();
    const [mail] = mailTo("override-bad@example.test");
    assert.ok(mail, "the confirmation was sent");
    assert.equal(mail.subject, `Your order #${order.number}`);
    assert.ok(mail.html.includes("is confirmed. We will email you again if anything changes."));
    assert.ok(!mail.html.includes("constructor"));
  });

  // The copy is words the shop typed into its customers' mail, so an agent without customer_pii reads it as null, the same as the
  // subject and body, on the list, the detail and each saved version. A person reads it.
  test("an agent without customer_pii reads the copy as null on every read route; a person reads it", async () => {
    await w.t.pool.query("update base.cm__notification_templates set heading = 'Heading zqxw', intro_text = 'Intro zqxw', cta_label = 'Button zqxw', footer_text = 'Footer zqxw' where org_id = $1 and handle = 'order_confirmation'", [w.shop.orgId]);
    await w.t.pool.query("update base.cm__notification_template_versions set heading = 'Old heading zqxw', intro_text = 'Old intro zqxw', cta_label = 'Old button zqxw', footer_text = 'Old footer zqxw' where org_id = $1 and handle = 'order_confirmation'", [w.shop.orgId]);
    const staff = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Copy reader" });
    const agent = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Copy bot", onBehalfOf: staff.id });
    const none = { heading: null, introText: null, ctaLabel: null, footerText: null };
    const list = await w.admin("GET", "/notifications", undefined, agent.key);
    assert.equal(list.status, 200, JSON.stringify(list.json));
    const detail = await w.admin("GET", "/notifications/order_confirmation", undefined, agent.key);
    assert.equal(detail.status, 200, JSON.stringify(detail.json));
    assert.deepEqual(detail.json.notification.copy, none);
    assert.ok(detail.json.versions.length > 0);
    for (const v of detail.json.versions) assert.deepEqual(v.copy, none);
    for (const body of [list.json, detail.json]) assert.ok(!JSON.stringify(body).includes("zqxw"), "no piece of copy reaches the agent");
    assert.equal(detail.json.notification.defaultCopy.heading, "Thank you for your order", "the product's own wording stays readable");
    const asPerson = (await w.admin("GET", "/notifications/order_confirmation", undefined, staff.key)).json;
    assert.deepEqual(asPerson.notification.copy, { heading: "Heading zqxw", introText: "Intro zqxw", ctaLabel: "Button zqxw", footerText: "Footer zqxw" });
    assert.equal(asPerson.versions[0].copy.heading, "Old heading zqxw");
  });
});
