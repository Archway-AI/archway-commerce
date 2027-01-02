import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { brotliDecompressSync } from "node:zlib";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { toCsv, toJson } from "./feed.ts";

type Json = any;
const TOKEN = "prototype-not-a-secret";

/** A minimal RFC 4180 reader, so the test does not trust the writer to read its own output. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') quoted = false; else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\r") continue;
    else if (ch === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += ch;
  }
  return rows;
}

describe("product feed", () => {
  let s: MockShop;
  let sale: Json;
  before(async () => {
    s = await mockShop("feed");
    sale = await s.ok("POST", "/products", { title: 'Feed "Special", item', handle: "feed-special", status: "active", vendor: "Acme", productType: "Hats", description: "Line one\n=SUM(1,1)" }, 201);
  });
  after(async () => { await s.dropAll(); });

  const fetchFeed = (path: string, headers: Record<string, string> = { "X-Shopify-Storefront-Access-Token": TOKEN }) => s.app.request(`/feeds/${path}`, { headers });

  test("a Google CSV has one row per variant with Google's columns", async () => {
    const res = await fetchFeed("google/products.csv");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type")!, /^text\/csv/);
    const rows = parseCsv(await res.text());
    const [head, ...body] = rows;
    assert.deepEqual(head.slice(0, 7), ["id", "title", "description", "link", "image_link", "availability", "condition"]);
    assert.ok(head.includes("item_group_id") && head.includes("sale_price") && head.includes("shipping_weight"));
    const { rows: [count] } = await s.t_pool_rows_raw("select count(*)::int n from base.cm__variants v join base.cm__products p on p.org_id = v.org_id and p.id = v.product_id where p.status = 'active' and not p.is_gift_card");
    assert.equal(body.length, count.n);
    assert.ok(body.every((r) => r.length === head.length), "every row has every column");
    const col = (r: string[], name: string) => r[head.indexOf(name)];
    assert.ok(body.every((r) => /^\d+\.\d\d [A-Z]{3}$/.test(col(r, "price"))));
    assert.ok(body.every((r) => ["in_stock", "out_of_stock"].includes(col(r, "availability"))));
    assert.ok(body.every((r) => col(r, "link").startsWith("http://localhost:3000/products/") || col(r, "link").startsWith("http")));
  });

  test("quotes, commas and a leading = are written so a spreadsheet reads text, not a formula", async () => {
    const v = await s.ok("POST", `/products/${sale.id}/variants`, { priceMinor: 1999, compareAtMinor: 2999, sku: "FEED-1" }, 201);
    assert.ok(v);
    const rows = parseCsv(await (await fetchFeed("google/products.csv")).text());
    const head = rows[0];
    const mine = rows.find((r) => r[0] === "FEED-1")!;
    assert.ok(mine, "the variant is listed by its sku");
    assert.equal(mine[head.indexOf("title")].startsWith('Feed "Special", item'), true);
    assert.equal(mine[head.indexOf("price")], "29.99 USD".replace("USD", mine[head.indexOf("price")].slice(-3)));
    assert.equal(mine[head.indexOf("sale_price")], `19.99 ${mine[head.indexOf("price")].slice(-3)}`);
    assert.equal(mine[head.indexOf("brand")], "Acme");
    assert.equal(mine[head.indexOf("product_type")], "Hats");
    assert.equal(mine[head.indexOf("description")].startsWith("="), false, "no cell starts with a formula character");
    for (const r of rows) for (const cell of r) assert.equal(/^[=+@]/.test(cell), false, cell);
  });

  test("availability follows stock, and Meta spells it with spaces and never carries the quantity", async () => {
    const product = await s.ok("POST", "/products", { title: "Stocked", handle: "stocked", status: "active" }, 201);
    const variant = await s.ok("POST", `/products/${product.id}/variants`, { priceMinor: 500, sku: "STOCK-1" }, 201);
    const { rows: [loc] } = await s.t_pool_rows_raw("select id from base.cm__locations limit 1");
    await s.ok("PUT", `/variants/${variant.id}/stock`, { onHand: 3, reason: "received", locationId: loc.id, expectedVersion: variant.version });
    const google = parseCsv(await (await fetchFeed("google/products.csv")).text());
    assert.equal(google.find((r) => r[0] === "STOCK-1")![google[0].indexOf("availability")], "in_stock");
    const meta = parseCsv(await (await fetchFeed("meta/products.csv?token=" + TOKEN, {})).text());
    const row = meta.find((r) => r[0] === "STOCK-1")!;
    assert.equal(row[meta[0].indexOf("availability")], "in stock");
    assert.ok(!meta[0].includes("inventory"), "exact stock is not in the feed");
    assert.ok(!meta[0].includes("shipping_weight"));
    const json = (await (await fetchFeed("meta/products.json")).json()) as { items: Record<string, string>[] };
    assert.ok(json.items.every((i) => !("inventory" in i)));
  });

  test("the JSON feed carries the same items, without empty fields", async () => {
    const json = (await (await fetchFeed("meta/products.json")).json()) as { items: Record<string, string>[] };
    assert.ok(json.items.length > 0);
    assert.ok(json.items.every((i) => i.id && i.title && i.link && i.price));
    assert.ok(json.items.every((i) => Object.values(i).every((v) => v !== "")));
    assert.equal(toJson([{ id: "1", sale_price: "" }]), '{"items":[{"id":"1"}]}');
  });

  test("a draft product, an unknown token and an unknown platform are not served", async () => {
    await s.ok("POST", "/products", { title: "Hidden draft", handle: "hidden-draft", status: "draft" }, 201);
    const csv = await (await fetchFeed("google/products.csv")).text();
    assert.equal(csv.includes("Hidden draft"), false);
    assert.equal((await fetchFeed("google/products.csv", { "X-Shopify-Storefront-Access-Token": "wrong" })).status, 401);
    assert.equal((await fetchFeed("google/products.csv", {})).status, 401);
    assert.equal((await fetchFeed("bing/products.csv")).status, 404);
  });

  test("a product scheduled to publish later is not listed until its time, as in the storefront", async () => {
    const product = await s.ok("POST", "/products", { title: "Scheduled drop", handle: "scheduled-drop", status: "active" }, 201);
    await s.ok("POST", `/products/${product.id}/variants`, { priceMinor: 700, sku: "SCHED-1" }, 201);
    await s.t_pool_rows_raw("update base.cm__products set published_at = now() + interval '1 day' where handle = 'scheduled-drop'");
    for (const file of ["google/products.csv", "meta/products.csv", "google/products.json", "meta/products.json"]) {
      const text = await (await fetchFeed(file)).text();
      assert.equal(text.includes("SCHED-1") || text.includes("Scheduled drop"), false, file);
    }
    await s.t_pool_rows_raw("update base.cm__products set published_at = now() - interval '1 minute' where handle = 'scheduled-drop'");
    assert.equal((await (await fetchFeed("google/products.csv")).text()).includes("SCHED-1"), true);
  });

  test("an empty catalogue still has a header", () => {
    assert.match(toCsv([], "meta"), /^id,title,description,availability,/);
    assert.match(toCsv([], "acp"), /^item_id,id,title,description,url,/);
  });

  test("the ACP feed serves ACP 2026-04-17 JSON/JSONL products and flat CSV without stock numbers", async () => {
    const product = await s.ok("POST", "/products", { title: "ACP Jacket", handle: "acp-jacket", status: "active", vendor: "Archway", productType: "Outerwear" }, 201);
    const low = await s.ok("POST", `/products/${product.id}/variants`, { priceMinor: 4900, compareAtMinor: 6000, sku: "ACP-JKT-S" }, 201);
    await s.ok("PUT", `/variants/${low.id}/stock`, { onHand: 3, reason: "received", expectedVersion: low.version });

    const jsonRes = await fetchFeed("acp/products.json");
    assert.equal(jsonRes.status, 200);
    const json = (await jsonRes.json()) as { metadata: { id: string; target_country: string }; products: any[] };
    assert.ok(json.metadata.id && json.metadata.target_country);
    const jacket = json.products.find((p) => p.title === "ACP Jacket");
    assert.ok(jacket, "ACP product listed");
    assert.equal(jacket.variants[0].price.amount, 4900);
    assert.equal(jacket.variants[0].price.currency, "CAD");
    assert.equal(jacket.variants[0].list_price.amount, 6000);
    assert.deepEqual(jacket.variants[0].availability, { available: true, status: "limited_stock" });
    assert.ok(!JSON.stringify(json).match(/"(inventory_quantity|on_hand|onHand|quantity_available)"/));

    const jsonlRes = await fetchFeed("acp/products.jsonl");
    assert.equal(jsonlRes.status, 200);
    const lines = (await jsonlRes.text()).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.length, json.products.length);

    const csvRes = await fetchFeed("acp/products.csv");
    assert.equal(csvRes.status, 200);
    const csv = parseCsv(await csvRes.text());
    assert.ok(csv[0].includes("item_id") && csv[0].includes("enable_search") && csv[0].includes("enable_checkout"));
    assert.ok(!csv[0].includes("inventory_quantity") && !csv[0].includes("inventory"));

    // Non-ACP platforms refuse .jsonl.
    assert.equal((await fetchFeed("google/products.jsonl")).status, 404);
  });

  test("prices use the currency's own exponent, and checkout is advertised only for currencies checkout supports", async () => {
    const jpyProduct = await s.ok("POST", "/products", { title: "Yen item", handle: "yen-item", status: "active", vendor: "Acme", productType: "Hats", description: "d" }, 201);
    assert.ok(await s.ok("POST", `/products/${jpyProduct.id}/variants`, { priceMinor: 2000, sku: "FEED-JPY" }, 201));
    await s.t_pool_rows_raw("update base.cm__variants set currency = 'JPY' where sku = 'FEED-JPY'");

    const google = parseCsv(await (await fetchFeed("google/products.csv")).text());
    const price = (rows: string[][], sku: string, key: string, idCol = "id") => rows.slice(1).find((r) => r[rows[0].indexOf(idCol)] === sku)![rows[0].indexOf(key)];
    assert.equal(price(google, "FEED-JPY", "price"), "2000 JPY", "JPY has no minor unit");
    assert.equal(price(google, "FEED-1", "price"), "29.99 CAD");

    const acp = parseCsv(await (await fetchFeed("acp/products.csv")).text());
    assert.equal(price(acp, "FEED-JPY", "price"), "2000 JPY");
    assert.equal(price(acp, "FEED-JPY", "enable_checkout"), "false", "checkout does not take JPY");
    assert.equal(price(acp, "FEED-1", "enable_checkout"), "true");
    const json = JSON.parse(await (await fetchFeed("acp/products.json")).text());
    const jpyVariant = json.products.flatMap((p: Json) => p.variants).find((v: Json) => v.price.currency === "JPY");
    assert.equal(jpyVariant.price.amount, 2000);
  });

  test("returns deterministic ETag, 304 on If-None-Match, and br compression via middleware", async () => {
    for (const file of ["google/products.csv", "meta/products.json", "acp/products.jsonl"]) {
      const first = await fetchFeed(file);
      assert.equal(first.status, 200, file);
      const etag = first.headers.get("etag");
      assert.match(etag ?? "", /^"[a-f0-9]{32}"$/, `${file} ETag`);
      assert.match(first.headers.get("vary") ?? "", /\bAccept-Encoding\b/i, `${file} Vary`);
      const body = await first.text();

      const notMod = await fetchFeed(file, { "X-Shopify-Storefront-Access-Token": TOKEN, "If-None-Match": etag! });
      assert.equal(notMod.status, 304, `${file} 304`);
      assert.equal(await notMod.text(), "");

      if (Buffer.byteLength(body, "utf8") >= 1024) {
        const br = await fetchFeed(file, { "X-Shopify-Storefront-Access-Token": TOKEN, "Accept-Encoding": "br" });
        assert.equal(br.status, 200, `${file} br`);
        assert.equal(br.headers.get("content-encoding"), "br", `${file} content-encoding`);
        const brEtag = br.headers.get("etag");
        assert.ok(brEtag, `${file} br etag`);
        assert.equal(brotliDecompressSync(Buffer.from(await br.arrayBuffer())).toString("utf8"), body);
        const brNotMod = await fetchFeed(file, { "X-Shopify-Storefront-Access-Token": TOKEN, "Accept-Encoding": "br", "If-None-Match": brEtag! });
        assert.equal(brNotMod.status, 304, `${file} br 304`);
      }
    }
  });
});
