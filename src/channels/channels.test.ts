// Sales channels and catalog publications (db/0888): per-channel product visibility in the feeds and the Storefront, the admin API, the
// TikTok and Pinterest feeds, and tenant isolation under forced RLS.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { sql } from "drizzle-orm";
import { seedShop } from "../checkout/test-support.ts";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { withTx } from "../db/client.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { createChannel, parseChannelCreate, readChannels, setPublications } from "./channels.ts";

type Json = any;
const TOKEN = "prototype-not-a-secret";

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

describe("sales channels and publications", () => {
  let s: MockShop;
  let product: Json;
  let other: Json;
  const feed = async (path: string) => {
    const res = await s.app.request(`/feeds/${path}`, { headers: { "X-Shopify-Storefront-Access-Token": TOKEN } });
    assert.equal(res.status, 200, path);
    return res.text();
  };
  // The seeded shop has its own catalog: look only at this test's SKUs, plus the whole list where a test needs to see a channel empty.
  const allSkus = async (platform: string) => {
    const [head, ...rows] = parseCsv(await feed(`${platform}/products.csv`));
    const column = head.includes("sku_id") ? head.indexOf("sku_id") : head.indexOf("id");
    return rows.map((r) => r[column]);
  };
  const skus = async (platform: string) => (await allSkus(platform)).filter((id) => id.startsWith("CHAN-"));
  const storefrontHandles = async () => {
    const { data } = await s.gql(`{ products(first: 250) { nodes { handle } } }`);
    return (data.products.nodes as { handle: string }[]).map((n) => n.handle);
  };

  before(async () => {
    s = await mockShop("channels");
    product = await s.ok("POST", "/products", { title: "Channel Tee", handle: "channel-tee", status: "active" }, 201);
    await s.ok("POST", `/products/${product.id}/variants`, { priceMinor: 2500, sku: "CHAN-1" }, 201);
    other = await s.ok("POST", "/products", { title: "Channel Cap", handle: "channel-cap", status: "active" }, 201);
    await s.ok("POST", `/products/${other.id}/variants`, { priceMinor: 1500, sku: "CHAN-2" }, 201);
  });
  after(async () => { await s.dropAll(); });

  test("every built-in channel is listed without a stored row, with its feed path and published count", async () => {
    const { channels } = await s.ok("GET", "/channels");
    assert.deepEqual(channels.map((c: Json) => c.handle).slice(0, 6), ["online_store", "google", "meta", "tiktok", "pinterest", "acp"]);
    assert.ok(channels.every((c: Json) => c.id === null && c.enabled && c.autoPublish && c.builtIn));
    assert.equal(channels[0].feed, null);
    assert.equal(channels[1].feed.csv, "/feeds/google/products.csv");
    assert.ok(channels[1].publishedProductCount >= 2);
    assert.equal((await s.one("select count(*)::int n from base.cm__channels")).n, 0);
  });

  test("with no publication rows every product is on every feed and the Storefront (no backfill)", async () => {
    for (const platform of ["google", "meta", "tiktok", "pinterest", "acp"]) {
      const list = await skus(platform);
      assert.ok(list.includes("CHAN-1") && list.includes("CHAN-2"), platform);
    }
    assert.ok((await storefrontHandles()).includes("channel-tee"));
  });

  test("unpublishing from google omits the product from the google feed only", async () => {
    const res = await s.ok("PUT", "/channels/google/publications", { resourceType: "product", unpublish: [product.id] });
    assert.deepEqual(res.publications.map((p: Json) => [p.resourceId, p.published]), [[product.id, false]]);
    assert.ok(!(await skus("google")).includes("CHAN-1"));
    assert.ok((await skus("google")).includes("CHAN-2"));
    assert.ok((await skus("meta")).includes("CHAN-1"));
    assert.ok((await skus("tiktok")).includes("CHAN-1"));
    assert.ok((await storefrontHandles()).includes("channel-tee"));
    const matrix = await s.ok("GET", `/products/${product.id}/channels`);
    assert.equal(matrix.channels.find((c: Json) => c.handle === "google").published, false);
    assert.equal(matrix.channels.find((c: Json) => c.handle === "meta").published, true);
    assert.ok((await s.topics()).includes("product_publications/update"));
  });

  test("republishing brings it back", async () => {
    await s.ok("PUT", "/channels/google/publications", { resourceType: "product", publish: [product.id] });
    assert.ok((await skus("google")).includes("CHAN-1"));
  });

  test("unpublishing from online_store hides the product from the Storefront, not from the feeds", async () => {
    await s.ok("PUT", `/products/${product.id}/channels`, { channels: [{ channel: "online_store", published: false }] });
    const handles = await storefrontHandles();
    assert.ok(!handles.includes("channel-tee") && handles.includes("channel-cap"));
    const byHandle = await s.gql(`{ product(handle: "channel-tee") { id } }`);
    assert.equal(byHandle.data.product, null);
    assert.ok((await skus("google")).includes("CHAN-1"));
    await s.ok("PUT", `/products/${product.id}/channels`, { channels: [{ channel: "online_store", published: true }] });
    assert.ok((await storefrontHandles()).includes("channel-tee"));
  });

  test("online_store refuses autoPublish: false so the Storefront cannot be emptied", async () => {
    const before = await storefrontHandles();
    assert.ok(before.includes("channel-tee"));
    const res = await s.admin("PATCH", "/channels/online_store", { autoPublish: false });
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.deepEqual(await storefrontHandles(), before);
  });

  test("POST /channels cannot create online_store with autoPublish: false or enabled: false", async () => {
    const before = await storefrontHandles();
    for (const body of [{ handle: "online_store", autoPublish: false }, { handle: "online_store", enabled: false }]) {
      const res = await s.admin("POST", "/channels", body);
      assert.equal(res.status, 400, JSON.stringify(res.json));
      assert.deepEqual(await storefrontHandles(), before);
    }
    assert.ok(before.includes("channel-tee"));
  });

  test("auto_publish off lists only what is published; a disabled feed channel lists nothing", async () => {
    const patched = await s.ok("PATCH", "/channels/pinterest", { autoPublish: false });
    assert.equal(patched.channel.autoPublish, false);
    assert.ok(patched.channel.id, "a built-in channel is stored on first change");
    assert.deepEqual(await allSkus("pinterest"), []);
    await s.ok("PUT", `/channels/${patched.channel.id}/publications`, { resourceType: "product", publish: [other.id] });
    assert.deepEqual(await allSkus("pinterest"), ["CHAN-2"]);
    await s.ok("PATCH", "/channels/pinterest", { autoPublish: true, enabled: false });
    assert.deepEqual(await allSkus("pinterest"), []);
    await s.ok("PATCH", "/channels/pinterest", { enabled: true });
    assert.deepEqual((await skus("pinterest")).sort(), ["CHAN-1", "CHAN-2"]);
  });

  test("tiktok and pinterest feeds are valid CSV and JSON and never carry a stock count", async () => {
    const { rows: [loc] } = await s.t_pool_rows_raw("select id from base.cm__locations limit 1");
    const stocked = await s.ok("POST", "/products", { title: "Channel Sock", handle: "channel-sock", status: "active" }, 201);
    const variant = await s.ok("POST", `/products/${stocked.id}/variants`, { priceMinor: 900, sku: "CHAN-STOCK" }, 201);
    await s.ok("PUT", `/variants/${variant.id}/stock`, { onHand: 7, reason: "received", locationId: loc.id, expectedVersion: variant.version });
    for (const [platform, idColumn] of [["tiktok", "sku_id"], ["pinterest", "id"]] as const) {
      const text = await feed(`${platform}/products.csv`);
      const [head, ...body] = parseCsv(text);
      assert.equal(head[0], idColumn);
      assert.ok(["title", "description", "availability", "condition", "price", "link", "image_link", "brand", "item_group_id"].every((c) => head.includes(c)), platform);
      assert.ok(body.every((r) => r.length === head.length));
      assert.ok(body.every((r) => /^\d+\.\d\d [A-Z]{3}$/.test(r[head.indexOf("price")])));
      assert.ok(body.every((r) => ["in stock", "out of stock"].includes(r[head.indexOf("availability")])));
      assert.equal(head.some((c) => /quantity|inventory|stock_count/.test(c)), false);
      const json = JSON.parse(await feed(`${platform}/products.json`));
      assert.ok(Array.isArray(json.items) && json.items.length === body.length);
      assert.equal(JSON.stringify(json).includes('"7"'), false, "the on-hand count is not in the feed");
    }
    const bad = await s.app.request("/feeds/snap/products.csv", { headers: { "X-Shopify-Storefront-Access-Token": TOKEN } });
    assert.equal(bad.status, 404);
  });

  test("custom headless channels: create, duplicate refused, publish collections", async () => {
    const created = await s.ok("POST", "/channels", { name: "Kiosk App", kind: "headless" }, 201);
    assert.equal(created.channel.handle, "kiosk_app");
    assert.equal(created.channel.builtIn, false);
    assert.equal(created.channel.feed, null);
    const dup = await s.admin("POST", "/channels", { name: "Kiosk App" });
    assert.equal(dup.status, 409);
    const reserved = await s.admin("POST", "/channels", { name: "Google", handle: "google_x", kind: "google" });
    assert.equal(reserved.status, 400);
    const collection = await s.ok("POST", "/collections", { title: "Channel Hats", handle: "channel-hats" }, 201);
    await s.ok("PUT", `/channels/${created.channel.id}/publications`, { resourceType: "collection", unpublish: [collection.id] });
    const pubs = await s.ok("GET", `/channels/kiosk_app/publications?resourceType=collection`);
    assert.deepEqual(pubs.publications.map((p: Json) => p.published), [false]);
    assert.ok((await s.topics()).includes("collection_publications/update"));
    const missing = await s.admin("PUT", "/channels/kiosk_app/publications", { resourceType: "product", publish: [randomUUID()] });
    assert.equal(missing.status, 404);
    const unknown = await s.admin("PATCH", "/channels/nope", { enabled: false });
    assert.equal(unknown.status, 404);
    const empty = await s.admin("PATCH", "/channels/google", {});
    assert.equal(empty.status, 400);
  });
});

