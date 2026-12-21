// The collection edit page's reads and writes, and the product picker, on a real Postgres through the real admin routes: a collection with its
// products in order, manual reordering (CollectionReorderProducts) and the product search the membership picker uses.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { world } from "../bundles/test-support.ts";
import type { World } from "../bundles/test-support.ts";
import { seedShop } from "../checkout/test-support.ts";
import { ACTIONS } from "../governance/actions.ts";
import { buildExecutors } from "../governance/executors.ts";
import { DEFAULT_RULES } from "../governance/policy.ts";
import { setLogSink } from "../ops/log.ts";

type Json = Record<string, any>;

describe("collection admin and product search", () => {
  let w: World;
  let restoreLog: () => void;
  let seq = 0;
  /** A collection (manual unless `sortOrder` says otherwise) holding these products, in this order. */
  const collection = async (productIds: string[], over: Json = {}) => {
    const made = (await w.api("POST", "/collections", { title: `Shelf ${++seq}`, handle: `shelf-${seq}`, ...over })).body;
    let version = made.version as number;
    for (const productId of productIds) {
      const res = await w.api("PUT", `/collections/${made.id}/products/${productId}`, { expectedVersion: version });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      version = res.body.version;
    }
    return { id: made.id as string, version };
  };
  const make = async (title: string, extra: Json = {}) => {
    const res = await w.api("POST", "/products", { title, handle: title.toLowerCase().replace(/\W+/g, "-"), ...extra });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.id as string;
  };
  const order = async (id: string) => (await w.api("GET", `/collections/${id}`)).body.products.map((p: Json) => p.title);
  const positions = async (id: string) => (await w.t.pool.query("select position from base.cm__collection_products where org_id = $1 and collection_id = $2 order by position", [w.shop.orgId, id])).rows.map((r) => r.position);
  const reorder = (id: string, expectedVersion: number, moves: Json[]) => w.api("POST", `/collections/${id}/reorder`, { expectedVersion, moves });
  const move = (id: string, newPosition: number) => ({ id, newPosition });
  const code = (res: { body: any }) => res.body.userErrors?.[0]?.code;

  let alpha: string, beta: string, gamma: string, delta: string;
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("colladm");
    alpha = await make("Alpha Hat", { vendor: "Acme", productType: "Hats" });
    beta = await make("Beta Cap", { vendor: "Bolt", productType: "Hats", status: "draft" });
    gamma = await make("Gamma Scarf", { vendor: "Acme", productType: "Scarves" });
    delta = await make("Delta Glove", { vendor: "Dune", productType: "Gloves" });
  });
  after(async () => { await w.t.drop(); restoreLog(); });

  test("the reorder action is registered, moves no money and has an executor", () => {
    assert.equal(ACTIONS["cm.collection.reorder_products"].movesMoney, false);
    assert.equal(DEFAULT_RULES["cm.collection.reorder_products"].level, 2);
    assert.equal(typeof buildExecutors({})["cm.collection.reorder_products"], "function");
  });

  test("a manual collection reads back with its products in order", async () => {
    await w.t.pool.query("insert into base.cm__media (org_id, id, legacy_id, product_id, position, kind, url, alt) values ($1, gen_random_uuid(), 7001, $2, 0, 'image', 'https://cdn.test/gamma.jpg', 'g')", [w.shop.orgId, gamma]);
    const made = await w.api("POST", "/collections", { title: "Winter", handle: "winter", descriptionHtml: "<p>Warm</p>", seo: { title: "Winter SEO", description: "Cold days" } });
    let version = made.body.version;
    for (const id of [gamma, alpha, beta]) version = (await w.api("PUT", `/collections/${made.body.id}/products/${id}`, { expectedVersion: version })).body.version;
    const res = await w.api("GET", `/collections/${made.body.id}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body, {
      id: made.body.id, handle: "winter", title: "Winter", descriptionHtml: "<p>Warm</p>", kind: "manual", sortOrder: "manual", ruleSet: null, image: null,
      seo: { title: "Winter SEO", description: "Cold days" }, publishedAt: null,
      products: [
        { id: gamma, title: "Gamma Scarf", handle: "gamma-scarf", status: "active", imageUrl: "https://cdn.test/gamma.jpg", position: 0 },
        { id: alpha, title: "Alpha Hat", handle: "alpha-hat", status: "active", imageUrl: null, position: 1 },
        { id: beta, title: "Beta Cap", handle: "beta-cap", status: "draft", imageUrl: null, position: 2 },
      ],
      productsCount: 3, version,
    });
  });

  test("a collection's image is set, changed and removed through CollectionInput.image", async () => {
    const made = await w.api("POST", "/collections", { title: "Pictured", handle: "pictured", image: { src: "https://cdn.test/a.jpg", altText: "A shelf" } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const read = async (id: string) => (await w.api("GET", `/collections/${id}`)).body;
    assert.deepEqual([(await read(made.body.id)).image?.url, (await read(made.body.id)).image?.altText], ["https://cdn.test/a.jpg", "A shelf"]);
    const changed = await w.api("PATCH", `/collections/${made.body.id}`, { expectedVersion: made.body.version, image: { src: "https://cdn.test/b.jpg" } });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal((await read(made.body.id)).image.url, "https://cdn.test/b.jpg");
    const bad = await w.api("PATCH", `/collections/${made.body.id}`, { expectedVersion: changed.body.version, image: { src: "javascript:alert(1)" } });
    assert.equal(bad.status, 400);
    const cleared = await w.api("PATCH", `/collections/${made.body.id}`, { expectedVersion: changed.body.version, image: null });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.equal((await read(made.body.id)).image, null);
  });

  test("a smart collection reads back with its rule set and the products the rules chose", async () => {
    const made = await w.api("POST", "/collections", { title: "Hats", handle: "hats-smart", sortOrder: "best_selling" });
    const ruleSet = { appliedDisjunctively: false, rules: [{ column: "TYPE", relation: "EQUALS", condition: "Hats" }] };
    await w.api("PUT", `/collections/${made.body.id}/rules`, { expectedVersion: made.body.version, ruleSet });
    const res = (await w.api("GET", `/collections/${made.body.id}`)).body;
    assert.equal(res.kind, "smart");
    assert.equal(res.sortOrder, "best_selling");
    assert.deepEqual(res.ruleSet, ruleSet);
    assert.deepEqual(res.products.map((p: Json) => p.title).sort(), ["Alpha Hat", "Beta Cap"]);
    assert.equal(res.productsCount, 2);
    assert.equal(res.version, made.body.version + 1);
  });

  test("a collection that is not there, or is another shop's, is a 404 in userErrors shape", async () => {
    const missing = await w.api("GET", `/collections/${randomUUID()}`);
    assert.equal(missing.status, 404);
    assert.equal(code(missing), "NOT_FOUND");
    const other = await seedShop(w.t.db);
    await w.t.pool.query("insert into base.cm__collections (org_id, id, legacy_id, handle, title) values ($1, gen_random_uuid(), 9100, 'theirs', 'Theirs')", [other.orgId]);
    const theirs = (await w.t.pool.query("select id from base.cm__collections where org_id = $1", [other.orgId])).rows[0].id;
    assert.equal((await w.api("GET", `/collections/${theirs}`)).status, 404);
    assert.equal((await reorder(theirs, 1, [move(alpha, 0)])).status, 404);
    assert.equal((await w.api("GET", "/collections/not-a-uuid")).status, 400);
  });

  test("reordering moves products in order, keeps positions contiguous, bumps the version and queues collections/update", async () => {
    const c = await collection([alpha, beta, gamma, delta]);
    const events = (await w.outbox("collections/update")).length;
    const res = await reorder(c.id, c.version, [move(delta, 0)]);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual([res.body.version, res.body.userErrors], [c.version + 1, []]);
    assert.deepEqual(await order(c.id), ["Delta Glove", "Alpha Hat", "Beta Cap", "Gamma Scarf"]);
    assert.deepEqual(await positions(c.id), [0, 1, 2, 3]);
    assert.equal((await w.outbox("collections/update")).length, events + 1);

    // Several moves run one after the other; a position past the end means last.
    const again = await reorder(c.id, c.version + 1, [move(alpha, 99), move(gamma, 1)]);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.deepEqual(await order(c.id), ["Delta Glove", "Gamma Scarf", "Beta Cap", "Alpha Hat"]);
    assert.deepEqual(await positions(c.id), [0, 1, 2, 3]);
    assert.equal((await w.api("GET", `/collections/${c.id}`)).body.version, c.version + 2);
  });

  test("gaps left by a smart collection's membership are closed by a reorder", async () => {
    const c = await collection([alpha, beta, gamma]);
    await w.t.pool.query("update base.cm__collection_products set position = position * 10 + 5 where org_id = $1 and collection_id = $2", [w.shop.orgId, c.id]);
    assert.equal((await reorder(c.id, c.version, [move(gamma, 0)])).status, 200);
    assert.deepEqual(await positions(c.id), [0, 1, 2]);
    assert.deepEqual(await order(c.id), ["Gamma Scarf", "Alpha Hat", "Beta Cap"]);
  });

  test("a reorder that changes nothing writes nothing", async () => {
    const c = await collection([alpha, beta]);
    const events = (await w.outbox("collections/update")).length;
    const res = await reorder(c.id, c.version, [move(alpha, 0)]);
    assert.equal(res.status, 200);
    assert.equal(res.body.version, c.version);
    assert.equal((await w.outbox("collections/update")).length, events);
  });

  test("reordering is refused for a collection that is not sorted manually, a product that is not in it, a bad body and a stale version", async () => {
    const sorted = await collection([alpha, beta], { sortOrder: "title" });
    const refused = await reorder(sorted.id, sorted.version, [move(beta, 0)]);
    assert.equal(refused.status, 409);
    assert.equal(code(refused), "MANUALLY_SORTED_COLLECTION");
    assert.deepEqual(await order(sorted.id), ["Alpha Hat", "Beta Cap"]);

    const c = await collection([alpha, beta]);
    const stranger = await reorder(c.id, c.version, [move(gamma, 0)]);
    assert.equal(stranger.status, 400);
    assert.equal(code(stranger), "INVALID_MOVE");
    assert.deepEqual(stranger.body.userErrors[0].field, ["moves", "0", "id"]);

    for (const moves of [[], undefined, [{ id: alpha }], [{ id: alpha, newPosition: -1 }], [{ id: alpha, newPosition: 1.5 }], [{ id: "x", newPosition: 0 }], "no"]) {
      const bad = await w.api("POST", `/collections/${c.id}/reorder`, { expectedVersion: c.version, moves });
      assert.equal(bad.status, 400, JSON.stringify(moves));
    }
    assert.equal((await w.api("POST", `/collections/${c.id}/reorder`, { moves: [move(beta, 0)] })).status, 400, "expectedVersion is required");

    const stale = await reorder(c.id, c.version - 1, [move(beta, 0)]);
    assert.equal(stale.status, 409);
    assert.deepEqual(await order(c.id), ["Alpha Hat", "Beta Cap"]);
    assert.equal((await w.api("GET", `/collections/${c.id}`)).body.version, c.version);
  });

  test("the product search matches title, handle and vendor, in title order, within the limit", async () => {
    const all = await w.api("GET", "/catalog/product-search");
    assert.equal(all.status, 200, JSON.stringify(all.body));
    assert.deepEqual(Object.keys(all.body), ["products"]);
    const titles = all.body.products.map((p: Json) => p.title);
    assert.deepEqual(titles, [...titles].sort((a, b) => a.localeCompare(b)));
    assert.deepEqual(Object.keys(all.body.products[0]).sort(), ["handle", "id", "imageUrl", "productType", "status", "title", "vendor"]);

    const hats = await w.api("GET", "/catalog/product-search?q=hat");
    assert.deepEqual(hats.body.products.map((p: Json) => p.title), ["Alpha Hat"]);
    assert.deepEqual(hats.body.products[0], { id: alpha, title: "Alpha Hat", handle: "alpha-hat", status: "active", imageUrl: null, vendor: "Acme", productType: "Hats" });
    assert.deepEqual((await w.api("GET", "/catalog/product-search?q=acme")).body.products.map((p: Json) => p.title), ["Alpha Hat", "Gamma Scarf"]);
    assert.deepEqual((await w.api("GET", "/catalog/product-search?q=beta-cap")).body.products.map((p: Json) => p.title), ["Beta Cap"]);
    assert.equal((await w.api("GET", "/catalog/product-search?q=beta")).body.products[0].status, "draft", "drafts can be picked too");
    assert.equal((await w.api("GET", "/catalog/product-search?q=gamma")).body.products[0].imageUrl, "https://cdn.test/gamma.jpg");
    assert.deepEqual((await w.api("GET", "/catalog/product-search?q=%25")).body.products, [], "a wildcard is just text");
    assert.equal((await w.api("GET", "/catalog/product-search?limit=2")).body.products.length, 2);
    assert.equal((await w.api("GET", "/catalog/product-search?limit=0")).status, 400);
    assert.equal((await w.api("GET", "/catalog/product-search?limit=abc")).status, 400);
    assert.ok((await w.api("GET", "/catalog/product-search?limit=1000")).body.products.length <= 100, "the limit is capped");
  });

  test("the product search never shows another shop's products", async () => {
    const other = await seedShop(w.t.db);
    await w.t.pool.query("insert into base.cm__products (org_id, id, legacy_id, handle, title, vendor) values ($1, gen_random_uuid(), 9200, 'secret-hat', 'Secret Hat', 'Acme')", [other.orgId]);
    const found = (await w.api("GET", "/catalog/product-search?q=secret")).body.products;
    assert.deepEqual(found, []);
    assert.ok(!(await w.api("GET", "/catalog/product-search?q=hat")).body.products.some((p: Json) => p.title === "Secret Hat"));
  });
});
