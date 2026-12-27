// Regression guards for cart item reads (src/cart/store.ts) and checkout catalog/page reads
// (src/checkout/analytics-data.ts, src/checkout/page-data.ts) under FORCE ROW LEVEL SECURITY:
// 1. Hot statements cache PostgreSQL generic plans under ARCHWAY_PG_PREPARED=1 (plan_cache_mode = auto).
// 2. Generic plans avoid Seq Scans on catalog, media, cart, checkout, and inventory tables.
// 3. All fast paths (saved, one, create-one, many, small <= 4, array > 4) preserve exact output parity
//    across both unnamed and named modes.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { checkoutCatalog } from "../checkout/analytics-data.ts";
import { readPageShop } from "../checkout/page-data.ts";
import { loadCartItems, loadCheckoutItems, loadNewCartItems } from "./store.ts";

type PlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  Plans?: PlanNode[];
};

const BIG_TABLES = new Set([
  "cm__variants",
  "cm__products",
  "cm__media",
  "cm__cart_lines",
  "cm__checkouts",
  "cm__inventory_levels",
  "cm__inventory_reservations",
]);

function bigSeqScans(plan: PlanNode): string[] {
  const found: string[] = [];
  if (plan["Node Type"] === "Seq Scan" && plan["Relation Name"] && BIG_TABLES.has(plan["Relation Name"])) {
    found.push(plan["Relation Name"]);
  }
  for (const child of plan.Plans ?? []) found.push(...bigSeqScans(child));
  return found;
}

const sortVariants = <T extends { id: string }>(xs: T[]) => [...xs].sort((a, b) => a.id.localeCompare(b.id));

