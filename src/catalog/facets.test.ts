// Filter lists with counts through the real app: the shape, the disjunctive counting, an independent count of the same catalog in plain
// JavaScript, the rule that every value's count equals what filtering by that value returns, the merchant's settings, and the statement count.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { sql, type SQL } from "drizzle-orm";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { mockShop } from "../content/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import * as schema from "../db/schema.ts";
import { VARIANT_AVAILABLE, VARIANT_SELLABLE } from "./batch.ts";
import { computeFilters } from "./facets.ts";
import type { MockShop } from "../content/test-support.ts";

type Value = { id: string; label: string; count: number; input: string; swatch?: unknown };
type Filter = { id: string; label: string; type: string; presentation: string | null; values: Value[] };

const FILTERS = `id label type presentation values { id label count input swatch { color } }`;
const SEARCH = `query ($q: String!, $f: [ProductFilter!]) { search(query: $q, productFilters: $f, types: PRODUCT, first: 1) { totalCount productFilters { ${FILTERS} } } }`;
const COUNT = `query ($q: String!, $f: [ProductFilter!]) { search(query: $q, productFilters: $f, types: PRODUCT, first: 1) { totalCount } }`;
const COLLECTION = `query ($h: String!, $f: [ProductFilter!]) { collection(handle: $h) { products(first: 250, filters: $f) { nodes { id } filters { ${FILTERS} } } } }`;
const ALL = `{ products(first: 250) { nodes { handle vendor productType tags availableForSale category { id ancestors { id } }
  variants(first: 100) { nodes { availableForSale price { amount } selectedOptions { name value } } } } } }`;

let s: MockShop;
before(async () => { s = await mockShop("facets"); });
after(async () => { await s.dropAll(); });

const filtersOf = (r: { data: any; errors?: unknown }): Filter[] => {
  assert.equal(r.errors, undefined, JSON.stringify(r.errors));
  return r.data.search.productFilters;
};
const byId = (fs: Filter[], id: string) => fs.find((f) => f.id === id);
const searchCount = async (f: unknown[], q = "*") => (await s.gql(COUNT, { q, f })).data.search.totalCount as number;

