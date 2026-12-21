// Loads the catalogue of catalogue.ts (the one the recorded events captures were made with) into a local Archway Commerce engine, so the
// Storefront API answers of the engine can be compared with Shopify's. Run it once against a freshly reset database, with the engine running.
//
//   DATABASE_URL=postgres://postgres:dev@127.0.0.1:54418/commerce_events PG_CONTAINER=archway-commerce-pg18 sh scripts/db-reset.sh
//   (start the engine on ENGINE_URL, see below)
//   DATABASE_URL=postgres://postgres:dev@127.0.0.1:54418/commerce_events node scripts/shopify-events/seed-engine.ts
//
// Settings (environment): DATABASE_URL (required), ENGINE_URL (default
// http://127.0.0.1:4328), EVENTS_ORG_ID (default the demo org id), EVENTS_STOREFRONT_TOKEN (default events-engine-token).
// Writes go through the engine's admin HTTP API wherever a route exists. Product images, the blog and its article, the shop, the org and the
// stock location have no admin route, so they are written in SQL. The admin writes use an owner's key the seeder makes for the org (the shared
// admin token is bound to one configured shop and never approves, so a seeder that owns its org signs in as a person). Every write is sequential: each one locks the shop row for its legacy id.
import { createHash, randomUUIDv7 } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { oraclePath } from "../../conformance/lib/oracle.ts";
import { createDb, withTx } from "../../src/db/client.ts";
import { createKey } from "../../src/governance/keys.ts";
import { codeHash, issueGiftCard } from "../../src/giftcards/store.ts";
import { loadMapping, placeholderImageUrl } from "../lib/cloudinary-map.ts";
import { CODES, COLLECTIONS, PRODUCTS, SELLING_PLAN_GROUP, SWATCHES } from "./catalogue.ts";

const log = (...a: unknown[]) => console.log(...a);
const need = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}`);
  return value;
};

const DATABASE_URL = need("DATABASE_URL");
/** The owner key made for the org in step 1. Never printed. */
let ADMIN_TOKEN = "";
const ENGINE = (process.env.ENGINE_URL ?? "http://127.0.0.1:4328").replace(/\/$/, "");
const ORG = process.env.EVENTS_ORG_ID ?? "00000000-0000-4000-8000-000000000001";
const STOREFRONT_TOKEN = process.env.EVENTS_STOREFRONT_TOKEN ?? "events-engine-token";
const SHOP = { name: "Archway Commerce Events", currency: "USD", country: "US", flatShippingMinor: 500 };
const SWATCH_TYPE = "swatch";
const IMAGES_FILE = oraclePath("conformance/events/seed-images.json") ?? fileURLToPath(new URL("../../conformance/events/seed-images.json", import.meta.url));

// ---- helpers ----------------------------------------------------------------------------------------------------

const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });

/** "28.00" -> 2800 without floats (every price in the catalogue is a USD amount with two decimals). */
function minor(amount: string): number {
  const [whole, frac = ""] = amount.split(".");
  return Number(whole + frac.padEnd(2, "0").slice(0, 2));
}

type Json = Record<string, any>;
/** One admin call. Anything but 200 or 201 stops the run, including 202 (a write waiting for approval). Only the engine's error text is printed. */
async function api(method: "GET" | "POST" | "PUT" | "PATCH", path: string, body?: unknown): Promise<Json> {
  const res = await fetch(`${ENGINE}/admin/v1/orgs/${ORG}${path}`, {
    method,
    headers: { authorization: `Bearer ${ADMIN_TOKEN}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: Json = {};
  try { json = text ? JSON.parse(text) : {}; } catch { /* not JSON: reported below */ }
  if (res.status !== 200 && res.status !== 201) {
    const why = typeof json.error === "string" ? json.error : json.status === "pending_approval" ? `pending approval (${json.reason ?? ""})` : "no error text";
    throw new Error(`${method} ${path} -> ${res.status}: ${why}`);
  }
  return json;
}

/** The next `count` legacy ids of the shop (the numeric ids in gids), taken the way the engine takes them. */
async function legacyIds(count: number): Promise<bigint[]> {
  const { rows } = await pool.query<{ first: string }>(
    "update base.cm__shop_counters set next_legacy_id = next_legacy_id + $2 where org_id = $1 returning (next_legacy_id - $2)::text as first", [ORG, count]);
  const first = BigInt(rows[0].first);
  return Array.from({ length: count }, (_, i) => first + BigInt(i));
}

