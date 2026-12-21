// The custom pixels' host on the checkout and thank-you pages (assets/pixels.js), without a browser. The real browser's sandbox is
// tested in pixels-sandbox.test.ts; this file covers the host's own rules: which cookies and storage a pixel reaches, which fields of an event it
// is sent, when its frame is mounted and removed, and which messages the host takes.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isProtectedCookie as serverProtected } from "../pixels/custom.ts";
import { allowedFor, bootPixels, cookieBudget, cookieGet, cookieSetLine, isProtectedCookie, pixelEvent, readConfig, storageCall } from "./assets/pixels.js";

const JAR = "_fbp=fb.1.1700000000000.123; _ga=GA1.1.42; _ga_ABC=GS1; _gcl_aw=GCL.1.x; archway_cid=cid-1; _cmp_a=%7B%7D; archway_consent=%7B%7D; __stripe_mid=m1; __stripe_sid=s1; checkout_session=sec; _secure_session_id=sec2; admin_session=sec3; csrf_token=t; _ms_ref=r1; other=o";

describe("browser.cookie", () => {
  test("both client ids are read-only and the server marker stays private even for a matching prefix", () => {
    const jar = "archway_cid=legacy; _archway_cid=current; _archway_cid_server=1";
    const extra = ["_arc*"];
    assert.equal(cookieGet(jar, [], extra), "archway_cid=legacy; _archway_cid=current");
    assert.equal(cookieGet(jar, ["_archway_cid"]), "current");
    for (const name of ["archway_cid", "_archway_cid", "_archway_cid_server"]) {
      assert.equal(cookieSetLine([name, "x"], { extra }), null, name);
    }
  });
  test("get() returns only allowlisted cookies, as document.cookie would; get(name) is \"\" for anything else", () => {
    assert.equal(cookieGet(JAR, []), "_fbp=fb.1.1700000000000.123; _ga=GA1.1.42; _ga_ABC=GS1; _gcl_aw=GCL.1.x; archway_cid=cid-1");
    assert.equal(cookieGet(JAR, ["_fbp"]), "fb.1.1700000000000.123");
    for (const name of ["__stripe_mid", "__stripe_sid", "checkout_session", "_secure_session_id", "admin_session", "csrf_token", "_cmp_a", "archway_consent", "other", "_ms_ref"]) {
      assert.equal(cookieGet(JAR, [name]), "", name);
    }
  });
  test("a pixel's own names add to the list, but never a protected one", () => {
    assert.equal(cookieGet(JAR, ["_ms_ref"], ["_ms_*"]), "r1");
    assert.equal(cookieGet(JAR, ["checkout_session"], ["checkout_*"]), "", "a protected cookie stays hidden even when listed");
    assert.equal(cookieGet(JAR, [], ["_ms_*", "other"]), "_fbp=fb.1.1700000000000.123; _ga=GA1.1.42; _ga_ABC=GS1; _gcl_aw=GCL.1.x; archway_cid=cid-1; _ms_ref=r1; other=o");
  });
  test("set: both forms, forced path, SameSite and Secure, no domain, at most 400 days", () => {
    assert.equal(cookieSetLine(["_fbp", "fb.1.2.3"]), "_fbp=fb.1.2.3; Path=/; SameSite=Lax; Secure");
    assert.equal(cookieSetLine(["_ga_X=1; domain=.evil.example; path=/admin; max-age=99999999; samesite=none"]), "_ga_X=1; Path=/; SameSite=Lax; Max-Age=34560000; Secure");
    assert.equal(cookieSetLine(["_ga=1; expires=Thu, 01 Jan 2032 00:00:00 GMT"], { now: Date.parse("2031-12-31T00:00:00Z"), secure: false }), "_ga=1; Path=/; SameSite=Lax; Max-Age=86400");
  });
  test("set refuses protected and unlisted names, and values that would add attributes", () => {
    for (const args of [["archway_cid", "x"], ["archway_consent", "%7B%22analytics%22%3Atrue%7D"], ["_cmp_a", "x"], ["_tracking_consent", "x"], ["__stripe_mid", "x"], ["checkout_session", "x"], ["other", "x"], ["_fbp", "a; domain=evil.example"], ["_fbp", "a b"], ["_fbp", "x".repeat(257)], ["no equals"], ["=x"], ["_f b=1"]]) {
      assert.equal(cookieSetLine(args), null, JSON.stringify(args));
    }
  });
  test("a value is at most 256 characters", () => {
    assert.equal(cookieSetLine(["_fbp", "x".repeat(256)]), `_fbp=${"x".repeat(256)}; Path=/; SameSite=Lax; Secure`);
    assert.equal(cookieSetLine(["_fbp", "x".repeat(257)]), null);
  });
  test("the budget: 10 new names a pixel a page; 20 pixel-writable cookies and 4,096 bytes on the host, counted from the jar; removing always fits", () => {
    const line = (name: string, value = "1", age = "") => cookieSetLine([`${name}=${value}${age}`])!;
    const ten = new Set(Array.from({ length: 10 }, (_, i) => `_ga_p${i}`));
    assert.match(cookieBudget("", line("_ga_p10"), ten)!, /as many cookies as it may on this page/);
    assert.equal(cookieBudget("", line("_ga_p3", "2"), ten), null, "a name it already wrote");
    const full = Array.from({ length: 20 }, (_, i) => `_ga_b${i}=1`).join("; ");
    assert.match(cookieBudget(full, line("_ga_new"), new Set())!, /as many pixel cookies as it may/);
    assert.equal(cookieBudget(full, line("_ga_b3", "2"), new Set()), null, "replacing one adds no name");
    assert.equal(cookieBudget(full, line("_ga_b3", "", "; max-age=0"), new Set(ten)), null, "removing one always fits");
    const others = `${Array.from({ length: 19 }, (_, i) => `_ga_b${i}=1`).join("; ")}; archway_consent=%7B%7D; other=o; checkout_session=s; _ms_ref=r`;
    assert.equal(cookieBudget(others, line("_ga_new"), new Set()), null, "cookies no pixel may write do not count");
    assert.match(cookieBudget(others, line("_ga_new"), new Set(), ["_ms_*"])!, /as many pixel cookies/, "a name a pixel on the page listed counts");
    const big = Array.from({ length: 15 }, (_, i) => `_ga_b${i}=${"v".repeat(256)}`).join("; ");
    assert.match(cookieBudget(big, line("_ga_new", "v".repeat(256)), new Set())!, /too large/);
    assert.equal(cookieBudget(big, line("_ga_new", "v".repeat(100)), new Set()), null);
    // The shop's own tracking cookies count too. A jar already past the bytes still takes a refresh that does not grow it.
    const shops = Array.from({ length: 18 }, (_, i) => `_ga_s${i}=${"v".repeat(250)}`).join("; ");
    assert.equal(cookieBudget(`${shops}; _fbp=fb.1.1700000000000.123`, line("_fbp", "fb.1.1700000000000.456"), new Set()), null);
    assert.match(cookieBudget(`${shops}; _fbp=fb.1.1700000000000.123`, line("_fbp", "fb.1.1700000000000.4567"), new Set())!, /too large/);
  });
  test("the page's rule for protected names is the server's", () => {
    for (const name of ["_cmp_a", "archway_cid", "_archway_cid", "_archway_cid_server", "_shopify_y", "__stripe_mid", "my_session", "x_token", "_fbp", "_ga", "cje", "_ms_ref"]) assert.equal(isProtectedCookie(name), serverProtected(name), name);
  });
});

