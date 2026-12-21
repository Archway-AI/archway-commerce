// M9: both GraphQL endpoints refuse an operation whose requested work is over budget, before any resolver runs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import { shops } from "../db/schema.ts";
import { customerApp, newClient, signIn, SHOP_ID } from "../customer/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { validate, type GraphQLSchema } from "graphql";
import { buildSchema } from "../schema.ts";
import { MAX_BODY_BYTES, MAX_LIST_VALUES, MAX_NODES, MAX_RESPONSE_BYTES, MAX_TOKENS, budgetError, budgetOf, jsonBytes, parseBounded, responseSizeError } from "./query-budget.ts";

const TOKEN = "query-budget-token";
let t: Awaited<ReturnType<typeof testDatabase>>;
let restoreLog: () => void;
before(async () => {
  restoreLog = setLogSink(() => {});
  t = await testDatabase("qbudget");
  const shop = await seedShop(t.db);
  await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(TOKEN).digest("hex") }).where(eq(shops.orgId, shop.orgId));
});
after(async () => { restoreLog(); await t.drop(); });

const nest = (depth: number) => `{ __type(name: "Query") { ${"ofType { ".repeat(depth)}name${" }".repeat(depth)} } }`;
const storefront = async (body: string, headers: Record<string, string> = {}) => {
  const app = await createApp(t.db, fakeDeps(new FakeStripe()));
  return app.request("/api/2026-10/graphql.json", { method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": TOKEN, ...headers }, body });
};
const q = (query: string, variables: object = {}) => JSON.stringify({ query, variables });

describe("Storefront API execution budget", () => {
  test("a small query runs", async () => {
    const res = await storefront(q("{ shop { name } products(first: 5) { nodes { id title } } }"));
    const body = await res.json() as { data?: unknown; errors?: unknown };
    assert.ok(body.data && !body.errors, JSON.stringify(body));
  });

  const wide = "products(first: 250) { nodes { id variants(first: 250) { nodes { id } } } }"; // 63,001 requested points
  // 17 aliases of a 63,001-point query: 1,071,017 points, just over the cap.
  const seventeen = (field: (alias: string) => string) => Array.from({ length: 17 }, (_, i) => field(`a${i}`)).join(" ");
  const codeOf = async (query: string, variables: object = {}) => ((await (await storefront(q(query, variables))).json()) as { errors?: { extensions: { code: string } }[] }).errors?.[0].extensions.code;
  type Refusal = { errors: { message: string; extensions: { code: string; cost: number; maxCost: number } }[] };

  test("a query over the cost cap is refused in Shopify's words, HTTP 200", async () => {
    const res = await storefront(q(`{ ${seventeen((a) => `${a}: ${wide}`)} }`));
    assert.equal(res.status, 200);
    const { errors } = await res.json() as Refusal;
    assert.equal(errors[0].message, "Complexity exceeded");
    assert.equal(errors[0].extensions.code, "MAX_COMPLEXITY_EXCEEDED");
    assert.equal(errors[0].extensions.maxCost, 1_000_000);
    assert.equal(errors[0].extensions.cost, 1_071_017);
  });

  test("one wide query runs, aliases and fragment spreads are charged each time they are used", async () => {
    assert.equal(await codeOf(`{ a: ${wide} b: ${wide} }`), undefined);
    const spread = seventeen((a) => `${a}: products(first: 250) { ...F }`);
    assert.equal(await codeOf(`{ ${spread} } fragment F on ProductConnection { nodes { id variants(first: 250) { nodes { id } } } }`), "MAX_COMPLEXITY_EXCEEDED");
  });

  test("a size given by a variable counts", async () => {
    const query = `query($n: Int!) { ${seventeen((a) => `${a}: products(first: $n) { nodes { id variants(first: $n) { nodes { id } } } }`)} }`;
    assert.equal(await codeOf(query, { n: 250 }), "MAX_COMPLEXITY_EXCEEDED");
    assert.equal(await codeOf(query, { n: 5 }), undefined);
  });

  test("a 250 x 250 x 250 fan-out is refused", async () => {
    const res = await storefront(q("{ collections(first: 250) { nodes { products(first: 250) { nodes { variants(first: 250) { nodes { id } } } } } } }"));
    const { errors } = await res.json() as Refusal;
    assert.deepEqual([errors[0].extensions.code, errors[0].extensions.cost, errors[0].extensions.maxCost], ["MAX_COMPLEXITY_EXCEEDED", 15_750_501, 1_000_000]);
  });

  // A cart line is a ComponentizableCartLine or a CartLine, never both, so a storefront that selects its product on each charges the product once.
  test("a cart query and mutation that select the product on both kinds of cart line run", async () => {
    const created = await (await storefront(q("mutation { cartCreate { cart { id } } }"))).json() as { data: { cartCreate: { cart: { id: string } } } };
    const cartId = created.data.cartCreate.cart.id;
    const query = await storefront(q(`query getCart($cartId: ID!) { cart(id: $cartId) { ...cart } } ${CART_FRAGMENTS}`, { cartId }));
    assert.equal(query.status, 200);
    const read = await query.json() as { data?: { cart: { id: string } }; errors?: unknown };
    assert.deepEqual([read.errors, read.data?.cart.id], [undefined, cartId]);
    const mutation = `mutation cartAttributesUpdate($cartId: ID!, $attributes: [AttributeInput!]!) { cartAttributesUpdate(cartId: $cartId, attributes: $attributes) { cart { ...cart } userErrors { field code message } } } ${CART_FRAGMENTS}`;
    const updated = await (await storefront(q(mutation, { cartId, attributes: [{ key: "gift", value: "yes" }] }))).json() as { data?: { cartAttributesUpdate: { cart: { id: string } } }; errors?: unknown };
    assert.deepEqual([updated.errors, updated.data?.cartAttributesUpdate.cart.id], [undefined, cartId]);
  });

  test("a query nested deeper than the depth limit is refused", async () => {
    const body = await (await storefront(q(nest(25)))).json() as { errors?: { message: string; extensions: { code: string } }[] };
    assert.equal(body.errors?.[0].extensions.code, "MAX_DEPTH_EXCEEDED", JSON.stringify(body));
  });

  test("a body over the size cap is a 413, and a document over the token cap is a parse error", async () => {
    const big = await storefront(q(`{ shop { name } } #${"x".repeat(MAX_BODY_BYTES)}`));
    assert.equal(big.status, 413);
    const tokens = await (await storefront(q(`{ ${"shop { name } ".repeat(MAX_TOKENS / 4)} }`))).json() as { errors?: { extensions: { code: string } }[] };
    assert.equal(tokens.errors?.[0].extensions.code, "GRAPHQL_PARSE_FAILED");
  });
});

// A storefront's cart query: up to 250 lines, and for each line, of either kind, its product with up to 250 variants, 2 images and 50 collections.
const CART_FRAGMENTS = cartFragments();
function cartFragments({ variantFields = "", productFields = "", images = 2 } = {}) {
  return `
fragment cart on Cart {
  id updatedAt checkoutUrl buyerIdentity { countryCode }
  transition: metafield(namespace: "custom", key: "market_transition") { value }
  cost { subtotalAmount { amount currencyCode } totalAmount { amount currencyCode } totalTaxAmount { amount currencyCode } }
  lines(first: 250) { pageInfo { hasNextPage endCursor } edges { node { ...cartLine } } }
  totalQuantity attributes { key value }
}
fragment cartLine on BaseCartLine {
  __typename
  ... on ComponentizableCartLine {
    id quantity
    cost { totalAmount { amount currencyCode } subtotalAmount { amount currencyCode } }
    merchandise { ... on ProductVariant { id availableForSale title selectedOptions { name value } product { ...cartProduct } } }
    attributes { key value }
    lineComponents { id quantity merchandise { ... on ProductVariant { id availableForSale title product { id handle title } } } attributes { key value } }
  }
  ... on CartLine {
    id quantity sellingPlanAllocation { sellingPlan { id } }
    cost { totalAmount { amount currencyCode } subtotalAmount { amount currencyCode } }
    merchandise { ... on ProductVariant { id availableForSale title selectedOptions { name value } product { ...cartProduct } } }
    attributes { key value }
  }
}
fragment cartProduct on Product {
  id handle availableForSale title
  variants(first: 250) { edges { node { id title availableForSale ${variantFields} selectedOptions { name value } price { amount currencyCode } compareAtPrice { amount currencyCode } } } }
  featuredImage { ...image }
  images(first: ${images}) { edges { node { ...image } } }
  ${productFields}
  tags
  collections(first: 50) { edges { node { id title } } }
}
fragment image on Image { url altText width height }`;
}

describe("budgetOf: fragments on the object types of an abstract type", () => {
  let schema: GraphQLSchema;
  before(async () => { schema = await buildSchema(); });
  const budget = (query: string) => budgetOf(schema, parseBounded(query), null, {});
  const product = (n: number) => `merchandise { ... on ProductVariant { product { variants(first: ${n}) { nodes { id } } } } }`;
  const lines = (selection: string, fragments = "") => `{ cart(id: "c") { lines(first: 250) { nodes { id ${selection} } } } } ${fragments}`;
  const big = `... on CartLine { ${product(250)} }`, small = `... on ComponentizableCartLine { ${product(10)} }`;

  test("a line is one kind or the other, so it is charged the larger of the two", () => {
    const both = budget(lines(`${big} ${small}`));
    assert.deepEqual(both, budget(lines(big)));
    assert.deepEqual(budget(lines(`${small} ${big}`)), both);
    assert.deepEqual(budget(lines("...L ...C", `fragment L on CartLine { ${product(250)} } fragment C on ComponentizableCartLine { ${product(10)} }`)), both, "named fragments");
    assert.deepEqual(budget(lines(`${small} ...L`, `fragment L on CartLine { ${product(250)} }`)), both, "one of each");
    assert.ok(both.cost < budget(lines(big)).cost + budget(lines(small)).cost - budget(lines("")).cost);
  });

  test("fragments on the same object type, and on an interface, are still added", () => {
    const none = budget(lines("")), one = budget(lines(big));
    const twice = budget(lines(`${big} ...L`, `fragment L on CartLine { ${product(250)} }`));
    assert.equal(twice.cost - none.cost, 2 * (one.cost - none.cost));
    assert.equal(twice.nodes - none.nodes, 2 * (one.nodes - none.nodes));
    const onInterface = `... on BaseCartLine { ${product(10)} }`;
    assert.equal(budget(lines(`${big} ${onInterface}`)).cost - none.cost, (one.cost - none.cost) + (budget(lines(onInterface)).cost - none.cost));
  });

  test("the depth is the deepest kind of line", () => {
    const deep = `... on CartLine { merchandise { ... on ProductVariant { product { variants(first: 1) { nodes { product { id } } } } } } }`;
    assert.equal(budget(lines(`${deep} ${small}`)).depth, budget(lines(deep)).depth);
  });

  const cartCreateBudget = (fragments: string) => {
    const document = parseBounded(`mutation { cartCreate(input: {}) { cart { ...cart } userErrors { field code message } } } ${fragments}`);
    assert.deepEqual(validate(schema, document).map((error) => error.message), []);
    return budgetOf(schema, document, null, {});
  };

  test("cart lines can include more variant fields without raising the cost limit", () => {
    const original = cartCreateBudget(CART_FRAGMENTS);
    assert.deepEqual(original, { cost: 343_021, depth: 12, nodes: 941_278 });
    const expanded = cartCreateBudget(cartFragments({ variantFields: "sku barcode weight weightUnit" }));
    assert.deepEqual(expanded, { ...original, nodes: 1_191_278 });
    assert.equal(budgetError(expanded, "storefront"), null);
  });

  test("a cart with full product details fits the Storefront budget", () => {
    const full = cartCreateBudget(cartFragments({
      variantFields: "sku barcode",
      images: 10,
      productFields: `
        vendor description descriptionHtml options { id name values }
        priceRange { minVariantPrice { amount currencyCode } maxVariantPrice { amount currencyCode } }
        media(first: 20) { edges { node {
          mediaContentType alt
          ... on Video { id sources { url format mimeType width height } previewImage { ...image } }
        } } }
        seo { description title } publishedAt updatedAt
        score: metafield(namespace: "custom", key: "score") { id key value }
        count: metafield(namespace: "custom", key: "count") { id key value }`,
    }));
    assert.deepEqual(full, { cost: 369_021, depth: 12, nodes: 1_165_278 });
    assert.equal(budgetError(full, "storefront"), null);
  });

  test("each variant field alias counts separately toward the static Storefront node limit", () => {
    const aliased = (count: number) => cartCreateBudget(cartFragments({
      variantFields: Array.from({ length: count }, (_, i) => `label${i}: title`).join(" "),
    }));
    const within = aliased(16);
    assert.equal(within.nodes, 1_941_278);
    assert.equal(budgetError(within, "storefront"), null);
    const over = aliased(17);
    assert.equal(over.nodes, 2_003_778);
    assert.deepEqual(budgetError(over, "storefront"), {
      message: "Query requests 2003778 nodes, which exceeds the maximum of 2000000",
      extensions: { code: "MAX_NODES_EXCEEDED", nodes: 2_003_778, maxNodes: 2_000_000 },
    });
  });

  test("only the static Storefront budget admits more than a million nodes", () => {
    assert.equal(MAX_NODES, 1_000_000);
    assert.equal(MAX_LIST_VALUES.storefront, 1_000_000);
    const estimate = (nodes: number) => ({ cost: 1, depth: 1, nodes });
    assert.equal(budgetError(estimate(2_000_000), "storefront"), null);
    assert.equal(budgetError(estimate(2_000_001), "storefront")?.extensions.maxNodes, 2_000_000);
    assert.equal(budgetError(estimate(1_000_000), "customer"), null);
    assert.deepEqual(budgetError(estimate(1_000_001), "customer")?.extensions, {
      code: "MAX_NODES_EXCEEDED", nodes: 1_000_001, maxNodes: 1_000_000,
    });
  });

  test("the cart query above is within every budget", () => {
    const b = budgetOf(schema, parseBounded(`query getCart($cartId: ID!) { cart(id: $cartId) { ...cart } } ${CART_FRAGMENTS}`), null, { cartId: "c" });
    assert.equal(budgetError(b, "storefront"), null, JSON.stringify(b));
  });
});

describe("Customer Account API execution budget", () => {
  test("an over-budget query is THROTTLED, a small one runs", async () => {
    const c = customerApp(t.db, new FakeStripe());
    const shop = await seedShop(t.db);
    const client = await newClient(t.db, shop.orgId);
    const { tokens } = await signIn(c, client, "budget@example.com");
    const post = (query: string) => c.app.request(`/${SHOP_ID}/account/customer/api/2026-10/graphql`, { method: "POST", headers: { "content-type": "application/json", authorization: tokens.access_token }, body: JSON.stringify({ query }) });
    const ok = await (await post("{ customer { id } }")).json() as { data?: unknown; errors?: unknown };
    assert.ok(ok.data && !ok.errors);
    const heavy = await (await post("{ customer { orders(first: 250) { nodes { id lineItems(first: 250) { nodes { id } } } } } }")).json() as { errors?: { message: string; extensions: { code: string } }[] };
    assert.equal(heavy.errors?.[0].extensions.code, "THROTTLED", JSON.stringify(heavy));
    const deep = await (await post(nest(25))).json() as { errors?: { extensions: { code: string } }[] };
    assert.equal(deep.errors?.[0].extensions.code, "MAX_DEPTH_EXCEEDED", JSON.stringify(deep));
    const huge = await post(`{ customer { id } } #${"x".repeat(MAX_BODY_BYTES)}`);
    assert.equal(huge.status, 413);
  });
});

// A query inside every budget above can still ask for a response of hundreds of MB: an alias of a long-text field costs nothing, and each one repeats the
// whole text (PR #98/#99 reviews: about 312 MB). Every text here is at the 262,144-unit cap Shopify documents for rich text.
const LONG = 262_144;
const aliases = (field: string, n: number) => Array.from({ length: n }, (_, i) => `a${i}: ${field}`).join(" ");
type Answer = { data?: unknown; errors?: { message: string; extensions: { code: string; maxResponseBytes?: number; operationExecuted?: boolean } }[] };

describe("Storefront API response size", () => {
  let s: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => {
    s = await testDatabase("qbudget_size", { seeded: true });
    await s.pool.query("update base.cm__products set description_html = repeat('x', $1), description = repeat('x', $1)", [LONG]);
  });
  after(async () => { await s.drop(); });
  const post = async (query: string, token = "prototype-not-a-secret") => {
    const app = await createApp(s.db, fakeDeps(new FakeStripe()));
    return app.request("/api/2026-10/graphql.json", { method: "POST", headers: { "content-type": "application/json", ...(token ? { "x-shopify-storefront-access-token": token } : {}) }, body: q(query) });
  };

  test("an in-budget query whose answer would be over the size cap is refused whole, HTTP 200, with no data", async () => {
    const res = await post(`{ products(first: 250) { nodes { ${aliases("descriptionHtml", 8)} } } }`); // 29 products x 8 x 262,144: about 58 MiB
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.length < 1000, `the refusal is a short body, not the answer: ${text.length} bytes`);
    const body = JSON.parse(text) as Answer;
    assert.equal(body.data, undefined);
    assert.equal(body.errors?.length, 1);
    assert.equal(body.errors?.[0].extensions.code, "MAX_RESPONSE_SIZE_EXCEEDED");
    assert.equal(body.errors?.[0].extensions.maxResponseBytes, MAX_RESPONSE_BYTES);
    assert.equal(body.errors?.[0].extensions.operationExecuted, undefined, "a query changed nothing");
  });

  test("a cart mutation whose answer is over the cap has run: the refusal says so, and the line is in the cart", async () => {
    const { data } = await (await post("{ products(first: 1) { nodes { variants(first: 1) { nodes { id } } } } }")).json() as { data: any };
    const merchandiseId = data.products.nodes[0].variants.nodes[0].id as string;
    const created = await (await post("mutation { cartCreate { cart { id } } }")).json() as { data: { cartCreate: { cart: { id: string } } } };
    const cartId = created.data.cartCreate.cart.id;
    const line = `merchandise { ... on ProductVariant { product { ${aliases("descriptionHtml", 80)} } } }`; // 80 x 262,144: about 20 MiB
    const res = await post(`mutation { cartLinesAdd(cartId: ${JSON.stringify(cartId)}, lines: [{ merchandiseId: ${JSON.stringify(merchandiseId)}, quantity: 1 }]) { cart { lines(first: 5) { nodes { ${line} } } } } }`);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.length < 1000, `the refusal is a short body, not the answer: ${text.length} bytes`);
    const body = JSON.parse(text) as Answer;
    assert.equal(body.data, undefined);
    assert.equal(body.errors?.[0].extensions.code, "MAX_RESPONSE_SIZE_EXCEEDED");
    assert.equal(body.errors?.[0].extensions.operationExecuted, true);
    assert.match(body.errors![0].message, /mutation ran/);
    assert.match(body.errors![0].message, /not sent/);
    const after = await (await post(`{ cart(id: ${JSON.stringify(cartId)}) { totalQuantity } }`)).json() as { data: { cart: { totalQuantity: number } } };
    assert.equal(after.data.cart.totalQuantity, 1);
  });

  test("a large but reasonable query runs: every product's description at the cap, once each (about 7 MiB)", async () => {
    const res = await post("{ products(first: 250) { nodes { id descriptionHtml } } }");
    const body = await res.json() as { data?: { products: { nodes: { descriptionHtml: string }[] } }; errors?: unknown };
    assert.equal(body.errors, undefined);
    assert.ok(body.data!.products.nodes.length > 20);
    assert.ok(body.data!.products.nodes.every((n) => n.descriptionHtml.length === LONG));
  });

  test("tokenless access never reaches the query: 401", async () => {
    const res = await post("{ shop { name } }", "");
    assert.equal(res.status, 401);
  });
});

