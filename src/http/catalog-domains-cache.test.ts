import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { parse } from "graphql";
import pg from "pg";
import { seedShop } from "../checkout/test-support.ts";
import { restrictedTestDatabase, type AdminDb } from "../db/rls-test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { buildSchema } from "../schema.ts";
import { createShopApp } from "../server.ts";
import { API_VERSION } from "./api-version.ts";
import { catalogKey } from "./catalog-cache.ts";

const hash = createHash("sha256").update("public").digest("hex");

async function seedSources({ db, pool }: AdminDb) {
  const { orgId } = await seedShop(db);
  await pool.query("update base.cm__shops set storefront_token_sha256 = $1", [hash]);
  // Each source has a real row so statement triggers receive nonempty transition tables.
  await pool.query(`
    insert into base.cm__media(org_id,id,legacy_id,url,product_id) select org_id,gen_random_uuid(),1,'/image',id from base.cm__products;
    insert into base.cm__product_options(org_id,id,legacy_id,name,position,product_id)
      select org_id,gen_random_uuid(),1,'Size',1,id from base.cm__products;
    insert into base.cm__product_option_values(org_id,id,legacy_id,name,position,option_id)
      select org_id,gen_random_uuid(),1,'Small',1,id from base.cm__product_options;
    insert into base.cm__variant_option_values(org_id,variant_id,option_id,option_value_id)
      select org_id,v.id,o.option_id,o.id from base.cm__variants v join base.cm__product_option_values o using(org_id) where v.legacy_id=11;
    insert into base.cm__bundle_components(org_id,bundle_variant_id,component_variant_id,quantity)
      select org_id,a.id,b.id,1 from base.cm__variants a join base.cm__variants b using(org_id) where a.legacy_id=12 and b.legacy_id=11;
    insert into base.cm__taxonomy_categories(org_id,id,name) select org_id,'shirts','Shirts' from base.cm__shops;
    insert into base.cm__collections(org_id,id,legacy_id,handle,title) select org_id,gen_random_uuid(),1,'all','All' from base.cm__shops;
    insert into base.cm__collection_products(org_id,collection_id,product_id,position)
      select org_id,c.id,p.id,1 from base.cm__collections c join base.cm__products p using(org_id);
    insert into base.cm__filter_settings(org_id,key) select org_id,'available' from base.cm__shops;
    insert into base.cm__metafield_definitions(org_id,id,legacy_id,owner_type,namespace,key,type,name)
      select org_id,gen_random_uuid(),1,'PRODUCT','custom','label','single_line_text_field','Label' from base.cm__shops;
    insert into base.cm__metafields(org_id,id,legacy_id,owner_type,owner_id,namespace,key,type,value)
      select org_id,gen_random_uuid(),1,'PRODUCT',id,'custom','label','single_line_text_field','Basic' from base.cm__products;
    insert into base.cm__menus(org_id,id,legacy_id,handle,title) select org_id,gen_random_uuid(),1,'main','Main' from base.cm__shops;
    insert into base.cm__menu_items(org_id,id,legacy_id,menu_id,title,type)
      select org_id,gen_random_uuid(),1,id,'Home','FRONTPAGE' from base.cm__menus;
    insert into base.cm__pages(org_id,id,legacy_id,handle,title) select org_id,gen_random_uuid(),1,'about','About' from base.cm__shops;
    insert into base.cm__blogs(org_id,id,legacy_id,handle,title) select org_id,gen_random_uuid(),1,'news','News' from base.cm__shops;
    insert into base.cm__articles(org_id,id,legacy_id,handle,title,blog_id)
      select org_id,gen_random_uuid(),1,'launch','Launch',id from base.cm__blogs;
    insert into base.cm__url_redirects(org_id,id,legacy_id,path,target) select org_id,gen_random_uuid(),1,'/old','/new' from base.cm__shops;
    insert into base.cm__metaobject_definitions(org_id,id,legacy_id,name,type)
      select org_id,gen_random_uuid(),1,'Badge','badge' from base.cm__shops;
    insert into base.cm__metaobjects(org_id,id,legacy_id,handle,definition_id)
      select org_id,gen_random_uuid(),1,'badge',id from base.cm__metaobject_definitions;
    insert into base.cm__files(org_id,id,legacy_id,kind,url) select org_id,gen_random_uuid(),1,'image','/badge' from base.cm__shops;
    insert into base.cm__shop_settings(org_id,settings) select org_id,'{}' from base.cm__shops;
    insert into base.cm__shop_policies(org_id,legacy_id,kind,title,handle,body_html)
      select org_id,1,'privacy','Privacy','privacy','Policy' from base.cm__shops;
    insert into base.cm__markets(org_id,id,legacy_id,name,handle,currency)
      select org_id,gen_random_uuid(),1,'Canada','canada','CAD' from base.cm__shops;
    insert into base.cm__market_countries(org_id,market_id,country) select org_id,id,'CA' from base.cm__markets;
    insert into base.cm__market_prices(org_id,market_id,variant_id,price_minor)
      select org_id,m.id,v.id,123 from base.cm__markets m join base.cm__variants v using(org_id);
    insert into base.cm__selling_plan_groups(org_id,id,legacy_id,name) select org_id,gen_random_uuid(),1,'Group' from base.cm__shops;
    insert into base.cm__selling_plans(org_id,id,legacy_id,name,group_id,billing_interval,billing_interval_count,delivery_interval,delivery_interval_count)
      select org_id,gen_random_uuid(),1,'Plan',id,'MONTH',1,'MONTH',1 from base.cm__selling_plan_groups;
    insert into base.cm__selling_plan_group_products(org_id,group_id,product_id)
      select org_id,g.id,p.id from base.cm__selling_plan_groups g join base.cm__products p using(org_id);
    insert into base.cm__selling_plan_group_variants(org_id,group_id,variant_id)
      select org_id,g.id,v.id from base.cm__selling_plan_groups g join base.cm__variants v using(org_id);
  `);
  return orgId;
}

