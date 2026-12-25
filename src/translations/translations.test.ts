// Translations (db/0887) on a real Postgres: the admin REST routes register and remove translations against the source's digests, the Storefront
// API serves them under @inContext(language:) with a market's own rows first, a request in the default language reads no translation, and forced
// tenant RLS keeps one shop's translations from another on the same database.
import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import pg from "pg";
import { fakeDeps, FakeStripe, seedShop } from "../checkout/test-support.ts";
import { marketCountries, markets, pages, products, shopPolicies, shops, translations } from "../db/schema.ts";
import { withOrg } from "../db/org-scope.ts";
import { isPolicyViolation, restrictedTestDatabase } from "../db/rls-test-support.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { createApp, createShopApp } from "../server.ts";
import { digestOf, policyResourceId, readOverlay, translatableContent } from "./store.ts";

const TOKEN = "storefront-token-for-translation-tests";
type Json = any;

/** Counts the statements sent to Postgres that read or write cm__translations while `run` runs. */
async function translationStatements<T>(run: () => Promise<T>): Promise<{ result: T; count: number }> {
  const original = pg.Client.prototype.query;
  let count = 0;
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const first = args[0] as string | { text?: string } | undefined;
    const text = typeof first === "string" ? first : first?.text ?? "";
    if (text.includes("cm__translations")) count++;
    return (original as (...a: unknown[]) => unknown).apply(this, args);
  } as typeof original;
  try {
    return { result: await run(), count };
  } finally {
    pg.Client.prototype.query = original;
  }
}

