// The work of the option and variant metafield facets grows with the shop, not with its square: any buyer with the public token reaches them
// (`collection.products.filters`, `search.productFilters`), and no statement_timeout covers them. Also with statistics on only some tables, as
// after a bulk load: a planner that guesses one row where there are thousands must not be able to join two unrelated row sets.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq, sql, type SQL } from "drizzle-orm";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import * as s from "../db/schema.ts";
import { computeFilters } from "./facets.ts";

const PRODUCTS = 400;

type Database = Awaited<ReturnType<typeof testDatabase>>;
type Plan = { "Actual Rows"?: number; "Actual Loops"?: number; "Rows Removed by Join Filter"?: number; "Rows Removed by Filter"?: number; Plans?: Plan[] };
/** The rows a plan's steps produced or threw away, all loops together. */
const examined = (plan: Plan): number =>
  ((plan["Actual Rows"] ?? 0) + (plan["Rows Removed by Join Filter"] ?? 0) + (plan["Rows Removed by Filter"] ?? 0)) * (plan["Actual Loops"] ?? 1) +
  (plan.Plans ?? []).reduce((sum, child) => sum + examined(child), 0);

/** A database for `computeFilters` that runs each statement under EXPLAIN first and adds up the rows it examined. */
function explaining(t: Database) {
  const seen = { rows: 0 };
  const db = {
    execute: async (query: SQL) => {
      const { rows } = await t.db.execute<{ "QUERY PLAN": { Plan: Plan }[] }>(sql`explain (analyze, format json) ${query}`);
      seen.rows += examined(rows[0]["QUERY PLAN"][0].Plan);
      return t.db.execute(query);
    },
  };
  return { db: db as never, seen };
}

describe("facets over a variant's option and metafields", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let orgId: string;

  before(async () => {
    t = await testDatabase("facet_cost");
    orgId = (await seedShop(t.db)).orgId;
    let legacy = 10_000n;
    const next = () => legacy++;
    const products: (typeof s.products.$inferInsert)[] = [];
    const options: (typeof s.productOptions.$inferInsert)[] = [];
    const values: (typeof s.productOptionValues.$inferInsert)[] = [];
    const variants: (typeof s.variants.$inferInsert)[] = [];
    const chosen: (typeof s.variantOptionValues.$inferInsert)[] = [];
    const fields: (typeof s.metafields.$inferInsert)[] = [];
    // Product 0 is a combined listing that shows products 1 and 2, whose options and metafields count as its own.
    const parent = randomUUIDv7();
    for (let i = 0; i < PRODUCTS; i++) {
      const productId = i ? randomUUIDv7() : parent, optionId = randomUUIDv7(), valueId = randomUUIDv7(), variantId = randomUUIDv7();
      const name = i === 1 ? "Teal" : i === 2 ? "Plum" : "Black";
      products.push({ orgId, id: productId, legacyId: next(), handle: `p-${i}`, title: `Product ${i}`, combinedListingParentId: i === 1 || i === 2 ? parent : null });
      options.push({ orgId, id: optionId, legacyId: next(), productId, name: i % 2 ? "Color" : "color", position: 1 });
      values.push({ orgId, id: valueId, legacyId: next(), optionId, name, position: 1 });
      variants.push({ orgId, id: variantId, legacyId: next(), productId, title: name, position: 1, priceMinor: 1000n, currency: "CAD" });
      chosen.push({ orgId, variantId, optionId, optionValueId: valueId });
      fields.push({ orgId, id: randomUUIDv7(), legacyId: next(), ownerType: "PRODUCTVARIANT", ownerId: variantId, namespace: "custom", key: "material",
        type: "single_line_text_field", value: name });
    }
    for (const table of ["products", "variants", "variant_option_values", "product_options", "product_option_values", "metafields", "media"]) {
      await t.pool.query(`alter table base.cm__${table} set (autovacuum_enabled = false)`);
    }
    await t.db.insert(s.products).values(products);
    await t.db.insert(s.productOptions).values(options);
    await t.db.insert(s.productOptionValues).values(values);
    await t.db.insert(s.variants).values(variants);
    await t.db.insert(s.variantOptionValues).values(chosen);
    await t.db.insert(s.metafields).values(fields);
    await t.pool.query("analyze base.cm__products");
  });
  after(async () => t?.drop());

  for (const [state, analyze] of [["only the products are analyzed", ""], ["all is analyzed", "analyze"]] as const) {
    for (const key of ["option:Color", "variant_metafield:custom.material"]) {
      test(`${key} counts a combined listing's children and examines a few rows per product when ${state}`, async () => {
        if (analyze) await t.pool.query(analyze);
        const { db, seen } = explaining(t);
        const [filter] = await computeFilters(db, orgId, "CAD", { filters: [] }, [{ key, position: 0, label: null }]);
        // The children are listings of their own too, so each of their values counts them and their parent.
        assert.deepEqual(filter.values.map((v) => [v.label, v.count]).sort(), [["Black", PRODUCTS - 2], ["Plum", 2], ["Teal", 2]]);
        assert.ok(seen.rows < 40 * PRODUCTS, `${seen.rows} rows examined for ${PRODUCTS} products`);
      });
    }
  }
});