// Null removes a join row. Exchange rates are immutable, so publish a new rate.
const sources = [
  [1, {
    products: "title = 'Updated'", variants: "price_minor = 765", media: "url = '/updated'",
    product_options: "name = 'Fit'", product_option_values: "name = 'Slim'", variant_option_values: null,
    bundle_components: "quantity = 2", taxonomy_categories: "name = 'Tops'", collections: "title = 'Latest'",
    collection_products: "position = 2", filter_settings: "enabled = false", metafields: "value = 'Premium'",
    metafield_definitions: "name = 'Tier'",
  }],
  [2, { inventory_levels: "reserved = on_hand", locations: "active = false" }],
  [4, {
    menus: "title = 'New menu'", menu_items: "title = 'Start'", pages: "title = 'Edited'", blogs: "title = 'Journal'",
    articles: "title = 'Release'", url_redirects: "target = '/latest'", metaobjects: "handle = 'new-badge'",
    metaobject_definitions: "name = 'Badges'", files: "url = '/new-badge'",
  }],
  [8, {
    shop_settings: `settings = '{"onlineStore.metaDescription":"New description"}'`, shop_policies: "title = 'Updated policy'", markets: "name = 'Domestic'",
    market_countries: "country = 'US'", market_prices: "price_minor = 234",
    exchange_rates: { sql: `insert into base.cm__exchange_rates(org_id,id,base_currency,quote_currency,rate,source,fetched_at)
      select org_id,gen_random_uuid(),'CAD','USD',0.7,'test',now() from base.cm__shops` },
    selling_plan_groups: "name = 'Recurring'", selling_plans: "name = 'Monthly'",
    selling_plan_group_products: null, selling_plan_group_variants: null,
  }],
] as const;
const queries = [
  ["page", 4, '{ page(handle:"about") { title body } }'],
  ["menu", 4, '{ menu(handle:"main") { title items { title type } } }'],
  ["shop", 8, '{ shop { name description brand { slogan } } }'],
  ["product", 9, '{ product(handle:"tee") { title handle description featuredImage { url } variants(first:2) { nodes { price { amount } } } } }'],
  ["products", 9, '{ products(first:10) { nodes { id title handle variants(first:3) { nodes { id title price { amount currencyCode } } } images(first:1) { nodes { url } } } } }'],
  ["collection", 9, '{ collection(handle:"all") { title products(first:2) { nodes { title } } } }'],
  ["stock", 11, '{ product(handle:"tee") { ...Stock } } fragment Stock on Product { availableForSale totalInventory variants(first:2) { nodes { quantityAvailable availableForSale } } }'],
  ["filtered", 11, '{ collection(handle:"all") { products(first:2, filters:[{available:true}]) { nodes { title } } } }'],
  ["mixed", 15, '{ page(handle:"about") { title } product(handle:"tee") { title totalInventory } }'],
] as const;

