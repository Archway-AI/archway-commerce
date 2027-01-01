// The caller's address for rate limits: forwarded headers are believed only when the deployment sits behind a trusted proxy.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Hono } from "hono";
import { clientOf, preferRealIpHeader, trustedProxy, trustedProxyHops } from "./http.ts";

const ask = async (headers: Record<string, string>, trust: boolean | undefined, socket?: string, hops?: number, preferRealIp?: boolean) => {
  const app = new Hono<{ Bindings: { incoming?: { socket: { remoteAddress?: string } } } }>();
  app.get("/", (c) => c.json({ client: clientOf(c, trust, hops, preferRealIp) ?? null }));
  const res = await app.request("/", { headers }, socket ? { incoming: { socket: { remoteAddress: socket } } } : {});
  return (await res.json() as { client: string | null }).client;
};

describe("trustedProxy", () => {
  test("on under Vercel, off elsewhere, and TRUST_PROXY says otherwise either way", () => {
    assert.equal(trustedProxy({}), false);
    assert.equal(trustedProxy({ VERCEL: "1" }), true);
    assert.equal(trustedProxy({ TRUST_PROXY: "true" }), true);
    assert.equal(trustedProxy({ VERCEL: "1", TRUST_PROXY: "false" }), false);
    assert.equal(trustedProxy({ VERCEL: "1", TRUST_PROXY: "0" }), false);
  });
});

describe("preferRealIpHeader", () => {
  test("only prefers x-real-ip on Vercel when TRUST_PROXY is unset", () => {
    assert.equal(preferRealIpHeader({}), false);
    assert.equal(preferRealIpHeader({ VERCEL: "1" }), true);
    assert.equal(preferRealIpHeader({ TRUST_PROXY: "true" }), false);
    assert.equal(preferRealIpHeader({ TRUST_PROXY: "1" }), false);
    assert.equal(preferRealIpHeader({ VERCEL: "1", TRUST_PROXY: "true" }), false);
    assert.equal(preferRealIpHeader({ VERCEL: "1", TRUST_PROXY: "1" }), false);
    assert.equal(preferRealIpHeader({ VERCEL: "1", TRUST_PROXY: "false" }), false);
    assert.equal(preferRealIpHeader({ VERCEL: "1", TRUST_PROXY: "0" }), false);
  });
});

describe("trustedProxyHops", () => {
  test("parses 1..16 and defaults invalid or unset values to 1", () => {
    assert.equal(trustedProxyHops({}), 1);
    assert.equal(trustedProxyHops({ TRUST_PROXY_HOPS: "" }), 1);
    assert.equal(trustedProxyHops({ TRUST_PROXY_HOPS: "1" }), 1);
    assert.equal(trustedProxyHops({ TRUST_PROXY_HOPS: " 3 " }), 3);
    assert.equal(trustedProxyHops({ TRUST_PROXY_HOPS: "16" }), 16);
    for (const bad of ["0", "-1", "17", "1.5", "abc", "2px", "NaN", "Infinity"]) {
      assert.equal(trustedProxyHops({ TRUST_PROXY_HOPS: bad }), 1, bad);
    }
  });
});

describe("clientOf", () => {
  test("not behind a trusted proxy, a caller's own x-real-ip and x-forwarded-for are ignored and the socket's address is used", async () => {
    const forged = { "x-real-ip": "9.9.9.9", "x-forwarded-for": "8.8.8.8, 7.7.7.7" };
    assert.equal(await ask(forged, false, "203.0.113.5"), "203.0.113.5");
    assert.equal(await ask(forged, false), null, "no socket address and no trust: nothing to count");
  });

  test("under explicit TRUST_PROXY, x-forwarded-for always wins over attacker-supplied x-real-ip, falling back to x-real-ip only when x-forwarded-for is absent", async () => {
    assert.equal(await ask({ "x-real-ip": "9.9.9.9", "x-forwarded-for": "1.1.1.1, 8.8.8.8" }, true, "10.0.0.1", 1, false), "8.8.8.8");
    assert.equal(await ask({ "x-real-ip": "  9.9.9.9  ", "x-forwarded-for": "198.51.100.1, 203.0.113.9, 10.0.0.2" }, true, "10.0.0.1", 2, false), "203.0.113.9");
    assert.equal(await ask({ "x-real-ip": "  9.9.9.9  " }, true, "10.0.0.1", 1, false), "9.9.9.9");
    assert.equal(await ask({}, true, "10.0.0.1", 1, false), null, "a trusted proxy that sent nothing: its own socket is shared by every caller, so it is not a key");
    assert.equal(await ask({ "x-forwarded-for": " , , " }, true, "10.0.0.1", 1, false), null);
    assert.equal(await ask({ "x-real-ip": "9.9.9.9", "x-forwarded-for": " , , " }, true, "10.0.0.1", 1, false), null);
  });

  test("on Vercel (preferRealIp=true), x-real-ip takes precedence over x-forwarded-for", async () => {
    assert.equal(await ask({ "x-real-ip": "9.9.9.9", "x-forwarded-for": "1.1.1.1, 8.8.8.8" }, true, "10.0.0.1", 1, true), "9.9.9.9");
    assert.equal(await ask({ "x-real-ip": "  9.9.9.9  ", "x-forwarded-for": "8.8.8.8" }, true, "10.0.0.1", 2, true), "9.9.9.9");
    assert.equal(await ask({ "x-forwarded-for": "1.1.1.1, 8.8.8.8" }, true, "10.0.0.1", 1, true), "8.8.8.8");
  });

  test("behind a trusted proxy, counts hops from the right of x-forwarded-for so spoofed leftmost entries cannot bypass rate limits", async () => {
    // 1 hop (default): attacker prepends forged leftmost IP before real client IP appended by proxy.
    assert.equal(await ask({ "x-forwarded-for": "198.51.100.1, 203.0.113.9" }, true, "10.0.0.1"), "203.0.113.9");
    assert.equal(await ask({ "x-forwarded-for": "198.51.100.1, , 203.0.113.9, " }, true, "10.0.0.1"), "203.0.113.9");
    // Multi-hop chains (e.g. CDN + LB): hops=2 skips the LB hop and picks the client IP seen by the CDN.
    assert.equal(await ask({ "x-forwarded-for": "198.51.100.1, 203.0.113.9, 10.0.0.2" }, true, "10.0.0.1", 2), "203.0.113.9");
    assert.equal(await ask({ "x-forwarded-for": "198.51.100.1, 203.0.113.9, 10.0.0.2" }, true, "10.0.0.1", 3), "198.51.100.1");
    // More configured hops than entries clamps safely to the first entry.
    assert.equal(await ask({ "x-forwarded-for": "203.0.113.9" }, true, "10.0.0.1", 4), "203.0.113.9");
    // Invalid hop arguments fall back to 1 (rightmost).
    for (const bad of [0, -1, 17, 1.5, Number.NaN]) {
      assert.equal(await ask({ "x-forwarded-for": "198.51.100.1, 203.0.113.9" }, true, "10.0.0.1", bad), "203.0.113.9");
    }
  });
});
