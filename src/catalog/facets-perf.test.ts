import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { test } from "node:test";
import { sql } from "drizzle-orm";
import pg from "pg";
import { seedShop } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import {
  bundleComponents,
  collectionProducts,
  collections,
  inventoryLevels,
  locations,
  media,
  productOptions,
  productOptionValues,
  products,
  variantOptionValues,
  variants,
} from "../db/schema.ts";
import { variantAvailable, variantSellable } from "./batch.ts";
import { computeFilters } from "./facets.ts";
import { createCatalogPort } from "./port.ts";

type PlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Actual Loops"?: number;
  "Actual Rows"?: number;
  "Rows Removed by Filter"?: number;
  "Rows Removed by Join Filter"?: number;
  "Index Searches"?: number;
  Plans?: PlanNode[];
};

function flattenPlan(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(flattenPlan)];
}

async function captureSql<T>(fn: () => Promise<T>): Promise<{ result: T; statements: { text: string; values: unknown[] }[] }> {
  const statements: { text: string; values: unknown[] }[] = [];
  const origSubmit = pg.Query.prototype.submit;
  pg.Query.prototype.submit = function (this: { text?: string; values?: unknown[] }, conn: unknown) {
    if (typeof this.text === "string" && /^\s*(with|select)\b/i.test(this.text) && !/^select (set_config|not \(rolsuper)/i.test(this.text.trim())) {
      statements.push({ text: this.text, values: Array.isArray(this.values) ? this.values : [] });
    }
    return (origSubmit as (this: unknown, c: unknown) => unknown).call(this, conn);
  } as typeof pg.Query.prototype.submit;
  try {
    const result = await fn();
    return { result, statements };
  } finally {
    pg.Query.prototype.submit = origSubmit;
  }
}

async function explainRestricted(pool: pg.Pool, orgId: string, stmt: { text: string; values: unknown[] }): Promise<PlanNode[]> {
  const client = await pool.connect();
  try {
    await client.query("begin read only");
    await client.query("select set_config('app.org_id', $1, true)", [orgId]);
    const res = await client.query(`explain (analyze, buffers, format json) ${stmt.text}`, stmt.values);
    return flattenPlan(res.rows[0]["QUERY PLAN"][0].Plan as PlanNode);
  } finally {
    await client.query("rollback");
    client.release();
  }
}

test("facets and availability filter avoid per-variant location scans, inventory Cartesian loops, and option PK blowup under FORCE RLS", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "catalog_facets_perf");
  const shop = await seedShop(admin.db, { stockA: 10, stockB: 5 });
  const { orgId, locationId: mainLoc } = shop;

  const westLoc = randomUUIDv7();
  const closedLoc = randomUUIDv7();
  const posLoc = randomUUIDv7();
  await admin.db.insert(locations).values([
    { orgId, id: westLoc, name: "West Warehouse", active: true, fulfillsOnlineOrders: true },
    { orgId, id: closedLoc, name: "Closed Warehouse", active: true, fulfillsOnlineOrders: true },
    { orgId, id: posLoc, name: "Retail POS", active: true, fulfillsOnlineOrders: false },
  ]);

  const seedBulkShop = async (targetOrgId: string, activeLocs: string[], inactiveLoc: string | null, posOnlyLoc: string | null, count: number) => {
    await admin.pool.query(`
      WITH p_seq AS (SELECT generate_series(1, $2) AS pn),
      p_ins AS (
        INSERT INTO base.cm__products (org_id, id, legacy_id, handle, title, description, vendor, product_type, tags, status, published_at, search)
        SELECT $1, uuidv7(), 20000 + pn, 'fprod-' || pn,
          CASE WHEN pn % 5 = 0 THEN 'Canvas Shirt ' || pn ELSE 'Linen Shirt ' || pn END,
          'Everyday apparel ' || pn, 'Archway', 'Apparel', ARRAY['featured'], 'active', now() - interval '1 day',
          to_tsvector('simple', CASE WHEN pn % 5 = 0 THEN 'Canvas Shirt ' || pn ELSE 'Linen Shirt ' || pn END)
        FROM p_seq RETURNING id, legacy_id
      ),
      p_n AS (SELECT id AS product_id, row_number() OVER (ORDER BY legacy_id) AS pn FROM p_ins),
      o_ins AS (
        INSERT INTO base.cm__product_options (org_id, id, legacy_id, product_id, name, position)
        SELECT $1, uuidv7(), 40000 + (pn - 1) * 2 + onum, product_id, CASE WHEN onum = 1 THEN 'Size' ELSE 'Color' END, onum
        FROM p_n CROSS JOIN (VALUES (1), (2)) o(onum)
        RETURNING id AS option_id, product_id, position
      ),
      ov_ins AS (
        INSERT INTO base.cm__product_option_values (org_id, id, legacy_id, option_id, name, position, swatch_color)
        SELECT $1, uuidv7(), 60000 + row_number() OVER (), option_id,
          CASE WHEN position = 1 THEN (CASE WHEN vn = 1 THEN 'S' ELSE 'M' END) ELSE (CASE WHEN vn = 1 THEN 'Black' ELSE 'Ivory' END) END,
          vn,
          CASE WHEN position = 2 THEN (CASE WHEN vn = 1 THEN '#111111' ELSE '#f5f5f0' END) ELSE NULL END
        FROM o_ins CROSS JOIN (VALUES (1), (2)) ov(vn)
        RETURNING id AS ov_id, option_id, position
      ),
      v_ins AS (
        INSERT INTO base.cm__variants (org_id, id, legacy_id, product_id, title, sku, position, price_minor, currency, inventory_policy, inventory_tracked)
        SELECT $1, uuidv7(), 80000 + (p_n.pn - 1) * 4 + vn, p_n.product_id, 'V' || vn, 'FSKU-' || p_n.pn || '-' || vn, vn,
          2500 + (p_n.pn % 8) * 500, 'CAD',
          CASE WHEN p_n.pn % 23 = 0 THEN 'continue' ELSE 'deny' END,
          CASE WHEN p_n.pn % 29 = 0 THEN false ELSE true END
        FROM p_n CROSS JOIN (VALUES (1), (2), (3), (4)) v(vn)
        RETURNING id AS variant_id, product_id, position, legacy_id
      ),
      vov_ins AS (
        INSERT INTO base.cm__variant_option_values (org_id, variant_id, option_id, option_value_id)
        SELECT $1, v.variant_id, o.option_id, ov.ov_id
        FROM v_ins v
        JOIN o_ins o ON o.product_id = v.product_id
        JOIN ov_ins ov ON ov.option_id = o.option_id AND ov.position = CASE WHEN o.position = 1 THEN 1 + ((v.position - 1) / 2) ELSE 1 + ((v.position - 1) % 2) END
      )
      INSERT INTO base.cm__inventory_levels (org_id, variant_id, location_id, on_hand, committed, reserved)
      SELECT $1, v.variant_id, loc.id,
        CASE
          WHEN loc.id = $4::uuid OR loc.id = $5::uuid THEN 50
          WHEN v.legacy_id % 7 = 0 THEN 0
          ELSE 12
        END,
        0, 0
      FROM v_ins v
      CROSS JOIN unnest($3::uuid[]) AS loc(id)
    `, [targetOrgId, count, [...activeLocs, ...(inactiveLoc ? [inactiveLoc] : []), ...(posOnlyLoc ? [posOnlyLoc] : [])], inactiveLoc, posOnlyLoc]);
  };

  // Seed 450 products in the target shop and 450 in a second shop so multi-tenant RLS and org predicates are exercised.
  await seedBulkShop(orgId, [mainLoc, westLoc], closedLoc, posLoc, 450);
  const noiseShop = await seedShop(admin.db, { stockA: 20, stockB: 20 });
  await seedBulkShop(noiseShop.orgId, [noiseShop.locationId], null, null, 450);

  // Add edge-case products: combined listing (sold-out parent + in-stock child), bundle, swatch image, and POS/inactive-only stock.
  const parentId = randomUUIDv7();
  const childId = randomUUIDv7();
  const posOnlyProdId = randomUUIDv7();
  const closedOnlyProdId = randomUUIDv7();
  const bundleProdId = randomUUIDv7();
  const compProdId = randomUUIDv7();
  await admin.db.insert(products).values([
    { orgId, id: parentId, legacyId: 99001n, handle: "combo-parent", title: "Canvas Combo Parent", status: "active" },
    { orgId, id: childId, legacyId: 99002n, handle: "combo-child", title: "Combo Child", status: "active", combinedListingParentId: parentId },
    { orgId, id: posOnlyProdId, legacyId: 99003n, handle: "pos-only", title: "POS Only", status: "active" },
    { orgId, id: closedOnlyProdId, legacyId: 99004n, handle: "closed-only", title: "Closed Only", status: "active" },
    { orgId, id: bundleProdId, legacyId: 99005n, handle: "bundle-prod", title: "Canvas Bundle", status: "active" },
    { orgId, id: compProdId, legacyId: 99006n, handle: "bundle-comp", title: "Bundle Component", status: "active" },
  ]);

  const swatchImgId = randomUUIDv7();
  const swatchVidId = randomUUIDv7();
  await admin.db.insert(media).values([
    { orgId, id: swatchImgId, legacyId: 99101n, imageLegacyId: 99101n, productId: parentId, position: 1, kind: "image", url: "https://cdn.test/swatch-teal.jpg", alt: "Teal" },
    { orgId, id: swatchVidId, legacyId: 99102n, imageLegacyId: 99102n, productId: parentId, position: 2, kind: "video", url: "https://cdn.test/swatch-vid.mp4", alt: "Video" },
  ]);

  const parentColorOpt = randomUUIDv7();
  const childColorOpt = randomUUIDv7();
  const parentColorOv = randomUUIDv7();
  const childColorOv = randomUUIDv7();
  await admin.db.insert(productOptions).values([
    { orgId, id: parentColorOpt, legacyId: 99201n, productId: parentId, name: "Color", position: 1 },
    { orgId, id: childColorOpt, legacyId: 99202n, productId: childId, name: "color", position: 1 },
  ]);
  await admin.db.insert(productOptionValues).values([
    { orgId, id: parentColorOv, legacyId: 99301n, optionId: parentColorOpt, name: "Teal", position: 1, swatchColor: "#008080", swatchMediaId: swatchImgId },
    { orgId, id: childColorOv, legacyId: 99302n, optionId: childColorOpt, name: "Plum", position: 2, swatchColor: null, swatchMediaId: swatchVidId },
  ]);

  const parentVar = randomUUIDv7();
  const childVar = randomUUIDv7();
  const posVar = randomUUIDv7();
  const closedVar = randomUUIDv7();
  const bundleVar = randomUUIDv7();
  const compVar = randomUUIDv7();
  await admin.db.insert(variants).values([
    { orgId, id: parentVar, legacyId: 99401n, productId: parentId, title: "Teal", position: 1, priceMinor: 3000n, currency: "CAD" },
    { orgId, id: childVar, legacyId: 99402n, productId: childId, title: "Plum", position: 1, priceMinor: 9500n, currency: "CAD" },
    { orgId, id: posVar, legacyId: 99403n, productId: posOnlyProdId, title: "POS", position: 1, priceMinor: 1500n, currency: "CAD" },
    { orgId, id: closedVar, legacyId: 99404n, productId: closedOnlyProdId, title: "Closed", position: 1, priceMinor: 1500n, currency: "CAD" },
    { orgId, id: bundleVar, legacyId: 99405n, productId: bundleProdId, title: "Pack", position: 1, priceMinor: 5000n, currency: "CAD" },
    { orgId, id: compVar, legacyId: 99406n, productId: compProdId, title: "Part", position: 1, priceMinor: 2000n, currency: "CAD" },
  ]);
  await admin.db.insert(variantOptionValues).values([
    { orgId, variantId: parentVar, optionId: parentColorOpt, optionValueId: parentColorOv },
    { orgId, variantId: childVar, optionId: childColorOpt, optionValueId: childColorOv },
  ]);
  await admin.db.insert(bundleComponents).values({ orgId, bundleVariantId: bundleVar, componentVariantId: compVar, quantity: 3, position: 1 });
  await admin.db.insert(inventoryLevels).values([
    { orgId, variantId: parentVar, locationId: mainLoc, onHand: 0 },
    { orgId, variantId: childVar, locationId: westLoc, onHand: 4 },
    { orgId, variantId: posVar, locationId: posLoc, onHand: 99 },
    { orgId, variantId: closedVar, locationId: closedLoc, onHand: 99 },
    // Bundle's own stock is ignored; component only has 2 online units (need 3) plus 50 POS units -> bundle is unavailable.
    { orgId, variantId: bundleVar, locationId: mainLoc, onHand: 99 },
    { orgId, variantId: compVar, locationId: mainLoc, onHand: 1 },
    { orgId, variantId: compVar, locationId: westLoc, onHand: 1 },
    { orgId, variantId: compVar, locationId: posLoc, onHand: 50 },
  ]);
  await admin.pool.query("update base.cm__locations set active = false where org_id = $1 and id = $2", [orgId, closedLoc]);

  // Create a 5-product collection (few branch) and a 75-product collection.
  const collFewId = randomUUIDv7();
  const coll75Id = randomUUIDv7();
  await admin.db.insert(collections).values([
    { orgId, id: collFewId, legacyId: 99501n, handle: "few-col", title: "Few Collection" },
    { orgId, id: coll75Id, legacyId: 99502n, handle: "mid-col", title: "Mid Collection" },
  ]);
  const { rows: bulkProds } = await admin.pool.query<{ id: string }>(
    "select id::text from base.cm__products where org_id = $1 and handle like 'fprod-%' order by legacy_id limit 73",
    [orgId],
  );
  await admin.db.insert(collectionProducts).values([
    { orgId, collectionId: collFewId, productId: parentId, position: 0 },
    { orgId, collectionId: collFewId, productId: posOnlyProdId, position: 1 },
    { orgId, collectionId: collFewId, productId: bundleProdId, position: 2 },
    ...bulkProds.slice(0, 2).map((p, i) => ({ orgId, collectionId: collFewId, productId: p.id, position: i + 3 })),
    { orgId, collectionId: coll75Id, productId: parentId, position: 0 },
    { orgId, collectionId: coll75Id, productId: bundleProdId, position: 1 },
    ...bulkProds.map((p, i) => ({ orgId, collectionId: coll75Id, productId: p.id, position: i + 2 })),
  ]);

  await admin.pool.query("analyze base.cm__products, base.cm__variants, base.cm__product_options, base.cm__product_option_values, base.cm__variant_option_values, base.cm__inventory_levels, base.cm__locations, base.cm__bundle_components, base.cm__collection_products, base.cm__media");

  // 1. Exact parity between variantSellable(orgId)/variantAvailable(orgId) and base.cm__variant_sellable under FORCE RLS.
  const parityRows = await withOrg(orgId, async () =>
    (await app.db.execute<{ handle: string; fn_sellable: string; inline_sellable: string; fn_avail: boolean; inline_avail: boolean }>(sql`
      select p.handle, base.cm__variant_sellable(v.org_id, v.id)::text as fn_sellable, ${variantSellable(orgId)}::text as inline_sellable,
        (v.inventory_policy = 'continue' or not v.inventory_tracked or base.cm__variant_sellable(v.org_id, v.id) > 0) as fn_avail,
        ${variantAvailable(orgId)} as inline_avail
      from base.cm__variants v join base.cm__products p on p.org_id = v.org_id and p.id = v.product_id
      where v.org_id = ${orgId}`)).rows);
  assert.ok(parityRows.length >= 1806);
  for (const r of parityRows) {
    assert.deepEqual([r.handle, r.inline_sellable, r.inline_avail], [r.handle, r.fn_sellable, r.fn_avail]);
  }
  const byHandle = new Map(parityRows.map((r) => [r.handle, r.inline_avail]));
  assert.equal(byHandle.get("pos-only"), false);
  assert.equal(byHandle.get("closed-only"), false);
  assert.equal(byHandle.get("bundle-prod"), false);
  assert.equal(byHandle.get("bundle-comp"), true);

  // 2. Plan check on listWindow(available: true): cm__locations is hoisted into an InitPlan (scanned at most once per subplan, not per product/variant).
  const port = createCatalogPort(app.db, orgId);
  const { result: listRes, statements: listStmts } = await captureSql(() =>
    withOrg(orgId, () => port.listWindow({ collection: { id: coll75Id, sortOrder: "manual" }, filters: [{ available: true }] }, { take: "start", count: 24 })));
  assert.ok((listRes.total ?? 0) > 0);
  const listStmt = listStmts.find((s) => s.text.includes("cm__inventory_levels"));
  assert.ok(listStmt, "captured availability-filtered listWindow SQL");
  const listNodes = await explainRestricted(app.pool, orgId, listStmt);
  const listLocScans = listNodes.filter((n) => n["Relation Name"] === "cm__locations");
  assert.ok(listLocScans.length > 0, "expected cm__locations InitPlan scan");
  for (const locNode of listLocScans) {
    assert.ok((locNode["Actual Loops"] ?? 0) <= 1, `cm__locations must not run per variant/product (loops=${locNode["Actual Loops"]})`);
  }

  // 3. Exact parity + plan checks on computeFilters across small collection (few branch) and whole shop (many branch).
  const settings = [
    { key: "availability", label: null, position: 0 },
    { key: "price", label: null, position: 1 },
    { key: "option:Size", label: "Size", position: 2 },
    { key: "option:Color", label: "Color", position: 3 },
  ];

  // Whole-shop facets (450+ products -> > 600 distinct option choices -> hits `many` branch).
  const { result: allFilters, statements: allStmts } = await captureSql(() =>
    withOrg(orgId, () => computeFilters(app.db, orgId, "CAD", { filters: [] }, settings)));

  // Reference availability & price counts via base.cm__variant_sellable.
  const { rows: [refAll] } = await admin.pool.query<{ yes: number; no: number; max: string }>(`
    with listed as (
      select p.id as pid, v.price_minor,
        (v.inventory_policy = 'continue' or not v.inventory_tracked or base.cm__variant_sellable(v.org_id, v.id) > 0) as ok
      from base.cm__products p
      join base.cm__variants v on v.org_id = p.org_id and v.product_id = any (array(
        select p.id union all select c.id from base.cm__products c where c.org_id = p.org_id and c.combined_listing_parent_id = p.id))
      where p.org_id = $1 and p.status = 'active' and (p.published_at is null or p.published_at <= now())
    ), per_p as (
      select pid, bool_or(ok) as yes, bool_or(not ok) as no, max(price_minor) as max from listed group by pid
    )
    select count(*) filter (where yes)::int as yes, count(*) filter (where no)::int as no, max(max)::text as max from per_p
  `, [orgId]);
  const availFilter = allFilters.find((f) => f.id === "filter.v.availability")!;
  assert.deepEqual(availFilter.values.map((v) => v.count), [refAll.yes, refAll.no]);
  const priceFilter = allFilters.find((f) => f.id === "filter.v.price")!;
  assert.equal(JSON.parse(priceFilter.values[0].input).price.max, Number(refAll.max) / 100);

  // Verify swatch parity on Color (Teal has image swatch; Plum's video media is ignored; Black/Ivory have color swatches).
  const colorFilter = allFilters.find((f) => f.id === "filter.v.option.color")!;
  assert.equal(colorFilter.presentation, "SWATCH");
  const teal = colorFilter.values.find((v) => v.label === "Teal")!;
  assert.equal(teal.count, 1);
  assert.equal(teal.swatch?.color, "#008080");
  assert.ok(teal.swatch?.image && (teal.swatch.image as { image: { url: string } }).image.url === "https://cdn.test/swatch-teal.jpg");
  const plum = colorFilter.values.find((v) => v.label === "Plum")!;
  assert.equal(plum.count, 2, "child counts both itself and its combined-listing parent");
  assert.equal(plum.swatch, null, "non-image swatch media is ignored");

  // Plan check: whole-shop availabilityCounts never Cartesian-multiplies cm__inventory_levels across locations.
  const availAllStmt = allStmts.find((s) => s.text.includes("cm__inventory_levels"));
  assert.ok(availAllStmt);
  const availAllNodes = await explainRestricted(app.pool, orgId, availAllStmt);
  const invSearchesAll = availAllNodes
    .filter((n) => n["Relation Name"] === "cm__inventory_levels")
    .reduce((sum, n) => sum + (n["Index Searches"] ?? 0), 0);
  assert.ok(invSearchesAll < 200, `expected single-pass inventory scan on whole-shop availabilityCounts, got ${invSearchesAll} index searches`);

  // Plan check: whole-shop option:Size avoids per-row PK lookup blowup on cm__product_option_values and avoids cm__media probes when swatch_media_id is null.
  const sizeAllStmt = allStmts.find((s) => s.text.includes("cm__product_option_values") && s.values.includes("Size"));
  assert.ok(sizeAllStmt);
  const sizeAllNodes = await explainRestricted(app.pool, orgId, sizeAllStmt);
  const ovAllSearches = sizeAllNodes
    .filter((n) => n["Relation Name"] === "cm__product_option_values")
    .reduce((sum, n) => sum + (n["Index Searches"] ?? 0), 0);
  assert.ok(ovAllSearches < 50, `expected hash-joined whole-shop option facet, got ${ovAllSearches} index searches on cm__product_option_values`);
  const mediaAllSearches = sizeAllNodes
    .filter((n) => n["Relation Name"] === "cm__media")
    .reduce((sum, n) => sum + (n["Index Searches"] ?? 0), 0);
  assert.equal(mediaAllSearches, 0, "option without image swatches must not probe cm__media");

  // Plan check: 5-product collection option:Color uses the `few` PK-probe branch and never scans the shop's options/values.
  const { result: fewFilters, statements: fewStmts } = await captureSql(() =>
    withOrg(orgId, () => computeFilters(app.db, orgId, "CAD", { collection: { id: collFewId, sortOrder: "manual" }, filters: [] }, [
      { key: "option:Color", label: "Color", position: 0 },
    ])));
  const fewColor = fewFilters.find((f) => f.id === "filter.v.option.color")!;
  assert.deepEqual(fewColor.values.map((v) => [v.label, v.count]).sort(), [["Black", 2], ["Ivory", 2], ["Plum", 1], ["Teal", 1]]);
  const fewOptStmt = fewStmts.find((s) => s.text.includes("cm__product_option_values"));
  assert.ok(fewOptStmt);
  const fewOptNodes = await explainRestricted(app.pool, orgId, fewOptStmt);
  const fewOptRowsRead = fewOptNodes
    .filter((n) => n["Relation Name"] === "cm__product_options" || n["Relation Name"] === "cm__product_option_values")
    .reduce((sum, n) => sum + ((n["Actual Rows"] ?? 0) + (n["Rows Removed by Filter"] ?? 0)) * (n["Actual Loops"] ?? 1), 0);
  assert.ok(fewOptRowsRead <= 40, `5-product collection must probe options by PK, not scan the shop (read ${fewOptRowsRead} rows)`);
});
