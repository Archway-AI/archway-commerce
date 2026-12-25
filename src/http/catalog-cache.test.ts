import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { parse } from "graphql";
import { beginCheckout, deliver, FakeStripe, fakeDeps, seedShop, sessionObject, stripeEvent, testApp } from "../checkout/test-support.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { marketWorld } from "../markets/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { buildSchema } from "../schema.ts";
import { createShopApp } from "../server.ts";
import { API_VERSION } from "./api-version.ts";
import { CatalogCache, catalogKey } from "./catalog-cache.ts";
import { MAX_COST } from "./query-budget.ts";

test("catalog entries expire without sliding on hits and obey count and string budgets", () => {
  const cache = new CatalogCache(2, 14);
  cache.set("a", "1", 0);
  cache.set("b", "2", 0);
  assert.equal(cache.get("a", 10), "1");
  cache.set("c", "3", 11);
  assert.equal(cache.get("b", 12), undefined);
  cache.set("a", "家家家", 13);
  assert.equal(cache.get("c", 14), undefined);
  cache.set("b", "12345678", 15);
  assert.equal(cache.get("b", 16), undefined);
  assert.equal(cache.get("a", 30_012), "家家家");
  assert.equal(cache.get("a", 30_013), undefined);
});

const product = `query Item($country: CountryCode, $language: LanguageCode) @inContext(country: $country, language: $language) {
  product(handle: "tee") { title variants(first: 2) { nodes { price { amount currencyCode } availableForSale } } }
}`;
const products = `query List($country: CountryCode, $language: LanguageCode, $size: Int = 10) @inContext(country: $country, language: $language) {
  products(first: $size) { nodes { title images(first: 1) { nodes { url } } variants(first: 3) { nodes { price { amount } availableForSale } } } }
}`;

test("only approved public fields and arguments can enter a key, including in fragments", async () => {
  const schema = await buildSchema();
  const ctx = { orgId: "a", language: null, country: null };
  const key = (query: string, headers: Record<string, string> = {}, variables = {}) =>
    catalogKey(schema, parse(query), ctx, "v", variables, query, new Headers(headers));
  const safe = "{ product(handle: \"tee\") { ...Card } } fragment Card on Product { title }";
  assert.match(key(safe)!, /^[a-f0-9]{64}$/);
  const list = key(products);
  assert.match(list!, /^[a-f0-9]{64}$/);
  for (const context of [{ orgId: "b" }, { language: "FR" }, { country: "CA" }]) {
    assert.notEqual(catalogKey(schema, parse(products), { ...ctx, ...context }, "v", {}, products, new Headers()), list);
  }
  for (const query of [
    '{ cart(id: "cart") { id } }',
    '{ shop { name } buyer: customer(customerAccessToken: "token") { email } }',
    '{ ...Fields } fragment Fields on QueryRoot { shop { name } cart(id: "c") { id } }',
    '{ shop { ... on Shop { metafield(key: "secret") { value } } } }',
    '{ product(handle: "tee") { featuredImage { url(transform: { maxWidth: 100 }) } } }',
    '{ products(first: 1) { nodes { images(first: 1) { nodes { url(transform: { maxWidth: 100 }) } } } } }',
    '{ products(first: 1) { nodes { ...Card } } } fragment Card on Product { metafield(key: "private") { value } }',
    '{ products(first: 1, query: "status:draft") { nodes { id } } }',
    '{ products(first: 1) { nodes { id } } cart(id: "cart") { id } }',
    'query @inContext(buyer: {customerAccessToken: "token"}) { shop { name } }',
    'query @inContext(visitorConsent: {}) { shop { name } }',
    'query A { shop { name } } query B { shop { id } }',
    '{ shop { name @include(if:true) } }',
    '{ search(query: "name") { totalCount } }',
    'mutation { cartCreate { cart { id } } }',
  ]) assert.equal(key(query), undefined, query);
  for (const name of ["cookie", "authorization", "Shopify-Storefront-Private-Token", "Shopify-Storefront-Buyer-IP", "X-Archway-Preview"]) {
    assert.equal(key(safe, { [name]: "private" }), undefined);
  }
  assert.equal(key(safe, {}, { customer: "name" }), undefined);
});

