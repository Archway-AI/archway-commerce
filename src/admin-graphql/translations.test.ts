import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { seedShop, FakeStripe, fakeDeps, testDatabase } from "../checkout/test-support.ts";
import { markets, products, translations } from "../db/schema.ts";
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
  await db.update(products).set({ title: "Cotton tee" }).where(eq(products.orgId, orgId));
  assert.equal((await gql(register, params, writer)).data.translationsRegister.userErrors[0].code, "INVALID_TRANSLATABLE_CONTENT");
  const stale = (await gql(read, { id: productId }, reader)).data.translatableResource;
  assert.equal(stale.translations[0].outdated, true);
  assert.deepEqual(stale.local, []);
  const key = randomUUID();
  const deleted = await gql(remove, { id: productId }, writer, key);
  assert.deepEqual(deleted.data.translationsRemove, { translations: [{ locale: "fr", key: "title", value: "Maillot", outdated: true }], userErrors: [] });
  assert.deepEqual((await gql(remove, { id: productId }, writer, key)).data, deleted.data);
  assert.deepEqual((await db.select().from(translations)).map((tr) => tr.marketId), [market]);
});
