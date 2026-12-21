// Custom pixels, the pure part (src/pixels/custom.ts): what an owner may write, and the sandbox page and policy built from it.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { effectiveHosts, frameCsp, gtmCode, isProtectedCookie, parseCode, parseGtm, parseHost, parsePixelSpec, parsePrivacy, pixelFrame, storedPrivacy } from "./custom.ts";

const refused = (run: () => unknown, field?: string) => assert.throws(run, (e: { status?: number; field?: string[] | null; userErrors?: { field: string[] | null }[] }) => {
  assert.equal(e.status, 400);
  if (field) assert.equal(JSON.stringify(e).includes(field), true, JSON.stringify(e));
  return true;
});

describe("allowed hosts", () => {
  test("a DNS name, written bare or as an https origin, is kept in lower case", () => {
    assert.equal(parseHost("connect.facebook.net"), "connect.facebook.net");
    assert.equal(parseHost(" HTTPS://WWW.Google-Analytics.com/ "), "www.google-analytics.com");
    assert.equal(parseHost("xn--bcher-kva.example"), "xn--bcher-kva.example");
  });
  test("wildcards, other schemes, ports, paths, addresses, internal names and policy text are refused", () => {
    for (const bad of [
      "*", "*.facebook.net", "https://*.google.com", "http://connect.facebook.net", "data:text/html,x", "javascript:alert(1)", "wss://a.example",
      "a.example:443", "https://a.example:8443", "a.example/path", "https://a.example/x", "user@a.example", "https://u:p@a.example",
      "10.0.0.1", "127.0.0.1", "169.254.169.254", "[::1]", "::1", "localhost", "a.localhost", "printer.local", "db.internal",
      "a.example; script-src *", "a.example&sol;;sandbox", "a.example 'unsafe-inline'", "a.example,b.example", "intranet", "bücher.example", "", 42, null,
    ]) refused(() => parseHost(bad), "allowedDomains");
  });
});

describe("code", () => {
  test("ordinary pixel code is kept as written", () => {
    const code = 'analytics.subscribe("checkout_completed", (e) => { fetch("https://t.example/p", { method: "POST", body: JSON.stringify(e) }); });';
    assert.equal(parseCode(code), code);
    assert.equal(parseCode('const s = "<\\/script>";'), 'const s = "<\\/script>";');
  });
  test("line ends are stored as \\n, as the browser reads them before it hashes the script: CRLF code gets the hash the page will compute", () => {
    assert.equal(parseCode("a();\r\nb();\rc();\n"), "a();\nb();\nc();\n");
    const runtime = "/* runtime */";
    const lf = pixelFrame({ kind: "custom", code: "a();\nb();", gtm: null, allowedDomains: [] }, runtime);
    assert.equal(pixelFrame({ kind: "custom", code: parseCode("a();\r\nb();"), gtm: null, allowedDomains: [] }, runtime).csp, lf.csp);
    assert.equal(pixelFrame({ kind: "custom", code: "a();\r\nb();", gtm: null, allowedDomains: [] }, runtime).csp, lf.csp, "a row stored with CRLF is served as the browser reads it");
  });
  test("code that would end or bend its <script> element is refused", () => {
    for (const bad of ["x</script><script>alert(1)", "x</SCRIPT >", "<!-- x", "a\0b", "", "   ", 5]) refused(() => parseCode(bad), "code");
    refused(() => parseCode("x".repeat(100_001)), "code");
  });
});

describe("privacy", () => {
  test("default: analytics and marketing required", () => {
    assert.deepEqual(parsePrivacy(undefined), { permission: "required", analytics: true, marketing: true, preferences: false, saleOfData: false });
  });
  test("not_required asks for no purpose; unknown keys and non-booleans are refused", () => {
    assert.deepEqual(parsePrivacy({ permission: "not_required", marketing: true }), { permission: "not_required", analytics: false, marketing: false, preferences: false, saleOfData: false });
    refused(() => parsePrivacy({ analytics: "yes" }), "privacy.analytics");
    refused(() => parsePrivacy({ sale: true }), "privacy");
    refused(() => parsePrivacy({ permission: "maybe" }), "privacy.permission");
  });
  test("a stored value that no longer parses asks for every purpose", () => {
    assert.deepEqual(storedPrivacy({ analytics: "x" }), { permission: "required", analytics: true, marketing: true, preferences: true, saleOfData: true });
  });
});