test("each hit checks the tenant, token and budget and sees only committed public catalog changes", async (t) => {
  const { admin, app, role } = await restrictedTestDatabase(t, "catalog_cache");
  t.after(setLogSink(() => {}));
  const a = await seedShop(admin.db);
  const b = await seedShop(admin.db);
  for (const [shop, name] of [[a, "first"], [b, "second"]] as const) {
    await admin.pool.query("update base.cm__shops set storefront_token_sha256 = $2, name = $3 where org_id = $1",
      [shop.orgId, createHash("sha256").update(name).digest("hex"), name]);
    await admin.pool.query("update base.cm__products set title = $2 where org_id = $1", [shop.orgId, name]);
  }
  const env = { ARCHWAY_STOREFRONT_CACHE: "1" };
  const server = await createShopApp(app.db, { env });
  const peer = await createShopApp(app.db, { env });
  const path = "/api/" + API_VERSION + "/graphql.json";
  let calls = 0;
  app.pool.on("acquire", () => { calls++; });
  async function read(query = product, token = "first", variables = {}, instance = server, extra = {}) {
    calls = 0;
    const response = await instance.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": token, ...extra },
      body: JSON.stringify({ query, variables }),
    });
    const result = await response.json() as { data?: any; errors?: { extensions: { code: string } }[] };
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    return { ...result, calls };
  }
  const cold = await read();
  assert.ok(cold.calls > 1);
  assert.equal(cold.data.product.title, "first");
  assert.deepEqual(await read(), { ...cold, calls: 1 });
  const list = await read(products);
  assert.equal(list.data.products.nodes[0].title, "first");
  assert.deepEqual(await read(products), { ...list, calls: 1 });
  assert.equal((await read(products, "second")).data.products.nodes[0].title, "second");
  for (const variables of [{ country: "US" }, { language: "FR" }, { size: 1 }]) {
    const page = await read(products, "first", variables);
    assert.ok(page.calls > 1);
    assert.deepEqual(await read(products, "first", variables), { ...page, calls: 1 });
  }
  assert.equal((await read(product, "second")).data.product.title, "second");
  assert.equal((await read(product, "first", {}, peer)).data.product.title, "first");
  assert.equal((await read(product, "first", {}, peer)).calls, 1);
  for (const variables of [{ country: "US" }, { country: "CA" }, { language: "FR" }]) {
    assert.ok((await read(product, "first", variables)).calls > 1);
    assert.equal((await read(product, "first", variables)).calls, 1);
  }
  assert.ok((await read(product, "first", {}, server, { Cookie: "buyer=one" })).calls > 1);
  assert.ok((await read(product, "first", {}, server, { Cookie: "buyer=one" })).calls > 1);
  // The same operation and body must still be refused if the query budget tightens.
  const cost = MAX_COST.storefront;
  try {
    Object.assign(MAX_COST, { storefront: 0 });
    assert.equal((await read()).errors?.[0].extensions.code, "MAX_COMPLEXITY_EXCEEDED");
  } finally {
    Object.assign(MAX_COST, { storefront: cost });
  }
  // A private credential can also arrive in the public header. Its lookup must not opt in.
  await admin.pool.query("update base.cm__shops set private_storefront_token_sha256 = $2 where org_id = $1",
    [a.orgId, createHash("sha256").update("private").digest("hex")]);
  assert.ok((await read(product, "private")).calls > 1);
  assert.ok((await read(product, "private")).calls > 1);
  await read();
  const stripe = new FakeStripe();
  const checkoutApp = testApp(admin.db, fakeDeps(stripe));
  const { checkout, sessionId } = await beginCheckout(checkoutApp, b, stripe, [{ variant: b.A, quantity: 1 }]);
  assert.equal((await read(product, "second")).data.product.variants.nodes[0].availableForSale, false);
  assert.equal((await read(product, "second")).calls, 1);
  const paid = sessionObject({ orgId: b.orgId, sessionId, checkoutId: checkout.id, amountTotal: Number(checkout.totalMinor) });
  assert.equal((await deliver(checkoutApp, b.orgId, stripeEvent("checkout.session.completed", paid))).status, 200);
  const postPayment = await read(product, "second");
  assert.ok(postPayment.calls > 1);
  assert.equal(postPayment.data.product.variants.nodes[0].availableForSale, false);
  assert.equal((await read(product, "second")).calls, 1);

  const writer = await admin.pool.connect();
  try {
    await writer.query("begin");
    await writer.query("update base.cm__products set title = 'rolled back' where org_id = $1", [a.orgId]);
    await writer.query("set constraints all immediate");
    assert.deepEqual(await read(), { ...cold, calls: 1 });
    await writer.query("rollback");
    // Within a transaction now() does not move. The version must turn over at the
    // exact publication time even though neither deferred change has committed.
    await writer.query("begin");
    const version = async () => (await writer.query(
      "select catalog_version from base.cm_preorg_storefront_token_catalog($1, null)",
      [createHash("sha256").update("first").digest("hex")],
    )).rows[0].catalog_version;
    const current = await version();
    await writer.query("update base.cm__products set published_at = now() + interval '1 microsecond' where org_id = $1", [a.orgId]);
    assert.notEqual(await version(), current);
    await writer.query("update base.cm__products set published_at = now() where org_id = $1", [a.orgId]);
    assert.equal(await version(), current);
    await writer.query("rollback");
    assert.deepEqual(await read(), { ...cold, calls: 1 });
  } finally {
    writer.release();
  }
  await withOrg(a.orgId, () => app.pool.query("update base.cm__variants set price_minor = 456 where org_id = $1 and id = $2", [a.orgId, a.A.id]));
  const price = (await read()).data.product.variants.nodes[0].price;
  assert.deepEqual(price, { amount: "4.56", currencyCode: "CAD" });
  assert.deepEqual((await read(product, "first", {}, peer)).data.product.variants.nodes[0].price, price);
  assert.equal((await read(product, "second")).calls, 1);
  await admin.pool.query("update base.cm__inventory_levels set reserved = 1 where org_id = $1 and variant_id = $2", [a.orgId, a.A.id]);
  assert.equal((await read()).data.product.variants.nodes[0].availableForSale, false);
  const variants = (await read(products)).data.products.nodes[0].variants.nodes;
  assert.deepEqual(variants[0], { price: { amount: "4.56" }, availableForSale: false });
  await admin.pool.query("update base.cm__products set status = 'draft' where org_id = $1", [a.orgId]);
  assert.deepEqual((await read(products)).data.products.nodes, []);
  assert.equal((await read()).data.product, null);
  assert.ok((await read()).calls > 1);
  await admin.pool.query("update base.cm__products set status = 'active', title = 'published' where org_id = $1", [a.orgId]);
  assert.equal((await read()).data.product.title, "published");
  assert.equal((await read(products)).data.products.nodes[0].title, "published");
  await admin.pool.query("insert into base.cm__products (org_id, id, legacy_id, handle, title) values ($1, gen_random_uuid(), 101, 'hat', 'Hat')", [a.orgId]);
  assert.equal((await read(products)).data.products.nodes[1].title, "Hat");
  await admin.pool.query("delete from base.cm__products where org_id = $1 and handle = 'hat'", [a.orgId]);
  assert.equal((await read(products)).data.products.nodes.length, 1);
  await admin.pool.query(`insert into base.cm__media (org_id, id, legacy_id, product_id, url)
    select org_id, gen_random_uuid(), 1, id, '/tee.jpg' from base.cm__products where org_id = $1`, [a.orgId]);
  assert.deepEqual((await read(products)).data.products.nodes[0].images.nodes, [{ url: "/tee.jpg" }]);
  await admin.pool.query("delete from base.cm__media where org_id = $1", [a.orgId]);
  assert.deepEqual((await read(products)).data.products.nodes[0].images.nodes, []);
  const brand = "{ shop { name brand { slogan } } }";
  await read(brand);
  assert.equal((await read(brand)).calls, 1);
  await admin.pool.query("update base.cm__shops set brand_slogan = 'fresh' where org_id = $1", [a.orgId]);
  assert.equal((await read(brand)).data.shop.brand.slogan, "fresh");
  await admin.pool.query("insert into base.cm__shop_settings (org_id, settings) values ($1, '{}')", [a.orgId]);
  assert.ok((await read(brand)).calls > 1);
  await admin.pool.query("insert into base.cm__pages (org_id, id, legacy_id, handle, title) values ($1, gen_random_uuid(), 101, 'about', 'About')", [a.orgId]);
  await admin.pool.query("insert into base.cm__menus (org_id, id, legacy_id, handle, title) values ($1, gen_random_uuid(), 101, 'main', 'Menu')", [a.orgId]);
  const content = '{ page(handle: "about") { title } menu(handle: "main") { title } }';
  assert.equal((await read(content)).data.menu.title, "Menu");
  assert.equal((await read(content)).calls, 1);
  await admin.pool.query("update base.cm__pages set published = false where org_id = $1", [a.orgId]);
  assert.equal((await read(content)).data.page, null);
  await admin.pool.query("update base.cm__menus set title = 'Navigation' where org_id = $1", [a.orgId]);
  assert.equal((await read(content)).data.menu.title, "Navigation");

  // A delayed publication changes the version without a second UPDATE.
  await admin.pool.query("update base.cm__products set published_at = now() + interval '2 seconds' where org_id = $1", [a.orgId]);
  assert.equal((await read()).data.product, null);
  const scheduled = await read(products);
  assert.deepEqual(scheduled.data.products.nodes, []);
  assert.deepEqual(await read(products), { ...scheduled, calls: 1 });
  await read(brand);
  assert.equal((await read(brand)).calls, 1);
  await admin.pool.query("select pg_sleep(greatest(0, extract(epoch from published_at - now()))) from base.cm__products where org_id = $1", [a.orgId]);
  assert.equal((await read(products)).data.products.nodes[0].title, "published");
  assert.equal((await read(brand)).calls, 1);
  assert.equal((await read()).data.product.title, "published");
  assert.equal((await read()).calls, 1);
  await admin.pool.query("update base.cm__shops set disabled_at = now() where org_id = $1", [a.orgId]);
  const request = () => server.request(path, {
    method: "POST", headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": "first" },
    body: JSON.stringify({ query: product, variables: {} }),
  });
  assert.equal((await request()).status, 401);
  await admin.pool.query("update base.cm__shops set disabled_at = null where org_id = $1", [a.orgId]);
  await read();
  await admin.pool.query(`revoke execute on function base.cm_preorg_storefront_token_catalog(text,text) from public, ${role}`);
  assert.notEqual((await request()).status, 200);
});

