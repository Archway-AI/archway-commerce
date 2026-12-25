import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { seedShop } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { bundleComponents, inventoryLevels, locations, media, productOptions, productOptionValues, products, variantOptionValues, variants } from "../db/schema.ts";
import { createCatalogPort } from "./port.ts";

type PlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  Plans?: PlanNode[];
};

function flattenPlan(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(flattenPlan)];
}

test("productBatch avoids Seq Scans on cm__variant_option_values and cm__variants under FORCE RLS and preserves bundle, combined-listing, and extra-media parity", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "catalog_batch_perf");
  const shop = await seedShop(admin.db, { stockA: 10, stockB: 5 });
  const { orgId, locationId } = shop;

  const secondOnlineLoc = randomUUIDv7();
  const posOnlyLoc = randomUUIDv7();
  await admin.db.insert(locations).values([
    { orgId, id: secondOnlineLoc, name: "East Warehouse", active: true, fulfillsOnlineOrders: true },
    { orgId, id: posOnlyLoc, name: "POS", active: true, fulfillsOnlineOrders: false },
  ]);

  await admin.pool.query(`
    WITH p_seq AS (SELECT generate_series(1, 400) AS pn),
    p_ins AS (
      INSERT INTO base.cm__products (org_id, id, legacy_id, handle, title, description, vendor, product_type, status, published_at)
      SELECT $1, uuidv7(), 10000 + pn, 'batch-prod-' || pn, 'Batch Product ' || pn, 'Desc', 'Archway', 'Apparel', 'active', now() - interval '1 day'
      FROM p_seq RETURNING id, legacy_id
    ),
    p_n AS (SELECT id AS product_id, row_number() OVER (ORDER BY legacy_id) AS pn FROM p_ins),
    o_ins AS (
      INSERT INTO base.cm__product_options (org_id, id, legacy_id, product_id, name, position)
      SELECT $1, uuidv7(), 20000 + (pn - 1) * 2 + onum, product_id, CASE WHEN onum = 1 THEN 'Size' ELSE 'Color' END, onum
      FROM p_n CROSS JOIN (VALUES (1), (2)) o(onum)
      RETURNING id AS option_id, product_id, position
    ),
    ov_ins AS (
      INSERT INTO base.cm__product_option_values (org_id, id, legacy_id, option_id, name, position)
      SELECT $1, uuidv7(), 30000 + row_number() OVER (), option_id, CASE WHEN position = 1 THEN 'S' || vn ELSE 'C' || vn END, vn
      FROM o_ins CROSS JOIN (VALUES (1), (2)) ov(vn)
      RETURNING id AS ov_id, option_id, position
    ),
    v_ins AS (
      INSERT INTO base.cm__variants (org_id, id, legacy_id, product_id, title, sku, position, price_minor, currency)
      SELECT $1, uuidv7(), 40000 + (p_n.pn - 1) * 4 + vn, p_n.product_id, 'V' || vn, 'BSKU-' || p_n.pn || '-' || vn, vn, 2500, 'CAD'
      FROM p_n CROSS JOIN (VALUES (1), (2), (3), (4)) v(vn)
      RETURNING id AS variant_id, product_id, position
    ),
    vov_ins AS (
      INSERT INTO base.cm__variant_option_values (org_id, variant_id, option_id, option_value_id)
      SELECT $1, v.variant_id, o.option_id, ov.ov_id
      FROM v_ins v
      JOIN o_ins o ON o.product_id = v.product_id
      JOIN ov_ins ov ON ov.option_id = o.option_id AND ov.position = CASE WHEN o.position = 1 THEN 1 + ((v.position - 1) / 2) ELSE 1 + ((v.position - 1) % 2) END
    )
    INSERT INTO base.cm__inventory_levels (org_id, variant_id, location_id, on_hand)
    SELECT $1, variant_id, $2, 12 FROM v_ins
  `, [orgId, locationId]);

  const parentId = randomUUIDv7();
  const childId = randomUUIDv7();
  const donorProductId = randomUUIDv7();
  const externalSwatchMediaId = randomUUIDv7();
  const parentMediaId = randomUUIDv7();
  const bundleVarId = randomUUIDv7();
  const compVarId = randomUUIDv7();
  const parentOptId = randomUUIDv7();
  const parentOvId = randomUUIDv7();

  await admin.db.insert(products).values([
    { orgId, id: parentId, legacyId: 9001n, handle: "combo-parent", title: "Combo Parent", status: "active" },
    { orgId, id: childId, legacyId: 9002n, handle: "combo-child", title: "Combo Child", status: "active", combinedListingParentId: parentId },
    { orgId, id: donorProductId, legacyId: 9003n, handle: "media-donor", title: "Media Donor", status: "active" },
  ]);
  await admin.db.insert(media).values([
    { orgId, id: parentMediaId, legacyId: 9101n, imageLegacyId: 9101n, productId: parentId, position: 1, kind: "image", url: "https://cdn.test/parent.jpg", alt: "Parent" },
    { orgId, id: externalSwatchMediaId, legacyId: 9102n, imageLegacyId: 9102n, productId: donorProductId, position: 1, kind: "image", url: "https://cdn.test/swatch.jpg", alt: "Swatch" },
  ]);
  await admin.db.insert(productOptions).values({ orgId, id: parentOptId, legacyId: 9201n, productId: parentId, name: "Style", position: 1 });
  await admin.db.insert(productOptionValues).values({ orgId, id: parentOvId, legacyId: 9301n, optionId: parentOptId, name: "Bundle", position: 1, swatchMediaId: externalSwatchMediaId });
  await admin.db.insert(variants).values([
    { orgId, id: bundleVarId, legacyId: 9401n, productId: parentId, title: "Bundle Pack", position: 1, priceMinor: 4000n, currency: "CAD", mediaId: parentMediaId },
    { orgId, id: compVarId, legacyId: 9402n, productId: childId, title: "Component", position: 2, priceMinor: 2000n, currency: "CAD" },
  ]);
  await admin.db.insert(variantOptionValues).values({ orgId, variantId: bundleVarId, optionId: parentOptId, optionValueId: parentOvId });
  await admin.db.insert(bundleComponents).values({ orgId, bundleVariantId: bundleVarId, componentVariantId: compVarId, quantity: 2, position: 1 });
  await admin.db.insert(inventoryLevels).values([
    { orgId, variantId: compVarId, locationId, onHand: 4 },
    { orgId, variantId: compVarId, locationId: secondOnlineLoc, onHand: 3 },
    { orgId, variantId: compVarId, locationId: posOnlyLoc, onHand: 50 },
  ]);
  await admin.pool.query("analyze base.cm__products, base.cm__variants, base.cm__product_options, base.cm__product_option_values, base.cm__variant_option_values, base.cm__inventory_levels, base.cm__bundle_components, base.cm__media");

  const [parent] = await withOrg(orgId, () => createCatalogPort(app.db, orgId).products({ handles: ["combo-parent"] }));
  assert.ok(parent);
  assert.deepEqual(parent.variants.map((v) => v.legacyId), ["9401", "9402"]);
  const bundleVar = parent.variants[0]!;
  const compVar = parent.variants[1]!;
  assert.equal(bundleVar.sellable, 3, "bundle sellable uses floor((4 + 3) / 2) and ignores non-online POS location");
  assert.equal(bundleVar.available, true);
  assert.deepEqual(bundleVar.components, [{ variantId: compVarId, quantity: 2 }]);
  assert.equal(compVar.sellable, 7, "component sellable sums active online locations and ignores POS-only location");
  assert.deepEqual(compVar.groupedBy, [bundleVarId]);
  assert.equal(parent.media.map((m) => m.id).includes(parentMediaId), true);
  assert.equal(parent.extraMedia.some((m) => m.id === externalSwatchMediaId), true, "external swatch media is fetched cleanly");

  const { rows: sampleRows } = await admin.pool.query<{ id: string }>(
    "select id::text from base.cm__products where org_id = $1 and handle like 'batch-prod-%' order by legacy_id limit 12",
    [orgId],
  );
  const sampleIds = sampleRows.map((r) => r.id);

  // Capture the exact SQL emitted by productBatch (byIds) and EXPLAIN ANALYZE it under restricted FORCE RLS.
  let captured: { text: string; values: unknown[] } | undefined;
  const origQuery = pg.Client.prototype.query as (...args: unknown[]) => unknown;
  (pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown }).query = function (this: unknown, ...args: unknown[]) {
    const first = args[0] as { text?: string; values?: unknown[] } | string | undefined;
    const text = typeof first === "string" ? first : first?.text;
    const values = typeof first === "string" ? (args[1] as unknown[] | undefined) : first?.values;
    if (text && text.includes("from base.cm__variant_option_values")) {
      captured = { text, values: values ?? [] };
    }
    return origQuery.apply(this, args);
  };
  let batchProducts: Awaited<ReturnType<ReturnType<typeof createCatalogPort>["products"]>>;
  try {
    batchProducts = await withOrg(orgId, () => createCatalogPort(app.db, orgId).products({ ids: sampleIds }));
  } finally {
    (pg.Client.prototype as unknown as { query: unknown }).query = origQuery;
  }
  assert.equal(batchProducts.length, 12);
  assert.ok(captured, "captured productBatch SQL");

  const client = await app.pool.connect();
  try {
    await client.query("begin read only");
    await client.query("select set_config('app.org_id', $1, true)", [orgId]);
    const params = captured.values.length ? captured.values : [orgId, sampleIds, false];
    const plan = await client.query(`explain (analyze, format json) ${captured.text}`, params);
    const nodes = flattenPlan(plan.rows[0]["QUERY PLAN"][0].Plan);
    assert.ok(nodes.some((n) => n["Index Name"] === "cm__variant_option_values_value_ix"), JSON.stringify(nodes));
    assert.ok(!nodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "cm__variant_option_values"), JSON.stringify(nodes));
    assert.ok(!nodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "cm__variants"), JSON.stringify(nodes));
  } finally {
    await client.query("rollback");
    client.release();
  }
});