test("cart items and checkout page/catalog reads cache generic plans without catalog Seq Scans and preserve parity under forced RLS", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "cart_item_perf", { max: 1 });
  const orgId = randomUUID();
  const locOnline1 = randomUUID();
  const locOnline2 = randomUUID();
  const locPosOnly = randomUUID();

  await admin.pool.query("insert into base.orgs (id, name) values ($1, 'PerfShop')", [orgId]);
  await admin.pool.query(
    "insert into base.cm__shops (org_id, name, currency, country, storefront_token_sha256) values ($1, 'PerfShop', 'USD', 'US', 'perf_tok_sha')",
    [orgId],
  );
  await admin.pool.query(
    `insert into base.cm__locations (org_id, id, name, active, fulfills_online_orders, is_default, fulfillment_priority)
     values ($1, $2, 'Main', true, true, true, 1), ($1, $3, 'West', true, true, false, 2), ($1, $4, 'POS', true, false, false, 3)`,
    [orgId, locOnline1, locOnline2, locPosOnly],
  );

  const collIds = Array.from({ length: 20 }, () => randomUUID());
  await admin.pool.query(
    `insert into base.cm__collections (org_id, id, legacy_id, handle, title)
     select $1, id, 2000 + ord, 'col-' || ord, 'Collection ' || ord
     from unnest($2::uuid[]) with ordinality t(id, ord)`,
    [orgId, collIds],
  );

  const prodIds = Array.from({ length: 500 }, () => randomUUID());
  await admin.pool.query(
    `insert into base.cm__products (org_id, id, legacy_id, handle, title, vendor, product_type, status)
     select $1, id, 100000 + ord, 'prod-' || ord, 'Product ' || ord, 'Archway', 'Apparel', 'active'
     from unnest($2::uuid[]) with ordinality t(id, ord)`,
    [orgId, prodIds],
  );

  await admin.pool.query(
    `insert into base.cm__product_options (org_id, id, legacy_id, product_id, name, position)
     select $1, gen_random_uuid(), 200000 + row_number() over (), p.id, opt.name, opt.pos
     from base.cm__products p cross join (values ('Size', 1), ('Color', 2)) opt(name, pos)
     where p.org_id = $1`,
    [orgId],
  );
  await admin.pool.query(
    `insert into base.cm__product_option_values (org_id, id, legacy_id, option_id, name, position)
     select $1, gen_random_uuid(), 250000 + row_number() over (), o.id, v.name, v.pos
     from base.cm__product_options o cross join (values ('A', 1), ('B', 2)) v(name, pos)
     where o.org_id = $1`,
    [orgId],
  );

  // Include regular images, videos without preview_url (legacy_id % 10 = 0, % 20 != 0), and videos with preview_url (% 20 = 0).
  await admin.pool.query(
    `insert into base.cm__media (org_id, id, legacy_id, image_legacy_id, product_id, url, alt, width, height, position, kind, preview_url, preview_width, preview_height)
     select $1, gen_random_uuid(), 300000 + row_number() over (), 400000 + row_number() over (), p.id,
       'https://cdn.example/' || p.handle || '-' || m.pos || '.jpg', 'alt-' || m.pos, 800, 800, m.pos,
       case when m.pos = 1 and (p.legacy_id % 10 = 0) then 'video' else 'image' end,
       case when m.pos = 1 and (p.legacy_id % 20 = 0) then 'https://cdn.example/prev-' || p.handle || '.jpg' else null end,
       case when m.pos = 1 and (p.legacy_id % 20 = 0) then 640 else null end,
       case when m.pos = 1 and (p.legacy_id % 20 = 0) then 480 else null end
     from base.cm__products p cross join (values (1), (2), (3)) m(pos)
     where p.org_id = $1`,
    [orgId],
  );

  const vRes = await admin.pool.query<{ id: string; legacy_id: string; product_id: string; media_id: string | null }>(
    `with pmedia as (
       select distinct on (product_id) product_id, id as media_id
       from base.cm__media where org_id = $1 order by product_id, position
     ), ordered as (
       select p.id as product_id, p.legacy_id as p_legacy, pm.media_id, g
       from base.cm__products p join pmedia pm on pm.product_id = p.id cross join generate_series(1, 4) g
       where p.org_id = $1
       order by p.legacy_id, g
     )
     insert into base.cm__variants (org_id, id, legacy_id, product_id, title, sku, position, price_minor, currency, media_id)
     select $1, gen_random_uuid(), 500000 + row_number() over (), o.product_id, 'Var ' || o.g, 'SKU-' || o.p_legacy || '-' || o.g, o.g, 2500, 'USD',
       case when o.g <= 2 then o.media_id else null end
     from ordered o
     returning id, legacy_id::text as legacy_id, product_id, media_id`,
    [orgId],
  );
  const variants = vRes.rows;
  const varIds = variants.map((v) => v.id);

  await admin.pool.query(
    `with opts as (
       select o.product_id, o.id as option_id, o.position as opt_pos, array_agg(ov.id order by ov.position) as vals
       from base.cm__product_options o
       join base.cm__product_option_values ov on ov.org_id = o.org_id and ov.option_id = o.id
       where o.org_id = $1 group by o.product_id, o.id, o.position
     )
     insert into base.cm__variant_option_values (org_id, variant_id, option_id, option_value_id)
     select $1, v.id, o.option_id, o.vals[1 + (((v.position - 1) / (case when o.opt_pos = 1 then 2 else 1 end)) % 2)]
     from base.cm__variants v join opts o on o.product_id = v.product_id
     where v.org_id = $1`,
    [orgId],
  );

  await admin.pool.query(
    `insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand, committed, reserved)
     select $1, v.id, loc.id, 50, 2, 3
     from base.cm__variants v cross join (values ($2::uuid), ($3::uuid), ($4::uuid)) loc(id)
     where v.org_id = $1`,
    [orgId, locOnline1, locOnline2, locPosOnly],
  );

  await admin.pool.query(
    `insert into base.cm__collection_products (org_id, collection_id, product_id, position)
     select $1, ($2::uuid[])[1 + ((p.legacy_id + c.k) % 20)], p.id, p.legacy_id::int
     from base.cm__products p cross join (values (0), (7)) c(k)
     where p.org_id = $1 on conflict do nothing`,
    [orgId, collIds],
  );

  await admin.pool.query(
    `insert into base.cm__bundle_components (org_id, bundle_variant_id, component_variant_id, quantity, position)
     select $1, ($2::uuid[])[b], ($2::uuid[])[20 + b * 2 + k], 2, k
     from generate_series(1, 10) b cross join (values (0), (1)) c(k)`,
    [orgId, varIds],
  );

  const cartRes = await admin.pool.query<{ id: string; status: string }>(
    `insert into base.cm__carts (org_id, id, token, key_sha256, currency, status)
     select $1, gen_random_uuid(), 'tok_' || g, 'key_' || g, 'USD',
       case when g <= 20 then 'checking_out' when g <= 180 then 'completed' else 'open' end
     from generate_series(1, 200) g
     returning id, status`,
    [orgId],
  );
  const openCarts = cartRes.rows.filter((r) => r.status === "open").map((r) => r.id);
  const coCarts = cartRes.rows.filter((r) => r.status === "checking_out").map((r) => r.id);

  await admin.pool.query(
    `with cs as (select id, row_number() over () as rn from base.cm__carts where org_id = $1)
     insert into base.cm__cart_lines (org_id, id, cart_id, variant_id, quantity, position)
     select $1, gen_random_uuid(), cs.id, ($2::uuid[])[1 + ((cs.rn * 3 + k) % 2000)], 1, k
     from cs cross join (values (1), (2)) l(k)`,
    [orgId, varIds],
  );

  await admin.pool.query(
    `with cs as (select id, status from base.cm__carts where org_id = $1)
     insert into base.cm__checkouts (org_id, id, cart_id, cart_version, status, currency, subtotal_minor, discount_minor, shipping_minor, tax_minor, total_minor, lines, expires_at)
     select $1, gen_random_uuid(), cs.id, 1,
       case when cs.status = 'checking_out' then 'open' else 'completed' end,
       'USD', 5000, 0, 0, 0, 5000, '[]'::jsonb, now() + interval '30 minutes'
     from cs`,
    [orgId],
  );

  // Give the held checkout only its explicit reservation below. Random background
  // reservations can otherwise add a unit back to the unrelated stock assertion.
  const heldCartId = coCarts[0];
  await admin.pool.query(
    `insert into base.cm__inventory_reservations (org_id, id, checkout_id, variant_id, location_id, quantity, status, expires_at)
     select $1, gen_random_uuid(), co.id, ($2::uuid[])[1 + ((row_number() over () + k) % 2000)], $3, 1,
       case when co.status = 'open' then 'active' else 'consumed' end,
       now() + interval '30 minutes'
     from base.cm__checkouts co cross join (values (0), (1), (2)) r(k)
     where co.org_id = $1 and co.cart_id <> $4 on conflict do nothing`,
    [orgId, varIds, locOnline1, heldCartId],
  );

  // Set up deterministic carts: empty, checking_out with active reservation, and mixed bundle/video/null-media.
  const emptyCartId = openCarts[0];
  const mixedCartId = openCarts[1];
  const regularIdx = 48; // product 100013 (regular image), g = 1 -> own image
  const nullMediaIdx = 54; // product 100014 (regular image), g = 3 -> media_id = null -> fallback to product image
  const bundleIdx = 0; // bundle with 2 components
  const videoNoPreviewIdx = 36; // product 100010 (% 10 = 0, % 20 != 0), g = 1 -> video without preview -> fallback to pos-2 image
  const videoWithPreviewIdx = 76; // product 100020 (% 20 = 0), g = 1 -> video with preview_url

  await admin.pool.query("delete from base.cm__cart_lines where org_id = $1 and cart_id = any($2::uuid[])", [
    orgId, [emptyCartId, heldCartId, mixedCartId],
  ]);
  await admin.pool.query(
    `insert into base.cm__cart_lines (org_id, id, cart_id, variant_id, quantity, position)
     values ($1, gen_random_uuid(), $2, $3, 2, 1), ($1, gen_random_uuid(), $4, $5, 1, 1),
       ($1, gen_random_uuid(), $4, $6, 1, 2), ($1, gen_random_uuid(), $4, $7, 1, 3), ($1, gen_random_uuid(), $4, $8, 1, 4)`,
    [orgId, heldCartId, varIds[regularIdx], mixedCartId, varIds[bundleIdx], varIds[nullMediaIdx], varIds[videoNoPreviewIdx], varIds[videoWithPreviewIdx]],
  );
  const { rows: [heldCo] } = await admin.pool.query<{ id: string }>(
    "select id from base.cm__checkouts where org_id = $1 and cart_id = $2 and status = 'open'",
    [orgId, heldCartId],
  );
  await admin.pool.query(
    `insert into base.cm__inventory_reservations (org_id, id, checkout_id, variant_id, location_id, quantity, status, expires_at)
     values ($1, gen_random_uuid(), $2, $3, $4, 4, 'active', now() + interval '30 minutes')
     on conflict (org_id, checkout_id, variant_id, location_id) do update set quantity = 4, status = 'active'`,
    [orgId, heldCo.id, varIds[regularIdx], locOnline1],
  );
  await admin.pool.query("analyze");

  const savedEnv = { prepared: process.env.ARCHWAY_PG_PREPARED, pgbouncer: process.env.ARCHWAY_PG_PGBOUNCER_TRANSACTION };
  const restore = (k: string, v: string | undefined) => (v === undefined ? delete process.env[k] : (process.env[k] = v));
  t.after(() => {
    restore("ARCHWAY_PG_PREPARED", savedEnv.prepared);
    restore("ARCHWAY_PG_PGBOUNCER_TRANSACTION", savedEnv.pgbouncer);
  });

  // 1. Functional parity in both unnamed and named modes under restricted RLS role.
  for (const [mode, prep] of [["unnamed", undefined], ["named", "1"]] as const) {
    restore("ARCHWAY_PG_PREPARED", prep);
    restore("ARCHWAY_PG_PGBOUNCER_TRANSACTION", undefined);

    await withTx(app.db, async (tx) => {
      // Empty new cart skips DB completely.
      const emptyNew = await loadNewCartItems(tx, orgId, randomUUID(), []);
      assert.deepEqual(emptyNew, { lines: [], variants: [] }, `${mode}: empty new cart`);

      // New-cart single variant matches loadCartItems on an empty persisted cart across all media/bundle shapes.
      for (const idx of [regularIdx, nullMediaIdx, bundleIdx, videoNoPreviewIdx, videoWithPreviewIdx]) {
        const legacyId = variants[idx].legacy_id;
        const viaNew = await loadNewCartItems(tx, orgId, randomUUID(), [legacyId, legacyId]);
        const viaCart = await loadCartItems(tx, orgId, emptyCartId, [legacyId]);
        assert.deepEqual(viaNew, viaCart, `${mode}: createOne parity idx=${idx}`);
        assert.equal(viaNew.variants.length, 1, `${mode}: single variant returned`);
        assert.equal(viaNew.variants[0].collectionIds.length, 2, `${mode}: collections loaded`);
        assert.equal(viaNew.variants[0].collectionGids?.length, 2, `${mode}: collection GIDs loaded`);
      }

      // Online locations have 2 * (50 - 2 - 3) = 90; POS-only location is excluded; held checkout adds back 4 -> 94.
      const heldSaved = await loadCartItems(tx, orgId, heldCartId, []);
      assert.equal(heldSaved.variants[0].available, "94", `${mode}: held reservation added back (saved)`);
      const heldOne = await loadCartItems(tx, orgId, heldCartId, [variants[nullMediaIdx].legacy_id]);
      assert.equal(heldOne.variants.find((v) => v.id === varIds[regularIdx])?.available, "94", `${mode}: held reservation added back (one)`);
      assert.equal(heldOne.variants.find((v) => v.id === varIds[nullMediaIdx])?.available, "90", `${mode}: online-only stock for other variant`);

      // Mixed cart: video without preview falls back to position-2 image, video with preview uses preview_url, bundle has components.
      const mixed = await loadCartItems(tx, orgId, mixedCartId, []);
      const byId = new Map(mixed.variants.map((v) => [v.id, v]));
      assert.equal(byId.get(varIds[bundleIdx])?.components.length, 2, `${mode}: bundle components`);
      assert.match(byId.get(varIds[videoNoPreviewIdx])?.image?.url ?? "", /-2\.jpg$/, `${mode}: video without preview falls back to image`);
      assert.match(byId.get(varIds[videoWithPreviewIdx])?.image?.url ?? "", /prev-/, `${mode}: video with preview uses preview_url`);
      assert.match(byId.get(varIds[nullMediaIdx])?.image?.url ?? "", /-1\.jpg$/, `${mode}: null media_id falls back to product image`);

      // Checkout items preserve hasComponents and collection arrays.
      const coItems = await loadCheckoutItems(tx, orgId, mixedCartId);
      assert.equal(coItems.lines.length, 4, `${mode}: checkout lines`);
      assert.equal(coItems.variants.find((v) => v.id === varIds[bundleIdx])?.hasComponents, true, `${mode}: bundle hasComponents`);
      assert.equal(coItems.variants.find((v) => v.id === varIds[nullMediaIdx])?.hasComponents, false, `${mode}: regular hasComponents`);
      assert.equal(sortVariants(coItems.variants).every((v) => v.collectionIds.length === 2 && v.collectionGids?.length === 2), true, `${mode}: checkout collections`);
    }, { orgId });

    // Checkout catalog & readPageShop parity across 0, 1, 4 (small path), and 5 (array fallback) lines, plus deleted variant fallback.
    const fiveIdxs = [regularIdx, nullMediaIdx, bundleIdx, videoNoPreviewIdx, videoWithPreviewIdx];
    const fiveLines = fiveIdxs.map((i) => ({ variantId: variants[i].id, productId: variants[i].product_id }));
    await withOrg(orgId, async () => {
      const cat5 = await checkoutCatalog(app.db, orgId, fiveLines);
      const page5 = await readPageShop(app.db, orgId, { lines: fiveLines });
      assert.deepEqual(page5.catalog, cat5, `${mode}: 5-line page vs catalog parity`);

      // Compare each small prefix (1..4 lines) against the 5-line array result.
      for (const n of [1, 2, 4]) {
        const sub = fiveLines.slice(0, n);
        const catSmall = await checkoutCatalog(app.db, orgId, sub);
        const pageSmall = await readPageShop(app.db, orgId, { lines: sub });
        assert.deepEqual(pageSmall.catalog, catSmall, `${mode}: ${n}-line page vs catalog parity`);
        for (const l of sub) {
          assert.deepEqual(catSmall.legacy.get(l.variantId), cat5.legacy.get(l.variantId), `${mode}: legacy parity n=${n}`);
          assert.deepEqual(catSmall.images.get(l.variantId), cat5.images.get(l.variantId), `${mode}: image parity n=${n}`);
        }
      }

      // Empty lines & deleted variant with surviving productId.
      const pageEmpty = await readPageShop(app.db, orgId, { lines: [] });
      assert.equal(pageEmpty.catalog.legacy.size, 0, `${mode}: empty page catalog`);
      const ghostVariant = randomUUID();
      const ghostLine = [{ variantId: ghostVariant, productId: variants[regularIdx].product_id }];
      const ghostPage = await readPageShop(app.db, orgId, { lines: ghostLine });
      assert.match(ghostPage.catalog.images.get(ghostVariant)?.url ?? "", /-1\.jpg$/, `${mode}: deleted variant falls back to product image`);
    });
  }

  // 2. Under ARCHWAY_PG_PREPARED=1 and default plan_cache_mode=auto, verify every hot prepared statement
  // switches to generic plans (generic_plans > 0) and has zero Seq Scans on big tables.
  restore("ARCHWAY_PG_PREPARED", "1");
  restore("ARCHWAY_PG_PGBOUNCER_TRANSACTION", undefined);

  const capturedSql = new Map<string, string>();
  const origQuery = pg.Client.prototype.query;
  t.mock.method(pg.Client.prototype, "query", function (this: pg.Client, ...args: unknown[]) {
    const first = args[0] as { name?: string; text?: string } | string;
    if (typeof first === "object" && first?.name && first.text) {
      capturedSql.set(first.name, first.text);
    }
    return Reflect.apply(origQuery, this, args);
  });

  const twoLines = [regularIdx, nullMediaIdx].map((i) => ({ variantId: variants[i].id, productId: variants[i].product_id }));
  const fiveLines = [regularIdx, nullMediaIdx, bundleIdx, videoNoPreviewIdx, videoWithPreviewIdx].map((i) => ({
    variantId: variants[i].id, productId: variants[i].product_id,
  }));

  for (let i = 0; i < 10; i++) {
    const cartId = openCarts[2 + (i % (openCarts.length - 2))];
    const reqLegacy = variants[100 + i].legacy_id;
    await withTx(app.db, async (tx) => {
      await loadCartItems(tx, orgId, cartId, []);
      await loadCartItems(tx, orgId, cartId, [reqLegacy]);
      await loadNewCartItems(tx, orgId, randomUUID(), [reqLegacy]);
      await loadCheckoutItems(tx, orgId, cartId);
    }, { orgId });
    await withOrg(orgId, async () => {
      await checkoutCatalog(app.db, orgId, twoLines);
      await readPageShop(app.db, orgId, { lines: twoLines });
    });
  }
  // Also trigger array fallbacks once so their SQL is captured for EXPLAIN (GENERIC_PLAN).
  await withOrg(orgId, async () => {
    await checkoutCatalog(app.db, orgId, fiveLines);
    await readPageShop(app.db, orgId, { lines: fiveLines });
  });

  const expectedGeneric = [
    "cart_items_saved",
    "cart_items_one",
    "cart_items_create_one",
    "checkout_items",
    "checkout_catalog_small",
    "checkout_page_shop_small",
  ];
  const { rows: prepStats } = await app.pool.query<{ name: string; generic_plans: number; custom_plans: number }>(
    "select name, generic_plans::int, custom_plans::int from pg_prepared_statements where name = any($1::text[]) order by name",
    [expectedGeneric],
  );
  const byName = new Map(prepStats.map((r) => [r.name, r]));
  for (const name of expectedGeneric) {
    const row = byName.get(name);
    assert.ok(row, `expected prepared statement ${name} on connection`);
    assert.ok(row.generic_plans > 0, `${name} must cache a generic plan under auto mode (got ${JSON.stringify(row)})`);
  }

  // Verify EXPLAIN (GENERIC_PLAN) has zero Seq Scans on big tables for all captured hot statements.
  const explainTargets = [...expectedGeneric, "checkout_catalog", "checkout_page_shop"];
  const conn = await app.pool.connect();
  try {
    await conn.query("begin");
    await conn.query("select set_config('app.org_id', $1, true)", [orgId]);
    for (const name of explainTargets) {
      const text = capturedSql.get(name);
      assert.ok(text, `captured SQL for ${name}`);
      const { rows } = await conn.query(`explain (generic_plan, format json) ${text}`);
      const seqs = bigSeqScans(rows[0]["QUERY PLAN"][0].Plan);
      assert.deepEqual(seqs, [], `${name} generic plan must not Seq Scan big tables (got ${seqs.join(", ")})`);
    }
    await conn.query("rollback");
  } finally {
    conn.release();
  }
});
