import assert from "node:assert/strict";
import test from "node:test";
import { renderCheckoutBlocks } from "./blocks.ts";
import { pendingPage, thanksPage } from "./thanks-page.ts";
import { signInCheckoutPage, summaryParts } from "./pages.ts";

test("tracking shows quantities in a column and retains the full price breakdown", () => {
  const { items, totals } = summaryParts({
    currency: "USD", lines: [{ title: "Bowl", variantTitle: "", quantity: 2, lineMinor: 1800n }],
    subtotalMinor: 1800n, discountMinor: 0n, shippingMinor: 0n, taxMinor: 0n, totalMinor: 1800n,
  }, "status");
  const html = items + totals;
  assert.match(html, /Item.*Qty.*Total.*Bowl.*Quantity .*2.*\$18\.00.*Subtotal/s);
  assert.doesNotMatch(html, />USD<|<details/);
});


test("required sign-in keeps checkout visible without payment credentials or submit actions", () => {
  const html = signInCheckoutPage("https://store.test", {}, "https://store.test/cart", "shop");
  assert.match(html, /Contact.*Sign in to check out.*account\/login\?orgId=shop.*Delivery.*Order summary.*Payment.*disabled>Pay now/s);
  assert.doesNotMatch(html, /data-client-secret|<script|<form/);
});

test("processing has no invented order number or settlement", () => {
  const html = pendingPage("/", {}, "processing", "cs_test");
  assert.doesNotMatch(html, /class="shop-alert"><svg/);
  assert.match(html, /Your payment is processing.*Check again.*Items.*Amount.*Not known.*Awaiting confirmation/s);
  assert.doesNotMatch(html, /Order #|Payment confirmed/);
});

test("confirmed text signup follows payment, with explicit consent and the receipt still reachable", () => {
  const slot = "thank_you_after_details";
  const { html } = renderCheckoutBlocks([{ slot, id: "updates", enabled: true, order: 1, type: "sms_opt_in",
    heading: "Stay in touch", placeholder: "+1", defaultCountry: "CA", listKey: "updates",
    consentCopy: "I agree to get offers by text", ctaLabel: "Sign up" }], slot, undefined, new Map([["updates", [{ proof: "example" }]]]));
  const page = thanksPage({ number: 42, email: null, currency: "USD", subtotalMinor: 100n, discountMinor: 0n,
    shippingMinor: 0n, taxMinor: 0n, totalMinor: 100n, financialStatus: "paid", status: "open", capturedMinor: 100n,
    refundedMinor: 0n, lines: [] }, { storefrontUrl: "/", receiptUrl: "/receipt", blocks: {
      html: { [slot]: html }, interactive: true, style: "", hash: null, iconOrigins: [], events: [], assignments: undefined,
    } });
  assert.match(page, /Thank you for your order.*Payment.*Confirmed.*Stay in touch.*Mobile number<input.*country code.*checkbox" required> I agree to get offers by text.*Sign up/s);
  assert.match(page, /Sign up.*Subtotal.*Taxes.*Order details.*Print receipt/s);
  assert.doesNotMatch(page, /<details|Show order summary/);
  assert.match(page, /class="button secondary" href="\/">Continue shopping/);
});

test("a settled payment never asks the buyer to confirm or pay again", () => {
  const page = pendingPage("/", {}, "paid", "cs_paid");
  assert.match(page, /Your payment went through.*<dd id="pending-status">Paid/s);
  assert.doesNotMatch(page, />Confirm your payment</);
});

test("the sign-in gate shows merchandise and configured choices without allowing payment", () => {
  const html = signInCheckoutPage("/", {}, "/cart", "shop", {
    lines: [{ title: "Bowl <green>", variantTitle: "", lineMinor: 9200n, quantity: 1 }],
    currency: "USD", subtotalMinor: 9200n, country: "United Kingdom", presets: [500, 1000], custom: true,
  });
  assert.match(html, /Bowl &lt;green&gt;.*\$92\.00.*Use store credit.*5%.*10%.*Custom tip.*Subtotal.*\$92\.00/s);
  assert.match(html, /Payment method<select disabled>.*Card.*disabled>Pay now/s);
  assert.doesNotMatch(html, /<script|<form|data-client-secret|card-number/);
});
