// Safe structured email copy. A shop may change four pieces of a default notification's wording (heading, introText, ctaLabel,
// footerText) as plain text, while custom bodies stay off. The text is never template source: introText may name three values, which Archway
// fills in as plain text, and the body engine escapes the result once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { UserError } from "../admin/input.ts";
import { NOTIFICATION_CATALOGUE, NOTIFICATION_HANDLES } from "./catalogue.ts";
import type { NotificationHandle } from "./catalogue.ts";
import { copyContext, NO_COPY, parseCopyField } from "./copy.ts";
import type { NotificationCopy } from "./copy.ts";
import { renderLiquidTemplate } from "./liquid.ts";
import { sampleContextFor } from "./samples.ts";

const refused = (field: string, value: unknown) => {
  try {
    parseCopyField(field as never, value);
  } catch (error) {
    assert.ok(error instanceof UserError);
    assert.equal(error.status, 400);
    assert.deepEqual(error.field, [field]);
    return true;
  }
  return false;
};

test("copy is plain text: no link, no template code, no control characters, and within its length", () => {
  assert.equal(parseCopyField("heading", "  Thanks a bunch!  "), "Thanks a bunch!");
  assert.equal(parseCopyField("heading", ""), null);
  assert.equal(parseCopyField("heading", null), null);
  assert.equal(parseCopyField("footerText", "Questions? Reply <here> & we'll help."), "Questions? Reply <here> & we'll help.");
  for (const [field, value] of [
    ["heading", "Visit https://evil.example"], ["heading", "see www.evil.example"], ["heading", "{{ shop.name }}"], ["ctaLabel", "{% if x %}Go{% endif %}"],
    ["footerText", "a\u0000b"], ["heading", 42], ["heading", "h".repeat(151)], ["ctaLabel", "c".repeat(61)], ["introText", "i".repeat(1001)], ["footerText", "f".repeat(501)],
    ["introText", "Hi {{ customer.email }}"], ["introText", "Hi {{ customer.first_name | upcase }}"], ["introText", "Hi {{customer.first_name"], ["introText", "{{ order.name }}"],
  ] as const) {
    assert.ok(refused(field, value), `${field}: ${String(value).slice(0, 40)}`);
  }
  assert.equal(parseCopyField("introText", "Hi {{ customer.first_name }}, order {{name}} from {{  shop.name }} is in."), "Hi {{ customer.first_name }}, order {{name}} from {{  shop.name }} is in.");
});

test("introText's three values are filled in as plain text; nothing else is read from the mail's data", () => {
  const filled = copyContext({ ...NO_COPY, introText: "Hi {{ customer.first_name }}, {{ name }} from {{shop.name}}." }, { customer: { first_name: "<b>Alex</b>" }, name: "#1001", shop: { name: "Synthetic & Co" } });
  assert.equal(filled.intro_text, "Hi <b>Alex</b>, #1001 from Synthetic & Co.");
  assert.deepEqual(copyContext(NO_COPY, {}), { heading: "", intro_text: "", cta_label: "", footer_text: "" });
});

const COPY: NotificationCopy = { heading: "Your box of joy is confirmed <3", introText: "Hi {{ customer.first_name }}, {{ name }} is on our workbench.", ctaLabel: "See your order", footerText: "Made in small batches & shipped with care." };
const render = (handle: NotificationHandle, copy: NotificationCopy) => {
  const spec = NOTIFICATION_CATALOGUE[handle];
  const context = sampleContextFor(handle);
  return renderLiquidTemplate({ subject: spec.defaultSubject, body: spec.defaultBody, ...(spec.defaultText ? { text: spec.defaultText } : {}) }, { ...context, copy: copyContext(copy, context) });
};

test("each default notification names the copy it takes, and its default wording for each", () => {
  for (const handle of NOTIFICATION_HANDLES) {
    const spec = NOTIFICATION_CATALOGUE[handle];
    assert.ok(spec.copyFields.includes("heading") && spec.copyFields.includes("footerText"), handle);
    assert.ok(spec.defaultCopy.heading, handle);
  }
  assert.deepEqual(NOTIFICATION_CATALOGUE.order_confirmation.defaultCopy, {
    heading: "Thank you for your order", introText: "Order <strong>{{ name }}</strong> is confirmed. We will email you again if anything changes.", ctaLabel: "View your order confirmation page",
  });
  assert.deepEqual(NOTIFICATION_CATALOGUE.order_cancelled.copyFields, ["heading", "introText", "footerText"], "no button, so no button label");
  assert.deepEqual(NOTIFICATION_CATALOGUE.staff_new_order.copyFields, ["heading", "footerText"]);
});