/** A Storage as the browser's: shared by every pixel and the page. */
function memoryStorage() {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
    map,
  };
}

describe("browser.localStorage and sessionStorage", () => {
  test("each pixel sees only its own keys; the page's own keys and other pixels' are out of reach", () => {
    const store = memoryStorage();
    store.setItem("checkout:secret", "page");
    storageCall(store, "a", "setItem", ["k", "1"]);
    storageCall(store, "b", "setItem", ["k", "2"]);
    assert.equal(storageCall(store, "a", "getItem", ["k"]), "1");
    assert.equal(storageCall(store, "b", "getItem", ["k"]), "2");
    assert.equal(storageCall(store, "a", "getItem", ["../checkout:secret"]), null);
    assert.equal(storageCall(store, "a", "length", []), 1);
    assert.equal(storageCall(store, "a", "key", [0]), "k");
    assert.equal(storageCall(store, "a", "key", [1]), null);
    storageCall(store, "a", "clear", []);
    assert.deepEqual([...store.map.keys()].sort(), ["archway-pixel:b:k", "checkout:secret"]);
  });
  test("sizes and counts are capped", () => {
    const store = memoryStorage();
    assert.throws(() => storageCall(store, "a", "setItem", ["k", "x".repeat(4097)]), /too long/);
    assert.throws(() => storageCall(store, "a", "setItem", ["k".repeat(129), "x"]), /too long/);
    for (let i = 0; i < 50; i++) storageCall(store, "a", "setItem", [`k${i}`, "x"]);
    assert.throws(() => storageCall(store, "a", "setItem", ["k50", "x"]), /Too many/);
    storageCall(store, "a", "setItem", ["k1", "replaced"]);
    assert.throws(() => storageCall(store, "a", "nope", []), /Unknown/);
  });
});