const gid = (type: string, legacyId: number | bigint | string) => `gid://shopify/${type}/${legacyId}`;
const counts: [string, number][] = [];
const step = (name: string, n: number, extra = "") => { counts.push([name, n]); log(`${name}: ${n}${extra ? ` (${extra})` : ""}`); };

// ---- 1. org, shop, stock location (SQL, as scripts/seed-mockshop.ts does) -------------------------------------------

await pool.query("insert into base.orgs (id, name) values ($1, $2)", [ORG, SHOP.name]);
await pool.query(
  `insert into base.cm__shops (org_id, name, currency, country, storefront_token_sha256, flat_shipping_minor) values ($1, $2, $3, $4, $5, $6)`,
  [ORG, SHOP.name, SHOP.currency, SHOP.country, createHash("sha256").update(STOREFRONT_TOKEN).digest("hex"), SHOP.flatShippingMinor]);
await pool.query("insert into base.cm__locations (org_id, id, name, is_default, active) values ($1, $2, 'Shop location', true, true)", [ORG, randomUUIDv7()]);
const keyDb = createDb(DATABASE_URL, 1);
ADMIN_TOKEN = (await createKey(keyDb.db, { orgId: ORG, kind: "person", role: "owner", display: "events seeder" })).key;
await keyDb.pool.end();
// A shipping zone is not needed: checkout falls back to the shop's flat shipping rate (src/pricing/load.ts, fallbackFlatMinor).
step("shop", 1, `org ${ORG}, USD, flat shipping 5.00, 1 location`);

// The admin API answers 200 only when the key is right: fail early and plainly if it is not.
await api("GET", "/metaobject-definitions");

// ---- 2. metaobject definition "swatch", its entries, product metafield definitions ----------------------------------

const swatchDef = await api("POST", "/metaobject-definitions", {
  type: SWATCH_TYPE, name: "Swatch", displayNameKey: "name", storefrontAccess: true,
  fieldDefinitions: [{ key: "name", name: "Name", type: "single_line_text_field", required: true }, { key: "color", name: "Colour", type: "color" }],
});
const swatchLegacy = new Map<string, number>(); // swatch handle -> metaobject legacy id
for (const s of SWATCHES) {
  const made = await api("POST", "/metaobjects", { type: SWATCH_TYPE, handle: s.handle, status: "active", fields: { name: s.name, color: s.color } });
  swatchLegacy.set(s.handle, made.legacyId);
}
step("metaobjects", SWATCHES.length, `definition "${SWATCH_TYPE}" with 2 fields`);

const metafieldDefinitions = [
  { key: "material", name: "Material", type: "single_line_text_field" },
  { key: "features", name: "Features", type: "list.single_line_text_field" },
  { key: "related", name: "Related products", type: "list.product_reference" },
  { key: "swatch", name: "Swatch", type: "metaobject_reference", validations: [{ name: "metaobject_definition_id", value: gid("MetaobjectDefinition", swatchDef.legacyId) }] },
];
for (const d of metafieldDefinitions) await api("POST", "/metafield-definitions", { ownerType: "PRODUCT", namespace: "custom", storefrontAccess: true, ...d });
step("metafield definitions", metafieldDefinitions.length, "custom.*, product, storefront read access");

// ---- 3. collections (manual, then smart with its tag rule) ----------------------------------------------------------

type Made = { id: string; legacyId: number; version: number };
const collections = new Map<string, Made>(); // handle -> id, legacy id, current version
const collectionBody = (c: { handle: string; title: string; description: string }) =>
  ({ handle: c.handle, title: c.title, descriptionHtml: `<p>${c.description}</p>`, sortOrder: "best_selling" });
for (const c of COLLECTIONS.manual) collections.set(c.handle, await api("POST", "/collections", collectionBody(c)) as Made);
for (const c of COLLECTIONS.smart) {
  const made = await api("POST", "/collections", collectionBody(c)) as Made;
  const ruled = await api("PUT", `/collections/${made.id}/rules`, {
    expectedVersion: made.version, ruleSet: { appliedDisjunctively: false, rules: [{ column: "TAG", relation: "EQUALS", condition: c.tag }] },
  });
  collections.set(c.handle, { ...made, version: ruled.version });
}
step("collections", collections.size, `${COLLECTIONS.manual.length} manual, ${COLLECTIONS.smart.length} smart`);

