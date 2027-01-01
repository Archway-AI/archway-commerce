// The checkout page's Content-Security-Policy, directive by directive. The allowed hosts are exactly the ones Stripe documents
// (https://docs.stripe.com/security/guide) for Stripe.js (Payment Element, Express Checkout Element, Address Element
// autocomplete) and for Link, plus the shop's own image hosts. A test fails on a missing host, and on any host nobody documented.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { withThemeCsp } from "./theme.ts";
import { CheckoutCspError, checkoutCsp, checkoutImageAllowed, checkoutFraudDevice, fraudDirectives, thanksCsp } from "./checkout-page.ts";
import { fraudDeviceSessionId } from "../fraud/device.ts";

const KEY = "test-fraud-device-key-0123456789abcdef";

const directives = (csp: string) => new Map(csp.split(";").map((d) => d.trim().split(/\s+/)).map(([name, ...values]) => [name, values]));
const images = (...urls: string[]) => new Map(urls.map((url, i) => [`v${i}`, { url, alt: null }]));

describe("checkout page CSP", () => {
  const csp = directives(checkoutCsp(images("https://res.cloudinary.com/demo/a.jpg", "https://res.cloudinary.com/demo/b.jpg", "http://insecure.example/c.jpg", "not a url")));

  // Google Maps is the Address Element's autocomplete: only a page with checkout.addressAutocomplete on has it (address-autocomplete.test.ts).
  test("script-src: this server and Stripe.js", () => {
    assert.deepEqual(csp.get("script-src"), ["'self'", "https://js.stripe.com", "https://*.js.stripe.com"]);
  });

  test("frame-src: the Stripe.js frames, the redirect-authentication host, and Link", () => {
    assert.deepEqual(csp.get("frame-src"), ["https://js.stripe.com", "https://*.js.stripe.com", "https://hooks.stripe.com", "https://link.com", "https://*.link.com"]);
  });

  test("connect-src: this server, the Stripe API, and Link", () => {
    assert.deepEqual(csp.get("connect-src"), ["'self'", "https://api.stripe.com", "https://link.com", "https://*.link.com"]);
  });

  test("img-src: this server, data URLs, Stripe, Link, and the https image hosts of the lines on the page (once each)", () => {
    assert.deepEqual(csp.get("img-src"), ["'self'", "data:", "https://*.stripe.com", "https://*.link.com", "https://res.cloudinary.com"]);
  });

  test("everything else stays closed: no inline script or style, no eval, no framing, no forms, no plugins", () => {
    assert.deepEqual(csp.get("default-src"), ["'none'"]);
    assert.deepEqual(csp.get("style-src"), ["'self'"]);
    assert.deepEqual(csp.get("font-src"), ["'self'"]);
    assert.deepEqual(csp.get("base-uri"), ["'none'"]);
    assert.deepEqual(csp.get("form-action"), ["'none'"]);
    assert.deepEqual(csp.get("frame-ancestors"), ["'none'"]);
    assert.deepEqual(csp.get("object-src"), ["'none'"]);
    assert.deepEqual([...csp.keys()].sort(), ["base-uri", "connect-src", "default-src", "font-src", "form-action", "frame-ancestors", "frame-src", "img-src", "object-src", "script-src", "style-src"]);
    const all = [...csp.values()].flat().join(" ");
    assert.ok(!all.includes("unsafe-inline") && !all.includes("unsafe-eval") && !/(^|\s)\*(\s|$)/.test(all));
  });
});