describe("cookies a pixel may never touch", () => {
  test("consent, Archway, Shopify session, Stripe and session-like names are protected", () => {
    for (const name of ["_cmp_a", "archway_consent", "archway_cid", "_archway_cid", "_archway_cid_server", "archwayai_uid", "_tracking_consent", "_shopify_y", "__stripe_mid", "__stripe_sid", "stripe_x", "checkout_session", "admin_session", "csrf_token", "XSRF-TOKEN", "auth", "__Host-x", "__Secure-y", "connect.sid"]) {
      assert.equal(isProtectedCookie(name), true, name);
    }
    for (const name of ["_fbp", "_fbc", "_ga", "_ga_ABC", "_gcl_aw", "ajs_anonymous_id", "cje", "_ms_ref"]) assert.equal(isProtectedCookie(name), false, name);
  });
  test("an owner may add names and prefixes, but never a protected one or a short prefix", () => {
    assert.deepEqual(parsePixelSpec({ name: "p", code: "1", cookieNames: ["_ms_*", "ref_code"] }).cookieNames, ["_ms_*", "ref_code"]);
    for (const bad of ["*", "_*", "a*", "archway_cid", "_archway_cid", "_archway_cid_server", "_cmp_*", "__stripe_*", "my_session", "has space", "a;b"]) refused(() => parsePixelSpec({ name: "p", code: "1", cookieNames: [bad] }), "cookieNames");
  });
});