// ---- 4. products, options, variants, stock --------------------------------------------------------------------------

const products = new Map<string, Made>();
const variantsByProduct = new Map<string, Made[]>();
let variantCount = 0;
let zeroStock = 0;
for (const p of PRODUCTS) {
  const made = await api("POST", "/products", {
    handle: p.handle, title: p.title, vendor: p.vendor, productType: p.productType, tags: p.tags, status: "active", descriptionHtml: `<p>${p.description}</p>`,
  }) as Made;
  products.set(p.handle, made);
  const made_variants: Made[] = [];
  // Variants go in catalogue order: the engine numbers option values in the order they first appear.
  for (const v of p.variants) {
    const created = await api("POST", `/products/${made.id}/variants`, {
      priceMinor: minor(v.price), ...(v.compareAt ? { compareAtMinor: minor(v.compareAt) } : {}), sku: v.sku,
      ...(p.optionNames.length ? { options: p.optionNames.map((name, i) => ({ name, value: v.options[i] })) } : {}),
    }) as Made;
    // A stock of 0 still creates the inventory level (set to 0), so the variant is tracked and sold out, as in Shopify.
    await api("PUT", `/variants/${created.id}/stock`, { expectedVersion: created.version, onHand: v.stock, reason: "received" });
    if (v.stock === 0) zeroStock++;
    made_variants.push(created);
    variantCount++;
  }
  variantsByProduct.set(p.handle, made_variants);
}
step("products", products.size, "active, with options, vendor, type, tags, description");
step("variants", variantCount, `price, compareAt, sku, stock set per variant; ${zeroStock} with stock 0`);

// ---- 5. manual collection members -------------------------------------------------------------------------------------

let memberships = 0;
for (const c of COLLECTIONS.manual) {
  let collection = collections.get(c.handle)!;
  for (const p of PRODUCTS.filter((x) => x.collections.includes(c.handle))) {
    const out = await api("PUT", `/collections/${collection.id}/products/${products.get(p.handle)!.id}`, { expectedVersion: collection.version });
    collection = { ...collection, version: out.version };
    memberships++;
  }
  collections.set(c.handle, collection);
}
step("collection memberships (manual)", memberships);

// ---- 6. product images (no admin route: SQL into cm__media) ---------------------------------------------------------------

type Image = { url: string; altText: string | null; width: number; height: number };
const captured: Record<string, Image> = existsSync(IMAGES_FILE) ? JSON.parse(readFileSync(IMAGES_FILE, "utf8")) : {};
/** Product handle -> the first picture the image mapping has for it. Empty without a mapping. */
const mappedImage = new Map<string, string>();
for (const v of Object.values(loadMapping().images)) {
  if (v.kind !== "product-image") continue;
  const slug = v.publicId.split("/products/")[1].split("/")[0];
  if (!mappedImage.has(slug)) mappedImage.set(slug, v.deliveryUrl);
}
let imagesFromCapture = 0;
const imageIds = await legacyIds(PRODUCTS.length * 2); // a media id and a ProductImage id for each product
for (const [i, p] of PRODUCTS.entries()) {
  const fromCapture = captured[p.handle];
  const image: Image = fromCapture ?? { url: mappedImage.get(p.image) ?? placeholderImageUrl("products", p.image), altText: `${p.title} photo`, width: 800, height: 800 };
  if (fromCapture) imagesFromCapture++;
  const mediaId = randomUUIDv7();
  await pool.query(
    `insert into base.cm__media (org_id, id, legacy_id, image_legacy_id, product_id, position, kind, url, alt, width, height) values ($1, $2, $3, $4, $5, 0, 'image', $6, $7, $8, $9)`,
    [ORG, mediaId, imageIds[i * 2], imageIds[i * 2 + 1], products.get(p.handle)!.id, image.url, image.altText ?? null, image.width, image.height]);
}
step("product images", PRODUCTS.length, `${imagesFromCapture} from seed-images.json, ${PRODUCTS.length - imagesFromCapture} from the image mapping or placeholders`);

// (No filter settings are written: with none, the engine answers Availability and Price as Shopify does.)

// ---- 7. metafield values (material, features, related, swatch) ------------------------------------------------------------

