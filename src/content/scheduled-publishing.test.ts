// Scheduled publishing, from the admin write to the storefront: `publishDate` on products, collections, pages, blogs and articles; what the Storefront API,
// the sitemap and the listings show before and after the time; and the job that tells the storefront when an item goes live.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Hono } from "hono";
import { sitemapRoutes } from "../catalog/sitemap.ts";
import { setLogSink } from "../ops/log.ts";
import { announceScheduledPublishing } from "../ops/publish-job.ts";
import { mockShop } from "./test-support.ts";
import type { MockShop } from "./test-support.ts";

const hours = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();

describe("scheduled publishing", () => {
  let s: MockShop;
  let blogId: string;
  let restoreLog: () => void;
  /** What the Storefront API answers for each kind of item, by handle. */
  const seen = async (handle: string) => {
    const { data } = await s.gql(`{ product(handle: "${handle}") { handle } collection(handle: "${handle}") { handle } page(handle: "${handle}") { handle } blog(handle: "sched-blog") { articleByHandle(handle: "${handle}") { handle } } }`);
    return { product: !!data.product, collection: !!data.collection, page: !!data.page, article: !!data.blog?.articleByHandle };
  };
  const sitemap = async (file: string) => (await s.app.request(`/${file}`)).text();
  /** Makes an item look as if it was scheduled when written and its time has now passed. */
  const goLive = (table: string, id: string) =>
    s.t_pool_rows(`update base.${table} set published_at = now() - interval '1 minute', created_at = now() - interval '2 hours', updated_at = now() - interval '2 hours' where id = $1`, [id]);
  const announcements = async (topic: string) => (await s.t_pool_rows("select payload from base.cm__outbox where org_id = $1 and topic = $2 order by created_at", [s.orgId, topic])).map((r) => r.payload);

  before(async () => {
    restoreLog = setLogSink(() => {});
    s = await mockShop("sched");
    blogId = (await s.ok("POST", "/blogs", { title: "Sched blog", handle: "sched-blog" }, 201)).id;
  });
  after(async () => { await s.dropAll(); restoreLog(); });

  test("an item scheduled for later is hidden everywhere until its time: the Storefront API, the listing and the sitemap", async () => {
    const later = hours(24);
    const product = await s.ok("POST", "/products", { title: "Later product", handle: "later-product", status: "active", publishDate: later }, 201);
    await s.ok("POST", "/collections", { title: "Later collection", handle: "later-collection", publishDate: later }, 201);
    await s.ok("POST", "/pages", { title: "Later page", handle: "later-page", bodyHtml: "<p>x</p>", publishDate: later }, 201);
    await s.ok("POST", "/articles", { blogId, title: "Later article", handle: "later-article", body: "<p>x</p>", publishDate: later }, 201);
    for (const handle of ["later-product", "later-collection", "later-page", "later-article"]) {
      const answer = await seen(handle);
      assert.deepEqual(Object.values(answer).filter(Boolean), [], `${handle} is hidden`);
    }
    const listing = await s.gql(`{ products(first: 250) { nodes { handle } } collections(first: 250) { nodes { handle } } }`);
    assert.ok(!listing.data.products.nodes.some((n: { handle: string }) => n.handle === "later-product"));
    assert.ok(!listing.data.collections.nodes.some((n: { handle: string }) => n.handle === "later-collection"));
    for (const [file, handle] of [["sitemap_products_1.xml", "later-product"], ["sitemap_collections_1.xml", "later-collection"], ["sitemap_pages_1.xml", "later-page"], ["sitemap_blogs_1.xml", "later-article"]]) {
      assert.ok(!(await sitemap(file)).includes(handle), `${handle} is not in ${file}`);
    }

    // Moving the date to now (null clears it) puts the item live at once.
    await s.ok("PATCH", `/products/${product.id}`, { expectedVersion: product.version, publishDate: null });
    assert.equal((await seen("later-product")).product, true);
    assert.match(await sitemap("sitemap_products_1.xml"), /\/products\/later-product</);
  });

  test("a publish date that is not an ISO date and time is refused, and so is an unknown kind of value", async () => {
    for (const [path, body] of [["/products", { title: "X", handle: "x-bad", publishDate: "tomorrow" }], ["/collections", { title: "X", handle: "x-bad", publishDate: 5 }], ["/pages", { title: "X", handle: "x-bad", publishDate: "2026-13-45" }]] as const) {
      const res = await s.admin("POST", path, body);
      assert.equal(res.status, 400, path);
      assert.match(res.json.error, /publishDate must be an ISO 8601 date and time/);
    }
  });

  test("when the time passes the item shows by itself, and the job tells the storefront once, with the item's own handle", async () => {
    const collection = await s.ok("POST", "/collections", { title: "Soon collection", handle: "soon-collection", publishDate: hours(1) }, 201);
    const page = await s.ok("POST", "/pages", { title: "Soon page", handle: "soon-page", bodyHtml: "<p>y</p>", publishDate: hours(1) }, 201);
    const product = await s.ok("POST", "/products", { title: "Soon product", handle: "soon-product", status: "active", publishDate: hours(1) }, 201);
    const article = await s.ok("POST", "/articles", { blogId, title: "Soon article", handle: "soon-article", body: "<p>y</p>", publishDate: hours(1) }, 201);
    for (const handle of ["soon-collection", "soon-page", "soon-product", "soon-article"]) assert.deepEqual(Object.values(await seen(handle)).filter(Boolean), [], handle);
    assert.deepEqual(await announceScheduledPublishing(s.db), { announced: 0, failed: 0 }, "nothing is due yet");

    await goLive("cm__collections", collection.id); await goLive("cm__pages", page.id); await goLive("cm__products", product.id); await goLive("cm__articles", article.id);
    assert.deepEqual([(await seen("soon-collection")).collection, (await seen("soon-page")).page, (await seen("soon-product")).product, (await seen("soon-article")).article], [true, true, true, true]);

    const before = Object.fromEntries(await Promise.all(["products/create", "collections/update", "pages/update", "articles/update"].map(async (t) => [t, (await announcements(t)).length])));
    assert.deepEqual(await announceScheduledPublishing(s.db), { announced: 4, failed: 0 });
    assert.deepEqual(await announceScheduledPublishing(s.db), { announced: 0, failed: 0 }, "each go-live is announced once");
    const after = Object.fromEntries(await Promise.all(["products/create", "collections/update", "pages/update", "articles/update"].map(async (t) => [t, await announcements(t)])));
    for (const [topic, handle] of [["products/create", "soon-product"], ["collections/update", "soon-collection"], ["pages/update", "soon-page"], ["articles/update", "soon-article"]]) {
      assert.equal(after[topic].length, before[topic] + 1, topic);
      const payload = after[topic].at(-1);
      assert.equal(payload.handle, handle, topic);
      assert.match(payload.admin_graphql_api_id, /^gid:\/\/shopify\/(Product|Collection|Page|Article)\/\d+$/);
      assert.ok(Number.isFinite(Date.parse(payload.published_at)));
    }
    assert.equal(after["articles/update"].at(-1).blog_handle, "sched-blog");

    // Moved to another time that has also passed: a new go-live, announced again.
    await s.t_pool_rows("update base.cm__products set published_at = now() - interval '30 seconds' where id = $1", [product.id]);
    assert.deepEqual(await announceScheduledPublishing(s.db), { announced: 1, failed: 0 });
  });

  test("an item published at the moment it was written is not announced again by the job: the write queued its own event", async () => {
    await s.ok("POST", "/products", { title: "Now product", handle: "now-product", status: "active" }, 201);
    await s.ok("POST", "/articles", { blogId, title: "Now article", handle: "now-article", body: "<p>z</p>" }, 201);
    await s.ok("POST", "/blogs", { title: "Now blog", handle: "now-blog", isPublished: true }, 201);
    await s.ok("POST", "/pages", { title: "Now page", handle: "now-page", bodyHtml: "<p>z</p>" }, 201);
    assert.deepEqual(await announceScheduledPublishing(s.db), { announced: 0, failed: 0 });
  });

  test("an imported blog created already live is not treated as scheduled", async () => {
    const blog = await s.ok("POST", "/blogs", { title: "Imported blog" }, 201);
    await s.t_pool_rows("update base.cm__blogs set updated_at = created_at - interval '1 day' where id = $1", [blog.id]);
    assert.deepEqual(await announceScheduledPublishing(s.db), { announced: 0, failed: 0 });
  });

  test("a brief interval between a content edit and go-live still produces one announcement", async () => {
    const page = await s.ok("POST", "/pages", { title: "Near page", isPublished: true, publishDate: hours(1) }, 201);
    const blog = await s.ok("POST", "/blogs", { title: "Near blog", publishDate: hours(1) }, 201);
    const article = await s.ok("POST", "/articles", { blogId: blog.id, title: "Near article", publishDate: hours(1) }, 201);
    for (const [table, row] of [["cm__pages", page], ["cm__blogs", blog], ["cm__articles", article]] as const) {
      await s.t_pool_rows(`update base.${table} set published_at = now() - interval '1 second', created_at = now() - interval '2 seconds', updated_at = now() - interval '2 seconds' where id = $1`, [row.id]);
    }
    assert.deepEqual(await announceScheduledPublishing(s.db), { announced: 3, failed: 0 });
    assert.deepEqual(await announceScheduledPublishing(s.db), { announced: 0, failed: 0 });
    const event = (await announcements("blogs/update")).at(-1);
    assert.equal(event.handle, "near-blog");
    assert.match(event.admin_graphql_api_id, /^gid:\/\/shopify\/Blog\/\d+$/);
    assert.ok(Number.isFinite(Date.parse(event.published_at)));
  });

  test("a go-live older than two days is not announced, and a draft or archived product is not announced", async () => {
    const old = await s.ok("POST", "/pages", { title: "Old page", handle: "old-page", bodyHtml: "<p>o</p>", publishDate: hours(1) }, 201);
    await s.t_pool_rows("update base.cm__pages set published_at = now() - interval '3 days', updated_at = now() - interval '4 days' where id = $1", [old.id]);
    const draft = await s.ok("POST", "/products", { title: "Draft sched", handle: "draft-sched", status: "draft", publishDate: hours(1) }, 201);
    await goLive("cm__products", draft.id);
    assert.deepEqual(await announceScheduledPublishing(s.db), { announced: 0, failed: 0 });
  });

  describe("the sitemap", () => {
    test("the index lists a file per kind, on the storefront's origin; each file lists live items, with their last change", async () => {
      const res = await s.app.request("/sitemap.xml");
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type")!, /^application\/xml/);
      assert.match(res.headers.get("cache-control")!, /public/);
      const index = await res.text();
      assert.match(index, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<sitemapindex xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
      const locs = [...index.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
      assert.deepEqual(locs.map((l) => l.replace(/^https?:\/\/[^/]+\//, "")), ["sitemap_products_1.xml", "sitemap_collections_1.xml", "sitemap_pages_1.xml", "sitemap_blogs_1.xml"]);
      assert.ok(locs.every((l) => l.startsWith("http://localhost:3000/")), "the storefront origin (localhost only because this is local development)");

      const products = await sitemap("sitemap_products_1.xml");
      assert.match(products, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
      assert.match(products, /<url><loc>http:\/\/localhost:3000\/products\/soon-product<\/loc><lastmod>\d{4}-\d{2}-\d{2}T[\d:.]+Z<\/lastmod><\/url>/);
      assert.match(await sitemap("sitemap_collections_1.xml"), /\/collections\/soon-collection</);
      assert.match(await sitemap("sitemap_pages_1.xml"), /\/pages\/soon-page</);
      const blogs = await sitemap("sitemap_blogs_1.xml");
      assert.match(blogs, /\/blogs\/sched-blog</);
      assert.match(blogs, /\/blogs\/sched-blog\/soon-article</);
      assert.ok(!blogs.includes("later-article"));
      assert.ok(!products.includes("draft-sched"));
    });

    test("a kind with more items than the limit continues in the next file; a file past the end, an unknown kind and file 0 answer 404", async () => {
      const small = new Hono().route("/", sitemapRoutes(s.db, { limit: 2, orgId: s.orgId }));
      const total = (await (await small.request("/sitemap_products_1.xml")).text()).match(/<url>/g)!.length;
      assert.equal(total, 2, "a full file holds exactly the limit");
      const index = await (await small.request("/sitemap.xml")).text();
      const productFiles = [...index.matchAll(/sitemap_products_(\d+)\.xml/g)].map((m) => Number(m[1]));
      assert.ok(productFiles.length > 1, "the seeded catalogue needs more than one file at this limit");
      assert.deepEqual(productFiles, productFiles.map((_, i) => i + 1));
      const last = productFiles.length;
      assert.equal((await small.request(`/sitemap_products_${last}.xml`)).status, 200);
      assert.equal((await small.request(`/sitemap_products_${last + 1}.xml`)).status, 404);
      assert.equal((await small.request("/sitemap_products_0.xml")).status, 404);
      assert.equal((await small.request("/sitemap_widgets_1.xml")).status, 404);
      const all = new Set<string>();
      for (const n of productFiles) for (const m of (await (await small.request(`/sitemap_products_${n}.xml`)).text()).matchAll(/<loc>([^<]+)<\/loc>/g)) all.add(m[1]);
      const whole = [...(await sitemap("sitemap_products_1.xml")).matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
      assert.deepEqual([...all].sort(), whole.sort(), "split or whole, the same URLs, each once");
    });
  });
});
