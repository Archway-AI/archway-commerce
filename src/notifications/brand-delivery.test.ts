// The checkout theme reaches real mail. A delivered order confirmation, the preview and the test email of a themed shop carry its
// header colours, its logo (only while the logo's domain is verified) and its notes; another shop's mail is untouched.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { shopDomains } from "../db/schema.ts";
import { deliverEmails, settleBackgroundEmails } from "../email/deliver.ts";
import { createKey } from "../governance/keys.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

const LOGO = "https://mail.brand.example/logo.png";

describe("the checkout theme in delivered mail, previews and test emails", () => {
  let w: OrderWorld;
  before(async () => {
    w = await orderWorld("brandmail");
    await w.db.insert(shopDomains).values({ orgId: w.shop.orgId, host: "mail.brand.example", verified: true });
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

  test("an unthemed shop's confirmation keeps the default frame", async () => {
    await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "plain@example.test" });
    await flush();
    const [mail] = mailTo("plain@example.test");
    assert.ok(mail);
    assert.match(mail.html, /<body style="margin:0;padding:24px 12px;background:#f4f4f2;font-family:Arial,Helvetica,sans-serif;/);
    assert.match(mail.html, /<p style="margin:0 0 16px;font-size:14px;letter-spacing:\.04em;text-transform:uppercase;color:#4a4a4a;">Test shop<\/p>/);
  });

  test("a themed shop's confirmation has its header, logo, link colour and notes", async () => {
    const saved = await w.admin("PUT", "/checkout-theme", { accentColor: "#7C3AED", headerBackgroundColor: "#111827", headerTextColor: "#FFFFFF", logoUrl: LOGO, emailHeaderNote: "Free returns for 30 days", emailFooterNote: "Thanks for shopping <small> & local" });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "themed@example.test" });
    await flush();
    const [mail] = mailTo("themed@example.test");
    assert.ok(mail);
    assert.match(mail.html, /background:#111827;color:#FFFFFF;[^"]*"><img src="https:\/\/mail\.brand\.example\/logo\.png" alt="Test shop"/);
    assert.match(mail.html, /style="color:#7C3AED;">/);
    assert.ok(mail.html.includes("Free returns for 30 days"));
    assert.ok(mail.html.includes("Thanks for shopping &lt;small&gt; &amp; local"));
    assert.ok(mail.text.includes("Thanks for shopping <small> & local"), mail.text);
  });

  test("a logo whose domain is no longer verified is left out of the mail; the colours stay", async () => {
    await w.db.update(shopDomains).set({ verified: false }).where(and(eq(shopDomains.orgId, w.shop.orgId), eq(shopDomains.host, "mail.brand.example")));
    await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "nologo@example.test" });
    await flush();
    const [mail] = mailTo("nologo@example.test");
    assert.ok(!mail.html.includes("mail.brand.example"));
    assert.match(mail.html, /background:#111827;color:#FFFFFF;[^"]*">Test shop<\/div>/);
    await w.db.update(shopDomains).set({ verified: true }).where(and(eq(shopDomains.orgId, w.shop.orgId), eq(shopDomains.host, "mail.brand.example")));
  });

  test("the preview and the test email show the shop's theme", async () => {
    const preview = await w.ok("POST", "/notifications/shipping_confirmation/preview", {});
    assert.match(preview.html, /background:#111827;color:#FFFFFF;/);
    assert.ok(preview.html.includes("Free returns for 30 days"));
    const staff = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "brand-tester@shop.test" });
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/notifications/order_confirmation/test-email`, {
      method: "POST", headers: { authorization: `Bearer ${staff.key}`, "content-type": "application/json" }, body: "{}",
    });
    assert.equal(res.status, 200, await res.clone().text());
    const [mail] = mailTo("brand-tester@shop.test");
    assert.match(mail.html, /background:#111827;color:#FFFFFF;/);
    assert.ok(mail.html.includes("Free returns for 30 days"));
  });
});