const metafields = PRODUCTS.flatMap((p) => {
  const ownerId = products.get(p.handle)!.id;
  const one = (key: string, value: string) => ({ ownerType: "PRODUCT", ownerId, namespace: "custom", key, value });
  return [
    ...(p.metafields?.material ? [one("material", p.metafields.material)] : []),
    ...(p.features ? [one("features", JSON.stringify(p.features))] : []),
    ...(p.related ? [one("related", JSON.stringify(p.related.map((h) => gid("Product", products.get(h)!.legacyId))))] : []),
    ...(p.swatch ? [one("swatch", gid("Metaobject", swatchLegacy.get(p.swatch)!))] : []),
  ];
});
for (let i = 0; i < metafields.length; i += 25) await api("PUT", "/metafields", { metafields: metafields.slice(i, i + 25) });
step("metafield values", metafields.length);

// ---- 8. page (admin API), blog and article (SQL: no admin route) -----------------------------------------------------------

const page = await api("POST", "/pages", {
  handle: "ev-about-us", title: "About Events", bodyHtml: "<p>This page lives on the Archway events dev store.</p><p>It has two paragraphs.</p>",
});
const [blogLegacy, articleLegacy] = await legacyIds(2);
const blogId = randomUUIDv7();
await pool.query("insert into base.cm__blogs (org_id, id, legacy_id, handle, title) values ($1, $2, $3, 'ev-journal', 'Events Journal')", [ORG, blogId, blogLegacy]);
await pool.query(
  `insert into base.cm__articles (org_id, id, legacy_id, blog_id, handle, title, author_name, content_html, excerpt, tags, published_at)
   values ($1, $2, $3, $4, 'ev-spring-lookbook', 'Spring lookbook', 'Events Editor', '<p>Light layers and linen.</p>', 'Light layers.', '{spring,lookbook}', now())`,
  [ORG, randomUUIDv7(), articleLegacy, blogId]);
step("content", 3, "page ev-about-us (API), blog ev-journal and article ev-spring-lookbook (SQL)");

// ---- 9. menus -------------------------------------------------------------------------------------------------------------------

const hoodie = products.get("ev-pullover-hoodie")!;
const coll = (h: string) => gid("Collection", collections.get(h)!.legacyId);
const mainMenu = [
  { title: "Home", type: "FRONTPAGE" },
  { title: "Shop", type: "CATALOG", items: [
    { title: "Menswear", type: "COLLECTION", resourceId: coll("ev-menswear"), items: [{ title: "Hoodie", type: "PRODUCT", resourceId: gid("Product", hoodie.legacyId) }] },
    { title: "Accessories", type: "COLLECTION", resourceId: coll("ev-accessories") },
    { title: "Sale", type: "COLLECTION", resourceId: coll("ev-sale-items"), tags: ["featured"] },
  ] },
  { title: "Journal", type: "BLOG", resourceId: gid("Blog", blogLegacy) },
  { title: "About", type: "PAGE", resourceId: gid("OnlineStorePage", page.legacyId) },
];
const footerMenu = [
  { title: "Search", type: "SEARCH" }, // the engine builds the search URL itself and refuses one on this type
  { title: "Help", type: "HTTP", url: "https://example.com/help", items: [
    { title: "Shipping", type: "HTTP", url: "https://example.com/shipping" }, { title: "Returns", type: "HTTP", url: "https://example.com/returns" },
  ] },
  { title: "About", type: "PAGE", resourceId: gid("OnlineStorePage", page.legacyId) },
];
await api("POST", "/menus", { handle: "main-menu", title: "Main menu", items: mainMenu });
await api("POST", "/menus", { handle: "footer", title: "Footer menu", items: footerMenu });
const itemCount = (items: any[]): number => items.reduce((n, i) => n + 1 + itemCount(i.items ?? []), 0);
step("menus", 2, `main-menu ${itemCount(mainMenu)} items over 3 levels, footer ${itemCount(footerMenu)} items`);

// ---- 10. url redirects ----------------------------------------------------------------------------------------------------------

const redirects = [["/old-hoodie", "/products/ev-pullover-hoodie"], ["/old-sale", "/collections/ev-sale-items"]];
for (const [path, target] of redirects) await api("POST", "/redirects", { path, target });
step("url redirects", redirects.length);

// ---- 11. selling plan group on the two subscription products ----------------------------------------------------------------------