test("the copy replaces the heading, the opening line and the button label, and adds the closing line, escaped once", () => {
  const { html, text } = render("order_confirmation", COPY);
  assert.match(html, /<h1 style="font-size:24px;font-weight:600;margin:0 0 8px;">Your box of joy is confirmed &lt;3<\/h1>/);
  assert.match(html, /<p style="margin:0 0 16px;">Hi Alex, #1001 is on our workbench\.<\/p>/);
  assert.match(html, /">See your order<\/a>/);
  assert.ok(!html.includes("View your order confirmation page"));
  assert.ok(html.includes("Made in small batches &amp; shipped with care."));
  assert.ok(text.includes("Your box of joy is confirmed <3") && text.includes("Hi Alex, #1001 is on our workbench.") && text.includes("See your order:") && text.includes("Made in small batches & shipped with care."), text);
  for (const handle of NOTIFICATION_HANDLES) {
    const out = render(handle, COPY);
    assert.ok(out.html.includes("Your box of joy is confirmed &lt;3") && out.html.includes("Made in small batches &amp; shipped with care."), handle);
  }
});

test("a customer value that looks like markup or a template stays text", () => {
  const spec = NOTIFICATION_CATALOGUE.customer_account_welcome;
  const context = { ...sampleContextFor("customer_account_welcome"), customer: { ...(sampleContextFor("customer_account_welcome").customer as object), first_name: "<img src=https://evil.example/x>{{ shop.email }}" } };
  const { html } = renderLiquidTemplate({ subject: spec.defaultSubject, body: spec.defaultBody }, { ...context, copy: copyContext({ ...NO_COPY, introText: "Hi {{ customer.first_name }}" }, context) });
  assert.ok(html.includes("Hi &lt;img src=https://evil.example/x&gt;{{ shop.email }}"), html.slice(0, 900));
  assert.ok(!html.includes("<img src=https://evil.example"));
});

test("introText may not name a property every object has", () => {
  for (const name of ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf", "__defineGetter__", "isPrototypeOf"]) {
    assert.ok(refused("introText", `Hi {{ ${name} }}`), name);
  }
  assert.equal(copyContext({ ...NO_COPY, introText: "Hi {{ __proto__ }}" }, {}).intro_text, "Hi {{ __proto__ }}", "filling in never reads an inherited name");
});

// Plain text cannot hold an amount, so an opening line that shows one (or any value besides the three introText may name) is not a
// copy slot: a custom line would drop the amount or hard-code a wrong one.
test("an opening line that shows the mail's own values, such as an amount, cannot be replaced; the heading and closing line still can", () => {
  for (const handle of ["draft_order_invoice", "gift_card_created", "order_refund", "return_approved", "exchange_created", "staff_low_stock"] as const) {
    const spec = NOTIFICATION_CATALOGUE[handle];
    assert.ok(!spec.copyFields.includes("introText"), handle);
    assert.ok(spec.lockedCopyFields.includes("introText"), handle);
    assert.equal(spec.defaultCopy.introText, undefined, handle);
  }
  assert.ok(NOTIFICATION_CATALOGUE.order_confirmation.copyFields.includes("introText"), "an opening line with only {{ name }} stays a slot");
  for (const handle of NOTIFICATION_HANDLES) {
    for (const value of Object.values(NOTIFICATION_CATALOGUE[handle].defaultCopy)) {
      assert.ok(!/money|\{%/.test(String(value)), `${handle}: ${value}`);
    }
  }
  const plain = { ...NO_COPY };
  for (const [handle, amount] of [["draft_order_invoice", /Amount due: <strong>/], ["gift_card_created", /gift card/i]] as const) {
    const custom = render(handle, { ...plain, heading: "A custom heading", footerText: "A custom closing line" });
    const base = render(handle, plain);
    assert.match(custom.html, />A custom heading<\/h1>/);
    assert.match(custom.html, amount);
    const intro = (html: string) => /<\/h1>\n<p style="margin:0 0 16px;">([\s\S]*?)<\/p>/.exec(html)?.[1];
    assert.equal(intro(custom.html), intro(base.html), `${handle}: the amount line is the default's`);
    assert.ok(/\$|USD|\d/.test(intro(custom.html) ?? ""), `${handle}: the amount is shown`);
  }
});

// A mail client makes a link of an address written with full-width characters, and of a bare domain with a path.
test("a link is refused after NFKC: full-width schemes and a bare domain with a path; a dotted word with no path is still text", () => {
  for (const value of ["https：／／evil.example", "Pay at evil.example/pay now", "go to Shop.Evil.Example/x", "ｗｗｗ．evil．example"]) {
    assert.ok(refused("footerText", value), value);
  }
  for (const value of ["Ratio 1.5/2 is fine", "Visit evil.example today", "Thanks, and/or see you soon."]) {
    assert.equal(parseCopyField("footerText", value), value, value);
  }
});

// More forms a mail client makes a link of. The check maps the full stops and slashes NFKC keeps (an ideographic full stop, a
// fraction slash, a division slash) to "." and "/" first. A dotted word with no path, query, fragment or port is still text.
test("a link is refused with a port, a query, a fragment, a mail or script scheme, one slash, or a look-alike full stop or slash", () => {
  for (const value of ["evil.example:8080/pay", "evil.example?pay=1", "evil.example#pay", "mailto:a@evil.example", "tel:+15550001111", "javascript:alert(1)", "data:text/html,hi", "http:/evil.example", "evil\u3002example/pay", "evil\uff61example/pay", "evil.example\u2044pay", "evil.example\u2215pay", "evil.example\uff0fpay"]) {
    assert.ok(refused("footerText", value), value);
    assert.ok(refused("footerText", `Pay at ${value} today`), `in a sentence: ${value}`);
  }
  for (const value of ["Ratio 1.5/2 is fine", "Visit evil.example today", "Thanks. See you", "Have you seen evil.example? It is new.", "Your data: we keep it safe."]) {
    assert.equal(parseCopyField("footerText", value), value, value);
  }
});