const PURPOSES = ["analytics", "marketing", "preferences", "saleOfData"] as const;
const consentOf = (...yes: string[]) => Object.fromEntries(PURPOSES.map((p) => [p, yes.includes(p)])) as Record<(typeof PURPOSES)[number], boolean>;

describe("consent per pixel", () => {
  test("every purpose the pixel asks for, and always analytics", () => {
    const marketing = { analytics: true, marketing: true, preferences: false, saleOfData: false };
    assert.equal(allowedFor(marketing, consentOf("analytics", "marketing")), true);
    assert.equal(allowedFor(marketing, consentOf("analytics")), false);
    assert.equal(allowedFor({ analytics: false, marketing: false, preferences: false, saleOfData: false }, consentOf()), false, "not_required still waits for analytics");
    assert.equal(allowedFor({ analytics: true, marketing: false, preferences: true, saleOfData: true }, consentOf("analytics", "preferences")), false);
  });
});

/** A page event as assets/analytics.js buildEvent makes it with marketing consent: personal fields and typed text included. */
const pageEvent = (name = "checkout_completed") => ({
  name, id: "purchase_1001", timestamp: "2026-12-15T00:00:00.000Z", clientId: "cid-1",
  context: { document: { location: { href: "https://shop.example/checkouts/cn/tok?key=SECRET" } } },
  data: {
    reason: "card declined",
    checkout: {
      token: "tok", email: "shopper@example.com", phone: "+15555550100", currencyCode: "USD",
      subtotalPrice: { amount: 40, currencyCode: "USD" }, shippingLine: { price: { amount: 5, currencyCode: "USD" } }, totalTax: { amount: 1, currencyCode: "USD" },
      totalPrice: { amount: 46, currencyCode: "USD" }, discountsAmount: { amount: 0, currencyCode: "USD" }, discountApplications: [],
      attributes: [{ key: "Gift note", value: "For Lily" }],
      shippingAddress: { firstName: "Ada", address1: "1 Main St", city: "Town", zip: "12345", countryCode: "US", extra: "x" },
      billingAddress: { firstName: "Ada" },
      clientSecret: "pi_123_secret_456", card: { number: "4242" },
      lineItems: [{ id: "1", quantity: 2, title: "Book", properties: [{ key: "Child name", value: "Conrad" }], finalLinePrice: { amount: 40, currencyCode: "USD" }, discountAllocations: [],
        variant: { id: "11", title: "Blue", sku: "B-1", price: { amount: 20, currencyCode: "USD" }, image: { src: "https://cdn.example/i.png" }, product: { id: "111", title: "Book", url: "/products/book", type: "Book", vendor: "V" } } }],
      order: { id: "1001", customer: { id: "77", isFirstOrder: true } },
    },
  },
});
const context = { document: { location: { href: "https://shop.example/checkouts/cn/tok" }, referrer: "" } };