const plan = (name: string, n: number, discount: number) => ({
  name, description: `Delivered every ${n} month${n > 1 ? "s" : ""}, ${discount}% off`, options: [`Every ${n} month${n > 1 ? "s" : ""}`],
  billing: { interval: "MONTH", intervalCount: n }, adjustment: { type: "percentage", value: discount },
});
const subscribed = PRODUCTS.filter((p) => p.sellingPlans).map((p) => products.get(p.handle)!.id);
await api("POST", "/selling-plan-groups", {
  name: SELLING_PLAN_GROUP, options: ["Delivery frequency"], plans: [plan("Monthly, 10% off", 1, 10), plan("Every 2 months, 15% off", 2, 15)], productIds: subscribed,
});
step("selling plan groups", 1, `"${SELLING_PLAN_GROUP}", 2 plans, on ${subscribed.length} products`);

// ---- 12. discounts: the code on everything, the automatic one on the sale collection ----------------------------------------------------

const noStacking = { product: false, order: false, shipping: true };
await api("POST", "/discounts", {
  method: "code", code: CODES.discount, title: CODES.discount, kind: "percentage", class: "order", percentOff: 10, appliesTo: "all",
  combinesWith: noStacking, startsAt: "2026-01-01T00:00:00Z",
});
await api("POST", "/discounts", {
  method: "automatic", title: CODES.automaticTitle, kind: "percentage", class: "product", percentOff: 15, appliesTo: "collections",
  collectionIds: [collections.get("ev-sale-items")!.id], combinesWith: noStacking, startsAt: "2026-01-01T00:00:00Z",
});
step("discounts", 2, `code ${CODES.discount} 10% on everything, automatic 15% on collection ev-sale-items; both combine with shipping discounts only`);

// ---- what the Storefront API shows ---------------------------------------------------------------------------------------------------------

async function storefront(query: string): Promise<Json> {
  const res = await fetch(`${ENGINE}/api/2026-10/graphql.json`, {
    method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": STOREFRONT_TOKEN }, body: JSON.stringify({ query }),
  });
  const body = await res.json() as Json;
  if (body.errors) throw new Error(`Storefront query failed: ${JSON.stringify(body.errors).slice(0, 300)}`);
  return body.data;
}
const seen = await storefront(`{
  products(first: 50) { nodes { handle availableForSale featuredImage { url } } }
  collection(handle: "ev-sale-items") { products(first: 20) { nodes { handle } } }
  menu(handle: "main-menu") { items { items { items { title } } } }
  metaobjects(type: "swatch", first: 10) { nodes { handle } }
  urlRedirects(first: 10) { nodes { path } }
}`);
const available = seen.products.nodes.filter((n: Json) => n.availableForSale).length;
const withImage = seen.products.nodes.filter((n: Json) => n.featuredImage).length;
log(`storefront sees: ${seen.products.nodes.length} products (${available} available, ${withImage} with image), sale collection ${seen.collection?.products.nodes.length ?? "missing"}, `
  + `menu depth-3 items ${seen.menu?.items.flatMap((i: Json) => i.items.flatMap((j: Json) => j.items)).length ?? "missing"}, swatches ${seen.metaobjects.nodes.length}, redirects ${seen.urlRedirects.nodes.length}`);

// ---- gift card: the card the gift card fixtures spend (50.00, the amount of the card on the dev store) ---------------
// The code is the one conformance/events/run.ts sends for @gift-card-code. issueGiftCard is the engine's own issue path (a ledger row and an outbox event).
const giftCode = (process.env.SHOPIFY_EVENTS_GIFT_CARD_CODE ?? "EVENTSGIFT0000000").replace(/[\s-]+/g, "").toUpperCase();
const giftDb = createDb(DATABASE_URL, 1);
await withTx(giftDb.db, (tx) => issueGiftCard(tx, ORG, { initialMinor: 5000, currency: SHOP.currency, codeSha256: codeHash(giftCode), lastCharacters: giftCode.slice(-4), expiresAt: null, note: "Archway events capture" }, "seed-engine", randomUUIDv7()));
await giftDb.pool.end();
step("gift cards", 1, "50.00 USD");

log(`
GAPS (in the recorded shop, not seeded):
- Articles have no admin route (the article and its tags are written in SQL above).
- Selling plan group merchantCode, group description and group position: the engine's group has name, appName and options only (src/subscriptions/plans.ts).
- Footer SEARCH item url: the engine refuses a url on a SEARCH item and builds /search itself (src/content/menus.ts).
- Product publication (Online Store publication) and page isPublished: the engine has no such setting; every row is visible.
- Article excerpt is stored as plain text ("Light layers."); the engine has one excerpt column, no HTML variant (src/db/schema.ts articles).`);

await pool.end();