test("all 34 sources invalidate dependent Storefront reads and preserve unrelated one-statement hits", async t => {
  t.after(setLogSink(() => {}));
  const { admin, app } = await restrictedTestDatabase(t, "domain_reads");
  await seedSources(admin);
  const { rows } = await admin.pool.query(`
    select substr(c.relname, 5) as name, get_byte(t.tgargs, 0) - ascii('0') as bit, count(*)::int as triggers
    from pg_trigger t join pg_class c on c.oid = t.tgrelid
    where t.tgfoid = 'base.cm_record_catalog_changes()'::regprocedure and t.tgnargs > 0
    group by 1, 2`);
  const expectedTriggers = sources.flatMap(([bit, tables]) => Object.keys(tables).map(name => ({ name, bit, triggers: 3 })));
  assert.equal(expectedTriggers.length, 34);
  assert.deepEqual(new Set(rows), new Set(expectedTriggers));
  const make = (cache: string, domains?: string) => createShopApp(app.db, {
    env: { ARCHWAY_STOREFRONT_CACHE: cache, ARCHWAY_STOREFRONT_CACHE_DOMAINS: domains },
  });
  const cached = await make("1"), oracle = await make("0"), global = await make("1", "0");
  // Isolate version changes from the 30s TTL when the full matrix runs on a busy host.
  t.mock.method(performance, "now", () => 0);
  const driver = t.mock.method(pg.Client.prototype, "query");
  async function read(server: typeof cached, query: string) {
    driver.mock.resetCalls();
    const response = await server.request("/api/" + API_VERSION + "/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": "public" },
      body: JSON.stringify({ query }),
    });
    const json = await response.json() as { data: Record<string, unknown>; errors?: unknown };
    assert.equal(response.status, 200);
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    assert.ok(Object.values(json.data).every(Boolean), query);
    return { json, count: driver.mock.callCount() };
  }
  for (const [, , query] of queries) {
    await read(cached, query);
    assert.equal((await read(cached, query)).count, 1);
    await read(global, query);
    assert.equal((await read(global, query)).count, 1);
  }
  for (const [bit, tables] of sources) {
    for (const [table, edit] of Object.entries(tables)) {
      const statement = edit === null ? `delete from base.cm__${table}`
        : typeof edit === "object" ? edit.sql : `update base.cm__${table} set ${edit}`;
      const write = await admin.pool.query(statement);
      assert.ok(write.rowCount, table);
      for (const [name, mask, query] of queries) {
        const label = `${table} -> ${name}`;
        const after = await read(cached, query);
        assert.equal(after.count === 1, !(bit & mask), label);
        const expected = await read(oracle, query);
        assert.deepEqual(after.json, expected.json, label);
        const before = await read(global, query);
        assert.ok(before.count > 1, label);
        assert.deepEqual(before.json, expected.json, label);
        if (["pages", "products", "inventory_levels"].includes(table)) {
          t.diagnostic(`${label} global=${before.count} domains=${after.count}`);
        }
      }
    }
  }
});

