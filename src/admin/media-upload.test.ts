// Media on a product: an upload that the storage cannot keep answers a clear 503 (never a 500), and the product's media list can be reordered, re-captioned and emptied.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { Hono } from "hono";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import type { MediaStoragePort } from "../storage/port.ts";
import { WriteError } from "./input.ts";
import { adminRoutes } from "./routes.ts";

const TOKEN = testKey("media-upload-token");
type Json = Record<string, any>;
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

describe("product media", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let app: Hono;
  const mount = (mediaStorage?: MediaStoragePort, mediaPublicUrl?: string) => {
    const hono = new Hono();
    hono.onError((err, c) => { console.error(err); return c.json({ error: "Internal error" }, 500); });
    hono.route("/", adminRoutes(t.db, { mediaStorage, mediaPublicUrl }));
    return hono;
  };
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`/admin/v1/orgs/${shop.orgId}${path}`, { method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: body === undefined || method === "GET" ? undefined : JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as Json };
  };

  before(async () => { t = await testDatabase("med"); });
  after(async () => { await t.drop(); });
  beforeEach(async () => {
    shop = await seedShop(t.db);
    await seedKey(t.db, shop.orgId, TOKEN);
    app = mount();
  });

  test("an upload the storage cannot keep is a 503 that says what to configure, not a 500", async () => {
    const readOnly: MediaStoragePort = { kind: "local", put: async () => { throw Object.assign(new Error("EROFS: read-only file system, mkdir '.data/media'"), { code: "EROFS" }); } };
    app = mount(readOnly);
    const res = await call("POST", "/media/upload", { filename: "a.png", contentType: "image/png", dataBase64: PNG });
    assert.equal(res.status, 503, JSON.stringify(res.json));
    assert.match(res.json.error, /BLOB_READ_WRITE_TOKEN/);
    assert.doesNotMatch(res.json.error, /EROFS|\.data/, "no server paths in the message");
  });

  test("media can be added by URL with alt text, reordered, re-captioned and removed", async () => {
    const made = await call("POST", "/products", { title: "Lamp", handle: "lamp" });
    const url = (n: number) => `https://cdn.example.com/lamp-${n}.png`;
    const put = (media: unknown[]) => call("PUT", `/products/${made.json.id}/media`, { media, replace: true });
    const first = await put([{ originalSource: url(1), alt: "Front" }, { originalSource: url(2), alt: "Side" }, { originalSource: url(3), alt: "Back" }]);
    assert.equal(first.status, 200, JSON.stringify(first.json));
    const read = async () => (await call("GET", `/products/${made.json.id}`)).json.media.map((m: Json) => [m.url, m.alt]);
    assert.deepEqual(await read(), [[url(1), "Front"], [url(2), "Side"], [url(3), "Back"]]);
    await put([{ originalSource: url(3), alt: "Back" }, { originalSource: url(1), alt: "Front, lit" }, { originalSource: url(2), alt: "Side" }]);
    assert.deepEqual(await read(), [[url(3), "Back"], [url(1), "Front, lit"], [url(2), "Side"]]);
    await put([{ originalSource: url(1), alt: "Front, lit" }]);
    assert.deepEqual(await read(), [[url(1), "Front, lit"]]);
    const bad = await put([{ originalSource: "not a url" }]);
    assert.equal(bad.status, 400);
  });

  test("relative /media/ URLs resolve against configured publicUrl even when uploaded via an internal host, and serve errors surface as 502", async () => {
    const proxyPort: MediaStoragePort = {
      kind: "s3",
      async put({ orgId, contentType, bytes }) {
        const key = `${orgId}/0194b1a0-0000-7000-8000-000000000001.png`;
        return { key, url: `/media/${key}`, sizeBytes: bytes.byteLength, contentType };
      },
      async read() {
        throw new WriteError(502, "S3 storage download failed (503)");
      },
    };
    app = mount(proxyPort, "https://api.shop.example");
    const res = await app.request(`http://app:4318/admin/v1/orgs/${shop.orgId}/media/upload`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ filename: "a.png", contentType: "image/png", dataBase64: PNG }),
    });
    const json = (await res.json()) as Json;
    assert.equal(res.status, 201, JSON.stringify(json));
    assert.equal(json.url, `https://api.shop.example/media/${shop.orgId}/0194b1a0-0000-7000-8000-000000000001.png`);

    const serveRes = await app.request(`/media/${shop.orgId}/0194b1a0-0000-7000-8000-000000000001.png`);
    assert.equal(serveRes.status, 502);
  });
});