describe("translations (db/0887)", () => {
  let w: OrderWorld;
  let app: Awaited<ReturnType<typeof createApp>>;
  let productId: string;
  let franceId: string;
  let pageId: string;

  const storefront = async (query: string): Promise<Json> => {
    const res = await app.request("/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": TOKEN }, body: JSON.stringify({ query }),
    });
    const json = (await res.json()) as { data?: Json; errors?: unknown };
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    return json.data;
  };
  // Aliases keep every read out of the Storefront catalog cache, so each one runs the resolvers.
  const PRODUCT = `product(handle: "tee") { t: title d: description h: descriptionHtml seo { title description } variants(first: 5) { nodes { v: title } } }`;
  const content = async (type: string, id: string) => (await w.ok("GET", `/translations?locale=fr&resourceType=${type}&limit=50`, undefined)).resources.find((r: Json) => r.resourceId === id);
  const digest = (resource: Json, key: string) => resource.content.find((c: Json) => c.key === key).digest as string;

  before(async () => {
    w = await orderWorld("translations");
    await w.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(TOKEN).digest("hex") }).where(eq(shops.orgId, w.shop.orgId));
    app = await createApp(w.db, fakeDeps(new FakeStripe()));
    const orgId = w.shop.orgId;
    const canada = randomUUIDv7();
    franceId = randomUUIDv7();
    await w.db.insert(markets).values([
      { orgId, id: canada, legacyId: 1n, handle: "canada", name: "Canada", currency: "CAD", isPrimary: true, languages: ["EN", "FR"], defaultLanguage: "EN" },
      { orgId, id: franceId, legacyId: 2n, handle: "france", name: "France", currency: "EUR", languages: ["FR"], defaultLanguage: "FR" },
    ]);
    await w.db.insert(marketCountries).values([{ orgId, country: "CA", marketId: canada }, { orgId, country: "FR", marketId: franceId }]);
    [{ id: productId }] = await w.db.update(products)
      .set({ description: "Soft cotton.", descriptionHtml: "<p>Soft cotton.</p>", seoTitle: "Tee | Shop", seoDescription: "A soft tee." })
      .where(and(eq(products.orgId, orgId), eq(products.handle, "tee"))).returning({ id: products.id });
    pageId = randomUUIDv7();
    await w.db.insert(pages).values({ orgId, id: pageId, legacyId: 7n, handle: "about", title: "About us", bodyHtml: "<p>Who we are.</p>" });
    await w.db.insert(shopPolicies).values({ orgId, kind: "refund", legacyId: 9n, title: "Refund policy", handle: "refund-policy", bodyHtml: "<p>30 days.</p>" })
      .onConflictDoUpdate({ target: [shopPolicies.orgId, shopPolicies.kind], set: { title: "Refund policy", bodyHtml: "<p>30 days.</p>" } });
  });

  after(async () => { await w.done(); });

  test("a product's translatable content lists each field with the SHA-256 digest of its source text", async () => {
    const source = await translatableContent(w.db, w.shop.orgId, "product", productId);
    assert.deepEqual(source?.content.map((c) => [c.key, c.value, c.type]), [
      ["title", "Tee", "SINGLE_LINE_TEXT_FIELD"], ["body_html", "<p>Soft cotton.</p>", "HTML"], ["handle", "tee", "URI"],
      ["meta_title", "Tee | Shop", "SINGLE_LINE_TEXT_FIELD"], ["meta_description", "A soft tee.", "MULTI_LINE_TEXT_FIELD"],
    ]);
    assert.equal(source?.content[0].digest, createHash("sha256").update("Tee").digest("hex"));
    const listed = await content("product", productId);
    assert.equal(listed.label, "Tee");
    assert.deepEqual(listed.translations, []);
  });

  test("register checks the digest: a stale one is refused and saves nothing, the current one saves", async () => {
    const stale = await w.admin("PUT", `/translations/product/${productId}`, { locale: "fr", translations: [{ key: "title", value: "T-shirt", translatableContentDigest: digestOf("Old title") }] });
    assert.equal(stale.status, 409, JSON.stringify(stale.json));
    assert.equal(stale.json.userErrors[0].code, "INVALID_TRANSLATABLE_CONTENT");
    assert.equal((await w.db.select().from(translations).where(eq(translations.orgId, w.shop.orgId))).length, 0);

    const listed = await content("product", productId);
    const saved = await w.ok("PUT", `/translations/product/${productId}`, {
      locale: "FR",
      translations: [
        { key: "title", value: "T-shirt", translatableContentDigest: digest(listed, "title") },
        { key: "body_html", value: "<p>Coton doux.</p><script>alert(1)</script>", translatableContentDigest: digest(listed, "body_html") },
        { key: "meta_title", value: "T-shirt | Boutique", translatableContentDigest: digest(listed, "meta_title") },
      ],
    });
    assert.equal(saved.locale, "fr");
    assert.deepEqual(saved.translations.map((t: Json) => [t.key, t.value, t.outdated]), [
      ["body_html", "<p>Coton doux.</p>", false], ["meta_title", "T-shirt | Boutique", false], ["title", "T-shirt", false],
    ]);
  });

  test("register refuses the default language, a language no market publishes, an unknown key and an unknown market", async () => {
    const listed = await content("product", productId);
    const title = { key: "title", value: "x", translatableContentDigest: digest(listed, "title") };
    const en = await w.admin("PUT", `/translations/product/${productId}`, { locale: "en", translations: [title] });
    assert.equal(en.status, 400);
    assert.equal(en.json.userErrors[0].code, "INVALID_LOCALE_FOR_SHOP");
    const de = await w.admin("PUT", `/translations/product/${productId}`, { locale: "de", translations: [title] });
    assert.equal(de.status, 400);
    const bad = await w.admin("PUT", `/translations/product/${productId}`, { locale: "not a tag!", translations: [title] });
    assert.equal(bad.status, 400);
    const key = await w.admin("PUT", `/translations/product/${productId}`, { locale: "fr", translations: [{ ...title, key: "vendor" }] });
    assert.equal(key.status, 400);
    assert.equal(key.json.userErrors[0].code, "INVALID_KEY_FOR_MODEL");
    const market = await w.admin("PUT", `/translations/product/${productId}`, { locale: "fr", marketId: randomUUIDv7(), translations: [title] });
    assert.equal(market.status, 404);
    const missing = await w.admin("PUT", `/translations/product/${randomUUIDv7()}`, { locale: "fr", translations: [title] });
    assert.equal(missing.status, 404);
  });

  test("the Storefront API serves French title, description and SEO; a market's own translation wins in that market; missing keys fall back", async () => {
    const listed = await content("product", productId);
    await w.ok("PUT", `/translations/product/${productId}`, { locale: "fr", marketId: franceId, translations: [{ key: "title", value: "Tee-shirt", translatableContentDigest: digest(listed, "title") }] });

    const canada = await storefront(`query @inContext(country: CA, language: FR) { ${PRODUCT} }`);
    assert.equal(canada.product.t, "T-shirt");
    assert.equal(canada.product.h, "<p>Coton doux.</p>");
    assert.equal(canada.product.d, "Coton doux.");
    assert.deepEqual(canada.product.seo, { title: "T-shirt | Boutique", description: "A soft tee." }, "meta_description has no translation: the source");
    assert.deepEqual(canada.product.variants.nodes.map((v: Json) => v.v), ["Small", "Large"], "variants without translations keep their titles");

    const france = await storefront(`query @inContext(country: FR, language: FR) { ${PRODUCT} }`);
    assert.equal(france.product.t, "Tee-shirt", "the France market's row wins over the locale-wide one");
    assert.equal(france.product.h, "<p>Coton doux.</p>", "a key the market does not override comes from the locale-wide row");
  });

  test("a request in the default language or with no language answers English and reads no translation", async () => {
    for (const directive of ["", "@inContext(country: CA)", "@inContext(language: EN)", "@inContext(country: CA, language: EN)"]) {
      const { result, count } = await translationStatements(() => storefront(`query ${directive} { ${PRODUCT} }`));
      assert.equal(result.product.t, "Tee", directive);
      assert.equal(result.product.h, "<p>Soft cotton.</p>", directive);
      assert.equal(count, 0, `${directive || "no directive"}: no statement may touch cm__translations`);
    }
    for (const [i, handle] of ["cap", "sock", "scarf"].entries()) {
      await w.db.insert(products).values({ orgId: w.shop.orgId, id: randomUUIDv7(), legacyId: BigInt(200 + i), handle, title: handle });
    }
    const list = await translationStatements(() => storefront(`query @inContext(language: FR) { products(first: 10) { nodes { t: title h: descriptionHtml seo { title description } } } }`));
    assert.equal(list.result.products.nodes.length, 4);
    assert.equal(list.count, 1, "every product of a list, and every field of each, is read in one statement: no query per product");
  });

  test("a changed source shows its translation as outdated and the Storefront API keeps serving it until it is translated again", async () => {
    await w.db.update(products).set({ title: "Classic tee" }).where(and(eq(products.orgId, w.shop.orgId), eq(products.id, productId)));
    const listed = await content("product", productId);
    const title = listed.translations.find((t: Json) => t.key === "title" && t.marketId === null);
    assert.equal(title.outdated, true);
    assert.equal(listed.translations.find((t: Json) => t.key === "body_html").outdated, false);
    assert.equal((await storefront(`query @inContext(language: FR) { ${PRODUCT} }`)).product.t, "T-shirt");

    await w.ok("PUT", `/translations/product/${productId}`, { locale: "fr", translations: [{ key: "title", value: "T-shirt classique", translatableContentDigest: digest(listed, "title") }] });
    const again = await content("product", productId);
    assert.equal(again.translations.find((t: Json) => t.key === "title" && t.marketId === null).outdated, false);
    assert.equal((await storefront(`query @inContext(language: FR) { ${PRODUCT} }`)).product.t, "T-shirt classique");
  });

  test("pages and shop policies are translated too, and removing a translation falls back to the source", async () => {
    const page = await content("page", pageId);
    await w.ok("PUT", `/translations/page/${pageId}`, { locale: "fr", translations: [
      { key: "title", value: "À propos", translatableContentDigest: digest(page, "title") },
      { key: "body_html", value: "<p>Qui nous sommes.</p>", translatableContentDigest: digest(page, "body_html") },
    ] });
    const policyId = policyResourceId("refund");
    const policy = (await w.ok("GET", "/translations?locale=fr&resourceType=shop_policy", undefined)).resources.find((r: Json) => r.resourceId === policyId);
    assert.equal(policy.label, "Refund policy");
    await w.ok("PUT", `/translations/shop_policy/${policyId}`, { locale: "fr", translations: [{ key: "title", value: "Politique de remboursement", translatableContentDigest: digest(policy, "title") }] });

    const fr = await storefront(`query @inContext(language: FR) { page(handle: "about") { t: title b: body } shop { refundPolicy { t: title b: body } } }`);
    assert.deepEqual(fr.page, { t: "À propos", b: "<p>Qui nous sommes.</p>" });
    assert.deepEqual(fr.shop.refundPolicy, { t: "Politique de remboursement", b: "<p>30 days.</p>" });

    const removed = await w.ok("DELETE", `/translations/page/${pageId}`, { locale: "fr", keys: ["title", "meta_title"] });
    assert.deepEqual(removed.removedKeys, ["title"]);
    const after = await storefront(`query @inContext(language: FR) { page(handle: "about") { t: title b: body } }`);
    assert.deepEqual(after.page, { t: "About us", b: "<p>Qui nous sommes.</p>" });
  });

  test("a translation write replaces the Storefront API's cached answer in that language", async () => {
    // No aliases: this read is cacheable (src/http/catalog-cache.ts), so a second read on a caching server comes from the cache.
    const server = await createShopApp(w.db, { env: { ARCHWAY_STOREFRONT_CACHE: "1" } });
    const read = async (query: string) => {
      const res = await server.request("/api/2026-10/graphql.json", {
        method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": TOKEN }, body: JSON.stringify({ query }),
      });
      const json = (await res.json()) as { data?: Json; errors?: unknown };
      assert.equal(json.errors, undefined, JSON.stringify(json.errors));
      return json.data;
    };
    const cached = `query @inContext(language: FR) { product(handle: "tee") { title } }`;
    const first = (await read(cached)).product.title;
    const hit = await translationStatements(() => read(cached));
    assert.equal(hit.result.product.title, first);
    assert.equal(hit.count, 0, "the second read is served from the cache, so the write below must replace it");
    const listed = await content("product", productId);
    await w.ok("PUT", `/translations/product/${productId}`, { locale: "fr", translations: [{ key: "title", value: "Tee-shirt nouveau", translatableContentDigest: digest(listed, "title") }] });
    assert.equal((await read(cached)).product.title, "Tee-shirt nouveau");
    await w.ok("DELETE", `/translations/product/${productId}`, { locale: "fr", keys: ["title"] });
    assert.equal((await read(cached)).product.title, (await w.db.select({ title: products.title }).from(products).where(eq(products.id, productId)))[0].title);
  });

  test("the list routes validate their query", async () => {
    assert.equal((await w.admin("GET", "/translations?locale=fr&resourceType=widget")).status, 400);
    assert.equal((await w.admin("GET", "/translations?locale=x!&resourceType=product")).status, 400);
    const every = await w.ok("GET", "/translations?resourceType=product", undefined);
    assert.equal(every.locale, null, "without a locale the list holds every locale's translations");
    assert.equal((await w.admin("GET", "/translations?locale=fr&limit=0")).status, 400);
  });
});

