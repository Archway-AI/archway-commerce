// Menus and URL redirects through the real app: what an operator writes with the admin API is what the storefront reads with `menu(handle)`
// and `urlRedirects(query:)`.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mockShop } from "./test-support.ts";
import type { MockShop } from "./test-support.ts";

const MENU = `query ($handle: String!) { menu(handle: $handle) { id handle title itemsCount
  items { id title type url resourceId tags resource { __typename ... on Collection { handle } ... on Page { handle } ... on Product { handle } ... on ShopPolicy { title } }
    items { id title url items { id title url } } } } }`;
const REDIRECTS = `query ($query: String, $first: Int) { urlRedirects(first: $first, query: $query) { edges { cursor node { id path target } } nodes { path } pageInfo { hasNextPage } } }`;

describe("menus", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("menu"); });
  after(async () => { await s.dropAll(); });

  test("an unknown menu is null, as before", async () => {
    const r = await s.gql(MENU, { handle: "main-menu" });
    assert.equal(r.errors, undefined);
    assert.equal(r.data.menu, null);
  });

  test("a menu written through the admin API comes back with nested items, absolute urls and linked resources", async () => {
    const collection = (await s.one<{ legacy_id: string; handle: string }>("select legacy_id, handle from base.cm__collections order by legacy_id limit 1"));
    const page = (await s.one<{ legacy_id: string; handle: string }>("select legacy_id, handle from base.cm__pages order by legacy_id limit 1"));
    const product = (await s.one<{ legacy_id: string; handle: string }>("select legacy_id, handle from base.cm__products order by legacy_id limit 1"));
    await s.ok("POST", "/menus", {
      handle: "main-menu", title: "Main menu",
      items: [
        { title: "Home", type: "FRONTPAGE" },
        { title: "Shop", type: "CATALOG", items: [
          { title: "Men", type: "COLLECTION", resourceId: `gid://shopify/Collection/${collection.legacy_id}`, tags: ["tops", "red"], items: [{ title: "Hoodie", type: "PRODUCT", resourceId: `gid://shopify/Product/${product.legacy_id}` }] },
        ] },
        { title: "About", type: "PAGE", resourceId: `gid://shopify/OnlineStorePage/${page.legacy_id}` },
        { title: "Privacy", type: "SHOP_POLICY", resourceId: "privacy" },
        { title: "Blog", type: "HTTP", url: "https://example.com/blog" },
      ],
    }, 201);
    const r = await s.gql(MENU, { handle: "main-menu" });
    assert.equal(r.errors, undefined, JSON.stringify(r.errors));
    const menu = r.data.menu;
    assert.equal(menu.handle, "main-menu");
    assert.match(menu.id, /^gid:\/\/shopify\/Menu\/\d+$/);
    assert.equal(menu.itemsCount, 5);
    assert.deepEqual(menu.items.map((i: any) => [i.title, i.type]), [["Home", "FRONTPAGE"], ["Shop", "CATALOG"], ["About", "PAGE"], ["Privacy", "SHOP_POLICY"], ["Blog", "HTTP"]]);
    const origin = process.env.STOREFRONT_ORIGIN ?? "http://localhost:3000";
    assert.equal(menu.items[0].url, `${origin}/`);
    assert.equal(menu.items[1].url, `${origin}/collections/all`);
    const men = menu.items[1].items[0];
    assert.equal(men.url, `${origin}/collections/${collection.handle}/tops+red`);
    assert.deepEqual(menu.items[1].resource, null);
    assert.deepEqual(men.tags, undefined); // tags are not selected here
    assert.equal(men.items[0].url, `${origin}/products/${product.handle}`);
    assert.equal(menu.items[2].url, `${origin}/pages/${page.handle}`);
    assert.deepEqual(menu.items[2].resource, { __typename: "Page", handle: page.handle });
    assert.match(menu.items[3].url, /\/policies\//);
    assert.equal(menu.items[3].resource.__typename, "ShopPolicy");
    assert.equal(menu.items[4].url, "https://example.com/blog");
    assert.equal(menu.items[2].resourceId, `gid://shopify/Page/${page.legacy_id}`, "Shopify's gid type for a page is Page (captured: conformance/events)");
    assert.ok((await s.topics()).includes("menus/create"));
  });

  test("a menu costs a fixed number of statements however many items it has", async () => {
    const r = await s.gql(MENU, { handle: "main-menu" });
    assert.ok(r.statements <= 12, `${r.statements} statements: ${r.sql.map((x) => x.slice(0, 50)).join(" | ")}`);
  });

  test("bad menus are refused: unknown resource, missing url, too deep", async () => {
    assert.equal((await s.admin("POST", "/menus", { handle: "x1", title: "X", items: [{ title: "A", type: "COLLECTION", resourceId: "gid://shopify/Collection/1" }] })).status, 400);
    assert.equal((await s.admin("POST", "/menus", { handle: "x2", title: "X", items: [{ title: "A", type: "HTTP" }] })).status, 400);
    const deep = { title: "1", type: "FRONTPAGE", items: [{ title: "2", type: "FRONTPAGE", items: [{ title: "3", type: "FRONTPAGE", items: [{ title: "4", type: "FRONTPAGE" }] }] }] };
    assert.equal((await s.admin("POST", "/menus", { handle: "x3", title: "X", items: [deep] })).status, 400);
    assert.equal((await s.admin("POST", "/menus", { handle: "main-menu", title: "Again" })).status, 409);
    assert.equal((await s.admin("POST", "/menus", { handle: "x4", title: "X" }, null)).status, 401);
  });

  test("updating replaces the items and needs the current version; deleting removes the menu", async () => {
    const list = await s.ok("GET", "/menus");
    const menu = list.menus.find((m: any) => m.handle === "main-menu");
    assert.equal((await s.admin("PATCH", `/menus/${menu.id}`, { expectedVersion: 99, title: "Nope" })).status, 409);
    const w = await s.ok("PATCH", `/menus/${menu.id}`, { expectedVersion: 1, title: "Primary", items: [{ title: "Home", type: "FRONTPAGE" }] });
    assert.equal(w.version, 2);
    const r = await s.gql(MENU, { handle: "main-menu" });
    assert.equal(r.data.menu.title, "Primary");
    assert.equal(r.data.menu.itemsCount, 1);
    await s.ok("DELETE", `/menus/${menu.id}`, { expectedVersion: 2 });
    assert.equal((await s.gql(MENU, { handle: "main-menu" })).data.menu, null);
  });
});

