// One shop's search must not read another shop's variants. An availability, price or metafield filter is an `exists` per product; Postgres may plan
// it as one hashed pass, and without the shop's own id inside the subquery that pass reads every shop's rows, so search slows with the whole database.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { seedCatalog } from "../../scripts/catalog-bench/seed.ts";
import type { SeededShop } from "../../scripts/catalog-bench/seed.ts";
import { testDatabase } from "../checkout/test-support.ts";
import { createApp } from "../server.ts";
import { API_VERSION } from "../http/api-version.ts";

// The searched shop matches on every product, so the planner prefers the hashed pass; the other shop is what that pass must not read.
const OWN = 1500, OTHER = 6000, VARIANTS = 2;

type PlanNode = { "Relation Name"?: string; "Actual Rows": number; "Actual Loops": number; "Rows Removed by Filter"?: number; "Rows Removed by Index Recheck"?: number; Plans?: PlanNode[] };

/** Rows each scan of `table` in the plan took out of it, over all its loops. */
function rowsRead(node: PlanNode, table: string): number[] {
  const own = node["Relation Name"] === table ? [(node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0) + (node["Rows Removed by Index Recheck"] ?? 0)) * node["Actual Loops"]] : [];
  return [...own, ...(node.Plans ?? []).flatMap((child) => rowsRead(child, table))];
}

describe("a search reads only its own shop's rows", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: Awaited<ReturnType<typeof createApp>>;
  let own: SeededShop;

  before(async () => {
    t = await testDatabase("shopscan");
    own = await seedCatalog(t.pool, { orgIndex: 1, products: OWN, variantsPerProduct: VARIANTS, collections: 1, seed: 1 });
    const other = await seedCatalog(t.pool, { orgIndex: 2, products: OTHER, variantsPerProduct: VARIANTS, collections: 1, seed: 1 });
    // Every product has a common word, and there are over 100 frequent words: below that Postgres guesses a prefix match at 2% of rows and keeps to probes.
    await t.pool.query("update base.cm__products set search = search || to_tsvector('simple', 'everywhere a' || (legacy_id % 60) || ' b' || (legacy_id % 61) || ' c' || (legacy_id % 59))");
    for (const shop of [own, other]) {
      await t.pool.query(`insert into base.cm__metafields (org_id, id, legacy_id, owner_type, owner_id, namespace, key, type, value)
        select org_id, gen_random_uuid(), 500000000 + row_number() over (), 'PRODUCT', id, 'custom', 'material', 'single_line_text_field', 'wool'
        from base.cm__products where org_id = $1`, [shop.orgId]);
    }
    await t.pool.query("analyze");
    app = await createApp(t.db);
  });
  after(() => t.drop());

  /** The answer to a search of the first shop, with every SELECT it sent. */
  async function search(productFilters: unknown[]) {
    const sent: { text: string; values: unknown[] }[] = [];
    const original = pg.Client.prototype.query as (...args: unknown[]) => unknown;
    (pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown }).query = function (this: unknown, ...args: unknown[]) {
      const first = args[0] as string | { text: string; values?: unknown[] };
      const text = typeof first === "string" ? first : first.text;
      const values = (typeof first === "string" ? args[1] : (first.values ?? args[1])) as unknown;
      if (/^\s*(select|with)\b/i.test(text)) sent.push({ text, values: Array.isArray(values) ? values : [] });
      return original.apply(this, args);
    };
    try {
      const res = await app.request(`/api/${API_VERSION}/graphql.json`, {
        method: "POST", headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": own.token },
        body: JSON.stringify({ query: `query($f: [ProductFilter!]) { search(query: "everywhere", types: [PRODUCT], first: 24, productFilters: $f) {
          totalCount nodes { ... on Product { id } } productFilters { values { count } } } }`, variables: { f: productFilters } }),
      });
      const body = await res.json() as { data: { search: { totalCount: number } }; errors?: unknown };
      assert.equal(body.errors, undefined);
      return { found: body.data.search.totalCount, sent };
    } finally { pg.Client.prototype.query = original as typeof pg.Client.prototype.query; }
  }

  for (const [name, filters] of [
    ["in stock", [{ available: true }]],
    ["out of stock", [{ available: false }]],
    ["a price range", [{ price: { min: 10, max: 150 } }]],
    // Two values of one key are alternatives (OR), so neither `exists` becomes a join that would carry the shop's id into it.
    ["either of two product metafield values", [{ productMetafield: { namespace: "custom", key: "material", value: "wool" } }, { productMetafield: { namespace: "custom", key: "material", value: "linen" } }]],
  ] as [string, unknown[]][]) {
    test(`filtered by ${name}`, async () => {
      const { found, sent } = await search(filters);
      assert.ok(found > 0, "the search finds products");
      const explained = sent.filter((s) => /cm__(variants|metafields)\b/.test(s.text));
      assert.ok(explained.length, "statements that read variants or metafields were seen");
      for (const s of explained) {
        const { rows } = await t.pool.query(`explain (analyze, format json) ${s.text}`, s.values);
        const plan = rows[0]["QUERY PLAN"][0].Plan as PlanNode;
        for (const read of rowsRead(plan, "cm__variants")) assert.ok(read <= OWN * VARIANTS, `${read} variants read for a shop with ${OWN * VARIANTS}: ${s.text.slice(0, 200)}`);
        for (const read of rowsRead(plan, "cm__metafields")) assert.ok(read <= OWN * (1 + VARIANTS), `${read} metafields read for a shop with ${OWN}: ${s.text.slice(0, 200)}`);
      }
    });
  }
});
