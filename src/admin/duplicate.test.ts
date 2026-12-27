// Duplicating a product (productDuplicate) and flagging a product as a gift card, on a real Postgres through the real admin routes.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { sql } from "drizzle-orm";
import { world } from "../bundles/test-support.ts";
import type { World } from "../bundles/test-support.ts";
import { collectionDuplicateInput, duplicateCollection } from "../catalog/collection-duplicate.ts";
import { seedShop } from "../checkout/test-support.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { createMetafieldDefinition, metafieldDefinitionInput, setMetafields, updateMetafieldDefinition } from "../content/data.ts";
import { withTx, type Tx } from "../db/client.ts";
import { ACTIONS } from "../governance/actions.ts";
import { buildExecutors } from "../governance/executors.ts";
import { DEFAULT_RULES } from "../governance/policy.ts";
import { setLogSink } from "../ops/log.ts";

type Json = Record<string, any>;

async function waitForCopy(tx: Tx) {
  const deadline = Date.now() + 3000;
  while (!(await tx.execute(sql`select 1 from pg_locks where not granted and locktype = 'advisory'
    and pg_backend_pid() = any(pg_blocking_pids(pid))`)).rowCount) {
    assert.ok(Date.now() < deadline, "the copy did not wait for the definition's value lock");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

describe("product duplicate", () => {
  let w: World;
  let restoreLog: () => void;
  let src: { id: string; variants: { id: string; sku: string }[] };
  const code = (res: { body: any }) => res.body.userErrors?.[0]?.code;
  const one = async (sql: string, params: unknown[] = []) => (await w.t.pool.query(sql, [w.shop.orgId, ...params])).rows;
  const duplicate = (id: string, body: Json) => w.api("POST", `/products/${id}/duplicate`, body);
  const variantsOf = (productId: string) => one(`select v.*, (select string_agg(o.name || '=' || ov.name, ',' order by o.position) from base.cm__variant_option_values x
      join base.cm__product_options o on o.org_id = x.org_id and o.id = x.option_id join base.cm__product_option_values ov on ov.org_id = x.org_id and ov.id = x.option_value_id
      where x.org_id = v.org_id and x.variant_id = v.id) as options from base.cm__variants v where v.org_id = $1 and v.product_id = $2 order by v.position`, [productId]);

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("dupe");
    const made = await w.api("POST", "/products", {
      title: "Summer Tee", handle: "summer-tee", descriptionHtml: "<p>Light</p>", vendor: "Acme", productType: "Shirts", tags: ["summer", "cotton"],
      seo: { title: "Summer", description: "A tee" }, status: "active",
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const pid = made.body.id as string;
    const vs: { id: string; sku: string }[] = [];
    for (const [size, sku] of [["S", "TEE-S"], ["M", "TEE-M"]]) {
      const v = await w.api("POST", `/products/${pid}/variants`, {
        priceMinor: 2500, compareAtMinor: 3000, sku, barcode: `B-${sku}`, weightGrams: 180, taxable: false, requiresShipping: true, inventoryPolicy: "continue",
        options: [{ name: "Size", value: size }],
      });
      assert.equal(v.status, 201, JSON.stringify(v.body));
      assert.equal((await w.api("PUT", `/variants/${v.body.id}/stock`, { onHand: 12, reason: "received", expectedVersion: v.body.version })).status, 200);
      vs.push({ id: v.body.id, sku });
    }
    src = { id: pid, variants: vs };
    assert.equal((await w.api("PUT", `/products/${pid}/media`, { media: [
      { originalSource: "https://cdn.test/tee-1.jpg", alt: "front", variantSkus: ["TEE-S"] }, { originalSource: "https://cdn.test/tee-2.jpg", alt: "back" },
    ] })).status, 200);
    const meta = (ownerType: string, ownerId: string, key: string, value: string) => ({ ownerType, ownerId, namespace: "custom", key, type: "single_line_text_field", value });
    assert.equal((await w.api("PUT", "/metafields", { metafields: [meta("PRODUCT", pid, "fabric", "cotton"), meta("PRODUCTVARIANT", vs[0].id, "fit", "slim")] })).status, 200);
  });
  after(async () => { await w.t.drop(); restoreLog(); });

  test("the duplicate action is registered at level 2, moves no money and has an executor", () => {
    assert.equal(ACTIONS["cm.product.duplicate"].movesMoney, false);
    assert.equal(DEFAULT_RULES["cm.product.duplicate"].level, 2);
    assert.equal(typeof buildExecutors({})["cm.product.duplicate"], "function");
  });

  test("a duplicate is a draft copy with options, variants, SKUs and prices, and no stock, images or issued cards", async () => {
    const sourceBefore = (await w.api("GET", `/products/${src.id}`)).body;
    const cardsBefore = await one("select (select count(*) from base.cm__gift_cards where org_id = $1)::int as cards, (select count(*) from base.cm__order_gift_cards where org_id = $1)::int as links");
    const events = (await w.outbox("products/create")).length;
    const res = await duplicate(src.id, { newTitle: "Autumn Tee" });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.deepEqual(res.body.userErrors, []);
    const made = res.body.newProduct;
    assert.deepEqual([made.title, made.handle, made.status, made.version], ["Autumn Tee", "autumn-tee", "draft", 1]);
    assert.ok(Number.isInteger(made.legacyId) && made.id !== src.id);

    const got = (await w.api("GET", `/products/${made.id}`)).body;
    assert.deepEqual([got.descriptionHtml, got.vendor, got.productType, got.tags, got.seoTitle, got.seoDescription, got.publishedAt], ["<p>Light</p>", "Acme", "Shirts", ["summer", "cotton"], "Summer", "A tee", null]);
    const [a, b] = await variantsOf(made.id);
    assert.deepEqual([a.options, a.sku, a.barcode, a.price_minor, a.compare_at_minor, a.weight_grams, a.taxable, a.inventory_policy, a.position], ["Size=S", "TEE-S", "B-TEE-S", "2500", "3000", 180, false, "continue", 1]);
    assert.deepEqual([b.options, b.sku], ["Size=M", "TEE-M"]);
    assert.equal((await variantsOf(made.id)).length, 2);
    assert.ok(![a.id, b.id].some((id) => src.variants.some((v) => v.id === id)), "new variants, not the old ones");
    assert.deepEqual(new Set((await one("select legacy_id from base.cm__variants where org_id = $1 and product_id = $2", [made.id])).map((r) => r.legacy_id)).size, 2);

    assert.deepEqual(await one("select count(*)::int as n from base.cm__inventory_levels where org_id = $1 and variant_id = any($2)", [[a.id, b.id]]), [{ n: 0 }]);
    assert.deepEqual(await one("select count(*)::int as n from base.cm__inventory_adjustments where org_id = $1 and variant_id = any($2)", [[a.id, b.id]]), [{ n: 0 }]);
    assert.deepEqual(await one("select count(*)::int as n from base.cm__media where org_id = $1 and product_id = $2", [made.id]), [{ n: 0 }]);
    assert.equal(a.media_id, null);
    assert.deepEqual(await one("select (select count(*) from base.cm__gift_cards where org_id = $1)::int as cards, (select count(*) from base.cm__order_gift_cards where org_id = $1)::int as links"), cardsBefore);

    assert.deepEqual((await w.outbox("products/create")).slice(events).map((p) => p.handle), ["autumn-tee"]);
    const after = (await w.api("GET", `/products/${src.id}`)).body;
    assert.deepEqual([after.version, after.updatedAt], [sourceBefore.version, sourceBefore.updatedAt], "the original is untouched");
    assert.equal((await w.level(src.variants[0].id)).onHand, 12);
    const violations = await checkInvariants(w.t.pool);
    assert.equal(violations.length, 0, formatViolations(violations));
  });

  test("metafields of the product and of its variants are copied to the copy", async () => {
    const made = (await duplicate(src.id, { newTitle: "Metafield Tee" })).body.newProduct;
    const onProduct = (await w.api("GET", `/metafields?ownerType=PRODUCT&ownerId=${made.id}`)).body.metafields;
    assert.deepEqual(onProduct.map((m: Json) => [m.namespace, m.key, m.type, m.value]), [["custom", "fabric", "single_line_text_field", "cotton"]]);
    const [first] = await variantsOf(made.id);
    const onVariant = (await w.api("GET", `/metafields?ownerType=PRODUCTVARIANT&ownerId=${first.id}`)).body.metafields;
    assert.deepEqual(onVariant.map((m: Json) => [m.key, m.value]), [["fit", "slim"]]);
    const original = (await w.api("GET", `/metafields?ownerType=PRODUCT&ownerId=${src.id}`)).body.metafields;
    assert.equal(original.length, 1);
    assert.notEqual(original[0].id, onProduct[0].id);
    assert.notEqual(original[0].legacyId, onProduct[0].legacyId);
  });

  for (const ownerType of ["PRODUCT", "PRODUCTVARIANT"] as const) {
    test(`a copy waits for ${ownerType} standard activation and re-reads the remaining values`, async () => {
      const product = await w.product("Race", "race-" + ownerType.toLowerCase(), { priceMinor: 100 });
      const ownerId = ownerType === "PRODUCT" ? product.productId : product.variants[0].id;
      const base = { ownerType, ownerId, type: "single_line_text_field" };
      const subtitle = { ...base, namespace: "descriptors", key: "subtitle", value: "Limited edition" };
      const colour = { ...base, namespace: "specs", key: "colour", value: "red" };
      assert.equal((await w.api("PUT", "/metafields", { metafields: [colour, subtitle] })).status, 200);
      let pending!: ReturnType<typeof duplicate>;
      await withTx(w.t.db, async tx => {
        await createMetafieldDefinition(tx, w.shop.orgId, { ownerType, standardTemplateId: "1", uniqueValues: true });
        pending = duplicate(product.productId, { newTitle: "Copy" });
        await waitForCopy(tx);
        await setMetafields(tx, w.shop.orgId, [{ ...colour, value: "blue" }]);
      });
      const copy = await pending;
      assert.equal(copy.status, 201, JSON.stringify(copy.body));
      const id = copy.body.newProduct.id;
      const copiedOwner = ownerType === "PRODUCT" ? id : (await variantsOf(id))[0].id;
      assert.deepEqual(await one("select key,value from base.cm__metafields where org_id=$1 and owner_id=$2", [copiedOwner]),
        [{ key: "colour", value: "blue" }]);
    });
  }

  test("a collection copy waits for a merchant field to become unique and still copies ordinary fields", async () => {
    const orgId = w.shop.orgId;
    const source = await w.api("POST", "/collections", { title: "Winter", handle: "winter" });
    assert.equal(source.status, 201);
    const base = { ownerType: "COLLECTION", namespace: "specs", type: "single_line_text_field" };
    const definition = await w.api("POST", "/metafield-definitions", { ...base, key: "serial" });
    assert.equal(definition.status, 201);
    const metafields = ["serial", "season"].map(key => ({ ...base, ownerId: source.body.id, key, value: "Winter" }));
    assert.equal((await w.api("PUT", "/metafields", { metafields })).status, 200);
    let pending!: ReturnType<typeof duplicateCollection>;
    await withTx(w.t.db, async tx => {
      await updateMetafieldDefinition(tx, orgId, definition.body.id, definition.body.version,
        metafieldDefinitionInput({ capabilities: { uniqueValues: { enabled: true } } }));
      pending = withTx(w.t.db, other => duplicateCollection(other, orgId, source.body.id, source.body.version,
        collectionDuplicateInput({ newTitle: "Winter copy" })));
      await waitForCopy(tx);
    });
    const copy = await pending;
    assert.deepEqual(await one("select key,value from base.cm__metafields where org_id=$1 and owner_id=$2", [copy.id]),
      [{ key: "season", value: "Winter" }]);
  });

  test("includeImages copies the media in order and points each variant at its own copy", async () => {
    const made = (await duplicate(src.id, { newTitle: "Pictured Tee", includeImages: true })).body.newProduct;
    const pics = await one("select id, url, alt, position, image_legacy_id from base.cm__media where org_id = $1 and product_id = $2 order by position", [made.id]);
    assert.deepEqual(pics.map((m) => [m.url, m.alt, m.position]), [["https://cdn.test/tee-1.jpg", "front", 0], ["https://cdn.test/tee-2.jpg", "back", 1]]);
    const original = await one("select id from base.cm__media where org_id = $1 and product_id = $2 order by position", [src.id]);
    assert.ok(!pics.some((m) => original.some((o) => o.id === m.id)));
    const [s, m] = await variantsOf(made.id);
    assert.deepEqual([s.media_id, m.media_id], [pics[0].id, null]);
    assert.equal((await one("select media_id from base.cm__variants where org_id = $1 and id = $2", [src.variants[0].id]))[0].media_id, original[0].id, "the original keeps its own image");
    const explicitFalse = (await duplicate(src.id, { newTitle: "Plain Tee", includeImages: false })).body.newProduct;
    assert.deepEqual(await one("select count(*)::int as n from base.cm__media where org_id = $1 and product_id = $2", [explicitFalse.id]), [{ n: 0 }]);
  });

  test("the handle comes from the new title, with a number when it is taken", async () => {
    const handles = [];
    for (const title of ["Summer Tee", "Summer Tee", "Summer Tee", "  Crème & Brûlée Tee!  "]) {
      const res = await duplicate(src.id, { newTitle: title });
      assert.equal(res.status, 201, JSON.stringify(res.body));
      handles.push(res.body.newProduct.handle);
    }
    assert.deepEqual(handles, ["summer-tee-1", "summer-tee-2", "summer-tee-3", "creme-brulee-tee"]);
    assert.equal((await duplicate(src.id, { newTitle: "???" })).body.newProduct.handle, "product");
    assert.equal((await duplicate(src.id, { newTitle: "???" })).body.newProduct.handle, "product-1");
  });

  test("newStatus sets the copy's status, and an active copy goes on sale now", async () => {
    const active = (await duplicate(src.id, { newTitle: "Live Tee", newStatus: "ACTIVE" })).body.newProduct;
    const archived = (await duplicate(src.id, { newTitle: "Old Tee", newStatus: "ARCHIVED" })).body.newProduct;
    const draft = (await duplicate(src.id, { newTitle: "Maybe Tee", newStatus: "DRAFT" })).body.newProduct;
    assert.deepEqual([active.status, archived.status, draft.status], ["active", "archived", "draft"]);
    const rows = await one("select status, published_at is not null as live from base.cm__products where org_id = $1 and id = any($2)", [[active.id, archived.id, draft.id]]);
    assert.deepEqual(Object.fromEntries(rows.map((r) => [r.status, r.live])), { active: true, archived: false, draft: false });
  });

  test("a bad request or an unknown product is refused in userErrors shape, and nothing is written", async () => {
    const before = (await one("select count(*)::int as n from base.cm__products where org_id = $1"))[0].n;
    for (const body of [{}, { newTitle: "" }, { newTitle: "  " }, { newTitle: 5 }, { newTitle: "x".repeat(256) }, { newTitle: "A", newStatus: "LIVE" }, { newTitle: "A", includeImages: "yes" }]) {
      const res = await duplicate(src.id, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(code(res), "INVALID", JSON.stringify(body));
    }
    const missing = await duplicate(randomUUID(), { newTitle: "Ghost" });
    assert.equal(missing.status, 404);
    assert.equal(code(missing), "NOT_FOUND");
    assert.equal((await one("select count(*)::int as n from base.cm__products where org_id = $1"))[0].n, before);
  });

  test("another shop's product cannot be duplicated, and its handles do not clash with ours", async () => {
    const other = await seedShop(w.t.db);
    const theirs = (await w.t.pool.query("select id from base.cm__products where org_id = $1", [other.orgId])).rows[0].id;
    assert.equal((await duplicate(theirs, { newTitle: "Stolen" })).status, 404);
    await w.t.pool.query("insert into base.cm__products (org_id, id, legacy_id, handle, title) values ($1, gen_random_uuid(), 9300, 'lonely-tee', 'Lonely Tee')", [other.orgId]);
    assert.equal((await duplicate(src.id, { newTitle: "Lonely Tee" })).body.newProduct.handle, "lonely-tee");
  });

  test("a product is flagged as a gift card through the product input, and the flag survives a duplicate", async () => {
    const made = await w.api("POST", "/products", { title: "Gift Card", handle: "gift-card-x", isGiftCard: true });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal((await w.api("GET", `/products/${made.body.id}`)).body.isGiftCard, true);
    const plain = await w.api("POST", "/products", { title: "Not A Card", handle: "not-a-card" });
    assert.equal((await w.api("GET", `/products/${plain.body.id}`)).body.isGiftCard, false);
    assert.equal((await w.api("PATCH", `/products/${plain.body.id}`, { isGiftCard: true, expectedVersion: plain.body.version })).status, 200);
    assert.equal((await w.api("GET", `/products/${plain.body.id}`)).body.isGiftCard, true);
    // Shopify's ProductInput names the same field giftCard.
    const shopify = await w.api("POST", "/products", { title: "Shopify Card", handle: "shopify-card", giftCard: true });
    assert.equal((await w.api("GET", `/products/${shopify.body.id}`)).body.isGiftCard, true);
    assert.equal((await w.api("POST", "/products", { title: "Bad", handle: "bad-card", isGiftCard: "yes" })).status, 400);
    const copy = (await duplicate(made.body.id, { newTitle: "Gift Card Copy" })).body.newProduct;
    assert.equal((await w.api("GET", `/products/${copy.id}`)).body.isGiftCard, true);
  });
});