describe("url redirects", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("redir"); });
  after(async () => { await s.dropAll(); });

  test("with none configured the field answers an empty connection, not an error", async () => {
    const r = await s.gql(REDIRECTS, { first: 10, query: "path:/old" });
    assert.equal(r.errors, undefined);
    assert.deepEqual(r.data.urlRedirects.nodes, []);
    assert.equal(r.data.urlRedirects.pageInfo.hasNextPage, false);
  });

  test("a storefront finds a redirect by its path, whole and without regard to case", async () => {
    await s.ok("POST", "/redirects", { path: "/old-hoodie", target: "/products/hoodie" }, 201);
    await s.ok("POST", "/redirects", { path: "/old-hoodie-2", target: "https://example.com/elsewhere" }, 201);
    const hit = await s.gql(REDIRECTS, { first: 1, query: "path:/Old-Hoodie" });
    assert.deepEqual(hit.data.urlRedirects.edges.map((e: any) => [e.node.path, e.node.target]), [["/old-hoodie", "/products/hoodie"]]);
    assert.match(hit.data.urlRedirects.edges[0].node.id, /^gid:\/\/shopify\/UrlRedirect\/\d+$/);
    assert.deepEqual((await s.gql(REDIRECTS, { first: 10, query: "path:/old" })).data.urlRedirects.nodes, []); // a path matches whole
    assert.equal((await s.gql(REDIRECTS, { first: 10, query: "target:https://example.com/elsewhere" })).data.urlRedirects.nodes.length, 1);
    const all = await s.gql(REDIRECTS, { first: 1 });
    assert.equal(all.data.urlRedirects.nodes.length, 1);
    assert.equal(all.data.urlRedirects.pageInfo.hasNextPage, true);
    assert.deepEqual((await s.gql(REDIRECTS, { first: 10, query: "hoodie-2" })).data.urlRedirects.nodes, [{ path: "/old-hoodie-2" }]);
    assert.ok((await s.topics()).filter((t) => t === "redirects/create").length === 2);
  });

  test("a path can have one redirect; bad ones are refused; update and delete keep to versions", async () => {
    assert.equal((await s.admin("POST", "/redirects", { path: "/OLD-hoodie", target: "/x" })).status, 409);
    assert.equal((await s.admin("POST", "/redirects", { path: "no-slash", target: "/x" })).status, 400);
    assert.equal((await s.admin("POST", "/redirects", { path: "/a", target: "javascript:alert(1)" })).status, 400);
    assert.equal((await s.admin("POST", "/redirects", { path: "/a", target: "/A" })).status, 400);
    const { redirects } = await s.ok("GET", "/redirects");
    const r = redirects.find((x: any) => x.path === "/old-hoodie");
    await s.ok("PATCH", `/redirects/${r.id}`, { expectedVersion: 1, target: "/products/hoodie-2" });
    assert.deepEqual((await s.gql(REDIRECTS, { first: 5, query: "path:/old-hoodie" })).data.urlRedirects.nodes, [{ path: "/old-hoodie" }]);
    assert.equal((await s.admin("DELETE", `/redirects/${r.id}`, { expectedVersion: 1 })).status, 409);
    await s.ok("DELETE", `/redirects/${r.id}`, { expectedVersion: 2 });
    assert.deepEqual((await s.gql(REDIRECTS, { first: 5, query: "path:/old-hoodie" })).data.urlRedirects.nodes, []);
  });
});