describe("a pixel as written", () => {
  test("a custom pixel: defaults, and a PATCH keeps what it leaves out", () => {
    const spec = parsePixelSpec({ name: " Meta ", code: "1;", allowedDomains: ["connect.facebook.net", "https://www.facebook.com", "connect.facebook.net"] });
    assert.deepEqual(spec, { name: "Meta", kind: "custom", code: "1;", gtm: null, privacy: parsePrivacy(undefined), allowedDomains: ["connect.facebook.net", "www.facebook.com"], cookieNames: [] });
    assert.deepEqual(parsePixelSpec({ code: "2;" }, spec), { ...spec, code: "2;" });
    refused(() => parsePixelSpec({ kind: "gtm" }, spec), "kind");
    refused(() => parsePixelSpec({ name: "x", code: "1", gtm: { containerId: "GTM-1" } }), "gtm");
    refused(() => parsePixelSpec({ name: "x", code: "1", sneaky: 1 }), "sneaky");
    refused(() => parsePixelSpec({ name: "", code: "1" }), "name");
    refused(() => parsePixelSpec({ name: "x", code: "1", allowedDomains: Array.from({ length: 26 }, (_, i) => `h${i}.example`) }), "allowedDomains");
  });
  test("the GTM pixel: a container id, an https tagging server or none, and GA4 events off by default", () => {
    assert.deepEqual(parseGtm({ containerId: "GTM-AB12CD" }), { containerId: "GTM-AB12CD", serverUrl: null, emitGa4Events: false });
    assert.deepEqual(parseGtm({ containerId: "GTM-AB12CD", serverUrl: "https://SGTM.shop.example/", emitGa4Events: true }), { containerId: "GTM-AB12CD", serverUrl: "https://sgtm.shop.example", emitGa4Events: true });
    for (const bad of [{}, { containerId: "gtm-ab" }, { containerId: "GTM-AB\"};alert(1)//" }, { containerId: "UA-1" }, { containerId: "GTM-A", serverUrl: "http://sgtm.example" }, { containerId: "GTM-A", serverUrl: "https://10.0.0.1" }, { containerId: "GTM-A", serverUrl: "https://s.example/path" }, { containerId: "GTM-A", emitGa4Events: "yes" }, { containerId: "GTM-A", other: 1 }]) {
      refused(() => parseGtm(bad));
    }
    const spec = parsePixelSpec({ name: "GTM", kind: "gtm", gtm: { containerId: "GTM-AB12CD" }, allowedDomains: ["www.google-analytics.com"] });
    assert.equal(spec.code, null);
    refused(() => parsePixelSpec({ name: "GTM", kind: "gtm", gtm: { containerId: "GTM-A" }, code: "x" }), "code");
    assert.deepEqual(effectiveHosts(spec), ["www.google-analytics.com", "www.googletagmanager.com"]);
    assert.deepEqual(effectiveHosts({ ...spec, gtm: { containerId: "GTM-A", serverUrl: "https://sgtm.shop.example", emitGa4Events: false } }), ["www.google-analytics.com", "sgtm.shop.example"]);
  });
  test("GTM pushes the Consent Mode v2 defaults, all denied, before the container loads", () => {
    const code = gtmCode({ containerId: "GTM-AB12CD", serverUrl: null, emitGa4Events: false });
    const denied = code.indexOf('gtag("consent", "default"');
    assert.ok(denied >= 0);
    assert.ok(denied < code.indexOf("/gtm.js?id="));
    assert.match(code, /ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied", analytics_storage: "denied"/);
    assert.match(code, /var emitGa4 = false;/);
    assert.match(gtmCode({ containerId: "GTM-AB12CD", serverUrl: "https://sgtm.shop.example", emitGa4Events: true }), /"https:\/\/sgtm\.shop\.example" \+ "\/gtm\.js\?id=" \+ "GTM-AB12CD"[\s\S]*var emitGa4 = true;/);
  });
});

describe("the sandbox page and its policy", () => {
  const runtime = "/* runtime */";
  test("opaque origin, scripts by hash and listed hosts only, requests and images only to listed hosts, no frames, workers or forms", () => {
    const { html, csp } = pixelFrame({ kind: "custom", code: "analytics.subscribe('all_events', () => {});", gtm: null, allowedDomains: ["t.example", "img.example"] }, runtime);
    const d = Object.fromEntries(csp.split("; ").map((part) => [part.split(" ")[0], part.split(" ").slice(1)]));
    assert.deepEqual(d.sandbox, ["allow-scripts"]);
    assert.deepEqual(d["default-src"], ["'none'"]);
    assert.equal(d["script-src"].filter((s: string) => s.startsWith("'sha256-")).length, 2);
    assert.deepEqual(d["script-src"].filter((s: string) => !s.startsWith("'sha256-")), ["https://t.example", "https://img.example"]);
    assert.deepEqual(d["connect-src"], ["https://t.example", "https://img.example"]);
    assert.deepEqual(d["img-src"], ["https://t.example", "https://img.example"]);
    for (const k of ["frame-src", "child-src", "worker-src", "form-action", "base-uri"]) assert.deepEqual(d[k], ["'none'"], k);
    assert.deepEqual(d["frame-ancestors"], ["'self'"]);
    assert.ok(!csp.includes("unsafe"), "no unsafe-inline, no unsafe-eval");
    assert.ok(!csp.includes("'self' ") || csp.includes("frame-ancestors 'self'"));
    assert.ok(!/(?:script|connect|img)-src[^;]*'self'/.test(csp), "the sandbox may not reach this server");
    assert.match(html, /^<!doctype html>/);
    assert.ok(html.includes(`<script>${runtime}</script>`));
    assert.ok(html.includes("self.__archwayPixel(function (analytics, browser, init, customerPrivacy) {\nanalytics.subscribe('all_events', () => {});\n});"));
  });
  test("no hosts: nothing may be fetched or loaded", () => {
    const { csp } = pixelFrame({ kind: "custom", code: "1", gtm: null, allowedDomains: [] }, runtime);
    assert.match(csp, /connect-src 'none'/);
    assert.match(csp, /img-src 'none'/);
  });
  test("a stored host or code that no longer passes never reaches the page or the policy", () => {
    const { html, csp } = pixelFrame({ kind: "custom", code: "x</script><script>alert(1)</script>", gtm: null, allowedDomains: ["ok.example", "bad.example; script-src *", "*.example", "10.0.0.1"] }, runtime);
    assert.ok(!html.includes("alert(1)"));
    assert.equal((html.match(/<script>/g) ?? []).length, 1);
    assert.deepEqual(csp.match(/https:\/\/[^\s;]+/g), ["https://ok.example", "https://ok.example", "https://ok.example"]);
    assert.ok(!csp.includes("script-src *"));
  });
  test("the hashes are of the exact scripts on the page", async () => {
    const { createHash } = await import("node:crypto");
    const { html, csp } = pixelFrame({ kind: "gtm", code: null, gtm: { containerId: "GTM-AB12CD", serverUrl: null, emitGa4Events: true }, allowedDomains: [] }, runtime);
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    assert.equal(scripts.length, 2);
    for (const s of scripts) assert.ok(csp.includes(`'sha256-${createHash("sha256").update(s).digest("base64")}'`));
    assert.match(csp, /script-src [^;]*https:\/\/www\.googletagmanager\.com/);
    assert.ok(frameCsp([], []).includes("script-src ;") === false);
  });
});
