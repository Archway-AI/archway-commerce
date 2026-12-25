import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { WriteError } from "./input.ts";
import { absoluteMediaUrl, registerMediaServeRoute } from "./media.ts";
import { adminDepsFromEnv } from "./routes.ts";
import type { MediaStoragePort } from "../storage/port.ts";

const ORG_ID = "00000000-0000-4000-8000-0000000000a1";
const FILE = "0194b1a0-0000-7000-8000-000000000001.png";

test("absoluteMediaUrl resolves relative /media/ paths against configured publicUrl, keeps path prefixes, and ignores loopback publicUrl on non-loopback requests", () => {
  assert.equal(
    absoluteMediaUrl(`/media/${ORG_ID}/${FILE}`, "http://app:4318/admin/v1/orgs/x/media/upload", undefined, "https://api.shop.example/"),
    `https://api.shop.example/media/${ORG_ID}/${FILE}`,
  );
  assert.equal(
    absoluteMediaUrl(`/media/${ORG_ID}/${FILE}`, "http://app:4318/admin/v1/orgs/x/media/upload", undefined, "https://api.shop.example/commerce/"),
    `https://api.shop.example/commerce/media/${ORG_ID}/${FILE}`,
  );
  assert.equal(
    absoluteMediaUrl(`/media/${ORG_ID}/${FILE}`, "https://shop.example/admin/v1/orgs/x/media/upload", undefined, "http://127.0.0.1:4318"),
    `https://shop.example/media/${ORG_ID}/${FILE}`,
  );
  assert.equal(
    absoluteMediaUrl(`/media/${ORG_ID}/${FILE}`, "http://app:4318/admin/v1/orgs/x/media/upload", "https", undefined),
    `https://app:4318/media/${ORG_ID}/${FILE}`,
  );
  assert.equal(
    absoluteMediaUrl("https://cdn.shop.example/a.png", "http://app:4318/upload", undefined, "https://api.shop.example"),
    "https://cdn.shop.example/a.png",
  );
  assert.equal(
    absoluteMediaUrl(`/media/${ORG_ID}/${FILE}`, "http://app:4318/upload", undefined, "https://user:pass@api.shop.example"),
    `http://app:4318/media/${ORG_ID}/${FILE}`,
  );
});

test("adminDepsFromEnv sets mediaPublicUrl only when ARCHWAY_PUBLIC_URL is explicitly configured", () => {
  assert.equal(adminDepsFromEnv({}).mediaPublicUrl, undefined);
  assert.equal(adminDepsFromEnv({ ARCHWAY_PUBLIC_URL: "https://api.shop.example" }).mediaPublicUrl, "https://api.shop.example");
});

test("registerMediaServeRoute sends no-store on 404 and surfaces upstream storage WriteError(502) as HTTP 502 with no-store", async () => {
  let fail = false;
  const storage: MediaStoragePort = {
    kind: "s3",
    async put() {
      throw new Error("unused");
    },
    async read() {
      if (fail) throw new WriteError(502, "S3 storage download failed (503)");
      return null;
    },
  };
  const app = new Hono();
  app.onError((_err, c) => c.json({ error: "Internal error" }, 500));
  registerMediaServeRoute(app, () => storage, true);

  const missing = await app.request(`/media/${ORG_ID}/${FILE}`);
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get("cache-control"), "no-store");

  fail = true;
  const res = await app.request(`/media/${ORG_ID}/${FILE}`);
  assert.equal(res.status, 502);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = (await res.json()) as { error: string };
  assert.equal(body.error, "S3 storage download failed (503)");
});
