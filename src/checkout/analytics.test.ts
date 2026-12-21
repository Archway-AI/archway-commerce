// The checkout analytics module: what an event holds, what it leaves out, and how it reaches the page.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { EVENT_NAMES, buildEvent, clearClientId, clientIdFrom, consentFrom, createTracker, emit, liveFigures, publicHref, totalsOf } from "./assets/analytics.js";
import { purchaseEventId } from "../../packages/pixel/src/ids.ts";

const SECRET = "cs_test_123_secret_abcdef";
// What the server sends, plus the fields the browser must never copy into an event.
const checkout = {
  token: "0194-checkout-id",
  currencyCode: "CAD",
  subtotalPrice: { amount: 80 },
  shippingLine: { price: { amount: 5 } },
  totalTax: { amount: 0 },
  totalPrice: { amount: 77 },
  discountApplications: [{ title: "WELCOME10", type: "DISCOUNT_CODE", allocationMethod: "ACROSS", targetSelection: "ALL", targetType: "LINE_ITEM", value: { percentage: 10 } }],
  lineItems: [{ quantity: 2, title: "<b>Tee</b>", variant: { id: "11", title: "Medium / Olive", sku: null, price: { amount: 40 }, product: { id: "7", title: "<b>Tee</b>" } }, note: "dropped" }],
  clientSecret: SECRET,
  cardNumber: "4242424242424242",
};

const input = { checkout, email: "", clientId: "cid-1", href: "http://127.0.0.1:4609/checkout/tok", id: "evt-1", now: new Date("2026-12-05T20:00:00.000Z") };