test("field and argument dependencies include independent writers and publication clocks", async () => {
  const schema = await buildSchema();
  const slots = "d1/101/22/102/200.1/9/91/300.1/5/92/6/93/200.1/4/94".split("/");
  function check(query: string, relevant: number[], enabled = true) {
    const document = parse(query);
    const key = (token: string) => catalogKey(schema, document, { orgId: "a", language: null, country: null },
      token, {}, query, new Headers(), enabled);
    const base = key(slots.join("/"));
    assert.ok(base, query);
    for (let i = 1; i < slots.length; i++) {
      const changed = slots.with(i, slots[i] + "1").join("/");
      assert.equal(key(changed) !== base, i === 1 || relevant.includes(i), `${query} slot ${i}`);
    }
    assert.ok(key("101/22/102/200.1"));
    assert.notEqual(key("101/22/102/200.1"), key("101/22/103/200.1"));
    assert.notEqual(key("101/0"), key("101/0/200.1"));
  }
  const stock = [5, 6, 7, 8, 9, 13, 14];
  for (const selection of [
    "availableForSale", "totalInventory", "encodedVariantAvailability", "selectedOrFirstAvailableVariant { id }",
    "adjacentVariants { id }", "options { optionValues { firstSelectableVariant { id } } }",
    "variants { nodes { availableForSale } }", "variants { edges { node { quantityAvailable } } }",
  ]) check(`{ product(handle:"tee") { ${selection} } }`, stock);
  check('query ($f: [ProductFilter!]) { collection(handle:"all") { products(filters:$f) { nodes { id } } } }', stock);
  check('{ collection(handle:"all") { products { filters { values { count } } } } }', stock);
  check('{ products(first:10) { nodes { variants(first:3) { nodes { availableForSale } } } } }', stock);
  check('{ products(first:10) { edges { node { images(first:1) { edges { cursor node { url altText } } pageInfo { hasNextPage } } } } } }', [5, 6, 7, 13, 14]);
  check('{ product(handle:"tee") { encodedVariantExistence media { edges { node { previewImage { url } } } } } }', [5, 6, 7, 13, 14]);
  check('{ menu(handle:"main") { title } page(handle:"about") { title } }', [10, 11, 12]);
  check("{ shop { name } }", [13, 14]);
  check("{ shop { name } }", [2, 3, 4], false);
});

test("a restricted mixed write coalesces once and a repeatable reader keeps its original snapshot", async t => {
  const { admin, role } = await restrictedTestDatabase(t, "domain_mvcc");
  const orgId = await seedSources(admin);
  const reader = await admin.pool.connect(), writer = await admin.pool.connect();
  const version = async (client: pg.PoolClient) => (await client.query(
    "select catalog_version from base.cm_preorg_storefront_token_catalog($1, null)", [hash],
  )).rows[0].catalog_version.split("/") as string[];
  try {
    await reader.query("begin isolation level repeatable read read only");
    const old = await version(reader);
    await writer.query(`begin; set local role ${role}`);
    await writer.query("select set_config('app.org_id', $1, true)", [orgId]);
    await writer.query(`
      update base.cm__products set title = 'First';
      update base.cm__inventory_levels set reserved = 1;
      update base.cm__products set title = 'Second';
      savepoint optional;
      update base.cm__pages set title = 'Uncommitted';
      rollback to optional`);
    assert.deepEqual((await writer.query("select domains from base.cm__catalog_versions where pending = pg_current_xact_id()")).rows,
      [{ domains: 3 }]);
    await writer.query("commit");
    assert.deepEqual(await version(reader), old);
    await reader.query("commit");
    const next = await version(reader);
    for (const i of [2, 5, 8]) assert.equal(BigInt(next[i]), BigInt(old[i]) + 1n);
    for (const i of [3, 6, 9]) assert.notEqual(next[i], old[i]);
    // Global (slot 3) and inventory (slot 9) include the shard signature (`<xid>:<sig>`) once inventory shards exist;
    // catalog (slot 6) carries the plain transaction id, which matches the leading xid of slots 3 and 9.
    assert.equal(next[9], next[3]);
    assert.equal(next[3].split(":")[0], next[6]);
    assert.deepEqual(next.slice(10), old.slice(10));
    await writer.query("begin");
    await writer.query("update base.cm__collections set published_at = now() + interval '2 days'");
    const scheduled = await version(writer);
    assert.equal(scheduled[4], scheduled[7]);
    assert.notEqual(scheduled[7], "");
    assert.equal(scheduled[12], "");
    await writer.query("update base.cm__pages set published_at = now() + interval '1 day'");
    const both = await version(writer);
    assert.equal(both[4], both[12]);
    assert.notEqual(both[12], "");
    assert.equal(both[7], scheduled[7]);
    await writer.query("update base.cm__pages set published_at = now()");
    assert.deepEqual(await version(writer), scheduled);
    await writer.query("rollback");
    assert.deepEqual(await version(reader), next);
    await writer.query("truncate base.cm__pages cascade");
    const truncated = await version(reader);
    for (const i of [2, 5, 8, 10, 13]) assert.equal(BigInt(truncated[i]), BigInt(next[i]) + 1n);
    assert.equal(truncated[9], truncated[3]);
    for (const i of [6, 11, 14]) assert.equal(truncated[i], truncated[3].split(":")[0]);
  } finally {
    writer.release(true);
    reader.release(true);
  }
});