test("forced RLS: a shop bound as itself never sees or changes another shop's channels or publications", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "channels_rls");
  const [a, b] = [randomUUID(), randomUUID()];
  await seedShop(admin.db, { orgId: a });
  await seedShop(admin.db, { orgId: b });
  const productId = randomUUID();
  const theirs = await withTx(admin.db, async (tx) => {
    const made = await createChannel(tx, a, parseChannelCreate({ name: "Private Channel" }));
    await tx.execute(sql`insert into base.cm__products (org_id, id, legacy_id, handle, title, status) values (${a}, ${productId}, 900000000001, 'p-a', 'P', 'active')`);
    await setPublications(tx, a, made.channel.handle, { resourceType: "product", publish: [], unpublish: [productId] });
    return made.channel;
  }, { orgId: a });

  await withTx(app.db, async (tx) => {
    assert.equal((await readChannels(tx, b)).some((c) => c.handle === "private_channel"), false);
    assert.equal((await tx.execute(sql`select 1 from base.cm__channels where org_id = ${a}`)).rowCount, 0);
    assert.equal((await tx.execute(sql`select 1 from base.cm__channel_publications where org_id = ${a}`)).rowCount, 0);
    assert.equal((await tx.execute(sql`update base.cm__channels set enabled = false where org_id = ${a}`)).rowCount, 0);
    assert.equal((await tx.execute(sql`delete from base.cm__channel_publications where org_id = ${a}`)).rowCount, 0);
    await assert.rejects(tx.execute(sql`insert into base.cm__channels (org_id, id, handle, name, kind) values (${a}, ${randomUUID()}, 'forged', 'Forged', 'custom')`));
  }, { orgId: b });
  const rows = (await admin.pool.query("select org_id, enabled from base.cm__channels where org_id = $1", [a])).rows;
  assert.deepEqual(rows, [{ org_id: a, enabled: true }]);
  assert.equal(theirs.handle, "private_channel");
});
