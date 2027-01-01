import assert from "node:assert/strict";
import { test } from "node:test";
import { WriteError } from "../admin/input.ts";
import { cloudinaryStorage, signCloudinaryParams } from "./cloudinary.ts";

const ORG_ID = "00000000-0000-4000-8000-0000000000a1";
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
const baseOpts = { cloudName: "demo", apiKey: "123", apiSecret: "secret" };

test("signCloudinaryParams reproduces the Cloudinary published example signature", () => {
  const signature = signCloudinaryParams(
    { eager: "w_400,h_300,c_pad|w_260,h_200,c_crop", public_id: "sample_image", timestamp: 1315060510 },
    "abcd",
  );
  assert.equal(signature, "bfd09f95f331f558cbd1320e67aa8d488770583e");
});

test("signCloudinaryParams ignores file, cloud_name, resource_type, api_key and empty values, and sorts by name", () => {
  const a = signCloudinaryParams({ timestamp: 1, public_id: "x" }, "s");
  const b = signCloudinaryParams({ public_id: "x", file: "data", cloud_name: "c", resource_type: "image", api_key: "k", folder: "", timestamp: 1 }, "s");
  assert.equal(a, b);
});

test("cloudinaryStorage passes redirect: 'error' and AbortSignal timeout and rejects stalled calls", async () => {
  let seenInit: RequestInit | undefined;
  const stallingFetch: typeof fetch = (_input, init) => {
    seenInit = init;
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    });
  };
  const port = cloudinaryStorage({ ...baseOpts, timeoutMs: 25, fetchImpl: stallingFetch });
  await assert.rejects(
    () => port.put({ orgId: ORG_ID, filename: "a.png", contentType: "image/png", bytes: PNG_BYTES }),
    (e: unknown) => e instanceof WriteError && e.status === 502,
  );
  assert.equal(seenInit?.redirect, "error");
  assert.ok(seenInit?.signal instanceof AbortSignal);
});

test("cloudinaryStorage rejects oversized responses above 2 MiB via Content-Length and chunked streaming", async () => {
  const declaredPort = cloudinaryStorage({
    ...baseOpts,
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
  const streamedPort = cloudinaryStorage({
    ...baseOpts,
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
});