// macOS draws a native <select> at its own height and ignores min-height and padding, so Country/region and State sat at 23px beside 48px inputs.
describe("the stylesheet's address fields", () => {
  const css = readFileSync(new URL("./assets/checkout.css", import.meta.url), "utf8");
  const rule = (selector: string) => css.match(new RegExp(`^${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`, "m"))?.[1] ?? "";

  test("a select has the inputs' fixed height and draws its own chevron, from a data URL the page's img-src allows", () => {
    assert.match(rule(".field input, .field select"), /(^|[;\s])height: 3rem;/);
    const select = rule(".field select");
    assert.match(select, /-webkit-appearance: none;/);
    assert.match(select, /(^|[;\s])appearance: none;/);
    assert.match(select, /padding-right: [\d.]+rem;/, "room for the chevron");
    const urls = [...css.matchAll(/url\("([^"]*)"\)/g)].map((m) => m[1]);
    assert.ok(urls.some((u) => u.startsWith("data:image/svg+xml,")), "the chevron is an inline SVG");
    const imgSrc = directives(checkoutCsp(images())).get("img-src") ?? [];
    for (const u of urls) assert.ok(u.startsWith("data:") ? imgSrc.includes("data:") : false, `the page's img-src allows ${u.slice(0, 40)}`);
  });
});

// ADR docs/multi-provider-payments-adr.md §7 "Host matrix": one policy per checkout, from the provider frozen on it. Each provider's snapshot is
// exact, so a host that turns up uninvited, or one that goes missing, fails here. A Stripe page never names Braintree, PayPal, Venmo or Adyen.
describe("the checkout CSP per payment provider", () => {
  const BASE = ["default-src", "script-src", "frame-src", "connect-src", "img-src", "style-src", "font-src", "base-uri", "form-action", "frame-ancestors", "object-src"];
  const NONCE = "r4nd0mN0nceValue_abcdefXYZ";
  const tenant = images("https://res.cloudinary.com/demo/a.jpg", "https://www.paypalobjects.com/fake.png", "https://files.stripe.com/x.png", "https://checkoutshopper-live.cdn.adyen.com/i.png");
  const FOREIGN: Record<string, RegExp> = {
    stripe: /stripe\.com|link\.com|maps\.googleapis\.com/,
    braintree: /braintree|paypal|venmo/,
    adyen: /adyen/,
    nmi: /networkmerchants|nmi\.com/,
    authorizenet: /authorize\.net/,
  };
  const strict = (csp: Map<string, string[]>) => {
    for (const [name, value] of [["default-src", "'none'"], ["base-uri", "'none'"], ["object-src", "'none'"], ["frame-ancestors", "'none'"]] as const) assert.deepEqual(csp.get(name), [value], name);
    const all = [...csp.values()].flat();
    assert.ok(!all.some((v) => /unsafe-inline|unsafe-eval|unsafe-hashes/.test(v)), all.join(" "));
    assert.ok(!all.includes("*") && !all.some((v) => v === "https:" || v === "http:" || v.startsWith("http:")), "no bare wildcard, scheme or plain http source");
  };
  const only = (csp: Map<string, string[]>, provider: string) => {
    const all = [...csp.values()].flat().join(" ");
    for (const [other, pattern] of Object.entries(FOREIGN)) if (other !== provider) assert.ok(!pattern.test(all), `${provider} policy names ${other}: ${all}`);
  };

  test("stripe (the default) is today's policy exactly, and the explicit provider gives the same bytes", () => {
    assert.equal(checkoutCsp(tenant, { provider: "stripe" }), checkoutCsp(tenant));
    assert.equal(checkoutCsp(tenant, { provider: "stripe", addressAutocomplete: true, live: true }), checkoutCsp(tenant, { addressAutocomplete: true }));
    assert.equal(checkoutCsp(images()),
      "default-src 'none'; script-src 'self' https://js.stripe.com https://*.js.stripe.com; frame-src https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com https://link.com https://*.link.com; connect-src 'self' https://api.stripe.com https://link.com https://*.link.com; img-src 'self' data: https://*.stripe.com https://*.link.com; style-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'");
    const csp = directives(checkoutCsp(tenant));
    strict(csp);
    only(csp, "stripe");
    assert.deepEqual(csp.get("img-src"), ["'self'", "data:", "https://*.stripe.com", "https://*.link.com", "https://res.cloudinary.com", "https://files.stripe.com"], "another provider's hosts never ride in on a tenant image");
  });

  test("stripe + maps adds Google Maps to script and connect only; Link can be left out", () => {
    const csp = directives(checkoutCsp(images(), { provider: "stripe", addressAutocomplete: true }));
    assert.deepEqual(csp.get("script-src"), ["'self'", "https://js.stripe.com", "https://*.js.stripe.com", "https://maps.googleapis.com"]);
    assert.deepEqual(csp.get("connect-src"), ["'self'", "https://api.stripe.com", "https://maps.googleapis.com", "https://link.com", "https://*.link.com"]);
    const noLink = checkoutCsp(images(), { provider: "stripe", link: false });
    assert.ok(!noLink.includes("link.com"));
    assert.deepEqual(directives(noLink).get("frame-src"), ["https://js.stripe.com", "https://*.js.stripe.com", "https://hooks.stripe.com"]);
  });

  test("braintree sandbox: Hosted Fields hosts, child-src mirrors frame-src, the sandbox API pair only", () => {
    const csp = directives(checkoutCsp(tenant, { provider: "braintree" }));
    assert.deepEqual([...csp.keys()], [...BASE.slice(0, 3), "child-src", ...BASE.slice(3)]);
    assert.deepEqual(csp.get("script-src"), ["'self'", "https://js.braintreegateway.com", "https://assets.braintreegateway.com"]);
    assert.deepEqual(csp.get("frame-src"), ["https://assets.braintreegateway.com"]);
    assert.deepEqual(csp.get("child-src"), csp.get("frame-src"));
    assert.deepEqual(csp.get("connect-src"), ["'self'", "https://api.sandbox.braintreegateway.com", "https://client-analytics.sandbox.braintreegateway.com", "https://*.braintree-api.com"]);
    assert.deepEqual(csp.get("img-src"), ["'self'", "data:", "https://assets.braintreegateway.com", "https://res.cloudinary.com"], "a tenant image on PayPal's, Stripe's or Adyen's host is dropped");
    assert.deepEqual(csp.get("style-src"), ["'self'"]);
    assert.deepEqual(csp.get("form-action"), ["'none'"]);
    strict(csp);
    only(csp, "braintree");
  });

  test("braintree live: the production API pair, never mixed with sandbox", () => {
    const live = checkoutCsp(images(), { provider: "braintree", live: true });
    assert.deepEqual(directives(live).get("connect-src"), ["'self'", "https://api.braintreegateway.com", "https://client-analytics.braintreegateway.com", "https://*.braintree-api.com"]);
    assert.ok(!live.includes("sandbox"));
    assert.ok(!checkoutCsp(images(), { provider: "braintree", live: false }).includes("https://api.braintreegateway.com"));
  });

  test("braintree + PayPal/Venmo: W on script, frame, child, connect, img and style, the nonce on script and style; no nonce, no page", () => {
    const W = ["https://*.paypal.com", "https://*.paypalobjects.com", "https://*.venmo.com"];
    const csp = directives(checkoutCsp(images(), { provider: "braintree", paypalVenmo: true, cspNonce: NONCE }));
    assert.deepEqual(csp.get("script-src"), ["'self'", "https://js.braintreegateway.com", "https://assets.braintreegateway.com", ...W, `'nonce-${NONCE}'`]);
    assert.deepEqual(csp.get("frame-src"), ["https://assets.braintreegateway.com", ...W]);
    assert.deepEqual(csp.get("child-src"), csp.get("frame-src"));
    assert.deepEqual(csp.get("connect-src"), ["'self'", "https://api.sandbox.braintreegateway.com", "https://client-analytics.sandbox.braintreegateway.com", "https://*.braintree-api.com", ...W]);
    assert.deepEqual(csp.get("img-src"), ["'self'", "data:", "https://assets.braintreegateway.com", ...W]);
    assert.deepEqual(csp.get("style-src"), ["'self'", ...W, `'nonce-${NONCE}'`]);
    strict(csp);
    for (const bad of [undefined, "", "short", "has space in it 1234567890", "x'; script-src *; '1234567890"]) {
      assert.throws(() => checkoutCsp(images(), { provider: "braintree", paypalVenmo: true, cspNonce: bad }), CheckoutCspError, `nonce ${bad}`);
    }
    assert.ok(!checkoutCsp(images(), { provider: "braintree", cspNonce: NONCE }).includes("nonce"), "no wallet, no nonce");
  });

  test("Fastlane needs Braintree and a response nonce, and alone enables PayPal fonts", () => {
    for (const provider of ["adyen", "stripe", undefined] as const) {
      assert.throws(() => checkoutCsp(tenant, { provider, fastlane: true, cspNonce: NONCE }), CheckoutCspError);
    }
    const opts = { provider: "braintree", fastlane: true } as const;
    for (const cspNonce of [undefined, "", "short", NONCE + " ", NONCE + "'; script-src *"]) {
      assert.throws(() => checkoutCsp(tenant, { ...opts, cspNonce }), CheckoutCspError);
    }
    for (const live of [false, true]) {
      const base = { provider: opts.provider, live, cspNonce: NONCE };
      const wallet = directives(checkoutCsp(tenant, { ...base, paypalVenmo: true }));
      assert.deepEqual(wallet.get("font-src"), ["'self'"]);
      assert.deepEqual(directives(checkoutCsp(tenant, base)).get("font-src"), ["'self'"]);
      const policy = checkoutCsp(tenant, { ...base, fastlane: true });
      const fastlane = directives(policy);
      strict(fastlane);
      only(fastlane, "braintree");
      assert.equal(policy.includes("sandbox"), !live);
      assert.equal(policy.includes("https://api.braintreegateway.com"), live);
      assert.deepEqual(fastlane.get("font-src"), ["'self'", "https://*.paypalobjects.com"]);
      wallet.set("font-src", fastlane.get("font-src")!);
      assert.deepEqual(fastlane, wallet);
      assert.equal(checkoutCsp(tenant, { ...base, fastlane: true, paypalVenmo: true }), policy);
    }
  });

  test("direct PayPal restricts the SDK and frames to exact hosts and a fresh nonce, and adds Venmo hosts only when enabled", () => {
    assert.throws(() => checkoutCsp(tenant, { provider: "paypal" }), CheckoutCspError);
    for (const live of [false, true]) {
      const csp = directives(checkoutCsp(tenant, { provider: "paypal", live, cspNonce: NONCE }));
      strict(csp);
      const hosts = ["https://www.paypal.com", ...(live ? [] : ["https://www.sandbox.paypal.com"]), "https://www.paypalobjects.com"];
      assert.deepEqual(csp.get("script-src"), ["'self'", ...hosts, `'nonce-${NONCE}'`]);
      assert.deepEqual(csp.get("frame-src"), hosts);
      assert.deepEqual(csp.get("connect-src"), ["'self'", ...hosts]);
      assert.ok(!csp.get("script-src")!.some(h => h.includes("venmo")));

      const venmo = directives(checkoutCsp(tenant, { provider: "paypal", live, cspNonce: NONCE, paypalVenmo: true }));
      strict(venmo);
      const W = ["https://*.paypal.com", "https://*.paypalobjects.com", "https://*.venmo.com"];
      assert.deepEqual(venmo.get("script-src"), ["'self'", ...W, `'nonce-${NONCE}'`]);
      assert.deepEqual(venmo.get("frame-src"), W);
      assert.deepEqual(venmo.get("child-src"), W);
      assert.deepEqual(venmo.get("connect-src"), ["'self'", ...W]);
      assert.deepEqual(venmo.get("img-src"), ["'self'", "data:", ...W, "https://res.cloudinary.com", "https://www.paypalobjects.com"]);
      assert.deepEqual(venmo.get("style-src"), ["'self'", ...W, `'nonce-${NONCE}'`]);
    }
  });

  test("unknown provider cannot inherit Stripe hosts", () => {
    assert.throws(() => checkoutCsp(images(), JSON.parse('{"provider":"future"}')), CheckoutCspError);
  });

  for (const provider of ["nmi", "authorizenet"] as const) for (const live of [false, true]) {
    test(`${provider} ${live ? "production" : "sandbox"} allows only its mode's hosted form`, () => {
      const script = provider === "nmi" ? "https://secure.networkmerchants.com" :
        live ? "https://js.authorize.net" : "https://jstest.authorize.net";
      const api = provider === "nmi" ? [] : [live ? "https://api2.authorize.net" : "https://apitest.authorize.net"];
      const policy = checkoutCsp(images("https://js.stripe.com/x", "https://nmi.com/x", "https://secure.networkmerchants.com/x",
        "https://js.authorize.net/x", "https://jstest.authorize.net/x", "https://*.example/x", "https://img.example/x"),
        { provider, live, logoUrl: "https://api2.authorize.net/x", addressAutocomplete: true });
      const csp = directives(policy);
      strict(csp);
      only(csp, provider);
      assert.deepEqual([...csp.keys()], BASE);
      assert.deepEqual(csp.get("script-src"), ["'self'", script]);
      assert.deepEqual(csp.get("frame-src"), [script]);
      assert.deepEqual(csp.get("connect-src"), ["'self'", script, ...api]);
      assert.deepEqual(csp.get("img-src"), ["'self'", "data:", "https://img.example"]);
      assert.deepEqual(csp.get("style-src"), ["'self'"]);
      assert.deepEqual(csp.get("form-action"), ["'none'"]);
      assert.ok(!policy.includes("*"));
      const themed = withThemeCsp(policy, { hash: null, style: "", logoOrigin: "https://js.authorize.net" },
        { hash: null, iconOrigins: ["https://secure.networkmerchants.com", "https://icons.example"] },
        origin => checkoutImageAllowed(origin, provider));
      assert.deepEqual(directives(themed).get("img-src"), ["'self'", "data:", "https://img.example", "https://icons.example"]);
    });
  }

  test("adyen test: the test CDN on script and style, *.adyen.com frames, connect and images, form-action 'self'", () => {
    const csp = directives(checkoutCsp(tenant, { provider: "adyen" }));
    assert.deepEqual([...csp.keys()], BASE);
    assert.deepEqual(csp.get("script-src"), ["'self'", "https://checkoutshopper-test.cdn.adyen.com"]);
    assert.deepEqual(csp.get("style-src"), ["'self'", "https://checkoutshopper-test.cdn.adyen.com"]);
    assert.deepEqual(csp.get("frame-src"), ["https://*.adyen.com"]);
    assert.deepEqual(csp.get("connect-src"), ["'self'", "https://*.adyen.com"]);
    assert.deepEqual(csp.get("img-src"), ["'self'", "data:", "https://*.adyen.com", "https://res.cloudinary.com", "https://checkoutshopper-live.cdn.adyen.com"]);
    assert.deepEqual(csp.get("form-action"), ["'self'"]);
    strict(csp);
    only(csp, "adyen");
  });

  test("adyen live: the EU live CDN by default, an allowlisted regional one when given, never the test CDN beside it", () => {
    const eu = checkoutCsp(images(), { provider: "adyen", live: true });
    assert.deepEqual(directives(eu).get("script-src"), ["'self'", "https://checkoutshopper-live.cdn.adyen.com"]);
    assert.ok(!eu.includes("-test."));
    for (const region of ["us", "au", "in", "apse"]) {
      const origin = `https://checkoutshopper-live-${region}.cdn.adyen.com`;
      const csp = directives(checkoutCsp(images(), { provider: "adyen", live: true, adyenCdnOrigin: origin }));
      assert.deepEqual(csp.get("script-src"), ["'self'", origin]);
      assert.deepEqual(csp.get("style-src"), ["'self'", origin]);
    }
    for (const bad of ["https://checkoutshopper-live-xx.cdn.adyen.com", "https://evil.example", "https://checkoutshopper-live.cdn.adyen.com.evil.example", "http://checkoutshopper-live.cdn.adyen.com", "https://checkoutshopper-test.cdn.adyen.com"]) {
      assert.throws(() => checkoutCsp(images(), { provider: "adyen", live: true, adyenCdnOrigin: bad }), CheckoutCspError, bad);
    }
    assert.throws(() => checkoutCsp(images(), { provider: "adyen", live: false, adyenCdnOrigin: "https://checkoutshopper-live.cdn.adyen.com" }), CheckoutCspError, "a test route never takes a live CDN");
  });

  test("the thank-you policy names no payment SDK host, whatever the checkout's provider", () => {
    const thanks = thanksCsp(tenant, { script: true, connect: true });
    assert.ok(!/stripe|link\.com|braintree|venmo|adyen/.test(thanks.replace("https://files.stripe.com", "").replace("https://www.paypalobjects.com", "").replace("https://checkoutshopper-live.cdn.adyen.com", "")), thanks);
    assert.ok(!thanks.includes("js.stripe.com") && !thanks.includes("braintreegateway") && !thanks.includes("*.adyen.com"));
  });
});

describe("the checkout CSP with a fraud device module", () => {
  const SIGNIFYD = /signifyd/;
  const NOFRAUD = /nofraud/;
  const PAYMENT_CASES = [
    { provider: "nmi" },
    { provider: "authorizenet" },
    { provider: "authorizenet", live: true },
    { provider: "stripe" },
    { provider: "stripe", addressAutocomplete: true, live: true },
    { provider: "braintree" },
    { provider: "braintree", live: true, paypalVenmo: true, cspNonce: "r4nd0mN0nceValue_abcdefXYZ" },
    { provider: "adyen" },
    { provider: "adyen", live: true },
  ] as const;
  const tenant = images("https://res.cloudinary.com/demo/a.jpg", "https://img.signifyd.com/x.png", "https://signifyd.com/y.png", "https://cdn.nofraud.com/z.png", "https://nofraud.com/w.png");
  const noUnsafe = (csp: string) => assert.ok(!/unsafe-inline|unsafe-eval|unsafe-hashes/.test(csp) && !/(^|\s)\*(\s|;|$)/.test(csp), csp);

  test("fraudDirectives: the ADR §3.3 hosts exactly, nothing on frame-src or img-src", () => {
    assert.deepEqual(fraudDirectives("signifyd"), { script: ["https://cdn-scripts.signifyd.com"], connect: ["https://*.signifyd.com"], frame: [], img: [] });
    assert.deepEqual(fraudDirectives("nofraud"), { script: ["https://services.nofraud.com"], connect: ["https://services.nofraud.com"], frame: [], img: [] });
    for (const provider of ["signifyd", "nofraud"] as const) {
      assert.ok(!Object.values(fraudDirectives(provider)).flat().some((h) => /sandbox|test|staging/.test(h)), "no sandbox host in live");
    }
  });

  test("absent or null leaves every payment provider's policy byte-identical", () => {
    for (const opts of PAYMENT_CASES) {
      assert.equal(checkoutCsp(images(), { ...opts, fraudDevice: null }), checkoutCsp(images(), opts));
      assert.equal(checkoutCsp(images(), { ...opts, fraudDevice: undefined }), checkoutCsp(images(), opts));
    }
  });

  test("a checkout with no frozen fraud provider, or one whose module is not enabled, gets no device module", () => {
    const base = { orgId: "org-1", checkoutId: "co-1" };
    assert.equal(checkoutFraudDevice({ ...base, fraudProvider: null }, { enabled: ["signifyd", "nofraud"], live: false, key: KEY }), null);
    assert.equal(checkoutFraudDevice(base, { enabled: ["signifyd", "nofraud"], live: false, key: KEY }), null);
    assert.equal(checkoutFraudDevice({ ...base, fraudProvider: "signifyd" }, { live: false, key: KEY }), null, "off by default");
    assert.equal(checkoutFraudDevice({ ...base, fraudProvider: "signifyd" }, { enabled: ["nofraud"], live: false, key: KEY }), null);
    assert.equal(checkoutFraudDevice({ ...base, fraudProvider: "signifyd" }, { enabled: ["signifyd"], live: false, key: undefined }), null, "no secret, no session");
    const on = checkoutFraudDevice({ ...base, fraudProvider: "signifyd" }, { enabled: ["signifyd"], live: true, key: KEY });
    assert.deepEqual(on, { provider: "signifyd", live: true, sessionId: fraudDeviceSessionId(KEY, "org-1", "co-1") });
    assert.ok(!SIGNIFYD.test(checkoutCsp(images(), { fraudDevice: checkoutFraudDevice({ ...base, fraudProvider: null }, { enabled: ["signifyd"], live: false, key: KEY }) })));
  });

  test("enabled: only that vendor's hosts, added to script-src and connect-src; every payment provider's directives otherwise unchanged", () => {
    for (const opts of PAYMENT_CASES) {
      const plain = directives(checkoutCsp(tenant, opts));
      for (const live of [false, true]) {
        for (const [provider, own, other] of [["signifyd", SIGNIFYD, NOFRAUD], ["nofraud", NOFRAUD, SIGNIFYD]] as const) {
          const policy = checkoutCsp(tenant, { ...opts, fraudDevice: { provider, live } });
          noUnsafe(policy);
          assert.ok(own.test(policy), policy);
          assert.ok(!other.test(policy), `${provider} policy names the other vendor: ${policy}`);
          const csp = directives(policy);
          const add = fraudDirectives(provider);
          assert.deepEqual([...csp.keys()], [...plain.keys()]);
          assert.deepEqual(csp.get("script-src"), [...plain.get("script-src")!, ...add.script]);
          assert.deepEqual(csp.get("connect-src"), [...plain.get("connect-src")!, ...add.connect]);
          for (const [name, values] of plain) if (name !== "script-src" && name !== "connect-src") assert.deepEqual(csp.get(name), values, `${opts.provider} ${name}`);
        }
      }
    }
  });

  test("a tenant image on signifyd.com or nofraud.com is stripped from img-src, with the module on or off", () => {
    for (const fraudDevice of [null, { provider: "signifyd", live: false }, { provider: "nofraud", live: true }] as const) {
      for (const provider of ["stripe", "braintree", "adyen", "nmi", "authorizenet"] as const) {
        const img = directives(checkoutCsp(tenant, { provider, fraudDevice })).get("img-src")!;
        assert.ok(img.includes("https://res.cloudinary.com"));
        assert.ok(!img.some((h) => SIGNIFYD.test(h) || NOFRAUD.test(h)), img.join(" "));
      }
    }
    assert.ok(!/signifyd|nofraud/.test(directives(checkoutCsp(images(), { logoUrl: "https://logos.signifyd.com/l.png" })).get("img-src")!.join(" ")), "the logo too");
  });

  test("the thank-you policy is byte-identical with or without a fraud provider on the checkout", () => {
    for (const opts of [{}, { script: true, connect: true }, { script: true, connect: true, logoUrl: "https://cdn.brand.test/l.png" }]) {
      for (const fraudDevice of [{ provider: "signifyd", live: true }, { provider: "nofraud", live: false }] as const) {
        const withFraud = { ...opts, fraudDevice, fraudProvider: fraudDevice.provider };
        assert.equal(thanksCsp(images("https://res.cloudinary.com/demo/a.jpg"), withFraud), thanksCsp(images("https://res.cloudinary.com/demo/a.jpg"), opts));
      }
      const thanks = thanksCsp(images("https://res.cloudinary.com/demo/a.jpg"), opts);
      assert.ok(!/signifyd|nofraud/.test(thanks), thanks);
      noUnsafe(thanks);
    }
  });
});
