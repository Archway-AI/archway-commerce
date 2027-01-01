// Seeds the Archway "demo" org with the public catalog of mock.shop (Shopify's demo store).
// Usage: DATABASE_URL=postgres://... node scripts/seed-mockshop.ts
// Pass --second-shop to seed the same public fixtures under the second conformance shop.
// Idempotent: every row gets a deterministic uuid derived from its Shopify numeric id, so a second
// run upserts the same rows, and a row that already matches is not written. Shopify's numeric ids are kept as
// legacy_id so gids match recorded responses.
// Every image URL is the one scripts/lib/cloudinary-map.ts gives for it (a hosted asset, else a placeholder), so no
// source URL reaches the database.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { listConformanceFixtures, resolveOracleDir } from "../conformance/lib/oracle.ts";
import { and, eq, getTableColumns, getTableName, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { sanitizeHtml } from "../src/admin/sanitize.ts";
import { createDb } from "../src/db/client.ts";
import type { Tx } from "../src/db/client.ts";
import { withOrg } from "../src/db/org-scope.ts";
import * as cm from "../src/db/schema.ts";
import { shopCurrency } from "../src/shop/currency.ts";
import { sealSecret, sealSecretWithDek } from "../src/shop/secrets.ts";
import { ignoredReason, settingsFromEnv, storedSettings } from "../src/shop/settings.ts";
import { activeShopDek, ensureActiveShopDek, lockShopDeks } from "../src/shop/shop-keys.ts";
import { loadMapping, storedImageUrl } from "./lib/cloudinary-map.ts";
import { fetchSnapshot } from "./lib/mockshop.ts";
import type { Img, MockProduct, MockVariant, Money, Snapshot } from "./lib/mockshop.ts";

const secondShop = process.argv.includes("--second-shop");
const ORG_ID = secondShop ? "00000000-0000-4000-8000-000000000002" : "00000000-0000-4000-8000-000000000001";
const STOREFRONT_TOKEN = secondShop ? "second-conformance-shop" : "prototype-not-a-secret";
const STOCK_WHEN_AVAILABLE = 25;
const FLAT_SHIPPING_MINOR = 500; // the demo shop's one flat shipping rate (5.00 in the shop currency)
const POLICY_KINDS = ["privacy", "refund", "shipping", "terms_of_service", "terms_of_sale", "subscription", "contact", "legal_notice"];
const FIXTURES = new URL("../conformance/fixtures/", import.meta.url);

const ENV_SETTINGS = settingsFromEnv(process.env);
const IMAGES = loadMapping();
const imageUrl = (sourceUrl: string) => storedImageUrl(IMAGES, sourceUrl, ENV_SETTINGS.urls.publicUrl);

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("Set DATABASE_URL (e.g. postgres://postgres:dev@127.0.0.1:54417/commerce_seed)");

// ---- ids ---------------------------------------------------------------------------------

// "gid://shopify/Product/123" -> "123". Fails loudly on a non-numeric id so it gets reported, not guessed.
function legacyId(gid: string, type: string): string {
  const m = /^gid:\/\/shopify\/(\w+)\/(\d+)$/.exec(gid);
  if (!m || m[1] !== type) throw new Error(`Expected numeric gid of type ${type}, got ${gid}`);
  return m[2];
}

// Shopify's own taxonomy ids are "gid://shopify/TaxonomyCategory/aa-2-1"; the table keeps "aa-2-1".
const taxonomyId = (gid: string): string => {
  const m = /^gid:\/\/shopify\/TaxonomyCategory\/([\w-]+)$/.exec(gid);
  if (!m) throw new Error(`Expected a taxonomy category gid, got ${gid}`);
  return m[1];
};

// The app supplies UUIDv7 ids. The seed needs the same id on every run, so it builds a valid UUIDv7 whose
// 48-bit timestamp is a fixed instant and whose remaining bits come from a hash of the name.
const SEED_INSTANT_MS = Date.UTC(2026, 11, 5);
const NAMESPACE = createHash("sha1").update("archway-commerce mock.shop seed v3").digest();
function uid(name: string): string {
  const h = createHash("sha1").update(NAMESPACE).update(name).digest().subarray(0, 16);
  h.writeUIntBE(SEED_INSTANT_MS, 0, 6);
  h[6] = (h[6] & 0x0f) | 0x70;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

// "40.0" -> 4000 in the currency's minor units, without floats.
function toMinor(m: Money): number {
  const digits = new Intl.NumberFormat("en", { style: "currency", currency: m.currencyCode }).resolvedOptions().maximumFractionDigits ?? 2;
  const [whole, frac = ""] = m.amount.split(".");
  return Number(whole + frac.padEnd(digits, "0").slice(0, digits));
}

const GRAMS_PER_UNIT: Record<string, number> = { GRAMS: 1, KILOGRAMS: 1000, OUNCES: 28.349523125, POUNDS: 453.59237 };
const toGrams = (v: MockVariant): number | null => (v.weight == null ? null : Math.round(v.weight * GRAMS_PER_UNIT[v.weightUnit]));

// ---- build rows --------------------------------------------------------------------------

type Row = Record<string, unknown>;
type Rows = {
  taxonomy: Row[]; products: Row[]; media: Row[]; options: Row[]; optionValues: Row[]; variants: Row[]; variantOptionValues: Row[];
  collections: Row[]; collectionProducts: Row[]; recommendations: Row[]; pages: Row[]; blogs: Row[]; articles: Row[]; policies: Row[];
  locations: Row[]; adjustments: Row[]; discounts: Row[];
  /** The snapshot's subscription policy body: an earlier seed stored it (null Shopify id). A reseed removes that row, and only that one. */
  legacySubscriptionBody: string | null;
  /** Largest Shopify numeric id imported: cm__shop_counters.next_legacy_id must stay above it. */
  maxLegacyId: bigint;
};

// Recorded mock.shop answers to productRecommendations (one fixture per product and intent), as handle lists.
type RecordedRecommendation = { handle: string; intent: "related" | "complementary"; recommended: string[] };
function readRecordedRecommendations(): RecordedRecommendation[] {
  return listConformanceFixtures(
    fileURLToPath(FIXTURES),
    "conformance/fixtures",
    (f) => f.startsWith("productRecommendations--"),
  ).flatMap(({ file, fullPath }) => {
    const fixture = JSON.parse(readFileSync(fullPath, "utf8"));
    if (fixture.response.data.productRecommendations === null) return []; // a handle with no product
    const intent = String(fixture.variables.intent).toLowerCase();
    if (intent !== "related" && intent !== "complementary") throw new Error(`${file}: unknown intent ${fixture.variables.intent}`);
    return [{ handle: fixture.variables.handle, intent, recommended: (fixture.response.data.productRecommendations as { handle: string }[]).map((p) => p.handle) }];
  });
}

function buildRows(snap: Snapshot, notes: string[]): Rows {
  const sharedVariants = new Set<string>();
  const org_id = ORG_ID;
  const r: Rows = {
    taxonomy: [], products: [], media: [], options: [], optionValues: [], variants: [], variantOptionValues: [],
    collections: [], collectionProducts: [], recommendations: [], pages: [], blogs: [], articles: [], policies: [],
    locations: [], adjustments: [], discounts: [], legacySubscriptionBody: null, maxLegacyId: 0n,
  };
  const seen = (n: string) => { if (BigInt(n) > r.maxLegacyId) r.maxLegacyId = BigInt(n); return n; };
  const locationId = uid("location:Warehouse");
  r.locations.push({ org_id, id: locationId, name: "Warehouse" });

  const products = snap.products.filter((p) => !p.isGiftCard);
  const productUuid = new Map<string, string>(); // gid -> uuid
  const optionValueUuid = new Map<string, string>(); // `${productGid}|${optionName}|${valueName}`

  // A combined listing (the "hoodie") lists variants that other products own. The variant row belongs to the
  // listing that has the fewest variants (the child); every other listing that shows it is that child's parent.
  const listers = new Map<string, MockProduct[]>();
  for (const p of products) for (const v of p.variants.nodes) listers.set(v.id, [...(listers.get(v.id) ?? []), p]);
  const variantOwner = new Map<string, MockProduct>();
  const listingParent = new Map<string, MockProduct>(); // child product gid -> parent listing
  for (const [variantGid, lists] of listers) {
    const owner = lists.reduce((a, b) => (b.variants.nodes.length < a.variants.nodes.length ? b : a));
    variantOwner.set(variantGid, owner);
    for (const other of lists.filter((p) => p !== owner)) {
      const known = listingParent.get(owner.id);
      if (known && known !== other) throw new Error(`${owner.handle} is listed by two parents: ${known.handle}, ${other.handle}`);
      listingParent.set(owner.id, other);
    }
  }
  const productId = (p: { id: string }) => uid(`product:${legacyId(p.id, "Product")}`);

  const taxonomy = new Map<string, Row>();
  for (const p of products) {
    const pid = productId(p);
    productUuid.set(p.id, pid);
    if (p.category) {
      const chain = [p.category, ...p.category.ancestors]; // the category, then its parent, then up to the root
      chain.forEach((c, i) => taxonomy.set(taxonomyId(c.id), { org_id, id: taxonomyId(c.id), name: c.name, parent_id: chain[i + 1] ? taxonomyId(chain[i + 1].id) : null }));
    }
    const parent = listingParent.get(p.id);
    r.products.push({
      org_id, id: pid, legacy_id: seen(legacyId(p.id, "Product")), handle: p.handle, title: p.title,
      description: p.description, description_html: p.descriptionHtml, vendor: p.vendor, product_type: p.productType,
      tags: p.tags, status: "active", is_gift_card: false, category_id: p.category ? taxonomyId(p.category.id) : null,
      combined_listing_parent_id: parent ? productId(parent) : null, seo_title: p.seo.title, seo_description: p.seo.description,
      published_at: p.publishedAt, created_at: p.createdAt, updated_at: p.updatedAt,
    });

    // Media: cm__media.legacy_id is the MediaImage id (unique per row); image_legacy_id is the ProductImage id
    // the Storefront API shows as Image.id, which several media rows can share.
    const mediaByImage = new Map<string, string>(); // ProductImage gid -> media uuid (this product)
    p.media.nodes.forEach((m, i) => {
      if (m.__typename !== "MediaImage" || !m.image) { notes.push(`skipped non-image media ${m.id} on ${p.handle}`); return; }
      const mid = uid(`media:${legacyId(m.id, "MediaImage")}`);
      mediaByImage.set(m.image.id, mid);
      r.media.push({
        org_id, id: mid, legacy_id: seen(legacyId(m.id, "MediaImage")), image_legacy_id: seen(legacyId(m.image.id, "ProductImage")),
        product_id: pid, position: i, kind: "image",
        url: imageUrl(m.image.url), alt: m.image.altText ?? m.alt, width: m.image.width, height: m.image.height,
      });
    });

    p.options.forEach((o, oi) => {
      const oid = uid(`option:${legacyId(o.id, "ProductOption")}`);
      r.options.push({ org_id, id: oid, legacy_id: seen(legacyId(o.id, "ProductOption")), product_id: pid, name: o.name, position: oi });
      o.optionValues.forEach((v, vi) => {
        const vid = uid(`optionvalue:${legacyId(v.id, "ProductOptionValue")}`);
        optionValueUuid.set(`${p.id}|${o.name}|${v.name}`, vid);
        if (v.swatch?.image) notes.push(`swatch image not stored for ${p.handle} ${o.name}/${v.name}`);
        r.optionValues.push({
          org_id, id: vid, legacy_id: seen(legacyId(v.id, "ProductOptionValue")), option_id: oid, name: v.name, position: vi,
          swatch_color: v.swatch?.color ?? null, swatch_media_id: null,
        });
      });
    });

    // Variants. The row belongs to its owning product. A combined-listing parent shows its children's variants
    // through combined_listing_parent_id, and still gets option-value links so they have a position in its options.
    p.variants.nodes.forEach((v, vi) => {
      const vlegacy = seen(legacyId(v.id, "ProductVariant"));
      const vid = uid(`variant:${vlegacy}`);
      if (variantOwner.get(v.id) === p) {
        r.variants.push({
          org_id, id: vid, legacy_id: vlegacy, product_id: pid, title: v.title, sku: v.sku, barcode: v.barcode, position: vi,
          price_minor: toMinor(v.price), compare_at_minor: v.compareAtPrice ? toMinor(v.compareAtPrice) : null,
          currency: v.price.currencyCode, media_id: v.image ? (mediaByImage.get(v.image.id) ?? null) : null,
          taxable: v.taxable, requires_shipping: v.requiresShipping, weight_grams: toGrams(v),
        });
        // The ledger refuses an all-zero adjustment, so a variant with no stock gets a level and no entry.
        if (v.availableForSale) r.adjustments.push({
          org_id, id: uid(`adjustment:seed:${vlegacy}`), variant_id: vid, location_id: locationId,
          on_hand_delta: STOCK_WHEN_AVAILABLE, committed_delta: 0, reason: "seed",
        });
      } else {
        sharedVariants.add(`${p.handle} lists ${v.id.split("/")[4]}`);
      }
      for (const so of v.selectedOptions) {
        const opt = p.options.find((o) => o.name === so.name);
        const valueId = optionValueUuid.get(`${p.id}|${so.name}|${so.value}`);
        if (!opt || !valueId) throw new Error(`Unresolved option ${so.name}=${so.value} on ${p.handle} variant ${v.id}`);
        r.variantOptionValues.push({
          org_id, variant_id: vid, option_id: uid(`option:${legacyId(opt.id, "ProductOption")}`), option_value_id: valueId,
        });
      }
    });
  }

  snap.collections.forEach((c) => {
    const cid = uid(`collection:${legacyId(c.id, "Collection")}`);
    const img: Img | null = c.image;
    r.collections.push({
      org_id, id: cid, legacy_id: seen(legacyId(c.id, "Collection")), handle: c.handle, title: c.title,
      description: c.description, description_html: c.descriptionHtml, image_url: img ? imageUrl(img.url) : null,
      image_alt: img?.altText ?? null, image_width: img?.width ?? null, image_height: img?.height ?? null,
      seo_title: c.seo.title, seo_description: c.seo.description, sort_order: "manual", updated_at: c.updatedAt,
    });
    let position = 0;
    for (const p of c.products.nodes) {
      const pid = productUuid.get(p.id);
      if (!pid) { notes.push(`collection ${c.handle}: skipped member ${p.handle} (not imported)`); continue; }
      r.collectionProducts.push({ org_id, collection_id: cid, product_id: pid, position: position++ });
    }
  });

  for (const pg of snap.pages) {
    r.pages.push({
      org_id, id: uid(`page:${legacyId(pg.id, "Page")}`), legacy_id: seen(legacyId(pg.id, "Page")), handle: pg.handle,
      title: pg.title, body_html: sanitizeHtml(pg.body, "page"), body_summary: pg.bodySummary, seo_title: pg.seo.title,
      seo_description: pg.seo.description, updated_at: pg.updatedAt,
    });
  }
  for (const b of snap.blogs) {
    const bid = uid(`blog:${legacyId(b.id, "Blog")}`);
    // The Storefront API shows a blog's and an article's last change only in the sitemap.
    const latestArticle = b.articles.nodes.map((a) => a.publishedAt).sort().at(-1);
    const blogUpdated = snap.sitemap.BLOG[b.handle] ?? latestArticle;
    if (!snap.sitemap.BLOG[b.handle]) notes.push(`blog ${b.handle}: not in the BLOG sitemap, updated_at taken from its newest article`);
    r.blogs.push({
      org_id, id: bid, legacy_id: seen(legacyId(b.id, "Blog")), handle: b.handle, title: b.title,
      seo_title: b.seo.title, seo_description: b.seo.description, updated_at: blogUpdated,
    });
    for (const a of b.articles.nodes) {
      const articleUpdated = snap.sitemap.ARTICLE[a.handle] ?? snap.sitemap.ARTICLE[`${b.handle}/${a.handle}`];
      if (!articleUpdated) notes.push(`article ${a.handle}: not in the ARTICLE sitemap, updated_at taken from publishedAt`);
      r.articles.push({
        org_id, id: uid(`article:${legacyId(a.id, "Article")}`), legacy_id: seen(legacyId(a.id, "Article")), blog_id: bid,
        handle: a.handle, title: a.title, author_name: a.authorV2?.name ?? "", content_html: sanitizeHtml(a.contentHtml, "page"), // as every rich-text write stores it (pages, articles, policies)
        excerpt: sanitizeHtml(a.excerpt ?? "", "page"), image_url: a.image ? imageUrl(a.image.url) : null, published_at: a.publishedAt, updated_at: articleUpdated ?? a.publishedAt,
      });
    }
  }

  for (const [kind, pol] of Object.entries(snap.shop.policies)) {
    if (pol && !pol.id && kind === "subscription") r.legacySubscriptionBody = pol.body; // Null Shopify id: not stored, no default text is served.
    if (!pol?.id) continue;
    if (!POLICY_KINDS.includes(kind)) { notes.push(`policy ${kind} not stored (kind not allowed by schema)`); continue; }
    r.policies.push({
      org_id, kind, legacy_id: seen(legacyId(pol.id, "ShopPolicy")),
      title: pol.title, handle: pol.handle, body_html: sanitizeHtml(pol.body, "page"), // as the policy write path stores it
    });
  }

  const byHandle = new Map(products.map((p) => [p.handle, productUuid.get(p.id)!]));
  const recordedRecommendations = readRecordedRecommendations();
  if (recordedRecommendations.length === 0 && (resolveOracleDir() || process.env.DEBUG)) {
    notes.push("no productRecommendations fixtures present (set ARCHWAY_ORACLE_DIR to seed recorded recommendations)");
  }
  for (const rec of recordedRecommendations) {
    const owner = byHandle.get(rec.handle);
    if (!owner) { notes.push(`recommendations for ${rec.handle}: product not imported`); continue; }
    let position = 0;
    for (const handle of rec.recommended) {
      const target = byHandle.get(handle);
      if (!target) { notes.push(`recommendation ${rec.handle} -> ${handle} skipped (not imported)`); continue; }
      r.recommendations.push({ org_id, product_id: owner, intent: rec.intent, recommended_product_id: target, position: position++ });
    }
  }

  r.taxonomy = [...taxonomy.values()];
  if (sharedVariants.size) {
    notes.push(`${sharedVariants.size} variants appear in a combined listing: each row stays with its child product, and the parent shows it through combined_listing_parent_id`);
  }
  r.discounts.push({
    org_id, id: uid("discount:WELCOME10"), code: "WELCOME10", kind: "percentage", percent_off: "10.00", active: true,
  });
  return r;
}

// ---- write -------------------------------------------------------------------------------

const { pool, db } = createDb(databaseUrl, 1);

// Insert or update, writing only rows that differ, so a rerun with the same data writes nothing.
// Rows use the database's column names; the table's model says which property each one maps to and how to encode it.
async function upsert(tx: Tx, table: PgTable, rows: Row[], conflict: string[], doNothing = false) {
  if (!rows.length) return;
  const columns = getTableColumns(table);
  const propertyOf = new Map(Object.entries(columns).map(([property, column]) => [column.name, property]));
  const property = (name: string) => {
    const found = propertyOf.get(name);
    if (!found) throw new Error(`${getTableName(table)} has no column ${name}`);
    return found;
  };
  const names = Object.keys(rows[0]);
  const update = names.filter((c) => !conflict.includes(c));
  // The model reads timestamps as Dates; the snapshot carries them as ISO text.
  const encode = (name: string, value: unknown) => (columns[property(name)].dataType === "date" && typeof value === "string" ? new Date(value) : value);
  const values = rows.map((row) => Object.fromEntries(names.map((name) => [property(name), encode(name, row[name])])));
  const target = conflict.map((c) => columns[property(c)]);
  const excluded = (name: string) => sql`excluded.${sql.identifier(name)}`;
  for (let i = 0; i < values.length; i += 500) {
    const insert = tx.insert(table).values(values.slice(i, i + 500) as never);
    if (doNothing || !update.length) await insert.onConflictDoNothing({ target });
    else await insert.onConflictDoUpdate({
      target,
      set: Object.fromEntries(update.map((c) => [property(c), excluded(c)])),
      setWhere: sql`(${sql.join(update.map((c) => sql`${columns[property(c)]}`), sql`, `)}) is distinct from (${sql.join(update.map(excluded), sql`, `)})`,
    });
  }
}

const ORG = ["org_id", "id"];

// Join tables have no identity of their own and nothing points at them: after the upsert, drop the rows
// that the snapshot no longer has. Keys are compared as text, so one query serves every key type.
// `key` holds column names from this file, never input, so it is spliced in as raw SQL.
async function dropRowsNotIn(tx: Tx, table: PgTable, rows: Row[], key: string[]) {
  const wanted = rows.map((r) => Object.fromEntries(key.map((k) => [k, String(r[k])])));
  await tx.execute(sql`delete from ${table} where org_id = ${ORG_ID}
    and (${sql.raw(key.map((k) => `${k}::text`).join(", "))}) not in (
      select ${sql.raw(key.join(", "))} from jsonb_to_recordset(${JSON.stringify(wanted)}::jsonb) as k(${sql.raw(key.map((k) => `${k} text`).join(", "))}))`);
}

// Full-text document for cm__products.search: the catalog write path fills it, the database does not.
const SEARCH_DOCUMENT = `to_tsvector('simple', title || ' ' || description || ' ' || vendor || ' ' || product_type || ' ' || array_to_string(tags, ' '))`;

function validEnvUrl(name: string, raw: string | undefined): string | null {
  const value = raw?.trim();
  if (!value || ignoredReason(name, value) !== null) return null;
  const parsed = URL.parse(value);
  if (!parsed || parsed.username || parsed.password) return null;
  return value;
}

async function seedShopEnvConfig(tx: Tx) {
  const urlDefaults: Record<string, string> = {};
  for (const [name, raw] of [
    ["urls.publicUrl", ENV_SETTINGS.urls.publicUrl],
    ["urls.storefrontUrl", ENV_SETTINGS.urls.storefrontUrl],
    ["urls.storefrontOrigin", ENV_SETTINGS.urls.storefrontOrigin],
  ] as const) {
    const valid = validEnvUrl(name, raw);
    if (valid) urlDefaults[name] = valid;
  }

  if (Object.keys(urlDefaults).length > 0) {
    const [existingRow] = await tx.select({ settings: cm.shopSettingsRows.settings })
      .from(cm.shopSettingsRows).where(eq(cm.shopSettingsRows.orgId, ORG_ID));
    const current = storedSettings(existingRow?.settings);
    const next: Record<string, string> = { ...(current as Record<string, string>) };
    let changed = false;
    for (const [key, value] of Object.entries(urlDefaults)) {
      if (current[key] === undefined) {
        next[key] = value;
        changed = true;
      }
    }
    if (changed) {
      await tx.insert(cm.shopSettingsRows).values({ orgId: ORG_ID, settings: next })
        .onConflictDoUpdate({ target: cm.shopSettingsRows.orgId, set: { settings: next } });
    }
  }

  const secretCandidates: Array<readonly [string, string]> = [];
  for (const [name, raw] of [
    ["webhooks.signingKey", ENV_SETTINGS.webhooks.signingKey],
    ["customer.secret", ENV_SETTINGS.customer.secret],
  ] as const) {
    const value = raw?.trim();
    if (value && !value.includes("\0") && value.length <= 32_768) secretCandidates.push([name, value]);
  }

  if (process.env.ARCHWAY_SECRETS_KEY?.trim() && secretCandidates.length > 0) {
    const existingSecrets = new Set(
      (await tx.select({ name: cm.shopSecrets.name }).from(cm.shopSecrets).where(eq(cm.shopSecrets.orgId, ORG_ID)))
        .map((row) => row.name),
    );
    const missing = secretCandidates.filter(([name]) => !existingSecrets.has(name));
    if (missing.length > 0) {
      await lockShopDeks(tx, ORG_ID);
      const dek = process.env.ARCHWAY_SHOP_DEK_ENABLED === "true"
        ? await ensureActiveShopDek(tx, ORG_ID)
        : await activeShopDek(tx, ORG_ID);
      for (const [name, value] of missing) {
        const sealed = dek
          ? sealSecretWithDek(ORG_ID, name, value, `seed:${name}`, dek)
          : sealSecret(ORG_ID, name, value, `seed:${name}`);
        await tx.insert(cm.shopSecrets)
          .values({ orgId: ORG_ID, name, keyId: sealed.keyId, ciphertext: sealed.ciphertext })
          .onConflictDoNothing({ target: [cm.shopSecrets.orgId, cm.shopSecrets.name] });
      }
    }
  }
}

async function seed(snap: Snapshot, r: Rows) {
  await db.transaction(async (tx) => {
    await tx.insert(cm.orgs).values({ id: ORG_ID, name: "Archway Demo" })
      .onConflictDoUpdate({ target: cm.orgs.id, set: { name: sql`excluded.name` } });
    const tokenHash = createHash("sha256").update(STOREFRONT_TOKEN).digest("hex");
    await upsert(tx, cm.shops, [{
      org_id: ORG_ID, name: snap.shop.name, currency: shopCurrency(snap.shop.currencyCode, "currency"), country: snap.shop.countryCode, storefront_token_sha256: tokenHash, flat_shipping_minor: FLAT_SHIPPING_MINOR,
    }], ["org_id"]);
    await seedShopEnvConfig(tx);
    const [shop] = await tx.select({ nextLegacyId: cm.shopCounters.nextLegacyId }).from(cm.shopCounters).where(eq(cm.shopCounters.orgId, ORG_ID));
    if (shop.nextLegacyId <= r.maxLegacyId) throw new Error(`next_legacy_id ${shop.nextLegacyId} is not above the imported id ${r.maxLegacyId}`);

    await upsert(tx, cm.taxonomyCategories, r.taxonomy, ORG);
    await upsert(tx, cm.products, r.products, ORG);
    await tx.update(cm.products).set({ search: sql.raw(SEARCH_DOCUMENT) })
      .where(and(eq(cm.products.orgId, ORG_ID), sql`search is distinct from ${sql.raw(SEARCH_DOCUMENT)}`));
    await upsert(tx, cm.media, r.media, ORG);
    await upsert(tx, cm.productOptions, r.options, ORG);
    await upsert(tx, cm.productOptionValues, r.optionValues, ORG);
    await upsert(tx, cm.variants, r.variants, ORG);
    await upsert(tx, cm.variantOptionValues, r.variantOptionValues, ["org_id", "variant_id", "option_id"]);
    await dropRowsNotIn(tx, cm.variantOptionValues, r.variantOptionValues, ["variant_id", "option_id"]);
    await upsert(tx, cm.collections, r.collections, ORG);
    await upsert(tx, cm.collectionProducts, r.collectionProducts, ["org_id", "collection_id", "product_id"]);
    await dropRowsNotIn(tx, cm.collectionProducts, r.collectionProducts, ["collection_id", "product_id"]);
    await upsert(tx, cm.productRecommendations, r.recommendations, ["org_id", "product_id", "intent", "recommended_product_id"]);
    await dropRowsNotIn(tx, cm.productRecommendations, r.recommendations, ["product_id", "intent", "recommended_product_id"]);
    await upsert(tx, cm.pages, r.pages, ORG);
    await upsert(tx, cm.blogs, r.blogs, ORG);
    await upsert(tx, cm.articles, r.articles, ORG);

    await upsert(tx, cm.shopPolicies, r.policies, ["org_id", "kind"]);
    // An m1/v1 seed stored the snapshot's subscription policy. Remove that row when its body is still the snapshot's, and keep every policy a merchant wrote.
    if (r.legacySubscriptionBody !== null) {
      await tx.execute(sql`delete from ${cm.shopPolicies} where org_id = ${ORG_ID} and kind = 'subscription' and body_html = ${r.legacySubscriptionBody}`);
    }
    await upsert(tx, cm.locations, r.locations, ORG);
    await upsert(tx, cm.discountCodes, r.discounts, ORG);
    // A demo gift card, like the WELCOME10 code: the code is DEMO-GIFT-CARD-2026, worth 100.00 in the shop's currency. Written once (a rerun leaves its balance alone),
    // with the fixed id the cart conformance fixtures name (AppliedGiftCard/4200000000001).
    const demoCard = uid("giftcard:DEMO-GIFT-CARD-2026");
    await upsert(tx, cm.giftCards, [{
      org_id: ORG_ID, id: demoCard, legacy_id: "4200000000001", code_sha256: createHash("sha256").update("DEMOGIFTCARD2026", "utf8").digest("hex"), last_characters: "2026",
      currency: snap.shop.currencyCode, initial_minor: "10000", balance_minor: "10000", issued_by: "seed",
    }], ORG, true);
    await upsert(tx, cm.giftCardLedger, [{
      org_id: ORG_ID, id: uid("giftcard-ledger:DEMO-GIFT-CARD-2026"), gift_card_id: demoCard, kind: "issue", amount_minor: "10000", balance_after_minor: "10000", ref_type: "seed", ref_id: "demo",
    }], ORG, true);

    // Every variant has a level at the default location (the ledger entries point at it), and
    // allow_oversell follows the variant's inventory policy.
    const locationId = r.locations[0].id as string;
    await tx.execute(sql`insert into base.cm__inventory_levels as t (org_id, variant_id, location_id, allow_oversell)
      select v.org_id, v.id, ${locationId}::uuid, v.inventory_policy = 'continue' from base.cm__variants v where v.org_id = ${ORG_ID}
      on conflict (org_id, variant_id, location_id) do update set allow_oversell = excluded.allow_oversell
      where t.allow_oversell is distinct from excluded.allow_oversell`);
    // The adjustment ledger is append-only: write each seed adjustment once, then project on_hand and committed from it.
    // reserved belongs to open checkouts, so the projection leaves it alone.
    await upsert(tx, cm.inventoryAdjustments, r.adjustments, ORG, true);
    await tx.execute(sql`update base.cm__inventory_levels l set on_hand = s.on_hand, committed = s.committed, version = l.version + 1
      from (select variant_id, location_id, sum(on_hand_delta)::int as on_hand, sum(committed_delta)::int as committed
            from base.cm__inventory_adjustments where org_id = ${ORG_ID} group by variant_id, location_id) s
      where l.org_id = ${ORG_ID} and l.variant_id = s.variant_id and l.location_id = s.location_id
        and (l.on_hand, l.committed) is distinct from (s.on_hand, s.committed)`);
  });
}

async function counts(): Promise<Record<string, number>> {
  const { rows: tables } = await db.execute<{ table_name: string }>(sql`
    select table_name from information_schema.columns
    where table_schema = 'base' and table_name like 'cm\\_\\_%' and column_name = 'org_id' order by table_name`);
  const out: Record<string, number> = {};
  for (const { table_name } of tables) {
    const { rows: [row] } = await db.execute<{ n: number }>(sql`select count(*)::int as n from base.${sql.identifier(table_name)} where org_id = ${ORG_ID}`);
    if (row.n > 0) out[table_name] = row.n;
  }
  return out;
}

const offlineSnapshot = process.env.MOCKSHOP_SNAPSHOT;
try {
  const snap = offlineSnapshot ? JSON.parse(readFileSync(offlineSnapshot, "utf8")) as Snapshot : await fetchSnapshot();
  const notes: string[] = [];
  const rows = buildRows(snap, notes);
  await withOrg(ORG_ID, () => seed(snap, rows));
  // A new database has no planner statistics until autovacuum gets to it (a minute or more). Until then the planner guesses row counts and picks
  // nested loops that took a variant-option filter over the seeded catalogue from milliseconds to seconds (src/catalog/facets.test.ts: 118s in the suite).
  // Under a non-owner least-privilege runtime role, PostgreSQL skips non-owned tables with a warning and still succeeds.
  await pool.query("analyze").catch(() => {});

  const mockCounts = {
    products: snap.products.length, gift_cards: snap.products.filter((p) => p.isGiftCard).length,
    variants: snap.products.reduce((n, p) => n + p.variants.nodes.length, 0), collections: snap.collections.length,
    pages: snap.pages.length, blogs: snap.blogs.length, articles: snap.blogs.reduce((n, b) => n + b.articles.nodes.length, 0),
    policies: Object.values(snap.shop.policies).filter(Boolean).length,
  };
  console.log("mock.shop returned:", JSON.stringify(mockCounts));
  console.log("rows in db for demo org:");
  for (const [t, n] of Object.entries(await withOrg(ORG_ID, () => counts()))) console.log(`  ${t.padEnd(28)} ${n}`);
  for (const n of [...new Set(notes)]) console.log(`note: ${n}`);
} finally {
  await pool.end();
}
