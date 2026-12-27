import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { products, taxonomyAttributes, taxonomyCategories } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";

type Json = Record<string, any>;
const category = (id: string) => "gid://shopify/TaxonomyCategory/" + id;
const value = (id: string) => "gid://shopify/TaxonomyValue/" + id;
const color = "gid://shopify/TaxonomyAttribute/1";
const hierarchy = "id name parentId childrenIds ancestorIds level fullName isLeaf isRoot isArchived";

describe("Admin product taxonomy", () => {
  let w: OrderWorld;
  let reader: string;
  let contentReader: string;
  let other: string;
  before(async () => {
    w = await orderWorld("agqltaxonomy");
    const orgId = w.shop.orgId;
    const owner = await createKey(w.db, { orgId, kind: "person", role: "owner", display: "Installer" });
    const install = (title: string, scopes: string[]) => withTx(w.db, async tx => {
      const app = await createApp(tx, orgId, { title, kind: "custom", scopes }, "test");
      return (await installApp(tx, orgId, app.id, scopes, { display: "Installer", keyId: owner.id }, { merge: false })).token!.token;
    });
    reader = await install("Catalog reader", ["read_products"]);
    contentReader = await install("Content reader", ["read_content"]);
    const second = await seedShop(w.db);
    other = (await createKey(w.db, { orgId: second.orgId, kind: "person", role: "owner", display: "Other shop" })).key;
    await w.db.insert(taxonomyAttributes).values([
      { orgId, id: "1", name: "Color", values: [{ id: "11", name: "Red" }, { id: "12", name: "Blue" }] },
      { orgId, id: "2", name: "Size", values: [{ id: "21", name: "Large" }] },
      { orgId: second.orgId, id: "1", name: "Couleur", values: [{ id: "11", name: "Rouge" }] },
    ]);
    await w.db.insert(taxonomyCategories).values([
      { orgId, id: "aa", name: "Apparel" },
      { orgId, id: "hg", name: "Home" },
      { orgId, id: "aa-1", parentId: "aa", name: "Coats" },
      { orgId, id: "aa-2", parentId: "aa", name: "Shoes" },
      { orgId, id: "aa-3", parentId: "aa", name: "Old coats", isArchived: true },
      { orgId, id: "aa-1-1", parentId: "aa-1", name: "Rain coats", attributes: [
        { id: "1", name: "Color", handle: "color" }, { id: "1", name: "Lining color", handle: "lining-color" },
        { id: "2", name: "Size", handle: "size" },
      ] },
      { orgId: second.orgId, id: "aa", name: "Art" },
      { orgId: second.orgId, id: "other", name: "Kitchen" },
      { orgId: second.orgId, id: "other-1", parentId: "aa", name: "Paint" },
    ]);
    await w.db.update(products).set({ categoryId: "aa-1-1" }).where(and(eq(products.orgId, orgId), eq(products.legacyId, 100n)));
  });
  after(async () => { await w.done(); });

  async function post(query: string, variables: Json = {}, token = reader) {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token },
      body: JSON.stringify({ query, variables }),
    });
    const result = await response.json() as Json;
    assert.equal(response.status, 200, JSON.stringify(result.errors));
    return result;
  }
  async function gql(query: string, variables?: Json, token?: string) {
    const result = await post(query, variables, token);
    assert.equal(result.errors, undefined, JSON.stringify(result.errors));
    return result.data;
  }

  test("root, children, siblings and descendants use the current shop, with search across levels", async () => {
    const query = `query($root: ID!,$coat: ID!,$missing: ID!){taxonomy{
      roots: categories(first:5) { nodes { ${hierarchy} } }
      children: categories(childrenOf:$root) { nodes {name} }
      siblings: categories(siblingsOf:$coat) { nodes {name} }
      rootSiblings: categories(siblingsOf:$root) { nodes {name} }
      unknown: categories(siblingsOf:$missing) { nodes {name} }
      descendants: categories(descendantsOf:$root) { nodes {name} }
      search: categories(search:"COAT") { nodes {name} }
      selected: categories(search:"coat",descendantsOf:$coat) { nodes {name} }
    }}`;
    const vars = { root: category("aa"), coat: "gid://archway/TaxonomyCategory/aa-1", missing: category("other") };
    const { taxonomy } = await gql(query, vars);
    assert.deepEqual(taxonomy.roots.nodes.map((row: Json) => row.name), ["Apparel", "Home"]);
    assert.deepEqual(taxonomy.roots.nodes[0], {
      id: category("aa"), name: "Apparel", fullName: "Apparel", parentId: null, childrenIds: [category("aa-1"), category("aa-2")],
      level: 0, isArchived: false, isRoot: true, isLeaf: false, ancestorIds: [],
    });
    const names = (page: Json) => page.nodes.map((row: Json) => row.name);
    assert.deepEqual(names(taxonomy.children), ["Coats", "Shoes"]);
    assert.deepEqual(names(taxonomy.siblings), ["Shoes"]);
    assert.deepEqual(names(taxonomy.rootSiblings), ["Home"]);
    assert.deepEqual(names(taxonomy.unknown), []);
    assert.deepEqual(names(taxonomy.descendants), ["Coats", "Rain coats", "Shoes"]);
    assert.deepEqual(names(taxonomy.search), ["Coats", "Rain coats"]);
    assert.deepEqual(names(taxonomy.selected), ["Rain coats"]);
    const second = (await gql(query, vars, other)).taxonomy;
    assert.deepEqual(names(second.descendants), ["Paint"]);
    assert.deepEqual(names(second.search), []);
    assert.deepEqual(names(second.siblings), []);
  });

  test("public taxonomy names and attributes are readable without product or customer access, product assignments are protected", async () => {
    const data = await gql(`{
      taxonomy { categories(search:"rain") { nodes {
        fullName attributes(first:1) { nodes { ... on TaxonomyChoiceListAttribute { name values(first:1){nodes{name}} } } }
      }}}
      node(id:"gid://shopify/TaxonomyCategory/aa"){ ... on TaxonomyCategory { attributes(first:1){nodes{__typename}} } }
    }`, {}, contentReader);
    assert.deepEqual(data.taxonomy.categories.nodes, [{
      fullName: "Apparel > Coats > Rain coats", attributes: { nodes: [{ name: "Color", values: { nodes: [{ name: "Red" }] } }] },
    }]);
    assert.deepEqual(data.node.attributes.nodes, []);
    const denied = await post('{ product(id:"gid://shopify/Product/100"){category{name}} }', {}, contentReader);
    assert.equal(denied.errors[0].extensions.code, "ACCESS_DENIED");
  });

  test("text ID cursors seek forward and backward within filtered pages and ignore other shops' anchors", async () => {
    const query = `query($root:ID,$first:Int,$last:Int,$after:String,$before:String){ taxonomy{
      categories(descendantsOf:$root,first:$first,last:$last,after:$after,before:$before){
        edges {cursor node {id}} pageInfo {hasNextPage hasPreviousPage startCursor endCursor}
      }
    }}`;
    const read = async (vars: Json, token?: string) => (await gql(query, vars, token)).taxonomy.categories;
    const root = category("aa");
    const first = await read({ root, first: 1 });
    assert.equal(first.edges[0].node.id, category("aa-1"));
    assert.equal(first.pageInfo.hasNextPage, true);
    const second = await read({ root, first: 1, after: first.edges[0].cursor });
    assert.equal(second.edges[0].node.id, category("aa-1-1"));
    assert.equal(second.pageInfo.hasPreviousPage, true);
    assert.deepEqual(await read({ root, last: 1, before: second.pageInfo.startCursor }), first);
    const foreign = await read({ root, first: 1 }, other);
    assert.deepEqual(await read({ root, first: 1, after: foreign.pageInfo.endCursor }), first);
    for (const vars of [{ root: color }, { root, after: "invalid" }, { first: -1 }]) {
      assert.equal((await post(query, vars)).errors[0].extensions.code, "BAD_USER_INPUT");
    }
  });

  test("products and node IDs expose the same path, and archived categories remain individually readable", async () => {
    const query = `query($ids:[ID!]!){
      product(id:"gid://shopify/Product/100"){category{ ${hierarchy} }}
      nodes(ids:$ids){ __typename ... on TaxonomyCategory { ${hierarchy} } }
    }`;
    const vars = { ids: [category("aa-1-1"), category("aa-3"), category("other-1")] };
    const { product, nodes } = await gql(query, vars);
    assert.deepEqual(product.category, {
      id: category("aa-1-1"), name: "Rain coats", parentId: category("aa-1"), childrenIds: [],
      level: 2, fullName: "Apparel > Coats > Rain coats", isArchived: false, isRoot: false, isLeaf: true,
      ancestorIds: [category("aa-1"), category("aa")],
    });
    assert.deepEqual(nodes[0], { __typename: "TaxonomyCategory", ...product.category });
    assert.equal(nodes[1].isArchived, true);
    assert.equal(nodes[2], null);
    const second = await gql(query, vars, other);
    assert.equal(second.product.category, null);
    assert.deepEqual(second.nodes.slice(0, 2), [null, null]);
    assert.equal(second.nodes[2].fullName, "Art > Paint");
  });

  test("shared attributes retain distinct labels and cursors, with scoped choice values and direct node lookups", async () => {
    const query = `query($after:String,$valuesAfter:String){
      product(id:"gid://shopify/Product/100"){category{
        attributes(first:1,after:$after){
          pageInfo{endCursor hasNextPage}
          nodes{ __typename ... on TaxonomyChoiceListAttribute {
            id name values(first:1,after:$valuesAfter){ edges {cursor node {id name}} pageInfo {hasNextPage} }
          }}
        }
      }}
    }`;
    const read = async (vars: Json) => (await gql(query, vars)).product.category.attributes;
    const first = await read({});
    const choice = first.nodes[0];
    assert.deepEqual([choice.__typename, choice.id, choice.name], ["TaxonomyChoiceListAttribute", color, "Color"]);
    assert.deepEqual(choice.values.edges[0].node, { id: value("11"), name: "Red" });
    assert.equal(choice.values.pageInfo.hasNextPage, true);
    const after = first.pageInfo.endCursor;
    const next = await read({ after, valuesAfter: choice.values.edges[0].cursor });
    assert.deepEqual([next.nodes[0].id, next.nodes[0].name], [color, "Lining color"]);
    assert.deepEqual(next.nodes[0].values.edges[0].node, { id: value("12"), name: "Blue" });
    assert.equal(next.nodes[0].values.pageInfo.hasNextPage, false);
    const last = await read({ after: next.pageInfo.endCursor });
    assert.equal(last.nodes[0].name, "Size");
    assert.equal(last.pageInfo.hasNextPage, false);
    const wrong = await post(query, { after: next.pageInfo.endCursor, valuesAfter: choice.values.edges[0].cursor });
    assert.equal(wrong.errors[0].extensions.code, "BAD_USER_INPUT");

    const direct = `query($ids:[ID!]!){ nodes(ids:$ids){
      ... on TaxonomyChoiceListAttribute {id name values(last:1){nodes{name}}}
      ... on TaxonomyValue {id name}
    }}`;
    const ids = [color, value("11"), value("12"), value("999")];
    assert.deepEqual((await gql(direct, { ids })).nodes, [
      { id: color, name: "Color", values: { nodes: [{ name: "Blue" }] } },
      { id: value("11"), name: "Red" }, { id: value("12"), name: "Blue" }, null,
    ]);
    assert.deepEqual((await gql(direct, { ids }, other)).nodes, [
      { id: color, name: "Couleur", values: { nodes: [{ name: "Rouge" }] } },
      { id: value("11"), name: "Rouge" }, null, null,
    ]);
  });
});