describe("Customer Account API response size", () => {
  test("an answer over the size cap is refused whole with the same code; a small one runs", async () => {
    const c = customerApp(t.db, new FakeStripe());
    const shop = await seedShop(t.db);
    const client = await newClient(t.db, shop.orgId);
    const { tokens } = await signIn(c, client, "size@example.com");
    await t.pool.query("update base.cm__customers set first_name = repeat('x', $1) where org_id = $2", [LONG, shop.orgId]);
    const post = async (query: string) => (await c.app.request(`/${SHOP_ID}/account/customer/api/2026-10/graphql`, { method: "POST", headers: { "content-type": "application/json", authorization: tokens.access_token }, body: JSON.stringify({ query }) }));
    const small = await (await post("{ customer { firstName } }")).json() as { data?: { customer: { firstName: string } } };
    assert.equal(small.data?.customer.firstName.length, LONG);
    const res = await post(`{ customer { ${aliases("firstName", 80)} } }`); // 80 x 262,144: about 20 MiB
    assert.equal(res.status, 200);
    const body = await res.json() as Answer;
    assert.equal(body.data, undefined);
    assert.equal(body.errors?.[0].extensions.code, "MAX_RESPONSE_SIZE_EXCEEDED");
  });
});

describe("jsonBytes", () => {
  const exact = (v: unknown) => Buffer.byteLength(JSON.stringify(v) ?? ""); // nothing at all for a top-level value JSON cannot write
  test("is the UTF-8 length of JSON.stringify across committed conformance JSON documents and awkward values", () => {
    const dirs = [
      "../../conformance/fixtures/",
      "../../conformance/discovery/",
      "../../conformance/subscriptions/",
      "../../conformance/acp/fixtures/",
      "../../conformance/ucp/fixtures/",
      "../../conformance/customer-account/fixtures/",
    ];
    const docs: unknown[] = [];
    for (const rel of dirs) {
      const dir = new URL(rel, import.meta.url);
      for (const f of readdirSync(dir).filter((name) => name.endsWith(".json")).sort()) {
        docs.push(JSON.parse(readFileSync(new URL(f, dir), "utf8")));
      }
    }
    const queries = JSON.parse(readFileSync(new URL("../../conformance/storefront-queries.json", import.meta.url), "utf8")) as unknown[];
    docs.push(...queries);
    assert.ok(docs.length > 90);
    const odd = [[], {}, [undefined, null, 1.5e-7, -0], { a: undefined, "q\"\n": "é€😀\u0001</script>" }, Object.assign(Object.create(null), { x: [true, false, ""] })];
    for (const v of [...docs, ...odd]) assert.equal(jsonBytes(v), exact(v));
  });
  test("counts what toJSON returns, as JSON.stringify does: Date, Buffer, boxed values, a key-aware toJSON, one that returns undefined, nested", () => {
    const keyed = { toJSON: (key: string) => ({ key, n: [1, 2] }) };
    const gone = { toJSON: () => undefined };
    const values = [
      new Date(0), Buffer.from("héllo"), new Number(12.5), new String("é\"x"), new Boolean(false), keyed, gone,
      { at: new Date(0), keyed, gone, list: [gone, keyed, new Date(1)] }, [keyed, { deep: { toJSON: () => ({ inner: keyed }) } }],
    ];
    for (const v of values) assert.equal(jsonBytes(v), exact(v), JSON.stringify(v));
  });
  test("stops counting once past the limit", () => {
    const n = jsonBytes(Array.from({ length: 1000 }, () => "x".repeat(1000)), 5000);
    assert.ok(n > 5000 && n < 10_000, String(n));
  });
});

describe("responseSizeError", () => {
  test("an answer nested deeper than the counter can recurse is refused, not thrown", () => {
    let deep: unknown = null;
    for (let i = 0; i < 100_000; i++) deep = [deep];
    assert.equal(responseSizeError({ data: deep }, parseBounded("{ shop { name } }"), null)?.extensions.code, "MAX_RESPONSE_SIZE_EXCEEDED");
  });
});
