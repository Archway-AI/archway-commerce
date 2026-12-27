// The catalog family's webhook bodies against the synthetic sample payloads (samples.ts): a real write through the admin API of a mock shop
// queues an outbox row, a delivery run renders it (src/events/shopify/catalog.ts) and the body must have the sample's shape and the shop's real values.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { mockShop } from "../../content/test-support.ts";
import type { MockShop } from "../../content/test-support.ts";
import { derivedLegacyId, inventoryLevelGid } from "../../admin-graphql/gids.ts";
import { outbox } from "../../db/schema.ts";
import { decimal, gid } from "../../format.ts";
import { settleWebhookDeliveries } from "../webhooks.ts";
import type { EventsConfig } from "../webhooks.ts";
import { assertMatchesSample, webhookProbe } from "./contract-support.ts";
import type { Allow, Delivered } from "./contract-support.ts";

type Json = any;
const config: EventsConfig = { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false };
const META_URL = "https://meta.example.com/hook";
/** `fields` of a metaobject is a map keyed by the definition's own field keys; the sample's key ("title") is a placeholder, so the keys cannot match. */
const METAOBJECT: Allow = { skip: { fields: "keys are the metaobject definition's field keys; the sample shows a placeholder key" } };

describe("catalog webhook payloads are Shopify's REST resources", () => {
  let s: MockShop;
  let probe: ReturnType<typeof webhookProbe>;
  before(async () => {
    s = await mockShop("whkcat", { events: config });
    probe = webhookProbe(s, config);
    await probe.subscribe(
      "products/create", "products/update", "products/delete", "collections/create", "collections/update", "collections/delete",
      "inventory_levels/update", "locations/create", "locations/update", "locations/deactivate",
    );
    // A second subscription that asks for the `custom` metafields, on the topics that carry them.
    for (const topic of ["products/update", "collections/update", "locations/update"]) {
      const res = await s.admin("POST", "/webhooks", { topic, webhookSubscription: { callbackUrl: `${META_URL}/${topic.split("/")[0]}`, format: "JSON", metafieldNamespaces: ["custom"] } });
      assert.equal(res.status, 201, JSON.stringify(res.json));
    }
    await probe.collect();
  });
  after(async () => { await settleWebhookDeliveries(); await s.dropAll(); });

  /** What the subscription without metafield namespaces got for a topic, and what the one with them got. */
  const plain = (all: Delivered[], topic: string) => all.filter((d) => d.topic === topic && !d.url.startsWith(META_URL));
  const withMeta = (all: Delivered[], topic: string) => all.filter((d) => d.topic === topic && d.url === `${META_URL}/${topic.split("/")[0]}`);
  const only = (list: Delivered[], what: string) => { assert.equal(list.length, 1, `expected one ${what} delivery, got ${list.length}`); return list[0].body; };
  const sample = (v: Json, keys: string[]) => Object.fromEntries(keys.map((k) => [k, v[k]]));
  const productVersion = async (id: string): Promise<number> => (await s.ok("GET", `/products/${id}`)).version;
  const variantVersion = async (productId: string, variantId: string): Promise<number> =>
    (await s.ok("GET", `/products/${productId}`)).variants.find((v: Json) => v.id === variantId).version;

  /** A product with three variants (two options), two images and a metafield. Returns the ids the tests need. */
  async function makeTee(handle: string) {
    const made = await s.ok("POST", "/products", {
      title: "Contract Tee", handle, vendor: "Acme", productType: "Shirts", tags: ["mens", "t-shirt", "example"], descriptionHtml: "<p>An example tee</p>",
    }, 201);
    const productId: string = made.id;
    const variantIds: string[] = [];
    for (const [size, color, minor, compare, sku, barcode] of [
      ["Small", "Red", 1999, 2499, `${handle}-S-RED`, "0001"], ["Medium", "Red", 2999, null, `${handle}-M-RED`, null], ["Large", "Blue", 3999, 4499, `${handle}-L-BLUE`, "0003"],
    ] as const) {
      const v = await s.ok("POST", `/products/${productId}/variants`, {
        priceMinor: minor, compareAtMinor: compare, sku, barcode, weightGrams: 200, options: [{ name: "Size", value: size }, { name: "Color", value: color }],
      }, 201);
      variantIds.push(v.id);
    }
    await s.ok("PUT", `/products/${productId}/media`, { media: [
      { originalSource: `https://cdn.example.com/${handle}-1.jpg`, alt: "Front", variantSkus: [`${handle}-S-RED`] },
      { originalSource: `https://cdn.example.com/${handle}-2.jpg`, alt: "Back" },
    ] });
    await s.ok("PUT", "/metafields", { metafields: [{ ownerType: "PRODUCT", ownerId: productId, namespace: "custom", key: "material", type: "single_line_text_field", value: "Organic cotton" }] });
    // Stock: 7, 0 and 12 at the shop's location.
    await s.ok("PUT", `/variants/${variantIds[0]}/stock`, { onHand: 7, reason: "correction", expectedVersion: await variantVersion(productId, variantIds[0]) });
    await s.ok("PUT", `/variants/${variantIds[2]}/stock`, { onHand: 12, reason: "correction", expectedVersion: await variantVersion(productId, variantIds[2]) });
    return { productId, variantIds, legacyId: made.legacyId as number };
  }

  test("products/create and products/update carry the product, its variants, options and images", async () => {
    const tee = await makeTee("contract-tee");
    const all = await probe.collect();
    const body = only(plain(all, "products/create"), "products/create");
    assertMatchesSample("products/create", body);

    assert.equal(body.id, tee.legacyId);
    assert.equal(body.admin_graphql_api_id, gid("Product", tee.legacyId));
    assert.deepEqual(sample(body, ["handle", "title", "vendor", "product_type", "status", "published_scope", "template_suffix", "body_html", "tags"]), {
      handle: "contract-tee", title: "Contract Tee", vendor: "Acme", product_type: "Shirts", status: "active", published_scope: "web", template_suffix: null,
      body_html: "<p>An example tee</p>", tags: body.tags,
    });
    assert.deepEqual(body.tags.split(", ").sort(), ["example", "mens", "t-shirt"]);
    assert.match(body.created_at, /^\d{4}-\d\d-\d\dT/);
    assert.match(body.updated_at, /^\d{4}-\d\d-\d\dT/);
    assert.match(body.published_at, /^\d{4}-\d\d-\d\dT/);

    const rows = await s.t_pool_rows(`select v.id, v.legacy_id, v.sku, v.price_minor, v.compare_at_minor, v.position, v.title, v.barcode from base.cm__variants v where v.product_id = $1 order by v.position`, [tee.productId]);
    assert.equal(body.variants.length, 3);
    body.variants.forEach((v: Json, i: number) => {
      assert.equal(v.id, Number(rows[i].legacy_id));
      assert.equal(v.admin_graphql_api_id, gid("ProductVariant", rows[i].legacy_id));
      assert.equal(v.product_id, tee.legacyId);
      assert.equal(v.inventory_item_id, Number(rows[i].legacy_id));
      assert.equal(v.sku, rows[i].sku);
      assert.equal(v.price, decimal(BigInt(rows[i].price_minor), "USD"));
      assert.equal(v.compare_at_price, rows[i].compare_at_minor === null ? null : decimal(BigInt(rows[i].compare_at_minor), "USD"));
      assert.equal(v.position, i + 1);
      assert.equal(v.title, rows[i].title);
      assert.equal(v.barcode, rows[i].barcode);
      assert.equal(v.inventory_policy, "deny");
      assert.equal(v.taxable, true);
    });
    assert.deepEqual(body.variants.map((v: Json) => [v.option1, v.option2, v.option3]), [["Small", "Red", null], ["Medium", "Red", null], ["Large", "Blue", null]]);
    assert.deepEqual(body.variants.map((v: Json) => v.price), ["19.99", "29.99", "39.99"]);
    assert.deepEqual(body.variants.map((v: Json) => v.compare_at_price), ["24.99", null, "44.99"]);
    assert.deepEqual(body.variants.map((v: Json) => v.inventory_quantity), [7, 0, 12]);
    assert.deepEqual(body.variants.map((v: Json) => v.old_inventory_quantity), [7, 0, 12]);
    assert.deepEqual(body.variant_gids.map((g: Json) => g.admin_graphql_api_id).sort(), body.variants.map((v: Json) => v.admin_graphql_api_id).sort());

    // The first variant is shown on the first image.
    assert.equal(body.variants[0].image_id, body.images[0].id);
    assert.equal(body.variants[1].image_id, null);
    assert.deepEqual(body.options.map((o: Json) => [o.name, o.position, o.values]), [["Size", 1, ["Small", "Medium", "Large"]], ["Color", 2, ["Red", "Blue"]]]);
    for (const o of body.options) assert.deepEqual(Object.keys(o).sort(), ["id", "name", "position", "product_id", "values"]);
    assert.equal(body.images.length, 2);
    assert.deepEqual(body.images.map((i: Json) => [i.position, i.alt, i.src, i.product_id]), [
      [1, "Front", "https://cdn.example.com/contract-tee-1.jpg", tee.legacyId], [2, "Back", "https://cdn.example.com/contract-tee-2.jpg", tee.legacyId],
    ]);
    assert.deepEqual(body.images[0].variant_ids, [body.variants[0].id]);
    assert.deepEqual(body.images[1].variant_ids, []);
    for (const i of body.images) assert.deepEqual(Object.keys(i).sort(), ["admin_graphql_api_id", "alt", "created_at", "height", "id", "position", "product_id", "src", "updated_at", "variant_ids", "width"]);
    assert.deepEqual(body.image, body.images[0]);
    assert.deepEqual(body.media, []);
    assert.equal(body.category, null);
    assert.equal(body.has_variants_that_requires_components, false);

    // Every row the writes queued is rendered from the product as it is now, so the updates say the same.
    const updates = plain(all, "products/update");
    assert.ok(updates.length >= 1);
    for (const u of updates) { assertMatchesSample("products/update", u.body); assert.equal(u.body.title, "Contract Tee"); assert.equal(u.body.variants.length, 3); }

    // Without a metafield namespace the payload has no metafields; with one it has the product's, as Shopify's REST metafield.
    assert.ok(!("metafields" in body));
    const subscribed = withMeta(all, "products/update")[0].body;
    assert.equal(subscribed.metafields.length, 1);
    assert.deepEqual(sample(subscribed.metafields[0], ["namespace", "key", "value", "type", "owner_id", "owner_resource"]), {
      namespace: "custom", key: "material", value: "Organic cotton", type: "single_line_text_field", owner_id: tee.legacyId, owner_resource: "product",
    });
    const { metafields: _m, ...rest } = subscribed;
    assertMatchesSample("products/update", rest);
  });

  test("a price change, a stock change and a title change each send a products/update with the new values", async () => {
    const tee = await makeTee("price-tee");
    await probe.collect();
    await s.ok("PATCH", `/variants/${tee.variantIds[1]}`, { priceMinor: 3450, expectedVersion: await variantVersion(tee.productId, tee.variantIds[1]) });
    const priced = only(plain(await probe.collect(), "products/update").slice(-1), "products/update");
    assertMatchesSample("products/update", priced);
    assert.equal(priced.id, tee.legacyId);
    assert.equal(priced.variants[1].price, decimal(3450, "USD"));
    assert.equal(priced.variants[0].price, "19.99");

    await s.ok("PATCH", `/products/${tee.productId}`, { title: "Price Tee Two", vendor: "Other", tags: ["sale"], expectedVersion: await productVersion(tee.productId) });
    const updates = plain(await probe.collect(), "products/update");
    assert.equal(updates.length, 1);
    assertMatchesSample("products/update", updates[0].body);
    assert.deepEqual(sample(updates[0].body, ["title", "vendor", "tags"]), { title: "Price Tee Two", vendor: "Other", tags: "sale" });
  });

  test("a seeded product from the mock.shop catalogue renders with its real variants, options and images", async () => {
    const pick = await s.one<{ id: string; legacy_id: string }>(`
      select p.id, p.legacy_id from base.cm__products p
      where p.status = 'active' order by (select count(*) from base.cm__variants v where v.product_id = p.id) desc, (select count(*) from base.cm__media m where m.product_id = p.id) desc, p.handle limit 1`);
    await probe.collect();
    await s.ok("PATCH", `/products/${pick.id}`, { vendor: "Contract Vendor", expectedVersion: await productVersion(pick.id) });
    const body = only(plain(await probe.collect(), "products/update"), "products/update");
    assertMatchesSample("products/update", body);
    const db = await s.t_pool_rows(`select v.legacy_id, v.sku, v.price_minor, v.currency, v.title from base.cm__variants v where v.product_id = $1 order by v.position`, [pick.id]);
    const images = await s.t_pool_rows(`select legacy_id, image_legacy_id, url from base.cm__media where product_id = $1 and kind = 'image' order by position, legacy_id`, [pick.id]);
    assert.equal(body.id, Number(pick.legacy_id));
    assert.equal(body.vendor, "Contract Vendor");
    assert.ok(db.length >= 2, "the seeded product has several variants");
    assert.deepEqual(body.variants.map((v: Json) => v.id), db.map((v) => Number(v.legacy_id)));
    assert.deepEqual(body.variants.map((v: Json) => v.sku), db.map((v) => v.sku));
    assert.deepEqual(body.variants.map((v: Json) => v.price), db.map((v) => decimal(BigInt(v.price_minor), v.currency)));
    assert.deepEqual(body.variants.map((v: Json) => v.title), db.map((v) => v.title));
    assert.ok(body.options.length >= 1);
    assert.ok(body.images.length >= 1 && images.length >= 1);
    assert.deepEqual(body.images.map((i: Json) => i.src), images.map((i) => i.url));
    assert.deepEqual(body.images.map((i: Json) => i.id), images.map((i) => Number(i.image_legacy_id ?? i.legacy_id)));
    assert.deepEqual(body.image, body.images[0]);
  });

  test("products/delete carries only the id, whether the product row is gone or only left the active catalogue", async () => {
    const made = await s.ok("POST", "/products", { title: "Short lived", handle: "short-lived" }, 201);
    await probe.collect();
    await s.ok("DELETE", `/products/${made.id}`, { expectedVersion: await productVersion(made.id) });
    const gone = only((await probe.collect()).filter((d) => d.topic === "products/delete"), "products/delete");
    assertMatchesSample("products/delete", gone);
    assert.deepEqual(gone, { id: made.legacyId });

    const tee = await makeTee("draft-tee");
    await probe.collect();
    await s.ok("PATCH", `/products/${tee.productId}`, { status: "draft", expectedVersion: await productVersion(tee.productId) });
    const left = only((await probe.collect()).filter((d) => d.topic === "products/delete"), "products/delete");
    assert.deepEqual(left, { id: tee.legacyId });
  });

  test("collections/create, update and delete carry Shopify's collection", async () => {
    const tee = await makeTee("collected-tee");
    await probe.collect();
    const made = await s.ok("POST", "/collections", { title: "Contract Shirts", handle: "contract-shirts", descriptionHtml: "<b>Some HTML</b>", sortOrder: "title" }, 201);
    const created = only((await probe.collect()).filter((d) => d.topic === "collections/create"), "collections/create");
    assertMatchesSample("collections/create", created);
    assert.deepEqual(sample(created, ["id", "handle", "title", "body_html", "sort_order", "published_scope", "template_suffix", "admin_graphql_api_id"]), {
      id: made.legacyId, handle: "contract-shirts", title: "Contract Shirts", body_html: "<b>Some HTML</b>", sort_order: "alpha-asc", published_scope: "web", template_suffix: null,
      admin_graphql_api_id: gid("Collection", made.legacyId),
    });
    assert.match(created.updated_at, /^\d{4}-\d\d-\d\dT/);
    assert.match(created.published_at, /^\d{4}-\d\d-\d\dT/);

    await s.ok("PUT", "/metafields", { metafields: [{ ownerType: "COLLECTION", ownerId: made.id, namespace: "custom", key: "banner", type: "single_line_text_field", value: "Summer" }] });
    await s.ok("PUT", `/collections/${made.id}/products/${tee.productId}`, { expectedVersion: made.version });
    const updates = await probe.collect();
    const updated = withMeta(updates, "collections/update").at(-1)!.body;
    assert.equal(updated.metafields.length, 1);
    assert.equal(updated.metafields[0].owner_resource, "collection");
    assert.equal(updated.metafields[0].owner_id, made.legacyId);
    assert.equal(updated.metafields[0].value, "Summer");
    const { metafields: _m, ...rest } = updated;
    assertMatchesSample("collections/update", rest);
    for (const u of plain(updates, "collections/update")) { assertMatchesSample("collections/update", u.body); assert.equal(u.body.id, made.legacyId); }

    const { version } = await s.one<{ version: number }>(`select version from base.cm__collections where id = $1`, [made.id]);
    await s.ok("DELETE", `/collections/${made.id}`, { expectedVersion: version });
    const deleted = only((await probe.collect()).filter((d) => d.topic === "collections/delete"), "collections/delete");
    assertMatchesSample("collections/delete", deleted);
    assert.deepEqual(deleted, { id: made.legacyId, published_scope: "web", admin_graphql_api_id: gid("Collection", made.legacyId) });
  });

  test("inventory_levels/update carries the item, the location and the available quantity", async () => {
    const tee = await makeTee("stock-tee");
    await probe.collect();
    const { location_id: locationId } = await s.one<{ location_id: string }>(`select location_id from base.cm__inventory_levels where variant_id = $1`, [tee.variantIds[0]]);
    const here = { id: locationId };
    const legacy = Number((await s.one<{ legacy_id: string }>(`select legacy_id from base.cm__variants where id = $1`, [tee.variantIds[0]])).legacy_id);
    // The tee's first variant holds 7; an adjustment of -3 leaves 4 available (a stock count set with PUT /variants/:id/stock queues no level event).
    await s.ok("POST", "/inventory/adjustments", { reason: "correction", name: "available", changes: [{ delta: -3, inventoryItemId: tee.variantIds[0], locationId: here.id }] });
    const level = (await probe.collect()).filter((d) => d.topic === "inventory_levels/update");
    const body = only(level, "inventory_levels/update");
    assert.ok(level[0].raw.includes(`"location_id":${derivedLegacyId(here.id)},`), level[0].raw);
    assertMatchesSample("inventory_levels/update", body);
    assert.deepEqual(sample(body, ["inventory_item_id", "location_id", "available", "admin_graphql_api_id"]), {
      inventory_item_id: legacy, location_id: Number(derivedLegacyId(here.id)), available: 4, admin_graphql_api_id: inventoryLevelGid(here.id, legacy),
    });
    assert.match(body.updated_at, /^\d{4}-\d\d-\d\dT/);
  });

  test("locations/create, update and deactivate carry Shopify's location", async () => {
    const made = await s.ok("POST", "/locations", {
      name: "Contract Store", address: { address1: "34 Example Street", address2: "Next to example", city: "ottawa", countryCode: "CA", phone: "555-555-5555", provinceCode: "ON", zip: "k1n5t5" },
    }, 201);
    const id: string = made.location.id;
    const legacy = Number(derivedLegacyId(id));
    const delivered = (await probe.collect()).filter((d) => d.topic === "locations/create");
    const created = only(delivered, "locations/create");
    assertMatchesSample("locations/create", created);
    // The id goes out with the digits GraphQL's legacyResourceId has (derived ids are 53 bits, so a double holds them).
    assert.ok(Number.isSafeInteger(legacy));
    assert.ok(delivered[0].raw.includes(`"id":${derivedLegacyId(id)},`), delivered[0].raw);
    assert.deepEqual(created, {
      id: legacy, name: "Contract Store", address1: "34 Example Street", address2: "Next to example", city: "ottawa", zip: "k1n5t5", province: null, country: "CA", phone: "555-555-5555",
      created_at: created.created_at, updated_at: created.updated_at, country_code: "CA", country_name: "Canada", province_code: "ON", legacy: false, active: true,
      admin_graphql_api_id: gid("Location", id),
    });

    // A filter on the exact id matches the location, though a double would not hold it.
    const filtered = await s.admin("POST", "/webhooks", { topic: "locations/update", webhookSubscription: { callbackUrl: "https://filtered.example.com/loc", format: "JSON", filter: `id:${derivedLegacyId(id)}` } });
    assert.equal(filtered.status, 201, JSON.stringify(filtered.json));
    await s.ok("PUT", "/metafields", { metafields: [{ ownerType: "LOCATION", ownerId: id, namespace: "custom", key: "hours", type: "single_line_text_field", value: "9 to 5" }] });
    await s.ok("PATCH", `/locations/${id}`, { name: "Contract Store Two" });
    const updates = await probe.collect();
    const updated = withMeta(updates, "locations/update").at(-1)!.body;
    assert.equal(updated.name, "Contract Store Two");
    assert.equal(updated.metafields.length, 1);
    assert.deepEqual(sample(updated.metafields[0], ["namespace", "key", "value", "owner_id", "owner_resource"]), { namespace: "custom", key: "hours", value: "9 to 5", owner_id: legacy, owner_resource: "location" });
    assert.ok(withMeta(updates, "locations/update").at(-1)!.raw.includes(`"owner_id":${derivedLegacyId(id)},`));
    const { metafields: _m, ...rest } = updated;
    assertMatchesSample("locations/update", rest);
    assert.ok(updates.some((d) => d.url === "https://filtered.example.com/loc"), "the filter on the exact id passes the location");
    for (const u of plain(updates, "locations/update").filter((d) => d.url !== "https://filtered.example.com/loc")) { assertMatchesSample("locations/update", u.body); assert.equal(u.body.id, legacy); assert.equal(u.body.active, true); }

    await s.ok("POST", `/locations/${id}/deactivate`, {});
    const off = only((await probe.collect()).filter((d) => d.topic === "locations/deactivate"), "locations/deactivate");
    assertMatchesSample("locations/deactivate", off);
    assert.equal(off.id, legacy);
    assert.equal(off.active, false);
    assert.equal(off.name, "Contract Store Two");
  });

  test("metafield_definitions/create, update and delete carry Shopify's definition", async () => {
    for (const topic of ["metafield_definitions/create", "metafield_definitions/update", "metafield_definitions/delete"]) await probe.subscribe(topic);
    const made = await s.ok("POST", "/metafield-definitions", { ownerType: "PRODUCT", namespace: "contract", key: "fabric", name: "Fabric", type: "single_line_text_field", description: "What it is made of" }, 201);
    const created = only((await probe.collect()).filter((d) => d.topic === "metafield_definitions/create"), "metafield_definitions/create");
    assertMatchesSample("metafield_definitions/create", created);
    assert.deepEqual(sample(created, ["id", "namespace", "key", "name", "description", "owner_type", "type_name", "storefront_readable"]), {
      id: made.legacyId, namespace: "contract", key: "fabric", name: "Fabric", description: "What it is made of", owner_type: "Product", type_name: "single_line_text_field", storefront_readable: true,
    });

    await s.ok("PATCH", `/metafield-definitions/${made.id}`, { name: "Fabric content", expectedVersion: made.version });
    const updated = only((await probe.collect()).filter((d) => d.topic === "metafield_definitions/update"), "metafield_definitions/update");
    assertMatchesSample("metafield_definitions/update", updated);
    assert.equal(updated.name, "Fabric content");
    assert.equal(updated.standard_template_id, null);

    await s.ok("DELETE", `/metafield-definitions/${made.id}`, { expectedVersion: made.version + 1 });
    const deleted = only((await probe.collect()).filter((d) => d.topic === "metafield_definitions/delete"), "metafield_definitions/delete");
    assertMatchesSample("metafield_definitions/delete", deleted);
    assert.deepEqual(deleted, { id: gid("MetafieldDefinition", made.legacyId), type: "ShopifyMetafields::Types::SingleLineTextFieldType", created_by_app_id: null });

    const standard = await s.ok("POST", "/metafield-definitions", {
      ownerType: "PRODUCT", standardTemplateId: "1", pin: true, capabilities: { uniqueValues: { enabled: true } },
    }, 201);
    const activation = only((await probe.collect()).filter(d => d.topic === "metafield_definitions/create"), "metafield_definitions/create");
    assert.equal(activation.standard_template_id, 1);
    assert.equal(activation.pinned_position, 1);
    assert.equal(activation.unique_values, true);
    assert.equal(activation.storefront_readable, false);
    await s.ok("PATCH", "/metafield-definitions/" + standard.id, { expectedVersion: standard.version, access: { storefront: "PUBLIC_READ" } });
    const access = only((await probe.collect()).filter(d => d.topic === "metafield_definitions/update"), "metafield_definitions/update");
    assert.equal(access.standard_template_id, 1);
    assert.equal(access.storefront_readable, true);
  });

  test("metaobjects/create, update and delete carry Shopify's metaobject", async () => {
    for (const topic of ["metaobjects/create", "metaobjects/update", "metaobjects/delete"]) {
      const res = await s.admin("POST", "/webhooks", { topic, webhookSubscription: { callbackUrl: `https://objects.example.com/${topic.split("/")[1]}`, format: "JSON", filter: "type:contract-swatch" } });
      assert.equal(res.status, 201, JSON.stringify(res.json));
    }
    const def = await s.ok("POST", "/metaobject-definitions", { type: "contract-swatch", name: "Swatch", displayNameKey: "name", fieldDefinitions: [
      { key: "name", name: "Name", type: "single_line_text_field", required: true }, { key: "color", name: "Color", type: "single_line_text_field" },
    ] }, 201);
    const made = await s.ok("POST", "/metaobjects", { type: "contract-swatch", handle: "forest", fields: { name: "Forest", color: "#228b22" } }, 201);
    const created = only((await probe.collect()).filter((d) => d.topic === "metaobjects/create"), "metaobjects/create");
    assertMatchesSample("metaobjects/create", created, METAOBJECT);
    assert.deepEqual(created, {
      type: "contract-swatch", handle: "forest", created_at: created.created_at, updated_at: created.updated_at, display_name: "Forest", id: gid("Metaobject", made.legacyId),
      definition_id: gid("MetaobjectDefinition", def.legacyId), fields: { name: "Forest", color: "#228b22" }, created_by_staff_id: null, created_by_app_id: null,
      capabilities: { publishable: { status: "active" } },
    });

    await s.ok("PATCH", `/metaobjects/${made.id}`, { fields: { name: "Deep forest" }, expectedVersion: made.version });
    const updated = only((await probe.collect()).filter((d) => d.topic === "metaobjects/update"), "metaobjects/update");
    assertMatchesSample("metaobjects/update", updated, METAOBJECT);
    assert.equal(updated.display_name, "Deep forest");

    await s.ok("DELETE", `/metaobjects/${made.id}`, { expectedVersion: made.version + 1 });
    const deleted = only((await probe.collect()).filter((d) => d.topic === "metaobjects/delete"), "metaobjects/delete");
    assertMatchesSample("metaobjects/delete", deleted);
    assert.deepEqual(deleted, { id: gid("Metaobject", made.legacyId), type: "contract-swatch", handle: "forest", created_by_app_id: null });
  });

  test("each backup region delivery retains the country that was selected when it was queued", async () => {
    const topic = "markets_backup_region/update";
    await probe.subscribe(topic);
    const changes = [
      { admin_graphql_api_id: "gid://shopify/MarketRegion/238945671234567891", code: "CA" },
      { admin_graphql_api_id: "gid://shopify/MarketRegion/238945671234567892", code: "GB" },
    ];
    await s.db.insert(outbox).values(changes.map(region => ({
      orgId: s.orgId, id: randomUUIDv7(), topic, payload: { ...region, internal: "not on the wire" },
    })));
    const delivered = (await probe.collect()).filter(d => d.topic === topic).map(d => d.body);
    for (const body of delivered) assertMatchesSample(topic, body);
    assert.deepEqual(delivered.sort((a, b) => a.code.localeCompare(b.code)), changes);
  });

  test("variants/in_stock carries Shopify's ProductVariant resource when stock crosses from zero to positive", async () => {
    await probe.subscribe("variants/in_stock");
    const tee = await makeTee("instock-tee");
    await probe.collect();
    // Variant 1 started at 0 stock; restock +6 at the default location.
    const { location_id: locationId } = await s.one<{ location_id: string }>(`select location_id from base.cm__inventory_levels where variant_id = $1`, [tee.variantIds[0]]);
    const vRow = await s.one<{ legacy_id: string; sku: string }>(`select legacy_id, sku from base.cm__variants where id = $1`, [tee.variantIds[1]]);
    await s.ok("POST", "/inventory/adjustments", { reason: "correction", name: "available", changes: [{ delta: 6, inventoryItemId: tee.variantIds[1], locationId }] });
    const body = only((await probe.collect()).filter((d) => d.topic === "variants/in_stock"), "variants/in_stock");
    assertMatchesSample("variants/in_stock", body);
    assert.equal(body.id, Number(vRow.legacy_id));
    assert.equal(body.product_id, tee.legacyId);
    assert.equal(body.admin_graphql_api_id, gid("ProductVariant", vRow.legacy_id));
    assert.equal(body.sku, vRow.sku);
    assert.equal(body.price, "29.99");
    assert.equal(body.inventory_quantity, 6);
    assert.equal(body.old_inventory_quantity, 0);
  });
});
