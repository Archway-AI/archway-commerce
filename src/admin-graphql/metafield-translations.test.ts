import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { seedShop } from "../checkout/test-support.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { ADMIN_TOKEN, mockShop } from "../content/test-support.ts";
import { marketCountries, markets, metafieldDefinitions } from "../db/schema.ts";
import { API_VERSION } from "../http/api-version.ts";
import { setLogSink } from "../ops/log.ts";
import { digestOf, readOverlay } from "../translations/store.ts";

test("metafield translation eligibility, registration, market overrides and revocation across Admin and Storefront", async (t) => {
  t.after(setLogSink(() => {}));
  const s = await mockShop("mftrans", {
    events: { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false },
  });
  t.after(() => s.dropAll());
  const { orgId, db } = s;
  const canada = randomUUID();
  const france = randomUUID();
  await db.insert(markets).values([
    { orgId, id: canada, legacyId: 1n, handle: "canada", name: "Canada", currency: "CAD", isPrimary: true, languages: ["EN", "FR"], defaultLanguage: "EN" },
    { orgId, id: france, legacyId: 2n, handle: "france", name: "France", currency: "CAD", languages: ["FR"], defaultLanguage: "FR" },
  ]);
  await db.insert(marketCountries).values([{ orgId, country: "CA", marketId: canada }, { orgId, country: "FR", marketId: france }]);
  const product = await s.one("select id, legacy_id::text from base.cm__products where org_id = $1 and combined_listing_parent_id is null order by legacy_id limit 1", [orgId]);
  const owner = { ownerType: "PRODUCT", namespace: "custom" };
  const productId = "gid://shopify/Product/" + product.legacy_id;
  const defs = [
    ["material", "single_line_text_field", "Cotton"],
    ["care", "list.single_line_text_field", '["Cold wash"]'],
    ["secret", "single_line_text_field", "Hidden"],
    ["count", "number_integer", "12"],
    ["guide", "url", "https://example.com/care"],
    ["details", "json", '{"fit":"Loose"}'],
  ];
  for (const [key, type] of defs) {
    await s.ok("POST", "/metafield-definitions", { ...owner, key, name: key, type, storefrontAccess: key !== "secret" }, 201);
  }
  const put = (key: string, value: string) => ({ ...owner, ownerId: product.id, key, value });
  await s.ok("PUT", "/metafields", { metafields: defs.map(([key, , value]) => put(key, value)) });
  const fields = await s.t_pool_rows("select id, key, legacy_id::text from base.cm__metafields where org_id = $1 and owner_id = $2 and namespace = 'custom'", [orgId, product.id]);
  const { material, care, secret, count, guide, details } = Object.fromEntries(fields.map((row) => [row.key, "gid://shopify/Metafield/" + row.legacy_id]));
  const gql = async (query: string, variables: Record<string, unknown> = {}, token = ADMIN_TOKEN) => {
    const res = await s.app.request(`/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST", headers: { "x-shopify-access-token": token, "content-type": "application/json", "idempotency-key": randomUUID() },
      body: JSON.stringify({ query, variables }),
    });
    const json = await res.json() as Record<string, any>;
    assert.equal(json.errors, undefined, JSON.stringify(json));
    return json.data;
  };
  const sources = async () => (await gql(`query($ids: [ID!]!) {
    translatableResourcesByIds(resourceIds: $ids, first: 10) {
      nodes { resourceId translatableContent { key value type locale digest } }
    }
  }`, { ids: [material, secret, care, count] })).translatableResourcesByIds.nodes;
  const source = async (id: string, token = ADMIN_TOKEN) => (await gql(`query($id: ID!) {
    translatableResource(resourceId: $id) { resourceId translatableContent { value digest } translations(locale: "fr") { value } }
  }`, { id }, token)).translatableResource;
  const nested = async () => (await gql(`query($id: ID!) { product(id: $id) {
    m: metafield(namespace: "custom", key: "material") {
      id translatable translations(locale: "fr") { value outdated }
      local: translations(locale: "fr", marketId: "gid://shopify/Market/2") { value outdated }
    }
    fields: metafields(namespace: "custom", first: 10) { nodes { key translatable } }
  } }`, { id: productId })).product;
  const register = async (id: string, original: string, value: string, marketId?: string) => (await gql(`mutation($id: ID!, $input: [TranslationInput!]!) {
    translationsRegister(resourceId: $id, translations: $input) {
      translations { key value locale outdated } userErrors { code field message }
    }
  }`, { id, input: [{ key: "value", locale: "fr", value, translatableContentDigest: digestOf(original), marketId }] })).translationsRegister;
  const remove = async (id: string) => (await gql(`mutation($id: ID!) {
    translationsRemove(resourceId: $id, locales: ["fr"], translationKeys: ["value"]) {
      translations { value outdated } userErrors { code }
    }
  }`, { id })).translationsRemove;
  const storefront = async (country: string, language: string) => {
    const res = await s.gql(`query($id: ID!) @inContext(country: ${country}, language: ${language}) {
      product(id: $id) { m: metafield(namespace: "custom", key: "material") { value } }
    }`, { id: productId });
    assert.equal(res.errors, undefined, JSON.stringify(res.errors));
    return res.data.product.m?.value;
  };

  const other = await seedShop(db);
  const otherToken = testKey("other-merchant");
  await seedKey(db, other.orgId, otherToken);
  assert.equal(await source(material, otherToken), null);
  const first = await nested();
  assert.deepEqual(first.m, { id: material, translatable: true, translations: [], local: [] });
  assert.deepEqual(Object.fromEntries(first.fields.nodes.map((m: { key: string; translatable: boolean }) => [m.key, m.translatable])),
    { material: true, care: true, secret: false, count: false, guide: true, details: true });
  assert.deepEqual(await sources(), [
    { resourceId: material, translatableContent: [{ key: "value", type: "SINGLE_LINE_TEXT_FIELD", locale: "en", value: "Cotton", digest: digestOf("Cotton") }] },
    { resourceId: care, translatableContent: [{ key: "value", type: "LIST_SINGLE_LINE_TEXT_FIELD", locale: "en", value: '["Cold wash"]', digest: digestOf('["Cold wash"]') }] },
  ]);
  for (const id of [secret, count]) {
    assert.equal(await source(id), null);
    assert.equal((await register(id, "Hidden", "Caché")).userErrors[0].code, "RESOURCE_NOT_FOUND");
    assert.equal((await remove(id)).userErrors[0].code, "RESOURCE_NOT_FOUND");
  }
  assert.equal((await register(guide, "https://example.com/care", "file:///guide")).userErrors[0].code, "INVALID");
  assert.equal((await register(details, '{"fit":"Loose"}', "Bad JSON")).userErrors[0].code, "INVALID");
  assert.deepEqual((await register(details, '{"fit":"Loose"}', '{"fit":"Ample"}')).userErrors, []);
  assert.equal((await register(care, '["Cold wash"]', '["Laver",1]')).userErrors[0].code, "INVALID");
  assert.equal((await register(material, "Cotton", "Deux\nlignes")).userErrors[0].code, "INVALID");
  assert.deepEqual(await register(material, "Cotton", "Coton"), {
    translations: [{ key: "value", value: "Coton", locale: "fr", outdated: false }], userErrors: [],
  });
  assert.deepEqual((await register(material, "Cotton", "Coton bio", "gid://shopify/Market/2")).userErrors, []);
  assert.deepEqual((await nested()).m, {
    id: material, translatable: true, translations: [{ value: "Coton", outdated: false }], local: [{ value: "Coton bio", outdated: false }],
  });
  const materialKey = "metafield:" + fields.find((f) => f.key === "material").id;
  const overlay = () => readOverlay(db, orgId, "fr", france, [materialKey]);
  assert.equal((await overlay()).get(materialKey)?.get("value"), "Coton bio");
  assert.equal(await storefront("CA", "EN"), "Cotton");
  assert.equal(await storefront("CA", "FR"), "Coton");
  assert.equal(await storefront("FR", "FR"), "Coton bio");

  await s.ok("PUT", "/metafields", { metafields: [put("material", "Linen")] });
  assert.equal((await register(material, "Cotton", "Périmé")).userErrors[0].code, "INVALID_TRANSLATABLE_CONTENT");
  assert.equal((await nested()).m.local[0].outdated, true);
  assert.deepEqual(await remove(material), { translations: [{ value: "Coton", outdated: true }], userErrors: [] });
  assert.deepEqual((await nested()).m.translations, []);
  assert.equal((await nested()).m.local[0].value, "Coton bio");
  // Recreating the definition adopts existing values. A source can keep its digest
  // even though a previously valid translation now has the wrong wire format.
  const listSource = '["Linen"]';
  await s.ok("PUT", "/metafields", { metafields: [put("material", listSource)] });
  assert.deepEqual((await register(material, listSource, "Lin")).userErrors, []);
  const { definitions } = await s.ok("GET", "/metafield-definitions");
  const old = definitions.find((d: { key: string }) => d.key === "material");
  await s.ok("DELETE", `/metafield-definitions/${old.id}`, { expectedVersion: old.version, deleteValues: false });
  await s.ok("POST", "/metafield-definitions", {
    ...owner, key: "material", name: "Material", type: "list.single_line_text_field", storefrontAccess: true,
  }, 201);
  const adopted = await source(material);
  assert.deepEqual(adopted.translatableContent, [{ value: listSource, digest: digestOf(listSource) }]);
  assert.deepEqual(adopted.translations, []);
  assert.deepEqual((await nested()).m, { id: material, translatable: true, translations: [], local: [] });
  assert.equal((await overlay()).size, 0);
  assert.equal(await storefront("FR", "FR"), listSource);
  assert.deepEqual(await remove(material), { translations: [], userErrors: [] });
  assert.deepEqual((await register(material, listSource, '["Lin"]')).userErrors, []);
  assert.equal(await storefront("FR", "FR"), '["Lin"]', "an invalid market value falls back to the valid locale-wide value");

  await db.update(metafieldDefinitions).set({ storefrontAccess: false }).where(and(
    eq(metafieldDefinitions.orgId, orgId), eq(metafieldDefinitions.key, "material"),
  ));
  assert.equal(await source(material), null);
  assert.equal((await overlay()).size, 0);
  assert.deepEqual((await nested()).m, { id: material, translatable: false, translations: [], local: [] });
  assert.equal((await remove(material)).userErrors[0].code, "RESOURCE_NOT_FOUND");
  const { app } = await s.ok("POST", "/apps", { title: "Custom content", kind: "custom", scopes: ["read_products"] }, 201);
  await db.update(metafieldDefinitions).set({ storefrontAccess: true, appId: app.id }).where(and(
    eq(metafieldDefinitions.orgId, orgId), eq(metafieldDefinitions.key, "material"),
  ));
  assert.equal(await source(material), null);
  assert.equal((await overlay()).size, 0);
});