describe("filter lists", () => {
  test("a shop with no filter settings has Availability and Price, as Shopify does; a search that finds nothing has none", async () => {
    assert.deepEqual(filtersOf(await s.gql(SEARCH, { q: "*" })).map((f) => f.label), ["Availability", "Price"]);
    const h = (await s.gql(`{ collections(first: 1) { nodes { handle } } }`)).data.collections.nodes[0].handle;
    const r = await s.gql(COLLECTION, { h });
    assert.equal(r.errors, undefined, JSON.stringify(r.errors));
    assert.deepEqual(r.data.collection.products.filters.map((f: Filter) => f.label), ["Availability", "Price"]);
    assert.deepEqual(filtersOf(await s.gql(SEARCH, { q: "zzzznomatch" })), []);
  });

  test("settings are validated; defaults add the usual filters once", async () => {
    assert.equal((await s.admin("PUT", "/filters/settings", { filters: [{ key: "colour" }] })).status, 400);
    assert.equal((await s.admin("PUT", "/filters/settings", { filters: [{ key: "vendor" }, { key: "Vendor" }] })).status, 400);
    assert.equal((await s.admin("PUT", "/filters/settings", { filters: [{ key: "metafield:custom.nope" }] })).status, 400, "needs a definition");
    assert.equal((await s.admin("PUT", "/filters/settings", { filters: Array.from({ length: 26 }, (_, i) => ({ key: `option:o${i}` })) })).status, 400);
    assert.equal((await s.admin("GET", "/filters/settings", undefined, null)).status, 401);
    const first = await s.ok("POST", "/filters/defaults", {});
    assert.deepEqual(first.added.slice(0, 5), ["availability", "price", "product_type", "vendor", "tag"]);
    assert.ok(first.added.some((k: string) => k.startsWith("option:")));
    assert.deepEqual((await s.ok("POST", "/filters/defaults", {})).added, []);
    const { filters } = await s.ok("GET", "/filters/settings");
    assert.equal(filters[0].key, "availability");
  });

  test("the shape matches Shopify's: ids, labels, types, input strings", async () => {
    const fs = filtersOf(await s.gql(SEARCH, { q: "*" }));
    const availability = byId(fs, "filter.v.availability")!;
    assert.deepEqual([availability.label, availability.type], ["Availability", "LIST"]);
    assert.deepEqual(availability.values.map((v) => [v.id, v.label, v.input]), [
      ["filter.v.availability.1", "In stock", '{"available":true}'], ["filter.v.availability.0", "Out of stock", '{"available":false}'],
    ]);
    const price = byId(fs, "filter.v.price")!;
    assert.deepEqual([price.type, price.presentation, price.values.length, price.values[0].id, price.values[0].count], ["PRICE_RANGE", null, 1, "filter.v.price", 0]);
    assert.match(price.values[0].input, /^\{"price":\{"min":0,"max":\d+\.\d+\}\}$/);
    const types = byId(fs, "filter.p.product_type");
    if (types) for (const v of types.values) assert.deepEqual([v.id, JSON.parse(v.input)], [`filter.p.product_type.${v.label.toLowerCase()}`, { productType: v.label }]);
    for (const f of fs.filter((x) => x.id.startsWith("filter.v.option."))) {
      assert.equal(f.type, "LIST");
      for (const v of f.values) assert.deepEqual(JSON.parse(v.input).variantOption.value, v.label);
    }
    assert.ok(fs.every((f) => (f.type === "PRICE_RANGE" ? f.presentation === null : ["TEXT", "SWATCH"].includes(f.presentation!))));
  });

  test("counts equal an independent count of the same catalog", async () => {
    const all = (await s.gql(ALL)).data.products.nodes as any[];
    const fs = filtersOf(await s.gql(SEARCH, { q: "*" }));
    const expect = new Map<string, Map<string, number>>();
    const bump = (filter: string, label: string) => {
      const m = expect.get(filter) ?? new Map<string, number>();
      m.set(label, (m.get(label) ?? 0) + 1);
      expect.set(filter, m);
    };
    for (const p of all) {
      const vs = p.variants.nodes as any[];
      // Shopify: in stock is a product with a variant that can be bought, out of stock one with a variant that cannot. One product can be both.
      if (vs.some((v) => v.availableForSale)) bump("filter.v.availability", "In stock");
      if (vs.some((v) => !v.availableForSale)) bump("filter.v.availability", "Out of stock");
      if (p.productType) bump("filter.p.product_type", p.productType);
      if (p.vendor) bump("filter.p.vendor", p.vendor);
      for (const t of new Set<string>(p.tags)) bump("filter.p.tag", t);
      const seen = new Set<string>();
      for (const v of vs) for (const o of v.selectedOptions) {
        const k = `filter.v.option.${o.name.toLowerCase()}|${o.value}`;
        if (!seen.has(k)) { seen.add(k); bump(k.split("|")[0], o.value); }
      }
    }
    assert.ok(fs.length >= 3);
    for (const f of fs) {
      if (f.type === "PRICE_RANGE") {
        const max = Math.max(...all.flatMap((p) => p.variants.nodes.map((v: any) => Number(v.price.amount))));
        assert.equal(Number(JSON.parse(f.values[0].input).price.max), max);
        continue;
      }
      const want = expect.get(f.id);
      assert.ok(want, `${f.id} has no expected counts`);
      for (const v of f.values) assert.equal(v.count, want.get(v.label) ?? 0, `${f.id} ${v.label}`);
      const listed = new Set(f.values.map((v) => v.label));
      for (const [label, n] of want) if (n > 0) assert.ok(listed.has(label), `${f.id} lacks ${label}`);
    }
  });

  test("a value's count is what filtering by it returns, for the catalog, a search and each collection", async () => {
    const check = async (fs: Filter[], count: (input: unknown) => Promise<number>) => {
      for (const f of fs) {
        if (f.type !== "LIST") continue;
        for (const v of f.values) assert.equal(v.count, await count(JSON.parse(v.input)), `${f.id} ${v.label}`);
      }
    };
    await check(filtersOf(await s.gql(SEARCH, { q: "*" })), (input) => searchCount([input]));
    await check(filtersOf(await s.gql(SEARCH, { q: "shirt" })), (input) => searchCount([input], "shirt"));
    const handles = (await s.gql(`{ collections(first: 20) { nodes { handle } } }`)).data.collections.nodes.map((c: any) => c.handle);
    assert.ok(handles.length > 0);
    for (const h of handles.slice(0, 3)) {
      const fs = (await s.gql(COLLECTION, { h })).data.collection.products.filters as Filter[];
      await check(fs, async (input) => (await s.gql(COLLECTION, { h, f: [input] })).data.collection.products.nodes.length);
    }
  });

  test("an active filter leaves its own group's counts alone and narrows every other group", async () => {
    await s.t_pool_rows("update base.cm__products set vendor = 'Second Maker' where id in (select id from base.cm__products order by legacy_id limit 3)");
    await s.ok("PUT", "/filters/settings", { filters: [{ key: "vendor" }, { key: "product_type" }, { key: "tag" }, { key: "availability" }] });
    const base = filtersOf(await s.gql(SEARCH, { q: "*" }));
    const vendors = byId(base, "filter.p.vendor")!.values;
    assert.ok(vendors.length >= 2, "the demo shop has more than one vendor");
    const chosen = vendors[0];
    const narrowed = filtersOf(await s.gql(SEARCH, { q: "*", f: [JSON.parse(chosen.input)] }));
    assert.deepEqual(byId(narrowed, "filter.p.vendor")!.values.map((v) => [v.label, v.count]), vendors.map((v) => [v.label, v.count]), "vendor counts ignore the vendor filter");
    for (const f of narrowed) {
      if (f.id === "filter.p.vendor" || f.type !== "LIST") continue;
      for (const v of f.values) assert.equal(v.count, await searchCount([JSON.parse(chosen.input), JSON.parse(v.input)]), `${f.id} ${v.label} within ${chosen.label}`);
    }
    // two vendors are alternatives: the other counts follow their union
    const two = [JSON.parse(vendors[0].input), JSON.parse(vendors[1].input)];
    const twoVendors = filtersOf(await s.gql(SEARCH, { q: "*", f: two }));
    const type = byId(twoVendors, "filter.p.product_type");
    if (type) for (const v of type.values) assert.equal(v.count, await searchCount([...two, JSON.parse(v.input)]));
  });

  test("the merchant chooses, orders and labels the filters; a disabled one is hidden", async () => {
    await s.ok("PUT", "/filters/settings", { filters: [{ key: "vendor", label: "Maker" }, { key: "availability", enabled: false }, { key: "tag" }] });
    const fs = filtersOf(await s.gql(SEARCH, { q: "*" }));
    assert.deepEqual(fs.map((f) => [f.id, f.label]), [["filter.p.vendor", "Maker"], ["filter.p.tag", "Tag"]]);
  });

  test("product metafield and variant metafield filters count and filter", async () => {
    const [p1, p2, p3] = await s.t_pool_rows("select p.id from base.cm__products p where p.combined_listing_parent_id is null order by p.legacy_id limit 3");
    const [v1] = await s.t_pool_rows("select id from base.cm__variants where product_id = $1 order by legacy_id limit 1", [p1.id]);
    const [v2] = await s.t_pool_rows("select id from base.cm__variants where product_id = $1 order by legacy_id limit 1", [p2.id]);
    const defs: [string, string, string, string][] = [["season", "Season", "single_line_text_field", "PRODUCT"], ["care", "Care", "list.single_line_text_field", "PRODUCT"], ["fit", "Fit", "single_line_text_field", "PRODUCTVARIANT"], ["secret", "Secret", "json", "PRODUCT"]];
    for (const [key, name, type, ownerType] of defs) await s.ok("POST", "/metafield-definitions", { ownerType, namespace: "facet", key, name, type }, 201);
    await s.ok("PUT", "/metafields", { metafields: [
      { ownerType: "PRODUCT", ownerId: p1.id, namespace: "facet", key: "season", value: "Summer" },
      { ownerType: "PRODUCT", ownerId: p2.id, namespace: "facet", key: "season", value: "Winter" },
      { ownerType: "PRODUCT", ownerId: p3.id, namespace: "facet", key: "season", value: "summer" },
      { ownerType: "PRODUCT", ownerId: p1.id, namespace: "facet", key: "care", value: '["Wash","Dry"]' },
      { ownerType: "PRODUCT", ownerId: p2.id, namespace: "facet", key: "care", value: '["Dry"]' },
      { ownerType: "PRODUCTVARIANT", ownerId: v1.id, namespace: "facet", key: "fit", value: "Slim" },
      { ownerType: "PRODUCTVARIANT", ownerId: v2.id, namespace: "facet", key: "fit", value: "Slim" },
    ] });
    assert.equal((await s.admin("PUT", "/filters/settings", { filters: [{ key: "metafield:facet.secret" }] })).status, 400, "a json metafield is not filterable");
    await s.ok("PUT", "/filters/settings", { filters: [{ key: "metafield:facet.season" }, { key: "metafield:facet.care" }, { key: "variant_metafield:facet.fit" }] });
    const fs = filtersOf(await s.gql(SEARCH, { q: "*" }));
    const season = byId(fs, "filter.p.m.facet.season")!;
    assert.equal(season.label, "Season");
    assert.deepEqual(season.values.map((v) => [v.id, v.label.toLowerCase(), v.count]), [["filter.p.m.facet.season.summer", "summer", 2], ["filter.p.m.facet.season.winter", "winter", 1]], "values differing only in case are one value");
    assert.equal(JSON.parse(season.values[1].input).productMetafield.value, "Winter");
    assert.deepEqual(byId(fs, "filter.p.m.facet.care")!.values.map((v) => [v.label, v.count]), [["Dry", 2], ["Wash", 1]], "a list metafield counts each item");
    assert.deepEqual(byId(fs, "filter.v.m.facet.fit")!.values.map((v) => [v.label, v.count, v.input]), [["Slim", 2, '{"variantMetafield":{"namespace":"facet","key":"fit","value":"Slim"}}']]);
    for (const f of fs) for (const v of f.values) assert.equal(v.count, await searchCount([JSON.parse(v.input)]), `${f.id} ${v.label}`);
    assert.equal(await searchCount([{ productMetafield: { namespace: "facet", key: "season", value: "Summer" } }]), 2);
    assert.equal(await searchCount([{ productMetafield: { namespace: "facet", key: "care", value: "Wash" } }, { productMetafield: { namespace: "facet", key: "season", value: "Winter" } }]), 0, "different metafields must all hold");
  });

  test("category filter includes everything below the category", async () => {
    const cats = await s.t_pool_rows("select id, parent_id from base.cm__taxonomy_categories order by id");
    const root = cats.find((c) => !c.parent_id);
    const child = cats.find((c) => c.parent_id === root?.id);
    assert.ok(root && child, "the demo shop has a category with a child");
    const [p1, p2] = await s.t_pool_rows("select id from base.cm__products order by legacy_id limit 2");
    await s.t_pool_rows("update base.cm__products set category_id = $1 where id = $2", [root.id, p1.id]);
    await s.t_pool_rows("update base.cm__products set category_id = $1 where id = $2", [child.id, p2.id]);
    await s.ok("PUT", "/filters/settings", { filters: [{ key: "category" }] });
    const cat = byId(filtersOf(await s.gql(SEARCH, { q: "*" })), "filter.p.t.category")!;
    assert.ok(cat, "category facet");
    for (const v of cat.values) {
      assert.match(v.input, /^\{"category":\{"id":"gid:\/\/shopify\/TaxonomyCategory\/[^"]+"\}\}$/);
      assert.equal(v.count, await searchCount([JSON.parse(v.input)]), v.label);
    }
    const rootValue = cat.values.find((v) => v.id === `filter.p.t.category.${root.id.toLowerCase()}`)!;
    assert.ok(rootValue.count >= 2, "the parent counts its own products and its children's");
    assert.equal(await searchCount([{ category: { id: root.id } }]), rootValue.count, "the bare id works as Shopify's docs show");
  });

  test("availability and price share one statement and keep disjunctive counts with both filters active", async () => {
    const [p1] = await s.t_pool_rows("select p.id from base.cm__products p where p.combined_listing_parent_id is null order by p.legacy_id limit 1");
    await s.t_pool_rows("update base.cm__variants set price_minor = 999900, inventory_tracked = true, inventory_policy = 'deny' where product_id = $1", [p1.id]);
    await s.t_pool_rows("update base.cm__inventory_levels set on_hand = 0 where variant_id in (select id from base.cm__variants where product_id = $1)", [p1.id]);
    await s.ok("PUT", "/filters/settings", { filters: [{ key: "price", label: "Cost" }, { key: "availability", label: "Stock" }] });

    const plain = (await s.gql(`query { search(query: "*", types: PRODUCT, first: 1) { totalCount } }`)).statements;
    const searchAvailOnly = await s.gql(SEARCH, { q: "*", f: [{ available: true }] });
    const searchAvailOnlyFs = filtersOf(searchAvailOnly);
    assert.deepEqual(searchAvailOnlyFs.map((f) => [f.id, f.label]), [["filter.v.price", "Cost"], ["filter.v.availability", "Stock"]]);
    // plain did not select filters so did not read shop currency (+1) or filter settings (+1); availability and price share 1 facet statement.
    assert.ok(searchAvailOnly.statements <= plain + 1 + 1 + 1, `expected 1 merged facet statement: ${searchAvailOnly.statements} against ${plain}`);
    // On a search, available: true narrows the price ceiling (capture 025), so the sold-out 9999.00 product is excluded.
    assert.ok(Number(JSON.parse(byId(searchAvailOnlyFs, "filter.v.price")!.values[0].input).price.max) < 9999);
    const searchBoth = await s.gql(SEARCH, { q: "*", f: [{ available: true }, { price: { min: 0, max: 100 } }] });
    const searchFs = filtersOf(searchBoth);
    assert.ok(searchBoth.statements <= plain + 1 + 1 + 1, `expected 1 merged facet statement: ${searchBoth.statements} against ${plain}`);
    const searchAvail = byId(searchFs, "filter.v.availability")!;
    for (const v of searchAvail.values) {
      assert.equal(v.count, await searchCount([{ price: { min: 0, max: 100 } }, JSON.parse(v.input)]), `search ${v.label}`);
    }

    const [col] = await s.t_pool_rows(
      "select c.handle from base.cm__collections c join base.cm__collection_products cp on cp.collection_id = c.id where cp.product_id = $1 limit 1",
      [p1.id],
    );
    assert.ok(col, "the sold-out high-price product is in a collection");
    const bare = (await s.gql(`query ($h: String!, $f: [ProductFilter!]) { collection(handle: $h) { products(first: 250, filters: $f) { nodes { id } } } }`, { h: col.handle, f: [{ available: true }, { price: { min: 0, max: 100 } }] })).statements;
    const colBoth = await s.gql(COLLECTION, { h: col.handle, f: [{ available: true }, { price: { min: 0, max: 100 } }] });
    assert.equal(colBoth.errors, undefined, JSON.stringify(colBoth.errors));
    const colFs = colBoth.data.collection.products.filters as Filter[];
    // bare did not select filters so did not read shop currency (+1) or filter settings (+1); availability and price share 1 facet statement.
    assert.ok(colBoth.statements <= bare + 1 + 1 + 1, `expected 1 merged facet statement on collection: ${colBoth.statements} against ${bare}`);
    // On a collection, the price ceiling ignores available: true (capture 019), so the sold-out 9999.00 product sets the ceiling; availability counts respect price.
    assert.equal(JSON.parse(byId(colFs, "filter.v.price")!.values[0].input).price.max, 100);
    const colAvailOnly = await s.gql(COLLECTION, { h: col.handle, f: [{ available: true }] });
    const colAvailOnlyFs = colAvailOnly.data.collection.products.filters as Filter[];
    assert.equal(Number(JSON.parse(byId(colAvailOnlyFs, "filter.v.price")!.values[0].input).price.max), 9999);
    const colAvail = byId(colFs, "filter.v.availability")!;
    for (const v of colAvail.values) {
      const n = (await s.gql(COLLECTION, { h: col.handle, f: [{ price: { min: 0, max: 100 } }, JSON.parse(v.input)] })).data.collection.products.nodes.length;
      assert.equal(v.count, n, `collection ${v.label}`);
    }
  });

  test("filters cost a fixed number of statements: the settings and one per enabled filter (availability and price share one)", async () => {
    await s.ok("PUT", "/filters/settings", { filters: [{ key: "availability" }, { key: "price" }, { key: "vendor" }, { key: "tag" }, { key: "product_type" }] });
    const plain = (await s.gql(`query { search(query: "*", types: PRODUCT, first: 1) { totalCount } }`)).statements;
    const withFilters = await s.gql(SEARCH, { q: "*" });
    assert.equal(filtersOf(withFilters).length >= 3, true);
    // The shop currency (+1), the settings (+1), and one statement per filter (availability and price share one: +4).
    assert.ok(withFilters.statements <= plain + 1 + 1 + 4, `${withFilters.statements} statements against ${plain} without filters: ${withFilters.sql.map((x) => x.slice(0, 40)).join(" | ")}`);
    const unselected = (await s.gql(`query { search(query: "*", types: PRODUCT, first: 1) { totalCount } }`)).statements;
    assert.equal(unselected, plain, "filters that are not selected cost nothing");
    const h = (await s.gql(`{ collections(first: 1) { nodes { handle } } }`)).data.collections.nodes[0].handle;
    const collection = await s.gql(COLLECTION, { h });
    const bare = (await s.gql(`query ($h: String!) { collection(handle: $h) { products(first: 250) { nodes { id } } } }`, { h })).statements;
    assert.ok(collection.statements <= bare + 1 + 4 + 1, `${collection.statements} against ${bare}`);
  });
});

// Availability without base.cm__variant_sellable per variant (batch.ts VARIANT_AVAILABLE, the one-pass facet statement) must answer what the function
// answers, for every case it covers: stock summed over the active locations that fulfil online orders only, committed and reserved taken off, a negative
// level, no level at all, `continue` and untracked variants, bundles (the minimum over the tracked `deny` components, by quantity), and combined listings.
describe("availability without the sellable function per variant", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let orgId: string;
  let otherOrg: string;
  const collectionId = randomUUIDv7();
  // Each case is a product of its own with one variant, named by its handle; `want` is whether it can be bought.
  const cases: { handle: string; want: boolean }[] = [];

  before(async () => {
    t = await testDatabase("facet_sellable");
    const shop = await seedShop(t.db);
    orgId = shop.orgId;
    const q = (text: string, values: unknown[]) => t.pool.query(text, values);
    const location = async (active: boolean, online: boolean) => {
      const id = randomUUIDv7();
      await q("insert into base.cm__locations (org_id, id, name) values ($1, $2, $3)", [orgId, id, `L ${id}`]);
      return { id, active, online };
    };
    const main = { id: shop.locationId }, second = await location(true, true), closed = await location(false, true), offline = await location(true, false);
    let legacy = 50_000n;
    const product = async (handle: string, parent: string | null = null) => {
      const id = randomUUIDv7();
      await q("insert into base.cm__products (org_id, id, legacy_id, handle, title, combined_listing_parent_id) values ($1, $2, $3, $4, $5, $6)",
        [orgId, id, String(legacy++), handle, `Sellable ${handle}`, parent]);
      return id;
    };
    type Level = { at: { id: string }; onHand: number; committed?: number; reserved?: number };
    const variant = async (productId: string, opts: { price?: number; policy?: "deny" | "continue"; tracked?: boolean; levels?: Level[] } = {}) => {
      const id = randomUUIDv7();
      await q(`insert into base.cm__variants (org_id, id, legacy_id, product_id, title, position, price_minor, currency, inventory_policy, inventory_tracked)
        values ($1, $2, $3, $4, 'V', 1, $5, 'CAD', $6, $7)`, [orgId, id, String(legacy++), productId, opts.price ?? 1000, opts.policy ?? "deny", opts.tracked ?? true]);
      for (const l of opts.levels ?? []) {
        await q(`insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand, committed, reserved, allow_oversell) values ($1, $2, $3, $4, $5, $6, true)`,
          [orgId, id, l.at.id, l.onHand, l.committed ?? 0, l.reserved ?? 0]);
      }
      return id;
    };
    const single = async (handle: string, want: boolean, opts: Parameters<typeof variant>[1] = {}) => {
      cases.push({ handle, want });
      return variant(await product(handle), opts);
    };
    await single("in-stock", true, { levels: [{ at: main, onHand: 5 }] });
    await single("zero", false, { levels: [{ at: main, onHand: 0 }] });
    await single("no-level", false);
    await single("split", true, { levels: [{ at: main, onHand: 1 }, { at: second, onHand: 2 }] });
    await single("negative-sum", false, { levels: [{ at: main, onHand: -3 }, { at: second, onHand: 2 }] });
    await single("negative-offset", true, { levels: [{ at: main, onHand: -2 }, { at: second, onHand: 3 }] });
    await single("closed-only", false, { levels: [{ at: closed, onHand: 9 }] });
    await single("offline-only", false, { levels: [{ at: offline, onHand: 9 }] });
    await single("closed-and-main", true, { levels: [{ at: closed, onHand: 9 }, { at: main, onHand: 1 }] });
    await single("all-committed", false, { levels: [{ at: main, onHand: 5, committed: 2, reserved: 3 }] });
    await single("one-left", true, { levels: [{ at: main, onHand: 5, committed: 0, reserved: 4 }] });
    await single("continue", true, { policy: "continue" });
    await single("continue-negative", true, { policy: "continue", levels: [{ at: main, onHand: -4 }] });
    await single("untracked", true, { tracked: false });
    // Components of the bundles below, each a product of its own as well.
    const four = await single("component-four", true, { levels: [{ at: main, onHand: 4 }] });
    const one = await single("component-one", true, { levels: [{ at: main, onHand: 1 }, { at: offline, onHand: 50 }] });
    const none = await single("component-none", false, { levels: [{ at: main, onHand: 0 }] });
    const endless = await single("component-continue", true, { policy: "continue" });
    const loose = await single("component-untracked", true, { tracked: false });
    const bundle = async (handle: string, want: boolean, components: [string, number][], opts: Parameters<typeof variant>[1] = {}) => {
      // A bundle's own level never counts: give it stock, so a test that read it would see the difference.
      const id = await single(handle, want, { levels: [{ at: main, onHand: 7 }], ...opts });
      for (const [component, quantity] of components) {
        await q("insert into base.cm__bundle_components (org_id, bundle_variant_id, component_variant_id, quantity) values ($1, $2, $3, $4)", [orgId, id, component, quantity]);
      }
    };
    await bundle("bundle-two-of-four", true, [[four, 2]]);
    await bundle("bundle-five-of-four", false, [[four, 5]]);
    await bundle("bundle-min", false, [[four, 1], [one, 2]]);
    await bundle("bundle-both", true, [[four, 4], [one, 1]]);
    await bundle("bundle-sold-out-component", false, [[four, 1], [none, 1]]);
    await bundle("bundle-continue-components", true, [[endless, 3], [loose, 3]]);
    await bundle("bundle-continue-and-tracked", false, [[endless, 1], [none, 1]]);
    await bundle("bundle-untracked-itself", true, [[none, 1]], { tracked: false });
    await bundle("bundle-continue-itself", true, [[none, 1]], { policy: "continue" });
    // Deactivated after its stock was placed (a level cannot gain stock at an inactive location).
    await q("update base.cm__locations set active = $3 where org_id = $1 and id = $2", [orgId, closed.id, false]);
    await q("update base.cm__locations set fulfills_online_orders = $3 where org_id = $1 and id = $2", [orgId, offline.id, false]);
    // Combined listings: a parent with a sold-out variant, whose child can be bought; a parent of its own with two sold-out children.
    const parent = await product("parent-mixed");
    await variant(parent, { price: 4000, levels: [{ at: main, onHand: 0 }] });
    await variant(await product("child-in-stock", parent), { price: 9000, levels: [{ at: main, onHand: 2 }] });
    const empty = await product("parent-empty");
    await variant(await product("child-sold-out-1", empty), { levels: [{ at: main, onHand: 0 }] });
    await variant(await product("child-sold-out-2", empty), { levels: [{ at: closed, onHand: 0 }] });
    await t.db.insert(schema.collections).values({ orgId, id: collectionId, legacyId: 888_888n, handle: "sellable", title: "Sellable" });
    const all = (await q("select id from base.cm__products where org_id = $1 order by legacy_id", [orgId])).rows as { id: string }[];
    await t.db.insert(schema.collectionProducts).values(all.map((p, position) => ({ orgId, collectionId, productId: p.id, position })));
    // Another shop with stock everywhere: nothing of it may count here.
    otherOrg = (await seedShop(t.db, { stockA: 50, stockB: 50 })).orgId;
    await t.pool.query("analyze");
  });
  after(async () => t?.drop());

  test("each variant's availability and stock are the function's", async () => {
    const { rows } = await t.db.execute<{ handle: string; function: string; inline: string; old: boolean; available: boolean }>(sql`select p.handle, base.cm__variant_sellable(v.org_id, v.id)::text as function, ${VARIANT_SELLABLE}::text as inline,
          (v.inventory_policy = 'continue' or not v.inventory_tracked or base.cm__variant_sellable(v.org_id, v.id) > 0) as old, ${VARIANT_AVAILABLE} as available
        from base.cm__variants v join base.cm__products p on p.org_id = v.org_id and p.id = v.product_id where v.org_id in (${orgId}, ${otherOrg})`);
    assert.ok(rows.length > cases.length);
    for (const r of rows) assert.deepEqual([r.handle, r.inline, r.available], [r.handle, r.function, r.old]);
    const byHandle = new Map(rows.map((r) => [r.handle, r.available]));
    assert.deepEqual(cases.map((c) => [c.handle, byHandle.get(c.handle)]), cases.map((c) => [c.handle, c.want]));
  });

  // The counts as the facets counted them before, from the function: products of `where` with some listed variant that can (cannot) be bought.
  const reference = async (where: SQL, avail: SQL | null) => {
    const listed = (cond: SQL) => sql`exists (select 1 from base.cm__variants v where v.org_id = p.org_id and v.product_id = any (array(
        select p.id union all select c.id from base.cm__products c where c.org_id = p.org_id and c.combined_listing_parent_id = p.id)) and ${cond})`;
    const can = sql`(v.inventory_policy = 'continue' or not v.inventory_tracked or base.cm__variant_sellable(v.org_id, v.id) > 0)`;
    const { rows: [r] } = await t.db.execute<{ yes: number; no: number; max: string | null }>(sql`select
        count(*) filter (where ${listed(can)})::int as yes, count(*) filter (where ${listed(sql`not ${can}`)})::int as no,
        (max((select max(v.price_minor) from base.cm__variants v where v.org_id = p.org_id and v.product_id = any (array(
          select p.id union all select c.id from base.cm__products c where c.org_id = p.org_id and c.combined_listing_parent_id = p.id))))
          filter (where ${avail ?? sql`true`}))::text as max
      from base.cm__products p where p.org_id = ${orgId} and p.status = 'active' and ${where}`);
    return r;
  };
  const facets = (query: Parameters<typeof computeFilters>[3], keys = ["availability", "price"]) => withOrg(orgId, () =>
    computeFilters(t.db as never, orgId, "CAD", query, keys.map((key, position) => ({ key, position, label: null }))));
  const counts = (fs: Awaited<ReturnType<typeof facets>>) => {
    const availability = fs.find((f) => f.id === "filter.v.availability");
    const price = fs.find((f) => f.id === "filter.v.price");
    return { yes: availability?.values[0].count, no: availability?.values[1].count, max: price && JSON.parse(price.values[0].input).price.max };
  };

  test("the facet counts and the price ceiling are the function's, on a search and on a collection", async () => {
    const want = await reference(sql`true`, null);
    // Every case and component, the parents, and the children (listings of their own): in stock, sold out, the mixed parent counts as both.
    assert.deepEqual([want.yes, want.no], [cases.filter((c) => c.want).length + 3, cases.filter((c) => !c.want).length + 4]);
    for (const query of [{ filters: [] }, { collection: { id: collectionId, sortOrder: "manual" as const }, filters: [] }]) {
      assert.deepEqual(counts(await facets(query)), { yes: want.yes, no: want.no, max: 90 });
      assert.deepEqual(counts(await facets(query, ["availability"])), { yes: want.yes, no: want.no, max: undefined });
    }
  });

  test("with availability and price applied, each count is the function's", async () => {
    const can = sql`(v.inventory_policy = 'continue' or not v.inventory_tracked or base.cm__variant_sellable(v.org_id, v.id) > 0)`;
    const listedWith = (cond: SQL) => sql`exists (select 1 from base.cm__variants v where v.org_id = p.org_id and v.product_id = any (array(
        select p.id union all select c.id from base.cm__products c where c.org_id = p.org_id and c.combined_listing_parent_id = p.id)) and ${cond})`;
    // The price filter narrows the availability counts (its own input is the range applied, so the ceiling is not read back here).
    const cheap = await reference(listedWith(sql`v.price_minor <= 5000`), null);
    const { yes, no } = counts(await facets({ filters: [{ available: true }, { price: { max: 50 } }] }));
    assert.deepEqual({ yes, no }, { yes: cheap.yes, no: cheap.no });
    assert.ok(cheap.yes < (await reference(sql`true`, null)).yes, "the price filter left some product out");
    // On a search the availability filter narrows the price ceiling; on a collection it does not (capture 019).
    for (const available of [true, false]) {
      const want = await reference(sql`true`, listedWith(available ? can : sql`not ${can}`));
      assert.deepEqual(counts(await facets({ filters: [{ available }] })), { yes: want.yes, no: want.no, max: Number(want.max) / 100 });
    }
    const everything = await reference(sql`true`, null);
    const collection = counts(await facets({ collection: { id: collectionId, sortOrder: "manual" }, filters: [{ available: false }] }));
    assert.equal(collection.max, Number(everything.max) / 100);
  });
});
