import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { seedShop, FakeStripe, fakeDeps, testDatabase } from "../checkout/test-support.ts";
import { articles, blogs, collections, markets, pages, products, shopPolicies, translations } from "../db/schema.ts";
import { parseMarketInput } from "../markets/admin.ts";
import { API_VERSION } from "../http/api-version.ts";
import { setLogSink } from "../ops/log.ts";
import { createKey } from "../governance/keys.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { digestOf, readOverlay } from "../translations/store.ts";

type Json = Record<string, any>;

test("Admin GraphQL reads and changes shop translations using the same digests as the storefront", async (t) => {
  t.after(setLogSink(() => {}));
  const setup = await testDatabase("admin_translate");
  t.after(() => setup.drop());
  const { db } = setup;
  const shop = await seedShop(db);
  const { orgId } = shop;
  const [productRow] = await db.select().from(products).where(eq(products.orgId, orgId));
  const owner = await createKey(db, { orgId, kind: "person", role: "owner", display: "Owner" });
  const app = await createApp(db, fakeDeps(new FakeStripe()), {
    admin: {}, outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}),
    events: { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false },
  });
  const admin = async (path: string, body: Json) => app.request(`/admin/v1/orgs/${orgId}${path}`, {
    method: "POST", headers: { authorization: `Bearer ${owner.key}`, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const market = randomUUID();
  await db.insert(markets).values([
    { orgId, id: market, legacyId: 1n, handle: "ca", name: "Canada", isPrimary: true, currency: "CAD", languages: ["EN", "FR"], defaultLanguage: "EN" },
    { orgId, id: randomUUID(), legacyId: 2n, handle: "it", name: "Italy", enabled: false, currency: "EUR", languages: ["IT"], defaultLanguage: "IT" },
  ]);
  const other = await seedShop(db);
  await db.update(products).set({ legacyId: 999n, title: "Other shop" }).where(eq(products.orgId, other.orgId));
  const gql = async (query: string, variables: Json = {}, token = owner.key, key?: string) => {
    const response = await app.request(`/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST", headers: { "x-shopify-access-token": token, "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(response.status, 200);
    return await response.json() as Json;
  };
  const install = async (scopes: string[]) => {
    const created = await (await admin("/apps", { title: scopes[0], kind: "custom", scopes })).json() as Json;
    assert.ok(created.app, created.error);
    const installed = await (await admin(`/apps/${created.app.id}/install`, {})).json() as Json;
    assert.ok(installed.accessToken);
    return installed.accessToken as string;
  };
  const locales = await gql(`{ shopLocales { locale name primary published } enabled: shopLocales(published: true) { locale } }`);
  assert.deepEqual(locales.errors, undefined);
  assert.deepEqual(locales.data.shopLocales, [
    { locale: "en", name: "English", primary: true, published: true },
    { locale: "fr", name: "French", primary: false, published: true },
    { locale: "it", name: "Italian", primary: false, published: false },
  ]);
  assert.deepEqual(locales.data.enabled, [{ locale: "en" }, { locale: "fr" }]);
  const resourceId = shop.B.gid;
  const productId = "gid://shopify/Product/100";
  const ids = [resourceId, "gid://shopify/Product/999", "gid://shopify/Metaobject/10", `gid://shopify/Product/${productRow.id}`, productId];
  const list = `query($ids: [ID!]!, $after: String) {
    translatableResourcesByIds(resourceIds: $ids, first: 1, after: $after) {
      nodes { resourceId translatableContent { key value digest locale type } }
      pageInfo { hasNextPage endCursor }
    }
  }`;
  const first = await gql(list, { ids });
  assert.deepEqual(first.errors, undefined);
  const page = first.data.translatableResourcesByIds;
  assert.deepEqual(page.nodes.map((n: Json) => n.resourceId), [resourceId]);
  assert.equal(page.pageInfo.hasNextPage, true);
  const next = (await gql(list, { ids, after: page.pageInfo.endCursor })).data.translatableResourcesByIds;
  assert.equal(next.pageInfo.hasNextPage, false);
  const [product] = next.nodes;
  assert.equal(product.resourceId, productId);
  const title = product.translatableContent.find((field: Json) => field.key === "title");
  assert.deepEqual(title, { key: "title", value: "Tee", digest: digestOf("Tee"), locale: "en", type: "SINGLE_LINE_TEXT_FIELD" });
  const read = `query($id: ID!) { translatableResource(resourceId: $id) {
    resourceId translations(locale: "fr") { key value outdated }
    local: translations(locale: "fr", marketId: "gid://shopify/Market/1", outdated: false) { key value }
  } }`;
  const register = `mutation($id: ID!, $input: [TranslationInput!]!) {
    translationsRegister(resourceId: $id, translations: $input) {
      translations { locale key value outdated } userErrors { code field message }
    }
  }`;
  const remove = `mutation($id: ID!) {
    translationsRemove(resourceId: $id, locales: ["fr"], translationKeys: ["title"]) {
      translations { locale key value outdated } userErrors { code field message }
    }
  }`;
  const entry = { locale: "fr", key: "title", value: "Maillot", translatableContentDigest: title.digest };
  const params = { id: productId, input: [entry] };
  const reader = await install(["read_translations"]);
  const writer = await install(["write_translations"]);
  const localeReader = await install(["read_locales"]);
  const languages = "{ availableLocales { isoCode name } }";
  assert.equal((await gql(languages, {}, reader)).errors[0].extensions.code, "ACCESS_DENIED");
  const available = await gql(languages, {}, localeReader);
  assert.equal(available.errors, undefined);
  const supported = available.data.availableLocales as { isoCode: string; name: string }[];
  assert.ok(supported.some((l) => l.isoCode === "de" && l.name === "German"));
  assert.equal(new Set(supported.map((l) => l.isoCode)).size, supported.length);
  for (const { isoCode } of supported) {
    const market = parseMarketInput({ webPresence: { defaultLocale: isoCode } }, false);
    assert.equal(market.defaultLanguage?.toLowerCase(), isoCode);
  }
  assert.equal((await gql(register, params, reader)).errors[0].extensions.code, "ACCESS_DENIED");
  assert.equal((await gql(`{ shopLocales { locale } }`, {}, reader)).errors[0].extensions.code, "ACCESS_DENIED");
  assert.equal((await gql(read, { id: "gid://shopify/Product/999" }, reader)).data.translatableResource, null);
  for (const [id, code] of [["gid://shopify/Product/999", "RESOURCE_NOT_FOUND"], ["gid://shopify/Customer/1", "RESOURCE_NOT_TRANSLATABLE"]]) {
    const result = await gql(register, { ...params, id }, writer);
    assert.equal(result.data.translationsRegister.userErrors[0].code, code);
  }
  const bad = await gql(register, { ...params, input: [entry, { ...entry, key: "handle" }] }, writer);
  assert.equal(bad.data.translationsRegister.userErrors[0].code, "INVALID_TRANSLATABLE_CONTENT");
  assert.deepEqual(await db.select().from(translations), []);
  const saved = await gql(register, params, writer);
  assert.deepEqual(saved.errors, undefined);
  assert.deepEqual(saved.data.translationsRegister.userErrors, []);
  assert.deepEqual(saved.data.translationsRegister.translations, [{ locale: "fr", key: "title", value: "Maillot", outdated: false }]);
  const adapted = await gql(register, { ...params, input: [{ ...entry, marketId: "gid://shopify/Market/1", value: "Chandail" }] }, writer);
  assert.deepEqual(adapted.data.translationsRegister.userErrors, []);
  const resource = `product:${productRow.id}`;
  assert.equal((await readOverlay(db, orgId, "fr", market, [resource])).get(resource)?.get("title"), "Chandail");
  const translated = (await gql(read, { id: productId }, reader)).data.translatableResource;
  assert.deepEqual(translated.translations, [{ key: "title", value: "Maillot", outdated: false }]);
  assert.deepEqual(translated.local, [{ key: "title", value: "Chandail" }]);
  await db.insert(products).values({ orgId, id: randomUUID(), title: "Socks", handle: "socks", legacyId: 200n });
  const resources = `query($type: TranslatableResourceType!, $first: Int, $last: Int, $after: String, $before: String, $reverse: Boolean) {
    translatableResources(resourceType: $type, first: $first, last: $last, after: $after, before: $before, reverse: $reverse) {
      nodes { resourceId translatableContent { key value digest locale type }
        translations(locale: "fr") { key value outdated }
        local: translations(locale: "fr", marketId: "gid://shopify/Market/1", outdated: false) { key value }
      }
      pageInfo { startCursor endCursor hasNextPage hasPreviousPage }
    }
  }`;
  const resourcePage = async (args: Json) => {
    const response = await gql(resources, { type: "PRODUCT", ...args }, reader);
    assert.deepEqual(response.errors, undefined);
    return response.data.translatableResources;
  };
  assert.equal((await gql(resources, { type: "PRODUCT", first: 1 }, localeReader)).errors[0].extensions.code, "ACCESS_DENIED");
  assert.equal((await gql(resources, { type: "METAOBJECT", first: 1 }, reader)).errors[0].extensions.code, "BAD_USER_INPUT");
  const initial = await resourcePage({ first: 1 });
  assert.deepEqual(initial.nodes, [{ ...product, ...translated }]);
  assert.equal(initial.pageInfo.hasNextPage, true);
  const second = await resourcePage({ first: 1, after: initial.pageInfo.endCursor });
  assert.equal(second.pageInfo.hasNextPage, false);
  assert.equal(second.pageInfo.hasPreviousPage, true);
  assert.equal(second.nodes[0].resourceId, "gid://shopify/Product/200");
  assert.deepEqual(second.nodes[0].translations, []);
  assert.deepEqual((await resourcePage({ last: 1, before: second.pageInfo.startCursor })).nodes, initial.nodes);
  assert.deepEqual((await resourcePage({ first: 1, reverse: true })).nodes, second.nodes);
  assert.equal((await gql(resources, { type: "PAGE", first: 1, after: initial.pageInfo.endCursor }, reader)).errors[0].extensions.code, "BAD_USER_INPUT");

  const blogId = randomUUID();
  await db.insert(blogs).values({ orgId, id: blogId, handle: "news", title: "News", legacyId: 300n });
  await db.insert(articles).values({ orgId, id: randomUUID(), blogId, handle: "launch", title: "Launch", legacyId: 301n });
  await db.insert(pages).values({ orgId, id: randomUUID(), handle: "about", title: "About", legacyId: 302n });
  await db.insert(collections).values({ orgId, id: randomUUID(), handle: "winter", title: "Winter", legacyId: 303n });
  await db.insert(shopPolicies).values({ orgId, kind: "shipping", handle: "shipping", title: "Shipping", bodyHtml: "Free", legacyId: 304n });
  for (const [type, gid, expected] of [
    ["ARTICLE", "Article/301", "Launch"], ["PAGE", "Page/302", "About"],
    ["COLLECTION", "Collection/303", "Winter"], ["SHOP_POLICY", "ShopPolicy/304", "Shipping"],
  ]) {
    const { nodes } = await resourcePage({ type, first: 2 });
    assert.deepEqual(nodes.map((node: Json) => node.resourceId), ["gid://shopify/" + gid]);
    assert.equal(nodes[0].translatableContent.find((f: Json) => f.key === "title").digest, digestOf(expected));
  }
  await db.update(products).set({ title: "Cotton tee" }).where(eq(products.orgId, orgId));
  assert.equal((await gql(register, params, writer)).data.translationsRegister.userErrors[0].code, "INVALID_TRANSLATABLE_CONTENT");
  const stale = (await gql(read, { id: productId }, reader)).data.translatableResource;
  assert.equal(stale.translations[0].outdated, true);
  assert.deepEqual(stale.local, []);
  const outdated = (await resourcePage({ first: 1 })).nodes[0];
  assert.deepEqual(outdated.translations, stale.translations);
  assert.deepEqual(outdated.local, []);
  const key = randomUUID();
  const deleted = await gql(remove, { id: productId }, writer, key);
  assert.deepEqual(deleted.data.translationsRemove, { translations: [{ locale: "fr", key: "title", value: "Maillot", outdated: true }], userErrors: [] });
  assert.deepEqual((await gql(remove, { id: productId }, writer, key)).data, deleted.data);
  assert.deepEqual((await db.select().from(translations)).map((tr) => tr.marketId), [market]);
});