describe("buildEvent", () => {
  test("has Shopify's customer-event shape", () => {
    const event = buildEvent("checkout_started", input);
    assert.deepEqual(event, {
      name: "checkout_started",
      id: "evt-1",
      timestamp: "2026-12-05T20:00:00.000Z",
      clientId: "cid-1",
      context: { document: { location: { href: "http://127.0.0.1:4609/checkout/tok" } } },
      data: {
        checkout: {
          token: "0194-checkout-id",
          currencyCode: "CAD",
          subtotalPrice: { amount: 80, currencyCode: "CAD" },
          shippingLine: { price: { amount: 5, currencyCode: "CAD" } },
          totalTax: { amount: 0, currencyCode: "CAD" },
          totalPrice: { amount: 77, currencyCode: "CAD" },
          discountsAmount: { amount: 0, currencyCode: "CAD" },
          discountApplications: [{ title: "WELCOME10", type: "DISCOUNT_CODE", allocationMethod: "ACROSS", targetSelection: "ALL", targetType: "LINE_ITEM", value: { percentage: 10 } }],
          attributes: [],
          lineItems: [{ quantity: 2, title: "<b>Tee</b>", variant: { id: "11", title: "Medium / Olive", sku: null, price: { amount: 40, currencyCode: "CAD" }, product: { id: "7", title: "<b>Tee</b>" } } }],
        },
      },
    });
  });

  test("never carries the client secret or card data, and puts the email in only once it is known", () => {
    const text = JSON.stringify(buildEvent("payment_info_submitted", { ...input, email: "buyer@example.com" }));
    assert.ok(!text.includes(SECRET) && !text.includes("clientSecret") && !text.includes("4242") && !text.includes("cardNumber") && !text.includes("dropped"));
    assert.equal(buildEvent("checkout_started", input).data.checkout.email, undefined);
    assert.equal(buildEvent("payment_info_submitted", { ...input, email: "buyer@example.com" }).data.checkout.email, "buyer@example.com");
  });

  test("order id appears on checkout_completed only", () => {
    const withOrder = { ...input, checkout: { ...checkout, order: { id: "1000000000001" } } };
    assert.deepEqual(buildEvent("checkout_completed", withOrder).data.checkout.order, { id: "1000000000001" });
    assert.equal(buildEvent("checkout_started", withOrder).data.checkout.order, undefined);
  });

  test("keeps product text as plain data: it escapes nothing into HTML and builds no markup", () => {
    const event = buildEvent("checkout_started", input);
    assert.equal(event.data.checkout.lineItems[0].title, "<b>Tee</b>");
    assert.equal(typeof event.data.checkout.lineItems[0].title, "string");
  });

  test("every amount is a MoneyV2 with the checkout's currency, and the line and order fields Shopify's checkout has are copied", () => {
    const rich = {
      ...checkout,
      discountsAmount: { amount: 8 },
      attributes: [{ key: "gift_note", value: "yes" }],
      order: { id: "1000000000042", customer: { id: "7001", isFirstOrder: true } },
      lineItems: [{
        id: "line-1", quantity: 2, title: "Tee", finalLinePrice: { amount: 72 }, properties: [{ key: "Engraving", value: "A" }],
        discountAllocations: [{ amount: { amount: 8 }, discountApplication: { title: "WELCOME10", type: "DISCOUNT_CODE", allocationMethod: "ACROSS", targetSelection: "ALL", targetType: "LINE_ITEM", value: { percentage: 10 } } }],
        variant: { id: "11", title: "M", sku: "TEE-M", price: { amount: 40 }, image: { src: "https://cdn.example.test/tee.png" }, product: { id: "7", title: "Tee", url: "/products/tee", type: "Shirts", vendor: "Example Mill", secret: "dropped" } },
      }],
    };
    const data = buildEvent("checkout_completed", { ...input, checkout: rich }).data.checkout as any;
    const cad = (amount: number) => ({ amount, currencyCode: "CAD" });
    assert.deepEqual([data.subtotalPrice, data.shippingLine.price, data.totalTax, data.totalPrice, data.discountsAmount], [cad(80), cad(5), cad(0), cad(77), cad(8)]);
    assert.deepEqual(data.attributes, [{ key: "gift_note", value: "yes" }]);
    assert.deepEqual(data.order, { id: "1000000000042", customer: { id: "7001", isFirstOrder: true } });
    assert.deepEqual(data.lineItems[0], {
      id: "line-1", quantity: 2, title: "Tee", finalLinePrice: cad(72), properties: [{ key: "Engraving", value: "A" }],
      discountAllocations: [{ amount: cad(8), discountApplication: { title: "WELCOME10", type: "DISCOUNT_CODE", allocationMethod: "ACROSS", targetSelection: "ALL", targetType: "LINE_ITEM", value: { percentage: 10 } } }],
      variant: { id: "11", title: "M", sku: "TEE-M", price: cad(40), image: { src: "https://cdn.example.test/tee.png" }, product: { id: "7", title: "Tee", url: "/products/tee", type: "Shirts", vendor: "Example Mill" } },
    });
  });

  test("addresses and phone reach an event only with marketing consent", () => {
    const address = { firstName: "Test", lastName: "Shopper", address1: "1 Example St", address2: null, city: "Springfield", province: "Illinois", provinceCode: "IL", zip: "62701", country: "United States", countryCode: "US", phone: null, company: "dropped" };
    const personal = { ...checkout, shippingAddress: address, billingAddress: address, phone: "+15555550100" };
    const without = buildEvent("checkout_completed", { ...input, checkout: personal }).data.checkout as any;
    assert.ok(!("shippingAddress" in without) && !("billingAddress" in without) && !("phone" in without));
    assert.ok(!JSON.stringify(without).includes("Example St"));
    const withConsent = buildEvent("checkout_completed", { ...input, checkout: personal, marketing: true }).data.checkout as any;
    assert.equal(withConsent.shippingAddress.address1, "1 Example St");
    assert.equal(withConsent.billingAddress.zip, "62701");
    assert.equal(withConsent.shippingAddress.company, undefined);
    assert.equal(withConsent.phone, "+15555550100");
  });

  test("refuses an unknown event name", () => {
    assert.throws(() => buildEvent("checkout_exploded", input), /Unknown checkout event/);
    assert.deepEqual(EVENT_NAMES, ["checkout_started", "checkout_contact_info_submitted", "checkout_address_info_submitted", "checkout_shipping_info_submitted", "payment_info_submitted", "checkout_completed", "checkout_block_viewed", "checkout_block_interacted", "checkout_error"]);
  });

  test("checkout_error carries a short reason, with keys and email addresses taken out; no other event has one", () => {
    const event = buildEvent("checkout_error", { ...input, reason: `Invalid clientSecret ${SECRET} for buyer@example.com ${"x".repeat(500)}` });
    const reason = (event.data as { reason?: string }).reason ?? "";
    assert.match(reason, /^Invalid clientSecret \[removed\] for \[removed\] x+$/);
    assert.ok(reason.length <= 200);
    assert.ok(!JSON.stringify(event).includes(SECRET));
    assert.equal((buildEvent("checkout_started", { ...input, reason: "nope" }).data as { reason?: string }).reason, undefined);
  });
});