test("bulk publication and stock transactions touching shops in opposite order both commit", async (t) => {
  const { admin, role } = await restrictedTestDatabase(t, "catalog_writes");
  const a = await seedShop(admin.db);
  const b = await seedShop(admin.db);
  const versions = async () => (await admin.pool.query(
    `select (coalesce(v.version, 0) + coalesce(s.inv_v, 0))::int as version
       from base.cm__shops sh
       left join base.cm__catalog_versions v on v.org_id = sh.org_id and v.pending = '0'::xid8
       left join (select org_id, sum(inventory_v)::bigint as inv_v from base.cm__catalog_version_shards group by org_id) s on s.org_id = sh.org_id
      order by sh.org_id`,
  )).rows.map(row => row.version);
  const before = await versions();
  const first = await admin.pool.connect();
  const second = await admin.pool.connect();
  try {
    await Promise.all([first, second].map(c => c.query("begin; set local lock_timeout = '2s'")));
    const publish = "update base.cm__products set status = 'draft' where org_id = $1";
    const stock = "update base.cm__inventory_levels set reserved = 1 where org_id = $1";
    await first.query(publish, [a.orgId]);
    await second.query(publish, [b.orgId]);
    await first.query(stock, [b.orgId]);
    await second.query(stock, [a.orgId]);
    assert.deepEqual(await versions(), before);
    await Promise.all([first.query("commit"), second.query("commit")]);
    assert.deepEqual(await versions(), before.map(n => n + 2));
    await admin.pool.query("update base.cm__variants set title = upper(title)");
    assert.deepEqual(await versions(), before.map(n => n + 3));
    await first.query("begin");
    await first.query(`set local role ${role}`);
    await first.query("select set_config('app.org_id', $1, true)", [a.orgId]);
    await first.query(stock, [a.orgId]);
    await first.query("select set_config('app.org_id', $1, true)", [b.orgId]);
    await assert.rejects(first.query("commit"), { code: "42501" });
    assert.deepEqual(await versions(), before.map(n => n + 3));
    await admin.pool.query("truncate base.cm__pages cascade");
    assert.deepEqual(await versions(), before.map(n => n + 4));
  } finally {
    first.release(true);
    second.release(true);
  }
});