describe("the event a pixel receives", () => {
  test("checkout blocks and order assignments expose only bounded metadata and no typed text", () => {
    const config = { privacy: { analytics: true, marketing: false, preferences: false, saleOfData: false }, consent: consentOf("analytics"), seq: 3, context };
    const block = { blockId: "rating", slot: "before_pay_button", blockType: "rating_banner", sourceApp: "static", cartToken: "cf".repeat(16), experimentId: "review", variantKey: "dark" };
    const event = pageEvent("checkout_block_viewed");
    Object.assign(event.data.checkout, { block: { ...block, extra: "private" } });
    const view = pixelEvent(event, config);
    assert.deepEqual(view?.data.checkout.block, { ...block, currencyCode: "USD", subtotal: 40 });
    assert.ok(!JSON.stringify(view).includes("private"));
    const completed = pageEvent();
    Object.assign(completed.data.checkout, { checkout_experiments: { review: "dark", ignored: "a long sentence" } });
    assert.deepEqual(pixelEvent(completed, config)?.data.checkout.checkout_experiments, { review: "dark" });
  });

  test("never typed text, a secret, card data or the page's address query; personal fields only to a marketing pixel with marketing consent", () => {
    const marketing = { analytics: true, marketing: true, preferences: false, saleOfData: false };
    const analyticsOnly = { analytics: true, marketing: false, preferences: false, saleOfData: false };
    const full = pixelEvent(pageEvent(), { privacy: marketing, consent: consentOf("analytics", "marketing"), seq: 3, context });
    const plain = pixelEvent(pageEvent(), { privacy: analyticsOnly, consent: consentOf("analytics", "marketing"), seq: 1, context });
    const unconsented = pixelEvent(pageEvent(), { privacy: marketing, consent: consentOf("analytics"), seq: 1, context });
    for (const e of [full, plain, unconsented]) {
      const text = JSON.stringify(e);
      for (const never of ["For Lily", "Conrad", "pi_123_secret_456", "4242", "card declined", "SECRET", "attributes", "properties", "extra"]) assert.ok(!text.includes(never), never);
    }
    assert.equal(full!.data.checkout.email, "shopper@example.com");
    assert.equal(full!.data.checkout.shippingAddress?.address1, "1 Main St");
    assert.deepEqual(full!.data.checkout.order, { id: "1001", customer: { id: "77", isFirstOrder: true } });
    for (const e of [plain, unconsented]) {
      const text = JSON.stringify(e);
      for (const personal of ["shopper@example.com", "+15555550100", "1 Main St", "Ada", "\"77\""]) assert.ok(!text.includes(personal), personal);
      assert.deepEqual(e!.data.checkout.order, { id: "1001" });
    }
    assert.deepEqual(Object.keys(full!).sort(), ["clientId", "context", "data", "id", "name", "seq", "timestamp", "type"]);
    assert.equal(full!.seq, 3);
    assert.equal(full!.type, "standard");
    assert.equal(full!.context, context);
    assert.equal(full!.data.checkout.lineItems[0].variant.product.url, "/products/book");
  });
  test("the checkout steps reach a pixel and unrelated events do not", () => {
    const p = { privacy: { analytics: true, marketing: false, preferences: false, saleOfData: false }, consent: consentOf("analytics"), seq: 1, context };
    assert.equal(pixelEvent(pageEvent("checkout_error"), p), null);
    assert.equal(pixelEvent(pageEvent("anything"), p), null);
    assert.equal(pixelEvent(null, p), null);
    assert.equal(pixelEvent(pageEvent("checkout_started"), p)!.data.checkout.order, undefined);
  });
});

describe("data-pixels", () => {
  test("only well-formed pixels with this server's frame address are kept", () => {
    const id = "0191f5f5-0000-7000-8000-000000000001";
    const org = "0191f5f5-0000-7000-8000-0000000000aa";
    const config = readConfig(JSON.stringify({ shop: { name: "S", currencyCode: "USD" }, pixels: [
      { id, src: `/checkouts/pixels/${org}/${id}`, privacy: { analytics: true, marketing: "yes" }, cookieNames: ["_ms_*", "archway_cid", "a b"] },
      { id, src: "https://evil.example/frame" }, { id, src: `//evil.example/checkouts/pixels/${org}/${id}` }, { id: "x", src: `/checkouts/pixels/${org}/${id}` }, null,
    ] }));
    assert.deepEqual(config.pixels, [{ id, src: `/checkouts/pixels/${org}/${id}`, privacy: { analytics: true, marketing: false, preferences: false, saleOfData: false }, cookieNames: ["_ms_*"] }]);
    assert.deepEqual(readConfig("{not json").pixels, []);
  });
});

/** document.cookie as a browser's jar: a line sets or removes one cookie. With `limit`, the jar holds at most that many and drops the oldest, as a browser evicts. */
function cookieJar(initial: string, limit = Infinity) {
  const jar = new Map(initial.split(/;\s*/).filter(Boolean).map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)] as const));
  return {
    get cookie() { return [...jar].map(([n, v]) => `${n}=${v}`).join("; "); },
    set cookie(line: string) {
      const pair = line.split(";")[0];
      const name = pair.slice(0, pair.indexOf("="));
      jar.delete(name);
      if (!/; Max-Age=0(?:;|$)/.test(line)) jar.set(name, pair.slice(name.length + 1));
      while (jar.size > limit) jar.delete(jar.keys().next().value!);
    },
  };
}

