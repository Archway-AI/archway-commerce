// The checkout theme in customer emails. The default email shell takes its styles from a `brand` object that Archway builds from the
// parsed theme. The fixture records every default template rendered with a synthetic shop.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { DEFAULT_THEME, emailBrand, parseTheme } from "../checkout/theme.ts";
import { NOTIFICATION_CATALOGUE, NOTIFICATION_HANDLES } from "./catalogue.ts";
import type { NotificationHandle } from "./catalogue.ts";
import { renderLiquidTemplate } from "./liquid.ts";
import { sampleContextFor } from "./samples.ts";

const FIXTURE = new URL("./default-renders.fixture.json", import.meta.url);
const SHOP = { name: "Synthetic Supply Co", email: "hello@synthetic-supply.example", currency: "USD", url: "https://synthetic-supply.example" };

const render = (handle: NotificationHandle, extra: Record<string, unknown> = {}) => {
  const spec = NOTIFICATION_CATALOGUE[handle];
  return renderLiquidTemplate({ subject: spec.defaultSubject, body: spec.defaultBody, ...(spec.defaultText ? { text: spec.defaultText } : {}) }, { ...sampleContextFor(handle, SHOP), ...extra });
};

// RECORD_DEFAULT_RENDERS=1 writes the fixture from today's templates.
if (process.env.RECORD_DEFAULT_RENDERS === "1") {
  writeFileSync(FIXTURE, `${JSON.stringify(Object.fromEntries(NOTIFICATION_HANDLES.map((h) => [h, render(h)])), null, 1)}\n`);
}
const recorded = JSON.parse(readFileSync(FIXTURE, "utf8")) as Record<string, { subject: string; html: string; text: string }>;

test("with no theme, every default notification renders as recorded", () => {
  assert.deepEqual(Object.keys(recorded).sort(), [...NOTIFICATION_HANDLES].sort());
  for (const handle of NOTIFICATION_HANDLES) {
    assert.deepEqual(render(handle, { brand: emailBrand(DEFAULT_THEME) }), recorded[handle], handle);
    assert.deepEqual(render(handle), recorded[handle], `${handle}, from the sample context alone`);
  }
});

const THEMED = parseTheme({
  accentColor: "#7C3AED", backgroundColor: "#FFFDF8", headerBackgroundColor: "#111827", headerTextColor: "#FFFFFF", fontFamily: "serif", borderRadiusPx: 6,
  logoUrl: "https://synthetic-supply.example/logo.png", logoMaxHeightPx: 32, emailHeaderNote: "Free returns <b>within 30 days</b>", emailFooterNote: "Questions? Reply to this email & we'll help.",
});

test("a theme colours the header, the card, the font and the links, and shows the logo with the shop's name as its text", () => {
  const { html } = render("order_confirmation", { brand: emailBrand(THEMED) });
  assert.match(html, /<div style="[^"]*background:#111827;color:#FFFFFF;[^"]*"><img src="https:\/\/synthetic-supply\.example\/logo\.png" alt="Synthetic Supply Co" height="32"/);
  assert.match(html, /<div style="max-width:600px;[^"]*background:#FFFDF8;[^"]*border-radius:6px;/);
  assert.match(html, /<body style="[^"]*font-family:Georgia,Times New Roman,serif;/);
  assert.match(html, /<a href="[^"]+" style="color:#7C3AED;">View your order confirmation page<\/a>/);
  assert.ok(!html.includes("color:#0b4fb3"), "no link keeps the default blue");
});

