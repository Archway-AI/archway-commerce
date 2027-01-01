import assert from "node:assert/strict";
import { test } from "node:test";
import { WriteError } from "../admin/input.ts";
import { vercelBlobStorage } from "./vercel-blob.ts";

const ORG_ID = "00000000-0000-4000-8000-0000000000a1";
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
const TOKEN = "vercel_blob_rw_store123_secret";

test("vercelBlobStorage passes redirect: 'error' and AbortSignal timeout on put and delete", async () => {
  const seen: RequestInit[] = [];
  const stallingFetch: typeof fetch = (_input, init) => {
    if (init) seen.push(init);
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    });
  };
  const port = vercelBlobStorage({ token: TOKEN, timeoutMs: 25, fetchImpl: stallingFetch });
  await assert.rejects(
    () => port.put({ orgId: ORG_ID, filename: "a.png", contentType: "image/png", bytes: PNG_BYTES }),
    (e: unknown) => e instanceof WriteError && e.status === 502,
  );
  await assert.rejects(
    () => port.delete!(`${ORG_ID}/0197a000-0000-7000-8000-000000000001.png`),
    (e: unknown) => e instanceof WriteError && e.status === 502,
  );
  assert.equal(seen.length, 2);
  for (const init of seen) {
    assert.equal(init.redirect, "error");
    assert.ok(init.signal instanceof AbortSignal);
  }
});

test("vercelBlobStorage rejects oversized responses above 2 MiB and bounds error body reads", async () => {
  const declaredPort = vercelBlobStorage({
    token: TOKEN,
    fetchImpl: async () => new Response("{}", {
      status: 200,
      headers: { "content-type": "application/json", "content-length": String(2 * 1024 * 1024 + 1) },
    }),
  });
  await assert.rejects(
    () => declaredPort.put({ orgId: ORG_ID, filename: "a.png", contentType: "image/png", bytes: PNG_BYTES }),
    (e: unknown) => e instanceof WriteError && e.status === 502,
  );

  const chunk = new Uint8Array(256 * 1024);
  const streamedPort = vercelBlobStorage({
    token: TOKEN,
    fetchImpl: async () => new Response(new ReadableStream({
      start(controller) {
        for (let i = 0; i < 10; i++) controller.enqueue(chunk);
        controller.close();
      },
    }), { status: 200, headers: { "content-type": "application/json" } }),
  });
  await assert.rejects(
    () => streamedPort.put({ orgId: ORG_ID, filename: "a.png", contentType: "image/png", bytes: PNG_BYTES }),
    (e: unknown) => e instanceof WriteError && e.status === 502,
  );

  const oversizedErrorPort = vercelBlobStorage({
    token: TOKEN,
    fetchImpl: async () => new Response("x", {
      status: 500,
      headers: { "content-length": String(3 * 1024 * 1024) },
    }),
  });
  await assert.rejects(
    () => oversizedErrorPort.put({ orgId: ORG_ID, filename: "a.png", contentType: "image/png", bytes: PNG_BYTES }),
    (e: unknown) => e instanceof WriteError && e.status === 502 && e.message === "Blob storage upload failed (500)",
  );
});