describe("delivery", () => {
  const fakeWindow = (dataLayer?: unknown[], archwayConsent: unknown = { analytics: true, marketing: true }) => {
    const heard: { type: string; detail: unknown }[] = [];
    const listeners: Record<string, ((e: unknown) => void)[]> = {};
    return {
      heard,
      dataLayer,
      archwayConsent,
      addEventListener(type: string, fn: (e: unknown) => void) { (listeners[type] ??= []).push(fn); },
      answer(detail: unknown) { (listeners["archway:consent"] ?? []).forEach((fn) => fn({ detail })); },
      CustomEvent: class { type: string; detail: unknown; constructor(type: string, init: { detail: unknown }) { this.type = type; this.detail = init.detail; } },
      dispatchEvent(e: { type: string; detail: unknown }) { heard.push(e); return true; },
      crypto: { randomUUID: () => "11111111-1111-4111-8111-111111111111" },
      location: { origin: "http://127.0.0.1:4609", pathname: "/checkout/tok", protocol: "http:", href: "http://127.0.0.1:4609/checkout/tok?key=SECRETKEY#x" },
    };
  };

  test("dispatches archway:analytics with the event as detail, and pushes to dataLayer when it exists", () => {
    const win = fakeWindow([]);
    const event = buildEvent("checkout_started", input);
    emit(event, win);
    assert.equal(win.heard[0].type, "archway:analytics");
    assert.equal(win.heard[0].detail, event);
    assert.deepEqual(win.dataLayer, [{ event: "checkout_started", ...event }]);
  });

  test("block views wait for consent, include invisible controls once per placement, and use the existing pixel and collector routes", () => {
    const win = fakeWindow([], null);
    const saved = new Map<string, string>();
    const beacons: string[] = [];
    const page = Object.assign(win, {
      sessionStorage: { getItem: (key: string) => saved.get(key), setItem: (key: string, value: string) => saved.set(key, value) },
      navigator: { sendBeacon(_url: string, body: string) { beacons.push(body); return true; } },
    });
    const block = {
      blockId: "review", slot: "before_express_checkout", blockType: "rating_banner", sourceApp: "static", cartToken: "ab".repeat(16),
      experimentId: "reviews", variantKey: "stars", secret: "excluded",
    };
    const control = { ...block, blockId: "silent", experimentId: "other", variantKey: "none", blockType: "control_holdout" };
    const input = { ...checkout, blockPlacements: [block, control] };
    const options = { collect: { url: "/checkouts/collect", sessionId: "cs_local" } };
    const tracker = createTracker(input, page, { cookie: "" }, options);
    tracker.track("checkout_started");
    assert.equal(saved.size, 0);
    assert.equal(win.heard.length, 0);
    page.answer({ analytics: true });
    page.answer({ analytics: true });
    assert.deepEqual(page.heard.map((h) => (h.detail as { name: string }).name), ["checkout_block_viewed", "checkout_block_viewed"]);
    const detail = JSON.parse(beacons[0]).events[0].data.checkout.block;
    const { secret: _secret, ...expected } = block;
    assert.deepEqual(detail, { ...expected, currencyCode: "CAD", subtotal: 80 });
    assert.ok(!beacons.join("").includes("excluded"));
    assert.equal(win.dataLayer!.length, 2);
    tracker.interact("silent");
    tracker.interact("review");
    assert.equal(beacons.length, 3);
    assert.equal(JSON.parse(beacons[2]).events[0].name, "checkout_block_interacted");
    page.answer({ analytics: false });
    tracker.interact("review");
    assert.equal(beacons.length, 3);
    page.archwayConsent = { analytics: true };
    createTracker(input, page, { cookie: "" }, options).track("checkout_started");
    assert.equal(beacons.length, 4, "the page step still fires on reload without duplicate views");
  });

  test("works without a dataLayer", () => {
    const win = fakeWindow();
    emit(buildEvent("checkout_started", input), win);
    assert.equal(win.heard.length, 1);
    assert.equal(win.dataLayer, undefined);
  });

  test("the tracker (with full consent) leaves the cart key out of the page address and sets a first-party cookie once", () => {
    const win = fakeWindow([]);
    const doc = { cookie: "" };
    const tracker = createTracker(checkout, win, doc);
    tracker.track("checkout_started");
    tracker.setEmail("buyer@example.com");
    tracker.track("checkout_contact_info_submitted");
    const [first, second] = win.heard.map((h) => h.detail as ReturnType<typeof buildEvent>);
    assert.equal(first.context.document.location.href, "http://127.0.0.1:4609/checkout/tok");
    assert.ok(!JSON.stringify(win.heard).includes("SECRETKEY"));
    assert.equal(first.data.checkout.email, undefined);
    assert.equal(second.data.checkout.email, "buyer@example.com");
    assert.equal(first.clientId, second.clientId);
    assert.match(doc.cookie, /^_archway_cid=11111111-1111-4111-8111-111111111111; Path=\/; Max-Age=31536000; SameSite=Lax$/);
    assert.equal(publicHref({ origin: "https://x.test", pathname: "/orders/thanks" }), "https://x.test/orders/thanks");
  });

  test("checkout prefers the canonical id and carries a legacy id forward on HTTPS", () => {
    const win = fakeWindow();
    win.location.protocol = "https:";
    const both = { cookie: "archway_cid=legacy; _archway_cid=current" };
    assert.equal(clientIdFrom(both, win), "current");
    assert.equal(both.cookie, "archway_cid=legacy; _archway_cid=current");
    const legacy = { cookie: "a=b; archway_cid=abc; c=d" };
    assert.equal(clientIdFrom(legacy, win), "abc");
    assert.equal(legacy.cookie, "_archway_cid=abc; Path=/; Max-Age=31536000; SameSite=Lax; Secure");
  });

  test("withdrawal stops tracking and always clears the legacy id and respects server ownership of the current id", () => {
    for (const marker of ["0", "1", "10"]) {
      const win = fakeWindow();
      win.location.protocol = "https:";
      const writes: string[] = [];
      const doc = {
        get cookie() { return `_archway_cid=current; _archway_cid_server=${marker}; archway_cid=legacy`; },
        set cookie(line: string) { writes.push(line); },
      };
      const tracker = createTracker(checkout, win, doc);
      tracker.track("checkout_started");
      win.answer({ analytics: false });
      tracker.track("payment_info_submitted");
      assert.equal(win.heard.length, 1);
      assert.deepEqual(writes, marker === "1" ? ["archway_cid=; Path=/; Max-Age=0; SameSite=Lax; Secure"] : [
        "_archway_cid=; Path=/; Max-Age=0; SameSite=Lax; Secure",
        "archway_cid=; Path=/; Max-Age=0; SameSite=Lax; Secure",
      ]);
    }
  });

  test("M13: with no consent answer the tracker sets no cookie, emits nothing and pushes nothing to the data layer", () => {
    for (const given of [null, {}, { analytics: "true" }, { analytics: false, marketing: true }]) {
      const win = fakeWindow([], given);
      const doc = { cookie: "" };
      const tracker = createTracker(checkout, win, doc);
      tracker.setEmail("buyer@example.com");
      tracker.track("checkout_started");
      tracker.track("checkout_contact_info_submitted");
      assert.equal(doc.cookie, "", JSON.stringify(given));
      assert.equal(win.heard.length, 0);
      assert.deepEqual(win.dataLayer, []);
    }
  });

  test("M13: analytics consent alone tracks without the email; marketing consent adds it", () => {
    const win = fakeWindow([], { analytics: true, marketing: false });
    const doc = { cookie: "" };
    const tracker = createTracker(checkout, win, doc);
    tracker.setEmail("buyer@example.com");
    tracker.track("checkout_contact_info_submitted");
    assert.equal(win.heard.length, 1);
    assert.ok(!JSON.stringify(win.heard).includes("buyer@example.com") && !JSON.stringify(win.dataLayer).includes("buyer@example.com"));
    assert.match(doc.cookie, /^_archway_cid=/);
    win.answer({ analytics: true, marketing: true });
    tracker.setEmail("buyer@example.com");
    tracker.track("payment_info_submitted");
    assert.equal((win.heard[1].detail as ReturnType<typeof buildEvent>).data.checkout.email, "buyer@example.com");
  });

  test("M13: consent given later starts tracking, and withdrawing it deletes the id and the email", () => {
    const win = fakeWindow([], null);
    const doc = { cookie: "" };
    const tracker = createTracker(checkout, win, doc);
    tracker.track("checkout_started");
    assert.equal(win.heard.length, 0);
    win.answer({ analytics: true, marketing: true });
    tracker.setEmail("buyer@example.com");
    tracker.track("checkout_started");
    assert.equal(win.heard.length, 1);
    assert.match(doc.cookie, /^_archway_cid=/);
    win.answer({ analytics: false, marketing: false });
    assert.match(doc.cookie, /^_archway_cid=; Path=\/; Max-Age=0/);
    tracker.track("payment_info_submitted");
    assert.equal(win.heard.length, 1);
    win.answer({ analytics: true, marketing: false });
    tracker.track("checkout_completed");
    assert.equal((win.heard[1].detail as ReturnType<typeof buildEvent>).data.checkout.email, undefined);
  });

  test("checkout_completed carries the order's purchase id, the server's event id for the same order; earlier steps keep a random id", () => {
    const win = fakeWindow([]);
    const tracker = createTracker({ ...checkout, order: { id: "1000000000042" } }, win, { cookie: "" });
    tracker.track("checkout_started");
    tracker.track("checkout_completed");
    const [started, completed] = win.heard.map((h) => h.detail as ReturnType<typeof buildEvent>);
    assert.equal(completed.id, purchaseEventId("1000000000042"));
    assert.equal(started.id, "11111111-1111-4111-8111-111111111111");
    // Without an order (nothing to join to) the completed event stays random.
    const bare = fakeWindow([]);
    createTracker(checkout, bare, { cookie: "" }).track("checkout_completed");
    assert.equal((bare.heard[0].detail as ReturnType<typeof buildEvent>).id, "11111111-1111-4111-8111-111111111111");
  });

  test("consent is read in order: the banner, Shopify's customer privacy API, the first-party consent cookie, then the shop's default mode", () => {
    const granted = encodeURIComponent(JSON.stringify({ analytics: true, marketing: true }));
    const shopifyCookie = (a: unknown, m: unknown) => `_cmp_a=${encodeURIComponent(JSON.stringify({ purposes: { a, p: true, m, t: false }, display_banner: false }))}`;
    const privacy = { analyticsProcessingAllowed: () => false, marketingAllowed: () => false };
    // The banner wins over everything after it, a "no" included.
    assert.deepEqual(consentFrom({ archwayConsent: { analytics: false } }, false, { mode: "opt_out", cookie: `archway_consent=${granted}` }), { analytics: false, marketing: false });
    // Shopify's API comes before the cookie and the mode.
    assert.deepEqual(consentFrom({ Shopify: { customerPrivacy: privacy } }, false, { mode: "opt_out", cookie: `archway_consent=${granted}` }), { analytics: false, marketing: false });
    // The cookies: Archway's own (the banner's answer as JSON), then Shopify's _cmp_a (a = analytics, m = marketing). Only true counts.
    assert.deepEqual(consentFrom({}, false, { mode: "opt_in", cookie: `x=1; archway_consent=${granted}` }), { analytics: true, marketing: true });
    assert.deepEqual(consentFrom({}, false, { mode: "opt_in", cookie: shopifyCookie(true, false) }), { analytics: true, marketing: false });
    assert.deepEqual(consentFrom({}, false, { mode: "opt_out", cookie: shopifyCookie(false, true) }), { analytics: false, marketing: false });
    assert.deepEqual(consentFrom({}, false, { mode: "opt_in", cookie: shopifyCookie("yes", 1) }), { analytics: false, marketing: false });
    // A consent cookie that is there but cannot be read is a no, not the default.
    assert.deepEqual(consentFrom({}, false, { mode: "opt_out", cookie: "archway_consent=%7Bbroken" }), { analytics: false, marketing: false });
    // No signal: the shop's default mode decides.
    assert.deepEqual(consentFrom({}, false, { mode: "opt_out", cookie: "" }), { analytics: true, marketing: true });
    assert.deepEqual(consentFrom({}, false, { mode: "opt_in", cookie: "" }), { analytics: false, marketing: false });
    assert.deepEqual(consentFrom({}, false, {}), { analytics: false, marketing: false }, "no mode is opt_in, today's behaviour");
  });

  test("Global Privacy Control turns marketing off, whatever else says yes", () => {
    const gpc = { navigator: { globalPrivacyControl: true } };
    assert.deepEqual(consentFrom({ ...gpc }, false, { mode: "opt_out" }), { analytics: true, marketing: false });
    assert.deepEqual(consentFrom({ ...gpc, archwayConsent: { analytics: true, marketing: true } }), { analytics: true, marketing: false });
    assert.deepEqual(consentFrom({ ...gpc, archwayConsent: { analytics: true, marketing: true } }, true), { analytics: true, marketing: false });
    assert.deepEqual(consentFrom({ navigator: { globalPrivacyControl: "true" } }, false, { mode: "opt_out" }), { analytics: true, marketing: true }, "only a boolean true is GPC");
  });

  test("the tracker reads the page's consent mode and cookie: an opt-out shop tracks without a banner, and GPC keeps the email out", () => {
    const win = { ...fakeWindow([], null), navigator: { globalPrivacyControl: true } };
    const doc = { cookie: "" };
    const tracker = createTracker(checkout, win, doc, { consentMode: "opt_out" });
    tracker.setEmail("buyer@example.com");
    tracker.track("checkout_started");
    assert.equal(win.heard.length, 1);
    assert.equal((win.heard[0].detail as ReturnType<typeof buildEvent>).data.checkout.email, undefined);
    const optIn = fakeWindow([], null);
    createTracker(checkout, optIn, { cookie: "" }, { consentMode: "opt_in" }).track("checkout_started");
    assert.equal(optIn.heard.length, 0);
  });

  test("with consent each funnel event also goes to the engine's collector by beacon, with the same id and client id and nothing personal", () => {
    const sent: { url: string; body: any }[] = [];
    const cookie = "_fbp=fb.1.1700000000000.1234567890; _fbc=fb.1.1700000000000.AbCdEf123; _gcl_aw=GCL.1700000000.Cj0KCQiA-test_gclid";
    const withBeacon = (consent: unknown) => ({ ...fakeWindow([], consent), navigator: { sendBeacon: (url: string, body: string) => { sent.push({ url, body: JSON.parse(body) }); return true; } } });
    const personal = { ...checkout, order: { id: "1000000000042" }, shippingAddress: { address1: "1 Example St" }, phone: "+15555550100" };
    // document.cookie as a browser keeps it: setting one cookie adds or replaces that cookie, never the others.
    const jar = (initial: string) => {
      const cookies = new Map(initial.split("; ").map((c) => c.split("=") as [string, string]));
      return { get cookie() { return [...cookies].map(([k, v]) => `${k}=${v}`).join("; "); }, set cookie(line: string) { const [k, v] = line.split(";")[0].split("="); cookies.set(k, v); } };
    };
    const win = withBeacon({ analytics: true, marketing: true });
    const tracker = createTracker(personal, win, jar(cookie), { collect: { url: "/checkouts/collect", sessionId: "cs_test_pixels1a" } });
    tracker.setEmail("buyer@example.com");
    tracker.track("checkout_completed");
    tracker.track("checkout_error", { reason: "x" });
    assert.equal(sent.length, 1, "checkout_error stays on the page");
    const [{ url, body }] = sent;
    const emitted = win.heard[0].detail as ReturnType<typeof buildEvent>;
    assert.equal(url, "/checkouts/collect");
    assert.equal(body.sessionId, "cs_test_pixels1a");
    assert.deepEqual(body.consent, { analytics: true, marketing: true });
    assert.deepEqual(body.match, { fbp: "fb.1.1700000000000.1234567890", fbc: "fb.1.1700000000000.AbCdEf123", gclid: "Cj0KCQiA-test_gclid" });
    assert.equal(body.events[0].event_id, purchaseEventId("1000000000042"));
    assert.equal(body.events[0].clientId, emitted.clientId);
    assert.equal(body.events[0].name, "checkout_completed");
    assert.ok(!/buyer@example\.com|Example St|5555550100/.test(JSON.stringify(body)), "no email, address or phone leaves for the collector");
    // Analytics consent alone: the event goes, the match signals do not.
    sent.length = 0;
    createTracker(personal, withBeacon({ analytics: true, marketing: false }), jar(cookie), { collect: { url: "/checkouts/collect", sessionId: "cs_test_pixels1a" } }).track("checkout_started");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body.match, undefined);
    assert.deepEqual(sent[0].body.consent, { analytics: true, marketing: false });
    // No consent: nothing is sent.
    sent.length = 0;
    createTracker(personal, withBeacon(null), { cookie }, { collect: { url: "/checkouts/collect", sessionId: "cs_test_pixels1a" } }).track("checkout_started");
    assert.equal(sent.length, 0);
  });

  test("consentFrom reads the banner's value or Shopify's customer privacy API, and only true counts", () => {
    assert.deepEqual(consentFrom({ archwayConsent: { analytics: true, marketing: true } }), { analytics: true, marketing: true });
    assert.deepEqual(consentFrom({ archwayConsent: { analytics: false, marketing: true } }), { analytics: false, marketing: false });
    assert.deepEqual(consentFrom({ Shopify: { customerPrivacy: { analyticsProcessingAllowed: () => true, marketingAllowed: () => false } } }), { analytics: true, marketing: false });
    assert.deepEqual(consentFrom({ Shopify: { customerPrivacy: { analyticsProcessingAllowed: () => "yes" } } }), { analytics: false, marketing: false });
    assert.deepEqual(consentFrom({}), { analytics: false, marketing: false });
    const doc = { cookie: "archway_cid=x" };
    clearClientId(doc);
    assert.match(doc.cookie, /Max-Age=0/);
  });
});