describe("facets of a few products in a shop of many", () => {
  let t: Database;
  let orgId: string;
  const collectionId = randomUUIDv7();
  const ITEMS = 100;
  let draftVariant = "";

  before(async () => {
    t = await testDatabase("facet_few");
    orgId = (await seedShop(t.db)).orgId;
    let legacy = 10_000n;
    const next = () => legacy++;
    const products: (typeof s.products.$inferInsert)[] = [];
    const options: (typeof s.productOptions.$inferInsert)[] = [];
    const values: (typeof s.productOptionValues.$inferInsert)[] = [];
    const variants: (typeof s.variants.$inferInsert)[] = [];
    const chosen: (typeof s.variantOptionValues.$inferInsert)[] = [];
    const fields: (typeof s.metafields.$inferInsert)[] = [];
    const list = JSON.stringify(Array.from({ length: ITEMS }, (_, i) => `tag-${i}`));
    for (let i = 0; i < PRODUCTS; i++) {
      const productId = randomUUIDv7(), optionId = randomUUIDv7(), valueId = randomUUIDv7(), variantId = randomUUIDv7();
      // The last product is a draft: nothing lists it.
      const draft = i === PRODUCTS - 1;
      products.push({ orgId, id: productId, legacyId: next(), handle: `p-${i}`, title: `Product ${i}`, status: draft ? "draft" : "active" });
      options.push({ orgId, id: optionId, legacyId: next(), productId, name: "Color", position: 1 });
      values.push({ orgId, id: valueId, legacyId: next(), optionId, name: "Black", position: 1 });
      variants.push({ orgId, id: variantId, legacyId: next(), productId, title: "Black", position: 1, priceMinor: 1000n, currency: "CAD" });
      chosen.push({ orgId, variantId, optionId, optionValueId: valueId });
      fields.push({ orgId, id: randomUUIDv7(), legacyId: next(), ownerType: "PRODUCTVARIANT", ownerId: variantId, namespace: "custom", key: "tags",
        type: "list.single_line_text_field", value: list });
      if (draft) draftVariant = variantId;
    }
    await t.db.insert(s.products).values(products);
    await t.db.insert(s.productOptions).values(options);
    await t.db.insert(s.productOptionValues).values(values);
    await t.db.insert(s.variants).values(variants);
    await t.db.insert(s.variantOptionValues).values(chosen);
    await t.db.insert(s.metafields).values(fields);
    await t.db.insert(s.collections).values({ orgId, id: collectionId, legacyId: 999_999n, handle: "few", title: "Few" });
    await t.db.insert(s.collectionProducts).values(products.slice(0, 5).map((p, position) => ({ orgId, collectionId, productId: p.id!, position })));
    await t.pool.query("analyze");
  });
  after(async () => t?.drop());

  for (const [key, labels] of [["option:Color", ["Black"]], ["variant_metafield:custom.tags", Array.from({ length: ITEMS }, (_, i) => `tag-${i}`).sort()]] as const) {
    test(`${key} reads the values of the listed variants only`, async () => {
      const { db, seen } = explaining(t);
      const [filter] = await computeFilters(db, orgId, "CAD", { collection: { id: collectionId, sortOrder: "manual" }, filters: [] }, [{ key, position: 0, label: null }]);
      assert.deepEqual(filter.values.map((v) => v.label).sort(), labels);
      assert.deepEqual([...new Set(filter.values.map((v) => v.count))], [5]);
      // Finding the shop's rows may take one pass over them. Unpacking every variant's list would take ${ITEMS} rows for each product of the shop.
      assert.ok(seen.rows < 15 * PRODUCTS, `${seen.rows} rows examined for 5 of ${PRODUCTS} products`);
    });
  }

  test("a list value nothing lists is not read, even one that is not JSON", async () => {
    await t.db.update(s.metafields).set({ value: "not JSON" }).where(eq(s.metafields.ownerId, draftVariant));
    const [filter] = await computeFilters(t.db as never, orgId, "CAD", { filters: [] }, [{ key: "variant_metafield:custom.tags", position: 0, label: null }]);
    assert.equal(filter.values.length, ITEMS);
  });
});
