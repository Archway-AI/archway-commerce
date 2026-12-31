import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { isEnumType } from "graphql";
import { Hono } from "hono";
import { appendVary, httpCompression, matchesIfNoneMatch } from "./compression.ts";
import { CatalogCache } from "./catalog-cache.ts";
import { loadStorefrontSchema, storefrontCountryCodes, storefrontEnumValues } from "../storefront-schema.ts";
import { parseLocation } from "../locations/input.ts";
import { isCountryCode } from "../customer/zones.ts";
import { attachDatabasePool, waitUntil } from "../ops/vercel.ts";

describe("httpCompression middleware", () => {
  const bigJson = JSON.stringify({ items: Array.from({ length: 60 }, (_, i) => ({ id: i, title: `Product item ${i}`, sku: `SKU-${i}` })) });
  const smallJson = JSON.stringify({ ok: true });

  function makeTestApp() {
    const app = new Hono();
    app.use("*", httpCompression());
    app.get("/big.json", (c) => c.body(bigJson, 200, { "content-type": "application/json; charset=utf-8", "content-length": String(Buffer.byteLength(bigJson)), etag: '"v1"' }));
    app.get("/small.json", (c) => c.body(smallJson, 200, { "content-type": "application/json" }));
    app.get("/no-transform", (c) => c.body(bigJson, 200, { "content-type": "application/json", "cache-control": "public, no-transform" }));
    app.get("/pre-encoded", (c) => c.body(bigJson, 200, { "content-type": "application/json", "content-encoding": "gzip" }));
    app.get("/html", (c) => c.html(`<html><body>${"x".repeat(2048)}</body></html>`));
    app.get("/attachment.csv", (c) => c.body(`a,b\n${"1,2\n".repeat(500)}`, 200, { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="export.csv"' }));
    app.get("/empty", (c) => c.body(null, 204));
    app.get("/vary-accept", (c) => c.body(bigJson, 200, { "content-type": "application/json", vary: "Accept" }));
    return app;
  }

  test("negotiates br over gzip, strips stale Content-Length, adds Vary, and weakens strong ETag", async () => {
    const app = makeTestApp();
    const brRes = await app.request("/big.json", { headers: { "accept-encoding": "gzip, br" } });
    assert.equal(brRes.status, 200);
    assert.equal(brRes.headers.get("content-encoding"), "br");
    assert.equal(brRes.headers.get("content-length"), null);
    assert.match(brRes.headers.get("vary") ?? "", /\bAccept-Encoding\b/i);
    assert.equal(brRes.headers.get("etag"), 'W/"v1"');
    const brBytes = Buffer.from(await brRes.arrayBuffer());
    assert.ok(brBytes.byteLength < Buffer.byteLength(bigJson));
    assert.equal(brotliDecompressSync(brBytes).toString("utf8"), bigJson);

    const gzRes = await app.request("/big.json", { headers: { "accept-encoding": "gzip, br;q=0" } });
    assert.equal(gzRes.status, 200);
    assert.equal(gzRes.headers.get("content-encoding"), "gzip");
    assert.equal(gzRes.headers.get("content-length"), null);
    const gzBytes = Buffer.from(await gzRes.arrayBuffer());
    assert.equal(gunzipSync(gzBytes).toString("utf8"), bigJson);

    const plainRes = await app.request("/big.json");
    assert.equal(plainRes.status, 200);
    assert.equal(plainRes.headers.get("content-encoding"), null);
    assert.match(plainRes.headers.get("vary") ?? "", /\bAccept-Encoding\b/i);
    assert.equal(plainRes.headers.get("etag"), '"v1"');
    assert.equal(await plainRes.text(), bigJson);
  });

  test("preserves existing Vary tokens without duplication", async () => {
    const app = makeTestApp();
    const res = await app.request("/vary-accept", { headers: { "accept-encoding": "br" } });
    assert.equal(res.headers.get("vary"), "Accept, Accept-Encoding");

    const h = new Headers({ Vary: "Accept, Accept-Encoding" });
    appendVary(h, "Accept-Encoding");
    assert.equal(h.get("vary"), "Accept, Accept-Encoding");
  });

  test("skips small payloads, HEAD, 204, no-transform, pre-encoded, HTML, and streaming attachments", async () => {
    const app = makeTestApp();
    for (const [path, method] of [
      ["/small.json", "GET"],
      ["/big.json", "HEAD"],
      ["/empty", "GET"],
      ["/no-transform", "GET"],
      ["/html", "GET"],
      ["/attachment.csv", "GET"],
    ] as const) {
      const res = await app.request(path, { method, headers: { "accept-encoding": "br, gzip" } });
      assert.equal(res.headers.get("content-encoding"), null, `${method} ${path} must not be compressed`);
    }
    const pre = await app.request("/pre-encoded", { headers: { "accept-encoding": "br" } });
    assert.equal(pre.headers.get("content-encoding"), "gzip", "already-encoded response must stay untouched");
  });

  test("matchesIfNoneMatch handles strong, weak, comma-separated, and wildcard tags", () => {
    assert.equal(matchesIfNoneMatch('"abc"', '"abc"'), true);
    assert.equal(matchesIfNoneMatch('W/"abc"', '"abc"'), true);
    assert.equal(matchesIfNoneMatch('"other", W/"abc"', '"abc"'), true);
    assert.equal(matchesIfNoneMatch("*", '"abc"'), true);
    assert.equal(matchesIfNoneMatch('"xyz"', '"abc"'), false);
    assert.equal(matchesIfNoneMatch(null, '"abc"'), false);
  });
});

describe("CatalogCache pre-compressed entries", () => {
  test("lazily caches br and gzip buffers per entry and reuses exact bytes on repeat hits", async () => {
    const cache = new CatalogCache(8, 2 * 1024 * 1024);
    const payload = JSON.stringify({ data: { products: { nodes: Array.from({ length: 40 }, (_, i) => ({ id: `gid://shopify/Product/${i}`, title: `Item ${i}` })) } } });
    cache.set("k1", payload, 0);

    const firstBr = await cache.getEncoded("k1", "br", 10);
    assert.ok(firstBr && firstBr.encoding === "br" && firstBr.body instanceof Uint8Array);
    assert.equal(brotliDecompressSync(firstBr.body).toString("utf8"), payload);

    const secondBr = await cache.getEncoded("k1", "br", 20);
    assert.equal(secondBr?.body, firstBr.body, "second br hit must reuse cached Uint8Array");

    const firstGz = await cache.getEncoded("k1", "gzip", 30);
    assert.ok(firstGz && firstGz.encoding === "gzip" && firstGz.body instanceof Uint8Array);
    assert.equal(gunzipSync(firstGz.body).toString("utf8"), payload);

    const plain = await cache.getEncoded("k1", undefined, 40);
    assert.equal(plain?.encoding, undefined);
    assert.equal(plain?.body, payload);

    cache.set("small", '{"a":1}', 0);
    const smallHit = await cache.getEncoded("small", "br", 10);
    assert.equal(smallHit?.encoding, undefined);
    assert.equal(smallHit?.body, '{"a":1}');
  });
});

describe("lazy cold-start helpers", () => {
  test("storefrontEnumValues matches buildGraphqlSchema CountryCode and LanguageCode exactly", () => {
    const schema = loadStorefrontSchema();
    for (const enumName of ["CountryCode", "LanguageCode"]) {
      const gqlType = schema.getType(enumName);
      assert.ok(isEnumType(gqlType), `expected ${enumName} enum in storefront schema`);
      const expected = new Set(gqlType.getValues().map((v) => v.name));
      assert.deepEqual(storefrontEnumValues(enumName), expected);
    }
    assert.equal(storefrontCountryCodes().has("US"), true);
    assert.equal(storefrontCountryCodes().has("CA"), true);
    assert.throws(() => storefrontEnumValues("NoSuchEnumXYZ"), /missing NoSuchEnumXYZ enum/);
  });

  test("parseLocation and isCountryCode validate lazily initialized country sets", () => {
    const parsed = parseLocation({ name: "Main Warehouse", address: { countryCode: "US", city: "Austin" } }, true);
    assert.equal(parsed.address?.countryCode, "US");
    assert.throws(() => parseLocation({ name: "Bad", address: { countryCode: "XX" } }, true), /country code/i);
    assert.equal(isCountryCode("CA"), true);
    assert.equal(isCountryCode("EU"), false);
  });

  test("ops/vercel helpers are safe no-ops when VERCEL is unset", () => {
    const prev = process.env.VERCEL;
    delete process.env.VERCEL;
    try {
      assert.doesNotThrow(() => waitUntil(Promise.resolve()));
      assert.doesNotThrow(() => attachDatabasePool({} as never));
    } finally {
      if (prev !== undefined) process.env.VERCEL = prev;
    }
  });
});