// A window and document with just enough for bootPixels: frames are records, messages are delivered by hand.
function fakePage(consent: Record<string, unknown> | undefined) {
  const listeners: Record<string, ((e: unknown) => void)[]> = {};
  const frames: { attrs: Record<string, string>; src: string; hidden: boolean; contentWindow: { sent: unknown[]; postMessage: (m: unknown, o: string, t: unknown[]) => void }; removed: boolean; load: () => void; remove: () => void; addEventListener: (n: string, f: () => void) => void }[] = [];
  const win = {
    archwayConsent: consent, navigator: {}, location: { origin: "https://shop.example", pathname: "/checkouts/cn/tok", host: "shop.example", hostname: "shop.example", protocol: "https:", port: "" },
    addEventListener: (name: string, f: (e: unknown) => void) => { (listeners[name] ??= []).push(f); },
    MessageChannel: class { port1 = { posted: [] as unknown[], onmessage: null as null | ((e: unknown) => void), postMessage(m: unknown) { this.posted.push(m); }, close() {} }; port2 = {}; },
    localStorage: memoryStorage(), sessionStorage: memoryStorage(),
  };
  const doc = {
    cookie: "", title: "Checkout", characterSet: "UTF-8",
    body: { appendChild: (f: (typeof frames)[number]) => void frames.push(f) },
    createElement: () => {
      let onload = () => {};
      const sent: unknown[] = [];
      const frame = {
        attrs: {} as Record<string, string>, src: "", hidden: false, removed: false,
        contentWindow: { sent, postMessage: (m: unknown, o: string, t: unknown[]) => void sent.push({ m, o, t }) },
        setAttribute(k: string, v: string) { this.attrs[k] = v; },
        addEventListener: (_n: string, f: () => void) => { onload = f; },
        load: () => onload(),
        remove() { this.removed = true; },
      };
      return frame;
    },
  };
  const fire = (name: string, e: unknown) => (listeners[name] ?? []).forEach((f) => f(e));
  return { win, doc, frames, fire };
}

const ID = "0191f5f5-0000-7000-8000-000000000001";
const ORG = "0191f5f5-0000-7000-8000-0000000000aa";
const rootWith = (privacy: Record<string, boolean>) => ({ dataset: { pixels: JSON.stringify({ shop: { name: "S", currencyCode: "USD" }, pixels: [{ id: ID, src: `/checkouts/pixels/${ORG}/${ID}`, privacy }] }) } });