test("a late cache fill cannot overwrite a newly committed market price", async t => {
  const world = await marketWorld("catalog_markets");
  t.after(world.done);
  await world.t.pool.query("update base.cm__shops set storefront_token_sha256 = $2 where org_id = $1",
    [world.shop.orgId, createHash("sha256").update("public").digest("hex")]);
  const server = await createShopApp(world.db, { env: { ARCHWAY_STOREFRONT_CACHE: "1" } });
  const price = async (country: string) => {
    const response = await server.request("/api/" + API_VERSION + "/graphql.json", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": "public" },
      body: JSON.stringify({ query: product, variables: { country } }),
    });
    const result = await response.json() as { data: { product: { variants: { nodes: { price: unknown }[] } } } };
    return result.data.product.variants.nodes[1].price;
  };
  const set = CatalogCache.prototype.set;
  let lateFill: (() => void) | undefined;
  const hold = t.mock.method(CatalogCache.prototype, "set", function(this: CatalogCache, key: string, json: string) {
    lateFill = () => set.call(this, key, json);
  });
  assert.deepEqual(await price("CA"), { amount: "15.0", currencyCode: "CAD" });
  hold.mock.restore();
  assert.ok(lateFill);
  assert.deepEqual(await price("US"), { amount: "10.0", currencyCode: "USD" });
  await world.ok("PUT", `/markets/${world.ca.uuid}/prices`, {
    prices: [{ variantId: world.shop.B.gid, price: { amount: "16.25", currencyCode: "CAD" } }],
  });
  assert.deepEqual(await price("CA"), { amount: "16.25", currencyCode: "CAD" });
  lateFill();
  assert.deepEqual(await price("CA"), { amount: "16.25", currencyCode: "CAD" });
  assert.deepEqual(await price("US"), { amount: "10.0", currencyCode: "USD" });
});

