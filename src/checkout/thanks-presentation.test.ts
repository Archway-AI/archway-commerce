import assert from "node:assert/strict";
import { test } from "node:test";
import { thanksPage, type ThanksOrder } from "./thanks-page.ts";

const render = (over: Partial<ThanksOrder> = {}) => thanksPage({
  number: 42, email: null, currency: "CAD", subtotalMinor: 1000n, discountMinor: 0n,
  shippingMinor: 500n, taxMinor: 0n, totalMinor: 1500n,
  financialStatus: "paid", status: "open", capturedMinor: 1500n, refundedMinor: 0n,
  lines: [{ title: "Shirt", variantTitle: "Blue", quantity: 1, unitPriceMinor: 1000n, discountMinor: 0n }],
  ...over,
}, { storefrontUrl: "https://shop.example" });

test("a missing or malformed rate is unknown even when the order has a shipping total", () => {
  const invalid = [undefined, null, "", " ", "12.50", "2e2", "0x10", "-1", -1, -1n, 1.5, NaN, Infinity, 2 ** 53, false, [], {}];
  for (const amountMinor of invalid) {
    const html = render({ shippingMethod: { title: "Standard", amountMinor } });
    assert.match(html, /<dt>Shipping method<\/dt><dd>Standard &middot; Not known<\/dd>/);
    assert.match(html, /data-row="shipping">CA\$5\.00<\/dd>/);
  }
  assert.doesNotMatch(render(), /<dt>Shipping method<\/dt>/);
});

test("only an explicit zero is free and priced shipping uses the order currency", () => {
  for (const amountMinor of ["0", 0, 0n]) {
    assert.match(render({ shippingMethod: { title: "Pickup", amountMinor } }), /Pickup &middot; Free/);
  }
  for (const amountMinor of ["500", 500, 500n]) {
    const shippingMethod = { title: "A & B", amountMinor };
    assert.match(render({ shippingMethod }), /A &amp; B &middot; CA\$5\.00/);
    assert.match(render({ shippingMethod, currency: "USD" }), /A &amp; B &middot; \$5\.00/);
  }
});

test("a captured amount alone is labeled by stage and an absent charge creates no tender row", () => {
  const html = render();
  assert.match(html, /<dt>Amount charged<\/dt><dd>CA\$15\.00<\/dd>/);
  assert.doesNotMatch(html, /<dt>Payment method<\/dt>/);
  assert.match(html, /class="tick"/);
  assert.match(html, /Confirmation #42/);
  const partial = render({ refundedMinor: 400n, financialStatus: "partially_refunded" });
  assert.match(partial, /CA\$15\.00 was charged, and CA\$4\.00 of it was refunded/);
  assert.match(partial, /<dt>Amount charged<\/dt><dd>CA\$15\.00<\/dd>/);
  const waiting = render({ capturedMinor: 0n, financialStatus: "pending" });
  assert.doesNotMatch(waiting, /<dt>(?:Amount charged|Payment method|Amount)<\/dt>/);
});

test("a card, gift card and store credit retain their names and individual amounts", () => {
  const paymentMethod = { type: "card", brand: "visa", last4: "4242" };
  const giftCards = [{ lastCharacters: "ABCD", amountMinor: 400n }];
  assert.match(render({ paymentMethod }), /<dt>Payment method<\/dt><dd>Visa ending in 4242 &middot; CA\$15\.00<\/dd>/);
  assert.match(render({ giftCards }), /<dt>Payment method<\/dt><dd>Gift card ending in ABCD &middot; CA\$4\.00<br>CA\$11\.00<\/dd>/);
  assert.match(render({ storeCreditMinor: 1500n }), /<dt>Payment method<\/dt><dd>Store credit &middot; CA\$15\.00<\/dd>/);
  const mixed = render({ paymentMethod, giftCards, storeCreditMinor: 100n });
  assert.match(mixed, /Gift card ending in ABCD &middot; CA\$4\.00<br>Store credit &middot; CA\$1\.00<br>Visa ending in 4242 &middot; CA\$10\.00/);
});

test("failed, returned and unsettled orders keep their own status without a confirmation check", () => {
  const states: [Partial<ThanksOrder>, string][] = [
    [{ status: "cancelled" }, "Your order was cancelled"],
    [{ refundedMinor: 1500n, financialStatus: "refunded" }, "Your order was refunded"],
    [{ holdReason: "review" }, "Your order is under review"],
    [{ financialStatus: "pending", capturedMinor: 0n }, "Your payment is processing"],
    [{ financialStatus: "authorized", capturedMinor: 0n }, "Your order is received"],
  ];
  for (const [state, title] of states) {
    const html = render(state);
    assert.match(html, /<h1>Order #42<\/h1>/);
    assert.ok(html.includes(`<h2 id="status-h">${title}</h2>`));
    assert.doesNotMatch(html, /class="tick"|Confirmation #42|<dt>Amount charged<\/dt>/);
    if (state.capturedMinor !== 0n) assert.match(html, /<dt>Amount<\/dt><dd>CA\$15\.00<\/dd>/);
  }
  assert.match(render({ status: "cancelled" }), /the refund did not go through/);
});
