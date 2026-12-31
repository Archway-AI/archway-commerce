// The sizes the Storefront API refuses before any resolver runs: Shopify's 250 for `first`, `last` and every input array, however deep in an argument, and 1 to
// 10 for predictiveSearch's `limit`.
import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { searchTokens } from "../catalog/port.ts";
import { pages, shops } from "../db/schema.ts";
import { createApp } from "../server.ts";
import { API_VERSION } from "./api-version.ts";

const TOKEN = "storefront-token-limits";
type Body = { data?: any; errors?: { message: string; locations?: unknown; extensions: Record<string, unknown> }[] };

describe("Storefront argument limits", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let app: Awaited<ReturnType<typeof createApp>>;

  before(async () => {
    t = await testDatabase("sflimits");
    shop = await seedShop(t.db);
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(TOKEN).digest("hex") }).where(eq(shops.orgId, shop.orgId));
    app = await createApp(t.db);
  });
  after(async () => { await t.drop(); });

  const post = async (query: string, variables: Record<string, unknown> = {}, operationName?: string) => {
    const res = await app.request(`/api/${API_VERSION}/graphql.json`, {
      method: "POST", headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": TOKEN }, body: JSON.stringify({ query, variables, operationName }),
    });
    assert.equal(res.status, 200);
    return await res.json() as Body;
  };
  const answered = async (query: string, variables?: Record<string, unknown>) => {
    const body = await post(query, variables);
    assert.equal(body.errors, undefined, `${query} ${JSON.stringify(body.errors)}`);
    return body.data;
  };
  const refused = async (message: string, code: string, query: string, variables?: Record<string, unknown>) => {
    const body = await post(query, variables);
    assert.deepEqual([body.data, body.errors?.map((e) => [e.message, e.extensions.code])], [undefined, [[message, code]]], query);
  };
  const page = (name: "first" | "last") => `Argument '${name}' must be between 0 and 250.`;

  test("first and last over 250 are refused on every connection, however they are written", async () => {
    const over: [string, "first" | "last", Record<string, unknown>?][] = [
      ["{ products(first: 251) { nodes { id } } }", "first"],
      ["{ products(last: 251) { nodes { id } } }", "last"],
      ["{ products(first: -1) { nodes { id } } }", "first"],
      ["{ all: collections(first: 100000) { nodes { id } } }", "first"],
      ["{ pages(first: 251) { nodes { id } } }", "first"],
      ["{ blogs(first: 251) { nodes { id } } }", "first"],
      ["{ articles(first: 251) { nodes { id } } }", "first"],
      ['{ search(query: "tee", first: 251) { nodes { __typename } } }', "first"],
      ["{ productTags(first: 251) { nodes } }", "first"],
      ['{ product(handle: "tee") { variants(first: 251) { nodes { id } } } }', "first"],
      ["{ products(first: 1) { nodes { variants(last: 251) { nodes { id } } } } }", "last"],
      ["{ products(first: 1) { edges { node { ...P } } } } fragment P on Product { images(first: 251) { nodes { url } } }", "first"],
      ['{ node(id: "gid://shopify/Product/100") { ... on Product { media(first: 251) { nodes { alt } } } } }', "first"],
      ["query($n: Int) { products(first: $n) { nodes { id } } }", "first", { n: 251 }],
      ["query($n: Int = 100000) { products(first: $n) { nodes { id } } }", "first"],
    ];
    for (const [query, name, variables] of over) await refused(page(name), "BAD_USER_INPUT", query, variables);
  });

  test("250 and below answers, and only the operation that runs is measured", async () => {
    const data = await answered('{ products(first: 250) { nodes { id } } product(handle: "tee") { variants(last: 250) { nodes { id } } } search(query: "tee", first: 0) { nodes { __typename } } }');
    assert.equal(data.products.nodes.length, 1);
    assert.equal(data.product.variants.nodes.length, 2);
    assert.equal((await answered("query($n: Int = 100000) { products(first: $n) { nodes { id } } }", { n: 250 })).products.nodes.length, 1);
    assert.equal((await answered("query($n: Int) { products(first: $n) { nodes { id } } }", { n: null })).products.nodes.length, 1);
    const picked = await post("query Small { products(first: 1) { nodes { id } } } query Big { products(first: 251) { nodes { id } } }", {}, "Small");
    assert.equal(picked.errors, undefined);
  });

  test("a mutation that asks for too large a page writes nothing", async () => {
    const carts = async () => (await t.pool.query("select count(*)::int n from base.cm__carts where org_id = $1", [shop.orgId])).rows[0].n as number;
    const was = await carts();
    await refused(page("first"), "BAD_USER_INPUT", `mutation { cartCreate(input: { lines: [{ merchandiseId: "${shop.B.gid}", quantity: 1 }] }) { cart { lines(first: 251) { nodes { id } } } } }`);
    assert.equal(await carts(), was);
  });

  test("predictiveSearch takes a limit from 1 to 10", async () => {
    const search = "query($limit: Int) { predictiveSearch(query: \"tee\", limit: $limit) { products { id } } }";
    for (const limit of [-1, 0, 11]) {
      await refused("Argument 'limit' must be between 1 and 10.", "BAD_USER_INPUT", search, { limit });
      await refused("Argument 'limit' must be between 1 and 10.", "BAD_USER_INPUT", `{ predictiveSearch(query: "tee", limit: ${limit}) { products { id } } }`);
    }
    for (const limit of [1, 10, null]) assert.equal((await answered(search, { limit })).predictiveSearch.products.length, 1);
    assert.equal((await answered('{ predictiveSearch(query: "tee") { products { id } } }')).predictiveSearch.products.length, 1);
  });

  test("metafields takes at most 250 identifiers", async () => {
    const identifiers = (n: number) => Array.from({ length: n }, (_, i) => ({ namespace: "custom", key: `k${i}` }));
    const over = "The input array size of 251 is greater than the maximum allowed of 250.";
    const byVariable = "query($ids: [HasMetafieldsIdentifier!]!) { shop { metafields(identifiers: $ids) { key } } }";
    await refused(over, "MAX_INPUT_SIZE_EXCEEDED", byVariable, { ids: identifiers(251) });
    const literal = `[${identifiers(251).map((i) => `{ namespace: "${i.namespace}", key: "${i.key}" }`).join(" ")}]`;
    await refused(over, "MAX_INPUT_SIZE_EXCEEDED", `{ products(first: 1) { nodes { ...P } } } fragment P on Product { metafields(identifiers: ${literal}) { key } }`);
    assert.equal((await answered(byVariable, { ids: identifiers(250) })).shop.metafields.length, 250);
  });

  test("nodes takes at most 250 ids", async () => {
    const nodes = "query($ids: [ID!]!) { nodes(ids: $ids) { id } }";
    const ids = (n: number) => Array.from({ length: n }, () => "gid://shopify/Product/100");
    await refused("The input array size of 251 is greater than the maximum allowed of 250.", "MAX_INPUT_SIZE_EXCEEDED", nodes, { ids: ids(251) });
    assert.equal((await answered(nodes, { ids: ids(250) })).nodes.length, 250);
  });

  test("every input array of a cart mutation takes at most 250 items, and nothing is written", async () => {
    const count = async (table: string) => (await t.pool.query(`select count(*)::int n from base.cm__${table} where org_id = $1`, [shop.orgId])).rows[0].n as number;
    const made = (await answered("mutation { cartCreate { cart { id } userErrors { message } } }")).cartCreate.cart.id as string;
    const were = [await count("carts"), await count("cart_lines")];
    const over = (n: number) => `The input array size of ${n} is greater than the maximum allowed of 250.`;
    const times = <T>(n: number, item: T) => Array.from({ length: n }, () => item);
    const line = { merchandiseId: shop.B.gid, quantity: 1 };
    const cases: [string, string, Record<string, unknown>][] = [
      ["lines", "mutation($input: CartInput) { cartCreate(input: $input) { cart { id } } }", { input: { lines: times(251, line) } }],
      ["discountCodes", "mutation($input: CartInput) { cartCreate(input: $input) { cart { id } } }", { input: { discountCodes: times(251, "A") } }],
      ["attributes", "mutation($input: CartInput) { cartCreate(input: $input) { cart { id } } }", { input: { lines: [{ ...line, attributes: times(251, { key: "k", value: "v" }) }] } }],
      ["lines", "mutation($id: ID!, $lines: [CartLineInput!]!) { cartLinesAdd(cartId: $id, lines: $lines) { cart { id } } }", { id: made, lines: times(251, line) }],
      ["lines", "mutation($id: ID!, $lines: [CartLineUpdateInput!]!) { cartLinesUpdate(cartId: $id, lines: $lines) { cart { id } } }", { id: made, lines: times(251, { id: made, quantity: 1 }) }],
      ["lineIds", "mutation($id: ID!, $ids: [ID!]) { cartLinesRemove(cartId: $id, lineIds: $ids) { cart { id } } }", { id: made, ids: times(251, made) }],
      ["attributes", "mutation($id: ID!, $a: [AttributeInput!]!) { cartAttributesUpdate(cartId: $id, attributes: $a) { cart { id } } }", { id: made, a: times(251, { key: "k", value: "v" }) }],
      ["giftCardCodes", "mutation($id: ID!, $codes: [String!]!) { cartGiftCardCodesUpdate(cartId: $id, giftCardCodes: $codes) { cart { id } } }", { id: made, codes: times(251, "A") }],
    ];
    for (const [argumentName, query, variables] of cases) {
      const body = await post(query, variables);
      assert.deepEqual([body.data, body.errors?.map((e) => [e.message, e.extensions.code, e.extensions.argumentName])], [undefined, [[over(251), "MAX_INPUT_SIZE_EXCEEDED", argumentName]]], query);
    }
    assert.deepEqual([await count("carts"), await count("cart_lines")], were);
    const full = await post("mutation($id: ID!, $lines: [CartLineInput!]!) { cartLinesAdd(cartId: $id, lines: $lines) { cart { totalQuantity } userErrors { message } } }", { id: made, lines: times(250, line) });
    assert.equal(full.errors, undefined);
    // As many as the shop has in stock.
    assert.equal(full.data.cartLinesAdd.cart.totalQuantity, 10);
  });

  test("a list's `first` is held to 0 to 250, as a connection's is", async () => {
    await refused(page("first"), "BAD_USER_INPUT", '{ product(handle: "tee") { options(first: 251) { name } } }');
    await refused(page("first"), "BAD_USER_INPUT", '{ product(handle: "tee") { options(first: -1) { name } } }');
    await refused(page("first"), "BAD_USER_INPUT", "query($n: Int) { products(first: 1) { nodes { options(first: $n) { name } } } }", { n: 100000 });
    for (const n of [0, 250]) await answered(`{ product(handle: "tee") { options(first: ${n}) { name } } }`);
  });

  test("a price bound past what the database can hold is answered as no bound that matters, not as an internal error", async () => {
    const found = async (price: { min?: number; max?: number }) => (await answered(
      "query($f: [ProductFilter!]) { search(query: \"tee\", first: 10, productFilters: $f) { nodes { __typename } productFilters { id values { input } } } }",
      { f: [{ price }] })).search;
    for (const price of [{ min: 1e20 }, { min: 1e308 }, { max: -1e20 }, { max: -1e308 }]) assert.equal((await found(price)).nodes.length, 0, JSON.stringify(price));
    for (const price of [{ max: 1e20 }, { max: 1e308 }, { min: -1e308 }]) assert.equal((await found(price)).nodes.length, 1, JSON.stringify(price));
  });

  test("a search of thousands of words is answered from its first 100 distinct ones", async () => {
    const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");
    const search = "query($q: String!) { products(first: 10, query: $q) { nodes { id } } }";
    assert.equal((await answered(search, { q: words(5000) })).products.nodes.length, 0);
    // A repeated word is one word.
    assert.equal((await answered(search, { q: "tee ".repeat(5000) })).products.nodes.length, 1);
    assert.deepEqual(searchTokens(words(5000)), words(100).split(" "));
    assert.deepEqual(searchTokens("Red T-shirt, red t-shirt"), ["red", "t-shirt"]);
  });

  test("a custom scalar's JSON is not an input array, however deep or long it is", async () => {
    const reset = (u: string) => `mutation($u: URL!) { customerResetByUrl(resetUrl: ${u}, password: "pw123456") { customerUserErrors { message } } }`;
    // The body is written by hand: JSON.stringify recurses too.
    const sent = async (query: string, variable = '"x"') => {
      const res = await app.request(`/api/${API_VERSION}/graphql.json`, {
        method: "POST", headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": TOKEN }, body: `{"query":${JSON.stringify(query)},"variables":{"u":${variable}}}`,
      });
      assert.equal(res.status, 200, query.slice(0, 80));
      return await res.json() as Body;
    };
    const nested = (depth: number) => `${"[".repeat(depth)}"x"${"]".repeat(depth)}`;
    const withoutLocations = (body: Body) => ({ ...body, errors: body.errors?.map(({ locations: _, ...rest }) => rest) });
    const answer = await sent(reset("$u"));
    assert.equal(answer.errors?.[0]?.extensions?.code, "UNSUPPORTED_OPERATION");
    // As a variable up to about the body's size limit. A literal is bounded by the parser, which answers a far deeper one with its own error.
    for (const depth of [5_000, 40_000]) assert.deepEqual(await sent(reset("$u"), nested(depth)), answer, `${depth} deep`);
    assert.deepEqual(await sent(reset("$u"), JSON.stringify(Array(251).fill("x"))), answer);
    assert.deepEqual(withoutLocations(await sent(`mutation { customerResetByUrl(resetUrl: ${nested(500)}, password: "pw123456") { customerUserErrors { message } } }`)), withoutLocations(answer));
  });

  test("a page, blog or article search is answered from its first 100 terms", async () => {
    await t.db.insert(pages).values({ orgId: shop.orgId, id: randomUUIDv7(), legacyId: 9001n, handle: "care", title: "Care", bodyHtml: "<p>wash cold</p>", published: true });
    const found = async (q: string, sortKey = "ID") => (await answered(`query($q: String!) { pages(first: 10, query: $q, sortKey: ${sortKey}) { nodes { handle } } }`, { q })).pages.nodes.length;
    const terms = (n: number, last = "wash") => [...Array.from({ length: n - 1 }, () => "wash"), last].join(" ");
    // The 100th term still narrows the search, and the 101st is not read.
    assert.equal(await found(terms(100, "absent")), 0);
    assert.equal(await found(terms(101, "absent")), 1);
    for (const sortKey of ["ID", "RELEVANCE"]) assert.equal(await found(terms(5000), sortKey), 1, sortKey);
  });
});