describe("the order's figures in events, whatever Stripe charges now", () => {
  const order = { ...checkout, currencyCode: "USD", shippingLine: { price: { amount: 5 } }, totalTax: { amount: 0 }, totalPrice: { amount: 50 } };
  const heard: { name: string; data: { checkout: { totalPrice: { amount: number }; shippingLine: { price: { amount: number } } } } }[] = [];
  const win = {
    archwayConsent: { analytics: true, marketing: false }, crypto: { randomUUID: () => "00000000-0000-4000-8000-000000000009" },
    location: { origin: "https://shop.example", pathname: "/checkouts/cn/t", protocol: "https:" }, addEventListener() {},
    dispatchEvent: (e: { detail: never }) => { heard.push(e.detail); },
    CustomEvent: class { detail: unknown; constructor(_t: string, init: { detail?: unknown } = {}) { this.detail = init.detail; } },
  };
  // A gift card pays 20 of the 50: the Stripe session's total is the 30 left to charge to the card.
  const cardCharge = { minorUnitsAmountDivisor: 100, total: { total: { minorUnitsAmount: 3000 }, shippingRate: { minorUnitsAmount: 1299 } } };
  const after = (page: { giftCard?: boolean; subscription?: boolean }) => {
    heard.length = 0;
    const tracker = createTracker(order, win, { cookie: "" });
    tracker.update(liveFigures(cardCharge, page));
    tracker.track("payment_info_submitted");
    return heard[0].data.checkout;
  };

  test("a plain checkout takes Stripe's figures (the gate's control: totalsOf alone gives 30)", () => {
    assert.equal(totalsOf(cardCharge).totalPrice?.amount, 30);
    assert.equal(after({}).totalPrice.amount, 30);
  });

  test("a gift card checkout keeps the order total: Stripe's total is only the card's share", () => {
    assert.equal(after({ giftCard: true }).totalPrice.amount, 50);
  });

  test("a subscription keeps the order's figures: shipping is a line there, and a trial's session total is what is due at signup", () => {
    const figures = after({ subscription: true });
    assert.equal(figures.shippingLine.price.amount, 5, "the session's shipping rate is not the order's");
    assert.equal(figures.totalPrice.amount, 50);
  });
});