describe("the host", () => {
  test("no frame without consent; mounted when it is given, sandboxed, hidden and without a referrer; removed when it is withdrawn", () => {
    const page = fakePage(undefined);
    const host = bootPixels(page.win, page.doc, rootWith({ analytics: true, marketing: true }))!;
    assert.equal(page.frames.length, 0);
    page.fire("archway:consent", { detail: { analytics: true, marketing: false } });
    assert.equal(page.frames.length, 0, "a marketing pixel waits for marketing consent");
    page.fire("archway:consent", { detail: { analytics: true, marketing: true } });
    assert.equal(page.frames.length, 1);
    const [frame] = page.frames;
    assert.deepEqual(frame.attrs, { sandbox: "allow-scripts", referrerpolicy: "no-referrer", "aria-hidden": "true", tabindex: "-1", title: "" });
    assert.equal(frame.hidden, true);
    assert.equal(frame.src, `/checkouts/pixels/${ORG}/${ID}`);
    page.fire("archway:consent", { detail: { analytics: true, marketing: false } });
    assert.equal(frame.removed, true);
    assert.equal(host.state.get(ID)!.frame, null);
  });

  test("the handshake: only the frame's own window, from an opaque origin; then init and a port go back to that window only", () => {
    const page = fakePage({ analytics: true, marketing: true });
    const host = bootPixels(page.win, page.doc, rootWith({ analytics: true, marketing: false }))!;
    const [frame] = page.frames;
    page.fire("message", { origin: "https://shop.example", source: frame.contentWindow, data: { type: "archway:pixel:ready" } });
    page.fire("message", { origin: "null", source: {}, data: { type: "archway:pixel:ready" } });
    page.fire("message", { origin: "null", source: frame.contentWindow, data: { type: "something-else" } });
    assert.equal(frame.contentWindow.sent.length, 0);
    page.fire("message", { origin: "null", source: frame.contentWindow, data: { type: "archway:pixel:ready" } });
    page.fire("message", { origin: "null", source: frame.contentWindow, data: { type: "archway:pixel:ready" } });
    assert.equal(frame.contentWindow.sent.length, 1, "one handshake per frame");
    const { m, o, t } = frame.contentWindow.sent[0] as { m: { type: string; init: { customerPrivacy: unknown; context: { document: { location: { href: string } } } } }; o: string; t: unknown[] };
    assert.equal(m.type, "archway:pixel:init");
    assert.equal(o, "*");
    assert.equal(t.length, 1);
    assert.deepEqual(m.init.customerPrivacy, { analyticsProcessingAllowed: true, marketingAllowed: true, preferencesProcessingAllowed: false, saleOfDataAllowed: false });
    assert.equal(m.init.context.document.location.href, "https://shop.example/checkouts/cn/tok");
    assert.ok(host.state.get(ID)!.port);
  });

  test("events before the frame started are sent once it starts, in order; a frame that navigates away is removed", () => {
    const page = fakePage({ analytics: true, marketing: true });
    const host = bootPixels(page.win, page.doc, rootWith({ analytics: true, marketing: false }))!;
    page.fire("archway:analytics", { detail: pageEvent("checkout_started") });
    const [frame] = page.frames;
    frame.load();
    page.fire("message", { origin: "null", source: frame.contentWindow, data: { type: "archway:pixel:ready" } });
    const s = host.state.get(ID)!;
    const port = s.port as unknown as { posted: { type: string; event?: { name: string; seq: number } }[]; onmessage: (e: unknown) => void };
    assert.equal(port.posted.length, 0, "nothing before the pixel's code has run");
    port.onmessage({ data: { type: "started" } });
    page.fire("archway:analytics", { detail: pageEvent("checkout_completed") });
    assert.deepEqual(port.posted.map((m) => [m.event!.name, m.event!.seq]), [["checkout_started", 1], ["checkout_completed", 2]]);
    frame.load();
    assert.equal(frame.removed, true);
    assert.equal(s.port, null);
  });

  test("calls are answered from the rules; oversized and flooding messages are dropped, and a frame that keeps flooding is removed", () => {
    const page = fakePage({ analytics: true, marketing: true });
    page.doc.cookie = JAR;
    const host = bootPixels(page.win, page.doc, rootWith({ analytics: true, marketing: false }))!;
    const [frame] = page.frames;
    page.fire("message", { origin: "null", source: frame.contentWindow, data: { type: "archway:pixel:ready" } });
    const s = host.state.get(ID)!;
    const port = s.port as unknown as { posted: { type: string; id?: number; ok?: boolean; value?: unknown; error?: string }[]; onmessage: (e: unknown) => void };
    port.onmessage({ data: { type: "call", id: 1, op: "cookie.get", args: ["__stripe_mid"] } });
    port.onmessage({ data: { type: "call", id: 2, op: "cookie.set", args: ["archway_consent", "x"] } });
    port.onmessage({ data: { type: "call", id: 3, op: "localStorage.setItem", args: ["k", "v"] } });
    port.onmessage({ data: { type: "call", id: 4, op: "eval", args: ["1"] } });
    port.onmessage({ data: { type: "call", id: 5, op: "cookie.get", args: ["x".repeat(9000)] } });
    assert.deepEqual(port.posted.map((m) => [m.id, m.ok]), [[1, true], [2, false], [3, true], [4, false]]);
    assert.equal(port.posted[0].value, "");
    assert.equal(page.doc.cookie, JAR, "the protected cookie was not written");
    for (let i = 0; i < 200; i++) port.onmessage({ data: { type: "call", id: 100 + i, op: "cookie.get", args: [] } });
    const flood = port.posted.filter((m) => (m.id ?? 0) >= 100);
    assert.equal(flood.length, 200, "every call is answered, so the pixel's promises settle");
    assert.ok(flood.filter((m) => m.ok).length <= 46, String(flood.filter((m) => m.ok).length));
    assert.equal(flood.at(-1)!.error, "Too many calls");
    assert.ok(s.frame, "one flood is refused, not yet removed");
    // Three seconds of flooding remove the frame.
    for (let second = 1; second <= 2; second++) {
      s.window = Date.now() - 1000;
      for (let i = 0; i < 60; i++) port.onmessage({ data: { type: "call", id: 1000 * second + i, op: "cookie.get", args: [] } });
    }
    assert.equal(s.frame, null);
  });

  /** A started pixel on a page whose document.cookie is `jar`, and a way to call it. */
  function startedWith(jar: ReturnType<typeof cookieJar>) {
    const page = fakePage({ analytics: true, marketing: true });
    Object.defineProperty(page.doc, "cookie", { get: () => jar.cookie, set: (line: string) => { jar.cookie = line; } });
    const host = bootPixels(page.win, page.doc, rootWith({ analytics: true, marketing: false }))!;
    page.fire("message", { origin: "null", source: page.frames[0].contentWindow, data: { type: "archway:pixel:ready" } });
    const s = host.state.get(ID)!;
    const port = s.port as unknown as { posted: { id?: number; ok?: boolean; error?: string }[]; onmessage: (e: unknown) => void };
    let id = 0;
    const call = (op: string, args: unknown[]) => { s.window = Date.now(); s.calls = 0; port.onmessage({ data: { type: "call", id: ++id, op, args } }); return port.posted.at(-1)!; };
    return { s, port, call };
  }
  const CONSENT = "archway_consent=%7B%22analytics%22%3Atrue%2C%22marketing%22%3Afalse%7D";

  test("a cookie bomb stops at the budget, page after page; the consent cookie stays and the jar stays small", () => {
    const jar = cookieJar(`${CONSENT}; checkout_session=sec`);
    for (let load = 0; load < 30; load++) {
      const { call } = startedWith(jar);
      for (let i = 0; i < 225; i++) call("cookie.set", [`_ga_b${load}_${i}`, "v".repeat(200)]);
    }
    const pixelCookies = jar.cookie.split("; ").filter((pair) => pair.startsWith("_ga_"));
    assert.ok(pixelCookies.length <= 20, String(pixelCookies.length));
    assert.ok(pixelCookies.join("; ").length <= 4096, String(pixelCookies.join("; ").length));
    assert.ok(jar.cookie.startsWith(`${CONSENT}; checkout_session=sec`), jar.cookie.slice(0, 120));
    const { call } = startedWith(jar);
    assert.deepEqual(call("cookie.set", ["_ga_one_more", "v".repeat(200)]), { type: "result", id: 1, ok: false, error: "The page's pixel cookies would be too large" });
    assert.equal(call("cookie.set", ["_fbp", "x".repeat(257)]).ok, false);
  });

  test("a write that drops the consent cookie stops every pixel's cookie writes on the page and removes the writer", () => {
    // A jar of five, as a browser at its per-site limit: the next new cookie evicts the oldest, the consent cookie.
    const jar = cookieJar(`${CONSENT}; a=1; b=2; c=3; d=4`, 5);
    const { s, call } = startedWith(jar);
    const page = s.frame;
    assert.ok(page);
    call("cookie.set", ["_fbp", "fb.1"]);
    assert.equal(s.frame, null, "the pixel whose write evicted consent is removed");
    assert.equal(jar.cookie.includes("archway_consent"), false, "the browser evicted it (this jar's limit)");
  });

  test("dropped and refused messages count toward the flood limit", () => {
    const { s, port } = startedWith(cookieJar(CONSENT));
    s.window = Date.now();
    for (let i = 0; i < 30; i++) port.onmessage({ data: { type: "call", id: i, op: "cookie.get", args: ["x".repeat(9000)] } });
    for (let i = 0; i < 20; i++) port.onmessage({ data: i % 2 ? null : "not an object" });
    port.onmessage({ data: { type: "call", id: 500, op: "cookie.get", args: [] } });
    assert.deepEqual(port.posted.at(-1), { type: "result", id: 500, ok: false, error: "Too many calls" });
    s.window = Date.now();
    s.calls = 0;
    for (let i = 0; i < 60; i++) port.onmessage({ data: { type: "call", id: 600 + i, op: "cookie.set", args: ["archway_consent", "x"] } });
    assert.deepEqual(port.posted.filter((m) => (m.id ?? 0) >= 600).map((m) => m.error).slice(49, 51), ["This cookie may not be set", "Too many calls"]);
  });
});