describe("translations under forced tenant RLS", () => {
  test("one shop never reads or writes another shop's translations on the same database", async (t) => {
    const { admin, app: roleDb } = await restrictedTestDatabase(t, "trrls");
    const a = await seedShop(admin.db);
    const b = await seedShop(admin.db);
    const row = (orgId: string, value: string) => ({
      orgId, id: randomUUIDv7(), resourceType: "product" as const, resourceId: randomUUIDv7(), locale: "fr", key: "title", value, sourceDigest: digestOf("Tee"),
    });
    const ra = row(a.orgId, "A en français");
    const rb = row(b.orgId, "B en français");
    await admin.db.insert(translations).values([ra, rb]);

    const seen = await withOrg(a.orgId, () => roleDb.db.select({ orgId: translations.orgId, value: translations.value }).from(translations));
    assert.deepEqual(seen, [{ orgId: a.orgId, value: "A en français" }]);
    const overlay = await withOrg(a.orgId, () => readOverlay(roleDb.db, b.orgId, "fr", null, [`product:${rb.resourceId}`]));
    assert.equal(overlay.size, 0, "naming the other shop's org does not reach its rows");
    await assert.rejects(withOrg(a.orgId, () => roleDb.db.insert(translations).values(row(b.orgId, "intrus"))), (e: Error) => isPolicyViolation(e.cause));
    const removed = await withOrg(a.orgId, () => roleDb.db.delete(translations).where(eq(translations.orgId, b.orgId)).returning());
    assert.deepEqual(removed, []);
    assert.equal((await admin.db.select().from(translations)).length, 2);
  });
});
