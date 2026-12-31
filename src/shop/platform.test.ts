// Security & input-bound tests for platform shop routes (src/shop/platform.ts).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { testDatabase } from "../checkout/test-support.ts";
import { platformShopRoutes } from "./platform.ts";

const PLATFORM_KEY = `cmplat_${randomBytes(32).toString("base64url")}`;

test("platformShopRoutes bounds JSON request bodies (with or without Content-Length), validates JSON, and enforces platform auth", async (t) => {
  const fixture = await testDatabase("platform_body_bounds");
  t.after(() => fixture.drop());

  const app = platformShopRoutes(fixture.db, PLATFORM_KEY);
  const auth = { authorization: `Bearer ${PLATFORM_KEY}`, "content-type": "application/json" };

  // 1. Unauthenticated requests fail closed with 401 and Cache-Control: no-store
  const unauth = await app.request("/admin/v1/platform/shops", { method: "GET" });
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get("cache-control"), "no-store");

  // 2. Invalid JSON fails cleanly with 400
  const badJson = await app.request("/admin/v1/platform/shops", {
    method: "POST",
    headers: auth,
    body: "{not-json",
  });
  assert.equal(badJson.status, 400);

  // 3. Oversized body with Content-Length returns 413
  const bigPayload = JSON.stringify({ name: "Oversized", handle: "oversized", padding: "x".repeat(260 * 1024) });
  const overHeader = await app.request("/admin/v1/platform/shops", {
    method: "POST",
    headers: { ...auth, "content-length": String(Buffer.byteLength(bigPayload)) },
    body: bigPayload,
  });
  assert.equal(overHeader.status, 413);

  // 4. Oversized streamed body WITHOUT Content-Length also returns 413 while streaming
  const chunks = [
    Buffer.from('{"name":"Streamed","handle":"streamed","padding":"'),
    Buffer.alloc(130 * 1024, 0x78),
    Buffer.alloc(140 * 1024, 0x78),
    Buffer.from('"}'),
  ];
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  const streamedReq = new Request("http://localhost/admin/v1/platform/shops", {
    method: "POST",
    headers: auth,
    body: stream,
    duplex: "half",
  } as RequestInit);
  const overStream = await app.request(streamedReq);
  assert.equal(overStream.status, 413);

  // 5. Valid payload within the 256 KiB cap succeeds
  const created = await app.request("/admin/v1/platform/shops", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ name: "Bounded Shop", handle: "bounded-shop" }),
  });
  assert.equal(created.status, 201);
  const body = (await created.json()) as { orgId: string; handle: string };
  assert.equal(body.handle, "bounded-shop");
  assert.ok(body.orgId);
});
