// The Elements checkout page for a fixed checkout. A subscription session charges its shipping as a line of its own (start.ts sessionParams), so
// Stripe's session has no shipping rate to show and no methods to pick: the page keeps the server's Shipping row, and lists the rates itself.
// Picking another loads the page again with it, which starts a session priced with that rate. A payment-mode page is
// the same bytes as checkout-page.payment.golden.html.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { DEFAULT_THEME, themeRender } from "./theme.ts";
import { fixture, render } from "./checkout-page-test-support.ts";
import { checkoutFraudDevice, checkoutPage } from "./checkout-page.ts";
import { fraudDeviceSessionId } from "../fraud/device.ts";

const GOLDEN = new URL("./checkout-page.payment.golden.html", import.meta.url);
/**
 * The page names its script and stylesheet by content hash (asset-names.ts; asset-hash.test.ts proves those names). The golden keeps the plain
 * names, so an edit to checkout.css or checkout.js does not change it: every other byte is compared as before.
 */
const unhashed = (html: string) => html.replace(/(\/checkout-assets\/checkout)\.[0-9a-f]{12}\.(js|css)"/g, '$1.$2"');

describe("the checkout page for a fixed checkout", () => {
  test("a payment-mode page is byte-identical to the m1/v1 page", () => {
    assert.equal(unhashed(render("payment")), readFileSync(GOLDEN, "utf8"));
  });

  const contact = { kind: "contact", title: "Contact information", handle: "contact-information" };
  const policies = [
    { kind: "refund", title: "Refund <policy> & returns", handle: 'refund/"returns' },
    { kind: "privacy", title: "Privacy", handle: "privacy-policy" },
    { kind: "terms_of_service", title: "Terms of service", handle: "terms-of-service" },
    { kind: "shipping", title: "Shipping", handle: "shipping-policy" },
    { kind: "subscription", title: "Subscription", handle: "subscription-policy" },
    { kind: "legal_notice", title: "Legal notice", handle: "legal-notice" },
    { kind: "terms_of_sale", title: "Terms of sale", handle: "terms-of-sale" },
    contact,
  ];
  const policyPage = (compactPolicyLinks: boolean) => checkoutPage({
    checkout: fixture("payment"), clientSecret: "cs_test_fixture_secret_x", sessionId: "cs_test_fixture", publishableKey: "pk_test_fixture",
    storefrontUrl: "https://shop.example", countries: ["CA"], theme: themeRender({ ...DEFAULT_THEME, compactPolicyLinks }),
    context: { shopName: "Test shop", policies, images: new Map(), legacy: new Map() },
  });

  test("Pay now describes policies but leaves contact information in the footer", () => {
    const html = policyPage(false);
    const notice = /<button [^>]*id="pay"[^>]*aria-describedby="pay-policies"[^>]*>.*?<\/button>\s*<p id="pay-policies"[^>]*>(.*?)<\/p>/.exec(html)?.[1];
    assert.ok(notice);
    const footer = /<footer class="policies">(.*?)<\/footer>/s.exec(html)?.[1];
    assert.ok(footer);
    for (const [handle, title] of [
      ["refund%2F%22returns", "Refund &lt;policy&gt; &amp; returns"], ["privacy-policy", "Privacy"], ["terms-of-service", "Terms of service"],
      ["shipping-policy", "Shipping"], ["subscription-policy", "Subscription"], ["legal-notice", "Legal notice"], ["terms-of-sale", "Terms of sale"],
    ]) {
      const link = `<a href="https://shop.example/policies/${handle}" target="_blank" rel="noopener noreferrer">${title}</a>`;
      assert.ok(notice.includes(link));
      assert.ok(footer.includes(link));
    }
    assert.doesNotMatch(notice, /contact-information/);
    assert.match(footer, /contact-information/);
  });

  test("compact policies stay in the dialog without a Pay now description", () => {
    const html = policyPage(true);
    assert.match(html, /<dialog id="policy-dialog"/);
    assert.match(html, /<footer class="policies">.*privacy-policy.*<\/footer>/s);
    assert.doesNotMatch(html, /pay-policies/);
  });

  test("no Pay now description with contact information alone or no policies", () => {
    assert.doesNotMatch(render("payment", fixture("payment"), { policies: [contact] }), /pay-policies/);
    assert.doesNotMatch(render("payment"), /pay-policies/);
  });

  test("a subscription page with shipping keeps the server's Shipping row and lists the rates itself, the priced one picked", () => {
    const checkout = fixture("subscription");
    checkout.offer!.options.push({ id: "00000000-0000-4000-8000-000000000009", title: "Express <fast>", kind: "flat", amountMinor: "1500", listMinor: "1500" });
    const html = render("subscription", checkout);
    assert.match(html, /id="checkout-root"[^>]* data-subscription="1"/);
    assert.ok(html.includes('id="shipping-method"'), "a method section");
    assert.ok(!html.includes("Enter your delivery address to see shipping methods"), "no hint that never resolves");
    const methods = /<div id="shipping-options">([\s\S]*?)<\/div><\/fieldset>/.exec(html)?.[1] ?? "";
    assert.equal(methods,
      '<label class="method"><input type="radio" name="shipping-method" value="00000000-0000-4000-8000-000000000004" checked><span class="method-name">Courier</span><span class="method-price">CA$5.00</span></label>' +
      '<label class="method"><input type="radio" name="shipping-method" value="00000000-0000-4000-8000-000000000009"><span class="method-name">Express &lt;fast&gt;</span><span class="method-price">CA$15.00</span></label>');
    assert.match(html, /data-row="shipping"[^>]*>[^<]*5\.00/);
    assert.match(html, /data-shipping="1"/, "the delivery address is still collected");
  });

  test("a payment-mode page names no subscription and keeps its method section", () => {
    const html = render("payment");
    assert.ok(!html.includes("data-subscription"));
    assert.ok(html.includes('id="shipping-method"'));
  });

  test("a line's visible properties show under the variant as Key: Value, escaped; underscore keys and blank values do not", () => {
    const checkout = fixture("payment");
    checkout.lines[0]!.attributes = [
      { key: "Character", value: "Conrad" },
      { key: "_mainCharacter", value: "cm9bld8ve000hw7p8g76prvho" },
      { key: "Wrapped for", value: `<script>alert("x")</script> & co` },
      { key: "Empty", value: "  " },
      { key: "Character", value: "Grandpa" },
    ];
    const html = render("payment", checkout);
    assert.ok(html.includes('<span class="name">Tee</span><span class="variant">Small</span><span class="prop">Character: Conrad</span>'
      + '<span class="prop">Wrapped for: &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; co</span><span class="prop">Character: Grandpa</span></span>'));
    assert.ok(!html.includes("<script>alert"));
    assert.ok(!html.includes("_mainCharacter") && !html.includes("cm9bld8ve000hw7p8g76prvho"));
    assert.ok(!html.includes("Empty:"));
  });

  test("a line whose properties are all underscore keys or blank is byte-identical to the m1/v1 page", () => {
    const checkout = fixture("payment");
    checkout.lines[0]!.attributes = [{ key: "_storyTemplateId", value: "clvpkhhl800ca4cvp1tkc37jt" }, { key: "Note", value: "" }];
    assert.equal(unhashed(render("payment", checkout)), readFileSync(GOLDEN, "utf8"));
  });

  test("the payment client's attributes are escaped and carry only public fields; without a client the page is the golden page", () => {
    const client = {
      provider: "stripe" as const, live: false, locale: "en", handle: `h"><script>x</script>`, grantPath: "/checkouts/cn/tok/grant",
      adapterSrc: "/checkout-assets/providers/stripe.0123456789ab.js",
      // Whatever else a caller's object holds never reaches the page.
      publishableKey: "pk_test_should_not_appear", secretKey: "sk_test_should_not_appear",
    };
    const html = checkoutPage({ checkout: fixture("payment"), clientSecret: "cs_test_fixture_secret_x", sessionId: "cs_test_fixture", publishableKey: "pk_test_fixture",
      storefrontUrl: "https://shop.example", context: { shopName: "Test shop", policies: [], images: new Map(), legacy: new Map() }, countries: ["CA"], client });
    const root = /<div class="layout" id="checkout-root"[^>]*>/.exec(html)![0];
    assert.match(root, / data-payment-provider="stripe" /);
    assert.match(root, / data-provider-src="\/checkout-assets\/providers\/stripe\.0123456789ab\.js"/);
    const config = /data-provider-config="([^"]*)"/.exec(root)![1]!;
    assert.ok(!config.includes("<") && !config.includes('"'), "escaped inside the attribute");
    assert.deepEqual(Object.keys(JSON.parse(config.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"))), ["provider", "live", "locale", "handle", "grantPath"]);
    assert.ok(!html.includes("should_not_appear") && !html.includes("<script>x"));
    assert.equal(unhashed(render("payment")), readFileSync(GOLDEN, "utf8"));
  });

  test("data-fraud-session: a server-derived 128-bit id on the root, only when the checkout's fraud device module is on", () => {
    const KEY = "test-fraud-device-key-0123456789abcdef";
    const checkout = fixture("payment");
    const root = (html: string) => /<div class="layout" id="checkout-root"[^>]*>/.exec(html)![0];
    const page = (fraudDevice: Parameters<typeof checkoutPage>[0]["fraudDevice"], c = checkout) => checkoutPage({ checkout: c, clientSecret: "cs_test_fixture_secret_x", sessionId: "cs_test_fixture",
      publishableKey: "pk_test_fixture", storefrontUrl: "https://shop.example", context: { shopName: "Test shop", policies: [], images: new Map(), legacy: new Map() }, countries: ["CA"], fraudDevice });
    const session = (html: string) => / data-fraud-session="([^"]*)"/.exec(root(html))?.[1];

    for (const off of [null, undefined, checkoutFraudDevice({ ...checkout, fraudProvider: null }, { enabled: ["signifyd", "nofraud"], live: false, key: KEY }),
      checkoutFraudDevice({ ...checkout, fraudProvider: "nofraud" }, { live: false, key: KEY })]) {
      const html = page(off);
      assert.ok(!html.includes("data-fraud-session"));
      assert.equal(html, page(undefined));
    }
    assert.ok(!render("payment").includes("data-fraud-session"));

    const device = (c: typeof checkout) => checkoutFraudDevice({ ...c, fraudProvider: "signifyd" }, { enabled: ["signifyd"], live: false, key: KEY });
    const id = session(page(device(checkout)));
    assert.match(id ?? "", /^[0-9a-f]{32}$/);
    assert.equal(id, fraudDeviceSessionId(KEY, checkout.orgId, checkout.checkoutId), "the server can recompute it from (key, org, checkout)");
    assert.equal(session(page(device(checkout))), id, "deterministic");
    const other = { ...fixture("payment"), checkoutId: "00000000-0000-4000-8000-0000000000ff" };
    assert.notEqual(session(page(device(other), other)), id, "differs across checkouts");
    assert.notEqual(fraudDeviceSessionId(KEY, "another-org", checkout.checkoutId), id, "differs across orgs");
    assert.notEqual(fraudDeviceSessionId(`${KEY}x`, checkout.orgId, checkout.checkoutId), id, "differs across keys");
    assert.ok(!page({ provider: "nofraud", live: false, sessionId: `"><script>x</script>` }).includes("<script>x"));
    assert.ok(!/signifyd|nofraud/.test(page(device(checkout))));
  });
});
