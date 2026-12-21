import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import pg from "pg";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { articles, blogs, collections, pages, products, shopDomains, shopSettingsRows, shops } from "../db/schema.ts";
import { createShopApp } from "../server.ts";
import { sitemapFiles, sitemapRoutes } from "./sitemap.ts";

test("sitemap files omit empty kinds and split at the exact limit across blog and article URLs", () => {
  assert.deepEqual(sitemapFiles({ PRODUCT: 4, COLLECTION: 0, PAGE: 1, BLOG: 1, ARTICLE: 3 }, 2), [
    "sitemap_products_1.xml", "sitemap_products_2.xml", "sitemap_pages_1.xml",
    "sitemap_blogs_1.xml", "sitemap_blogs_2.xml",
  ]);
});

async function locations(response: Response) {
  assert.equal(response.status, 200);
  return [...(await response.text()).matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
}

test("the index counts only live items and combines articles with their published blogs before splitting files", async t => {
  const { db, drop } = await testDatabase("sitemap_counts");
  t.after(drop);
  const { orgId } = await seedShop(db);
  const row = (id: bigint) => ({ orgId, id: randomUUID(), legacyId: id, handle: `item-${id}`, title: `Item ${id}` });
  const later = new Date(Date.now() + 3600_000);
  const live = new Date(Date.now() - 3600_000);
  const blog = row(1n), hidden = row(2n);
  await db.insert(products).values([{ ...row(1n), status: "unlisted" }, { ...row(2n), publishedAt: later }]);
  await db.insert(collections).values([row(1n), { ...row(2n), publishedAt: later }]);
  await db.insert(pages).values([row(1n), { ...row(2n), published: false }, { ...row(3n), publishedAt: later }]);
  await db.insert(blogs).values([blog, { ...hidden, publishedAt: later }]);
  await db.insert(articles).values([
    { ...row(1n), blogId: blog.id, publishedAt: live },
    { ...row(2n), blogId: blog.id, publishedAt: later },
    { ...row(3n), blogId: hidden.id, publishedAt: live },
  ]);
  const app = sitemapRoutes(db, { orgId: orgId.toUpperCase(), limit: 1 });
  const files = async () => (await locations(await app.request("/sitemap.xml"))).map(url => new URL(url).pathname);
  assert.deepEqual(await files(), [
    "/sitemap_products_1.xml", "/sitemap_collections_1.xml", "/sitemap_pages_1.xml",
    "/sitemap_blogs_1.xml", "/sitemap_blogs_2.xml",
  ]);
  assert.equal(new URL((await locations(await app.request("/sitemap_blogs_2.xml")))[0]).pathname, "/blogs/item-1/item-1");
  await db.update(blogs).set({ publishedAt: null }).where(eq(blogs.id, blog.id));
  await db.update(collections).set({ publishedAt: null }).where(eq(collections.orgId, orgId));
  await db.update(products).set({ status: "draft" }).where(eq(products.orgId, orgId));
  await db.delete(pages).where(eq(pages.orgId, orgId));
  assert.deepEqual(await files(), ["/sitemap_collections_1.xml", "/sitemap_collections_2.xml"]);
  assert.equal((await app.request("/sitemap_blogs_1.xml")).status, 404);
});

test("verified sitemap requests read the host and index once and follow committed changes to each shop", async t => {
  const { db, drop } = await testDatabase("sitemap_hosts");
  t.after(drop);
  const a = await seedShop(db), b = await seedShop(db);
  for (const [name, orgId] of [["alpha", a.orgId], ["beta", b.orgId]]) {
    await db.insert(shopDomains).values({ orgId, host: `${name}.shop.test`, verified: true });
    await db.insert(shopSettingsRows).values({ orgId, settings: { "urls.storefrontOrigin": `https://${name}.example.test/` } });
  }
  await db.update(products).set({ status: "draft" }).where(eq(products.orgId, b.orgId));
  const app = await createShopApp(db, { env: { ARCHWAY_STOREFRONT_CACHE: "1" } });
  const index = (name: string) => app.request(`https://${name}.shop.test/sitemap.xml`);
  const query = t.mock.method(pg.Client.prototype, "query");
  const first = await index("alpha");
  const text = (q: string | { text: string }) => typeof q === "string" ? q : q.text;
  const statements = query.mock.calls.map(call => text(call.arguments[0]));
  query.mock.restore();
  assert.deepEqual(await locations(first), ["https://alpha.example.test/sitemap_products_1.xml"]);
  assert.match(first.headers.get("cache-control")!, /no-cache/);
  assert.equal(statements.filter(q => /cm_preorg_domain\(/.test(q)).length, 1);
  assert.equal(statements.filter(q => /cm__(?:products|collections|pages|blogs|articles|shop_settings|shops)/.test(q)).length, 1);
  assert.deepEqual(await locations(await index("beta")), []);
  assert.equal((await app.request("https://beta.shop.test/sitemap_products_1.xml")).status, 404);
  await db.update(products).set({ status: "active" }).where(eq(products.orgId, b.orgId));
  await db.update(shopSettingsRows).set({ settings: { "urls.storefrontOrigin": "https://new.example.test" } })
    .where(eq(shopSettingsRows.orgId, b.orgId));
  assert.deepEqual(await locations(await index("beta")), ["https://new.example.test/sitemap_products_1.xml"]);
  assert.deepEqual(await locations(await app.request("https://beta.shop.test/sitemap_products_1.xml")), ["https://new.example.test/products/tee"]);
  await db.update(shopSettingsRows).set({ settings: { "urls.storefrontOrigin": "file:///invalid" } })
    .where(eq(shopSettingsRows.orgId, b.orgId));
  assert.deepEqual(await locations(await index("beta")), ["http://localhost:3000/sitemap_products_1.xml"]);
  await db.update(shopDomains).set({ verified: false }).where(eq(shopDomains.orgId, b.orgId));
  await db.update(shops).set({ disabledAt: new Date() }).where(eq(shops.orgId, a.orgId));
  assert.equal((await index("alpha")).status, 404);
  assert.equal((await index("beta")).status, 404);
});
