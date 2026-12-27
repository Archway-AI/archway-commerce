import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { markets, menus, products, shopPolicies } from "../db/schema.ts";
import { gid } from "../format.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, world, type Json, type World } from "../subscriptions/test-support.ts";

const errors = "userErrors { field message code }";
const tree = "id title handle createdAt isDefault items { id title type url resourceId items { id title items { id title } } }";
const createMenu = `mutation($items: [MenuItemCreateInput!]!) {
  menuCreate(handle: "navigation", title: "Main", items: $items) { menu { ${tree} } ${errors} }
}`;
const updateMenu = `mutation($id: ID!, $items: [MenuItemUpdateInput!]!) {
  menuUpdate(id: $id, title: "Updated", items: $items) { menu { ${tree} } ${errors} }
}`;
const createRedirect = `mutation($input: UrlRedirectInput!) {
  urlRedirectCreate(urlRedirect: $input) { urlRedirect { id path target createdAt } ${errors} }
}`;

describe("Admin navigation and catalog values", () => {
  let w: World;
  let restore: () => void;
  let navigation: string;
  let catalog: string;
  let outsider: string;

  before(async () => {
    restore = setLogSink(() => {});
    w = await world("agqlnav", { adminBucketSize: 10000 });
    const orgId = w.shop.orgId;
    const owner = await createKey(w.t.db, { orgId, kind: "person", role: "owner", display: "Installer" });
    const install = (title: string, scopes: string[]) => withTx(w.t.db, async (tx) => {
      const app = await createApp(tx, orgId, { title, kind: "custom", scopes }, "test");
      return (await installApp(tx, orgId, app.id, scopes, { display: "Installer", keyId: owner.id }, { merge: false })).token!.token;
    });
    navigation = await install("Navigation", ["write_online_store_navigation"]);
    catalog = await install("Catalog", ["read_products"]);
    const other = await seedShop(w.t.db);
    outsider = (await createKey(w.t.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Other shop" })).key;
  });
  after(async () => {
    restore();
    await w.t.drop();
  });

  async function post(query: string, variables: Json = {}, token = ADMIN_TOKEN, key?: string) {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, ...(key && { "idempotency-key": key }) },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(response.status, 200);
    return await response.json() as Json;
  }
  async function gql(query: string, variables: Json = {}, token = navigation, key?: string) {
    const body = await post(query, variables, token, key);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  }

  test("nested menu IDs survive moves and rejected edits, including Storefront readback", async () => {
    const home = { title: "Home", type: "FRONTPAGE" };
    const link = { title: "News", type: "HTTP", url: "https://example.org/news" };
    const product = { title: "Featured", type: "PRODUCT", resourceId: gid("Product", w.product.legacyId) };
    const args = { items: [home, { ...product, items: [{ ...link, items: [home] }] }] };
    assert.equal((await post(createMenu, args, catalog)).errors[0].extensions.code, "ACCESS_DENIED");
    const result = (await gql(createMenu, args, navigation, "nav-create")).menuCreate;
    assert.deepEqual(result.userErrors, []);
    assert.deepEqual((await gql(createMenu, args, navigation, "nav-create")).menuCreate, result);
    const { id, items } = result.menu;
    assert.equal(result.menu.isDefault, false);
    assert.ok(Number.isFinite(Date.parse(result.menu.createdAt)));
    assert.equal(items[1].resourceId, product.resourceId);
    assert.equal(items[1].items[0].items[0].title, "Home");
    const moved = { ...link, id: items[1].items[0].id };
    const update = { id, items: [moved, { ...home, id: items[0].id }] };
    const edited = (await gql(updateMenu, update, navigation, "nav-edit")).menuUpdate;
    assert.deepEqual(edited.userErrors, []);
    assert.equal(edited.menu.items[0].id, moved.id);
    assert.equal(edited.menu.handle, "navigation");
    assert.equal(edited.menu.createdAt, result.menu.createdAt);
    assert.ok((await gql(updateMenu, { id, items: [moved, moved] })).menuUpdate.userErrors.length);
    assert.ok((await gql(updateMenu, { id, items: [{ ...moved, id: gid("MenuItem", 999999) }] })).menuUpdate.userErrors.length);
    for (const bad of [
      { ...product, resourceId: "gid://shopify/Product/99999999999999999999" },
      { ...product, type: "SHOP_POLICY" },
    ]) {
      assert.ok((await gql(updateMenu, { id, items: [bad] })).menuUpdate.userErrors.length);
    }
    const deep = { ...home, items: [{ ...home, items: [{ ...home, items: [home] }] }] };
    assert.equal((await gql(updateMenu, { id, items: [deep] })).menuUpdate.userErrors[0].code, "NESTING_TOO_DEEP");
    const current = await gql(`query($id: ID!) {
      menu(id: $id) { ${tree} } node(id: $id) { ... on Menu { handle } }
      menus(first: 1, query: "handle:navigation", sortKey: TITLE) { nodes { id items(limit: 1) { id } } }
    }`, { id });
    assert.deepEqual(current.menu, edited.menu);
    assert.equal(current.node.handle, "navigation");
    assert.deepEqual(current.menus.nodes, [{ id, items: [{ id: moved.id }] }]);
    assert.equal((await gql("query($id: ID!) { menu(id: $id) { title } }", { id }, outsider)).menu, null);
    const storefront = await w.storefront('{ menu(handle: "navigation") { id items { id title url } } }');
    assert.equal(storefront.json.errors, undefined);
    assert.equal(storefront.json.data.menu.id, id);
    assert.deepEqual(storefront.json.data.menu.items[0], { id: moved.id, title: moved.title, url: moved.url });
    const remove = `mutation($id: ID!) { menuDelete(id: $id) { deletedMenuId ${errors} } }`;
    const denied = (await gql(remove, { id })).menuDelete;
    assert.equal(denied.userErrors[0].code, "PENDING_APPROVAL", JSON.stringify(denied));
    assert.equal((await gql(remove, { id }, ADMIN_TOKEN)).menuDelete.deletedMenuId, id);
  });

  test("default menus retain identity, protect the handle and translate their title by market", async () => {
    const orgId = w.shop.orgId;
    const id = gid("Menu", 812);
    await w.t.db.insert(menus).values([
      { orgId, id: randomUUID(), legacyId: 812n, handle: "primary", title: "Main", isDefault: true, createdAt: new Date("2020-01-01Z") },
      { orgId, id: randomUUID(), legacyId: 811n, handle: "secondary", title: "Other", createdAt: null, updatedAt: new Date("2021-01-01Z") },
    ]);
    await w.t.db.insert(markets).values({
      orgId, id: randomUUID(), legacyId: 1n, handle: "ca", name: "Canada", isPrimary: true,
      currency: "CAD", languages: ["EN", "FR"], defaultLanguage: "EN",
    });
    const change = 'mutation($id: ID!) { menuUpdate(id: $id, handle: "changed", title: "Edited", items: []) { userErrors { field } } }';
    assert.deepEqual((await gql(change, { id }, ADMIN_TOKEN)).menuUpdate.userErrors, [{ field: ["handle"] }]);
    const remove = 'mutation($id: ID!) { menuDelete(id: $id) { userErrors { code } } }';
    assert.equal((await gql(remove, { id }, ADMIN_TOKEN)).menuDelete.userErrors[0].code, "UNABLE_TO_DELETE_DEFAULT_MENU");
    const list = '{ translatableResources(first: 2, resourceType: MENU) { nodes { resourceId translatableContent { key digest } } } }';
    const nodes = (await gql(list, {}, ADMIN_TOKEN)).translatableResources.nodes;
    const title = nodes.find((r: Json) => r.resourceId === id).translatableContent[0];
    assert.equal(title.key, "title");
    const register = `mutation($id: ID!, $input: [TranslationInput!]!) {
      translationsRegister(resourceId: $id, translations: $input) { translations { market { id } } userErrors { message } }
    }`;
    const entry = { locale: "fr", key: "title", value: "Accueil", translatableContentDigest: title.digest };
    const global = (await gql(register, { id, input: [entry] }, ADMIN_TOKEN)).translationsRegister;
    assert.deepEqual(global.userErrors, []);
    assert.deepEqual(global.translations, [{ market: null }]);
    const french = await w.storefront('query @inContext(language: FR) { menu(handle: "primary") { title } }');
    assert.equal(french.json.errors, undefined);
    assert.equal(french.json.data.menu.title, entry.value);
    const scoped = { ...entry, value: "Départ", marketId: gid("Market", 1) };
    const saved = (await gql(register, { id, input: [scoped] }, ADMIN_TOKEN)).translationsRegister;
    assert.deepEqual(saved.translations, [{ market: { id: scoped.marketId } }]);
    const query = `{ menus(first: 2, sortKey: CREATED_AT, query: "created_at:<2022-01-01") {
      nodes { id isDefault createdAt translations(locale: "fr") { value outdated }
        local: translations(locale: "fr", marketId: "gid://shopify/Market/1") { value market { id } }
      }
    } }`;
    assert.equal((await post(query, {}, navigation)).errors[0].extensions.code, "ACCESS_DENIED");
    const found = (await gql(query, {}, ADMIN_TOKEN)).menus.nodes;
    assert.deepEqual(found, [
      { id, isDefault: true, createdAt: "2020-01-01T00:00:00Z", translations: [{ value: "Accueil", outdated: false }],
        local: [{ value: "Départ", market: { id: scoped.marketId } }] },
      { id: gid("Menu", 811), isDefault: false, createdAt: "2021-01-01T00:00:00Z", translations: [], local: [] },
    ]);
    assert.deepEqual((await gql(query, {}, outsider)).menus.nodes, []);
    for (const node of found) {
      const saved = (await gql(updateMenu, { id: node.id, items: [] }, ADMIN_TOKEN)).menuUpdate;
      assert.deepEqual(saved.userErrors, []);
      assert.equal(saved.menu.createdAt, node.createdAt);
    }
    assert.equal((await gql(query, {}, ADMIN_TOKEN)).menus.nodes[0].translations[0].outdated, true);
  });

  test("redirect queries, pagination, partial update, loop refusal and delete replay", async () => {
    const first = (await gql(createRedirect, { input: { path: "/legacy", target: "/catalog" } })).urlRedirectCreate;
    assert.deepEqual(first.userErrors, []);
    const { id } = first.urlRedirect;
    const second = (await gql(createRedirect, { input: { path: "/older", target: "/legacy" } })).urlRedirectCreate;
    assert.deepEqual(second.userErrors, []);
    const update = `mutation($id: ID!, $target: String!) {
      urlRedirectUpdate(id: $id, urlRedirect: {target: $target}) { urlRedirect { path target } ${errors} }
    }`;
    assert.ok((await gql(update, { id, target: "/older" })).urlRedirectUpdate.userErrors.length);
    assert.deepEqual((await gql(update, { id, target: "/new" })).urlRedirectUpdate.urlRedirect, { path: "/legacy", target: "/new" });
    const page = await gql(`query($id: ID!) {
      urlRedirect(id: $id) { target }
      node(id: $id) { ... on UrlRedirect { path } }
      urlRedirects(first: 1, sortKey: PATH) { nodes { id } pageInfo { endCursor hasNextPage } }
      urlRedirectsCount(query: "target:/new") { count precision }
    }`, { id });
    assert.equal(page.urlRedirect.target, "/new");
    assert.equal(page.node.path, "/legacy");
    assert.equal(page.urlRedirects.pageInfo.hasNextPage, true);
    assert.deepEqual(page.urlRedirectsCount, { count: 1, precision: "EXACT" });
    const next = await gql("query($after: String!) { urlRedirects(first: 1, sortKey: PATH, after: $after) { nodes { path } } }", { after: page.urlRedirects.pageInfo.endCursor });
    assert.deepEqual(next.urlRedirects.nodes, [{ path: "/older" }]);
    assert.equal((await post("{ urlRedirectsCount { count } }", {}, catalog)).errors[0].extensions.code, "ACCESS_DENIED");
    assert.equal((await gql("{ urlRedirectsCount { count } }", {}, outsider)).urlRedirectsCount.count, 0);
    const remove = `mutation($id: ID!) { urlRedirectDelete(id: $id) { deletedUrlRedirectId ${errors} } }`;
    const deleted = await gql(remove, { id }, navigation, "nav-delete");
    assert.equal(deleted.urlRedirectDelete.deletedUrlRedirectId, id);
    assert.deepEqual(await gql(remove, { id }, navigation, "nav-delete"), deleted);
    assert.equal((await gql(remove, { id })).urlRedirectDelete.userErrors[0].code, "DOES_NOT_EXIST");
  });

  test("shop policies use scoped merchant writes, sanitize rich text and expose the saved node", async () => {
    const update = `mutation($body: String!) {
      shopPolicyUpdate(shopPolicy: { type: SHIPPING_POLICY, body: $body }) {
        shopPolicy { id type title body url createdAt updatedAt } ${errors}
      }
    }`;
    const variables = { body: "<p>Ships Friday</p><script>forbidden()</script>" };
    assert.equal((await post(update, variables, navigation)).errors[0].extensions.code, "ACCESS_DENIED");
    const saved = (await gql(update, variables, ADMIN_TOKEN, "nav-policy")).shopPolicyUpdate;
    assert.deepEqual(saved.userErrors, []);
    const { id, body, url } = saved.shopPolicy;
    assert.equal(body, "<p>Ships Friday</p>");
    assert.ok(Number.isFinite(Date.parse(saved.shopPolicy.createdAt)));
    assert.equal(saved.shopPolicy.createdAt, saved.shopPolicy.updatedAt);
    assert.match(url, /\/policies\/shipping-policy$/);
    const query = "query($id: ID!) { node(id: $id) { ... on ShopPolicy { body } } shop { shopPolicies { id } } }";
    const read = await gql(query, { id }, ADMIN_TOKEN);
    assert.equal(read.node.body, body);
    assert.ok(read.shop.shopPolicies.some((p: Json) => p.id === id));
    assert.equal((await gql(query, { id }, outsider)).node, null);
    const source = 'query($id: ID!) { translatableResource(resourceId: $id) { translatableContent { key digest } } }';
    const fields = (await gql(source, { id }, ADMIN_TOKEN)).translatableResource.translatableContent;
    const register = `mutation($id: ID!, $input: [TranslationInput!]!) {
      translationsRegister(resourceId: $id, translations: $input) { userErrors { message } }
    }`;
    const input = [{ locale: "fr", key: "body", value: "<p>Vendredi</p>", translatableContentDigest: fields.find((f: Json) => f.key === "body").digest }];
    assert.deepEqual((await gql(register, { id, input }, ADMIN_TOKEN)).translationsRegister.userErrors, []);
    const localized = '{ shop { shopPolicies { id translations(locale: "fr") { value outdated } } } }';
    const translation = async () => (await gql(localized, {}, ADMIN_TOKEN)).shop.shopPolicies.find((p: Json) => p.id === id).translations;
    assert.deepEqual(await translation(), [{ value: "<p>Vendredi</p>", outdated: false }]);
    await w.t.db.update(shopPolicies).set({ createdAt: new Date("2020-01-01Z"), updatedAt: new Date("2020-01-02Z") }).where(eq(shopPolicies.orgId, w.shop.orgId));
    const unchanged = (await gql(update, { body }, ADMIN_TOKEN)).shopPolicyUpdate.shopPolicy;
    assert.equal(unchanged.updatedAt, "2020-01-02T00:00:00Z");
    const changed = (await gql(update, { body: "Ships Sunday" }, ADMIN_TOKEN)).shopPolicyUpdate.shopPolicy;
    assert.equal(changed.createdAt, unchanged.createdAt);
    assert.ok(Date.parse(changed.updatedAt) > Date.parse(unchanged.updatedAt));
    assert.deepEqual(await translation(), [{ value: "<p>Vendredi</p>", outdated: true }]);
    assert.equal((await gql(update, { body: "" }, ADMIN_TOKEN)).shopPolicyUpdate.shopPolicy, null);
  });

  test("catalog values are distinct, scoped and cursor-paged", async () => {
    await w.t.db.update(products).set({ vendor: "Maker", productType: "Hat", tags: ["Wool", "Blue", "Blue"] }).where(eq(products.orgId, w.shop.orgId));
    const query = "{ productTags(first: 1) { nodes pageInfo { endCursor } } productTypes(first: 2) { nodes } productVendors(first: 2) { nodes } }";
    const page = await gql(query, {}, catalog);
    assert.deepEqual(page.productTags.nodes, ["Blue"]);
    assert.deepEqual(page.productVendors.nodes, ["Maker"]);
    assert.deepEqual(page.productTypes.nodes, ["Hat"]);
    const next = await gql("query($after: String!) { productTags(first: 1, after: $after) { nodes } }", { after: page.productTags.pageInfo.endCursor }, catalog);
    assert.deepEqual(next.productTags.nodes, ["Wool"]);
    assert.equal((await post(query, {}, navigation)).errors.length, 3);
  });
});
