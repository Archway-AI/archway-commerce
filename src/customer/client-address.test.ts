// The caller's address for rate limits: forwarded headers are believed only when the deployment sits behind a proxy that sets them (Vercel).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Hono } from "hono";
import { clientOf, trustedProxy } from "./http.ts";

const ask = async (headers: Record<string, string>, trust: boolean | undefined, socket?: string) => {
  const app = new Hono<{ Bindings: { incoming?: { socket: { remoteAddress?: string } } } }>();
  app.get("/", (c) => c.json({ client: clientOf(c, trust) ?? null }));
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

describe("clientOf", () => {
  test("not behind a trusted proxy, a caller's own x-real-ip and x-forwarded-for are ignored and the socket's address is used", async () => {
    const forged = { "x-real-ip": "9.9.9.9", "x-forwarded-for": "8.8.8.8, 7.7.7.7" };
    assert.equal(await ask(forged, false, "203.0.113.5"), "203.0.113.5");
    assert.equal(await ask(forged, false), null, "no socket address and no trust: nothing to count");
  });
  test("behind a trusted proxy the platform's address is used: x-real-ip, else the first x-forwarded-for", async () => {
    assert.equal(await ask({ "x-real-ip": "9.9.9.9", "x-forwarded-for": "8.8.8.8" }, true, "10.0.0.1"), "9.9.9.9");
    assert.equal(await ask({ "x-forwarded-for": "8.8.8.8, 7.7.7.7" }, true, "10.0.0.1"), "8.8.8.8");
    assert.equal(await ask({}, true, "10.0.0.1"), null, "a trusted proxy that sent nothing: its own socket is shared by every caller, so it is not a key");
  });
});