test("db/0879 shards concurrent inventory commits and preserves per-snapshot writer signatures under forced RLS", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "catalog_inv_shards");
  const shop = await seedShop(admin.db, { stockA: 1000, stockB: 1000 });
  const hash = createHash("sha256").update("shards-token").digest("hex");
  await admin.pool.query("update base.cm__shops set storefront_token_sha256 = $2 where org_id = $1", [shop.orgId, hash]);

  // Seed two variants into distinct transactions so we can observe independent concurrent snapshots {A, C} vs {B, C}.
  const tokenOf = async (client: { query: typeof admin.pool.query }) => (await client.query<{ catalog_version: string }>(
    "select catalog_version from base.cm_preorg_storefront_token_catalog($1, null)", [hash],
  )).rows[0].catalog_version;

  const baseBefore = (await admin.pool.query<{ version: string; inv_v: string }>(
    "select version::text, inventory_v::text as inv_v from base.cm__catalog_versions where org_id = $1 and pending = '0'::xid8",
    [shop.orgId],
  )).rows[0];

  const txA = await app.pool.connect();
  const txB = await app.pool.connect();
  const snapAC = await admin.pool.connect();
  const snapBC = await admin.pool.connect();
  try {
    // Start two concurrent restricted inventory updates on different variants (A and B).
    await txA.query("begin");
    await txA.query("select set_config('app.org_id', $1, true)", [shop.orgId]);
    await txA.query("update base.cm__inventory_levels set reserved = reserved + 1 where org_id = $1 and variant_id = $2", [shop.orgId, shop.A.id]);

    await txB.query("begin");
    await txB.query("select set_config('app.org_id', $1, true)", [shop.orgId]);
    await txB.query("update base.cm__inventory_levels set reserved = reserved + 1 where org_id = $1 and variant_id = $2", [shop.orgId, shop.B.id]);

    // Commit txA first and open a REPEATABLE READ snapshot that sees A (not B).
    await txA.query("commit");
    await snapAC.query("begin isolation level repeatable read read only");
    const verA = await tokenOf(snapAC);

    // Commit txB; snapAC still sees verA, while a fresh snapshot sees both A and B.
    await txB.query("commit");
    assert.equal(await tokenOf(snapAC), verA);
    await snapBC.query("begin isolation level repeatable read read only");
    const verAB = await tokenOf(snapBC);
    assert.notEqual(verAB, verA);
    assert.equal(BigInt(verAB.split("/")[8]), BigInt(verA.split("/")[8]) + 1n);
    assert.equal(verAB.split("/")[5], verA.split("/")[5], "catalog_v unchanged on inventory-only commits");
    await snapAC.query("commit");
    await snapBC.query("commit");

    // 48 concurrent inventory-only commits spread across multiple shards without touching cm__catalog_versions.
    await Promise.all(Array.from({ length: 48 }, (_, i) => withOrg(shop.orgId, () => app.pool.query(
      "update base.cm__inventory_levels set reserved = reserved + 1 where org_id = $1 and variant_id = $2",
      [shop.orgId, i % 2 === 0 ? shop.A.id : shop.B.id],
    ))));
    const baseAfter = (await admin.pool.query<{ version: string; inv_v: string }>(
      "select version::text, inventory_v::text as inv_v from base.cm__catalog_versions where org_id = $1 and pending = '0'::xid8",
      [shop.orgId],
    )).rows[0];
    assert.deepEqual(baseAfter, baseBefore, "inventory-only commits leave base.cm__catalog_versions untouched");

    const { rows: [shardStats] } = await admin.pool.query<{ shards: number; total_v: string }>(
      "select count(*)::int as shards, sum(inventory_v)::text as total_v from base.cm__catalog_version_shards where org_id = $1",
      [shop.orgId],
    );
    assert.ok(shardStats.shards >= 8, `expected inventory commits across multiple shards, got ${shardStats.shards}`);
    assert.ok(BigInt(shardStats.total_v) >= 50n, `expected at least 50 sharded inventory bumps, got ${shardStats.total_v}`);
  } finally {
    txA.release(true);
    txB.release(true);
    snapAC.release(true);
    snapBC.release(true);
  }
});
