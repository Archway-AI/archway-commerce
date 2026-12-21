// The checkout theme in customer emails. The default email shell takes its styles from a `brand` object that Archway builds from the
// parsed theme, never from a template a shop writes. A shop with no theme gets, byte for byte, the mail it got before themes existed: the fixture
// below was recorded from the default templates before themes, with a synthetic shop.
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

test("with no theme, every default notification renders exactly as it did before themes", () => {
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