test("the notes are plain text, escaped once, above and below the mail, and in its text part", () => {
  for (const handle of NOTIFICATION_HANDLES) {
    const { html, text } = render(handle, { brand: emailBrand(THEMED) });
    assert.ok(html.includes("Free returns &lt;b&gt;within 30 days&lt;/b&gt;"), handle);
    assert.ok(!html.includes("<b>within"), handle);
    assert.ok(html.includes("Questions? Reply to this email &amp; we&#39;ll help.") || html.includes("Questions? Reply to this email &amp; we&#x27;ll help."), handle);
    assert.ok(html.indexOf("Free returns") < html.indexOf("<h1"), `${handle}: the header note is above the heading`);
    assert.ok(html.lastIndexOf("Questions?") > html.lastIndexOf("</h1>"), `${handle}: the footer note is at the end`);
    assert.ok(text.includes("Free returns <b>within 30 days</b>") && text.includes("Questions? Reply to this email & we'll help."), `${handle}: ${text.slice(0, 200)}`);
  }
});

test("without its logo (no longer on the shop's hosts) the themed header shows the shop's name; notes alone leave the default look", () => {
  const { html } = render("shipping_confirmation", { brand: emailBrand(THEMED, { logo: false }) });
  assert.ok(!html.includes("<img"), "no logo");
  assert.match(html, /background:#111827;color:#FFFFFF;[^"]*">Synthetic Supply Co<\/div>/);
  const notesOnly = render("order_cancelled", { brand: emailBrand(parseTheme({ emailFooterNote: "See you soon" })) });
  const plain = recorded.order_cancelled;
  assert.equal(notesOnly.html.replace(/\n<p style="[^"]*">See you soon<\/p>/, ""), plain.html);
});

test("the default frame keeps the store name in its original case and highlights at most one action", () => {
  for (const handle of NOTIFICATION_HANDLES) {
    const { html } = render(handle);
    assert.ok(!html.includes("text-transform:uppercase"), handle);
    assert.ok(html.includes("border-radius:12px"), handle);
    assert.ok(html.split("display:inline-block;padding:7px").length <= 2, handle);
  }
  assert.match(render("order_confirmation").html, /display:inline-block;[^"]+">View your order confirmation page/);
});

test("confirmation keeps the custom action before item details in both parts", () => {
  const copy = { heading: "Order received", intro_text: "Hello Alex", cta_label: "View your order", footer_text: "" };
  const { html, text } = render("order_confirmation", { copy });
  assert.match(html, /<h1[^>]*>Order received<\/h1>.*Hello Alex.*>View your order<\/a>.*Canvas Chore Jacket.*Monogram: A.R.*Quantity: 1.*Heavyweight Cotton Tee.*Quantity: 2.*Subtotal.*Shipping address.*Your gift cards/s);
  assert.match(text, /Order received.*Hello Alex.*View your order: https:.*Canvas Chore Jacket.*Heavyweight Cotton Tee/s);
  assert.match(html, /<th scope="col">Item<\/th><th scope="col">Price<\/th>/);
  assert.match(html, /aria-hidden="true"[^>]*>C<\/div>.*aria-hidden="true"[^>]*>H<\/div>/s);
  const withoutLink = render("order_confirmation", { copy, confirmation_url: "" });
  assert.doesNotMatch(withoutLink.html + withoutLink.text, /View your order/);
  assert.match(withoutLink.html, /Check your order status/);
});

test("pickup email offers the supplied order link only when available", () => {
  const url = "https://synthetic-supply.example/orders/status/example";
  const ready = render("local_pickup_ready", { order_status_url: url });
  assert.ok(ready.html.includes(`href="${url}"`));
  assert.match(ready.html, /View your order/);
  assert.doesNotMatch(render("local_pickup_ready", { order_status_url: "" }).html, /View your order|href=""/);
});

test("staff headings use the available customer and keep the order reference when absent", () => {
  assert.match(render("staff_new_order", { email: "sam@example.test" }).html, /sam@example.test placed an order/);
  assert.match(render("staff_new_order", { email: "" }).html, /New order #1001<\/h1>/);
  assert.match(render("staff_new_return_request", { customer: { email: "" } }).html, /New return request<\/h1>/);
});

test("date-only deadlines keep their calendar day regardless of the renderer time zone", () => {
  assert.match(render("staff_order_dispute_update").text, /Dec 27, 2026/);
  assert.match(render("gift_card_created").text, /Dec 31, 2027/);
});

test("each notification closes with the store name before any merchant footer note", () => {
  for (const handle of NOTIFICATION_HANDLES) {
    for (const theme of [DEFAULT_THEME, THEMED]) {
      const { html, text } = render(handle, { brand: emailBrand(theme) });
      assert.doesNotMatch(text, /<\/?(?:footer|div)\b/, handle);
      assert.match(html, /<footer [^>]*>Synthetic Supply Co<\/footer>/, handle);
      assert.ok(html.indexOf("<footer ") > html.lastIndexOf("</h1>"), handle);
      if (theme === THEMED) assert.ok(html.indexOf("<footer ") < html.indexOf("Questions?"), handle);
    }
  }
});

test("shipment links have separate lines and keep the chosen theme", () => {
  for (const handle of ["shipping_confirmation", "shipping_update"] as const) {
    for (const theme of [DEFAULT_THEME, THEMED]) {
      const brand = emailBrand(theme);
      const { html } = render(handle, { brand });
      assert.match(html, /<p style="margin:16px 0 0;"><a [^>]+>Track shipment<\/a><\/p>/);
      assert.ok(html.includes(`style="${brand.themed ? brand.link_style : "color:#57534e;text-decoration:none;"}">Check your order status</a>`));
    }
  }
});

test("staff disputes explain the provider reason and keep the original amount and currency", () => {
  const handle = "staff_order_dispute_update";
  const { text, subject } = render(handle);
  assert.match(subject, /205\.23 USD/);
  assert.match(text, /Amount: \$205\.23/);
  assert.match(text, /Reason: Suspected fraud/);
  assert.match(text, /Review evidence in Admin/);
  assert.doesNotMatch(text, /Send your evidence from/);
  for (const [amount, currency, expected] of [["100", "USD", "$100"], ["200", "JPY", "¥200"], ["7.001", "KWD", "7.001 KWD"]]) {
    const dispute = { id: "sample", kind: "inquiry", reason: "product_not_received", amount, currency, evidence_due_by: "" };
    const mail = render(handle, { dispute });
    assert.ok(mail.text.includes(`Amount: ${expected}`));
    assert.match(mail.text, /Reason: Product not received/);
  }
});

test("only staff see the return reason, escaped note and review link", () => {
  const context = { return: {
    name: "#1001-R1", review_url: "https://admin.example/returns/abc",
    return_line_items: [{ title: "Mug", quantity: 1, reason: "DAMAGED", customer_note: "<img src=x> & cracked" }],
  } };
  const staff = render("staff_new_return_request", context);
  assert.match(staff.html, /Reason given: damaged\./);
  assert.match(staff.html, /&lt;img src=x&gt; &amp; cracked/);
  assert.match(staff.html, /href="https:\/\/admin.example\/returns\/abc"[^>]*>Review return<\/a>/);
  assert.doesNotMatch(render("return_request_confirmation", context).html, /cracked|Review return|Reason given/);
  const missing = { return: { ...context.return, review_url: "", return_line_items: [{ title: "Mug", quantity: 1, reason: "", customer_note: "" }] } };
  assert.doesNotMatch(render("staff_new_return_request", missing).html, /Review return|Reason given|Note:/);
});

test("staff actions use the record link and direct staff to Admin instead of inviting replies", () => {
  const actions = {
    staff_new_order: "Open order", staff_new_draft_order: "Open draft", staff_order_dispute_update: "Review evidence",
  } as const;
  for (const handle of Object.keys(actions) as (keyof typeof actions)[]) {
    const html = render(handle, { admin_url: "https://admin.example/record", can_reply: true }).html;
    assert.match(html, new RegExp('href="https://admin.example/record"[^>]*>' + actions[handle] + '</a>'));
    assert.doesNotMatch(html, /Reply to this email/);
    assert.match(html, /Use the button above to act in Admin/);
    const unavailable = render(handle, { admin_url: "", can_reply: true }).html;
    assert.ok(!unavailable.includes(actions[handle]));
    assert.doesNotMatch(unavailable, /Reply to this email|button above/);
  }
});
