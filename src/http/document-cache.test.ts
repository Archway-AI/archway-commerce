// The parsed-document cache: its bounds, its separation by schema, and a differential check that every GraphQL endpoint answers the same with it and without.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { buildSchema as buildSdl } from "graphql";
import type { GraphQLSchema } from "graphql";
import { CostThrottle } from "../admin-graphql/cost.ts";
import { adminGraphqlSchema } from "../admin-graphql/schema.ts";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import { customerAccountSchema } from "../customer/graphql.ts";
import { customerApp, newClient, signIn, SHOP_ID } from "../customer/test-support.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp, opsDepsFromEnv } from "../server.ts";
import { API_VERSION } from "./api-version.ts";
import { DocumentLru, MAX_CACHED_CHARS, MAX_CACHED_DOCUMENTS, checkedDocument, documentCacheOf } from "./document-cache.ts";
import { loadStorefrontQueries } from "../../conformance/lib/oracle.ts";
import { MAX_TOKENS } from "./query-budget.ts";

const tiny = buildSdl("type Query { a: Int, b(n: Int): [Int] }");

describe("document cache bounds", () => {
  test("random documents never take more than the entry and character bounds", () => {
    const schema = buildSdl("type Query { a: Int }");
    for (let i = 0; i < MAX_CACHED_DOCUMENTS * 3; i++) checkedDocument(schema, `{ a } # ${i} ${"x".repeat(i % 2000)}`);
    const cache = documentCacheOf(schema)!;
    assert.ok(cache.size <= MAX_CACHED_DOCUMENTS && cache.size > 0, `${cache.size} entries`);
    assert.ok(cache.chars <= MAX_CACHED_CHARS, `${cache.chars} characters`);
  });

  test("the least recently used entry goes first, by count and by characters", () => {
    const lru = new DocumentLru(2, 10);
    const doc = checkedDocument(tiny, "{ a }").document;
    lru.set("aaa", doc); lru.set("bbb", doc);
    assert.equal(lru.get("aaa"), doc);
    lru.set("ccc", doc);
    assert.deepEqual([lru.get("aaa"), lru.get("bbb"), lru.get("ccc")].map(Boolean), [true, false, true]);
    lru.set("dddddddd", doc);
    assert.deepEqual([lru.size, lru.chars, Boolean(lru.get("dddddddd"))], [1, 8, true]);
    lru.set("x".repeat(11), doc);
    assert.deepEqual([lru.size, lru.chars], [1, 8], "a text longer than the bound is not kept and evicts nothing");
  });

  test("a valid document is parsed once; a parse or validation failure is never kept", () => {
    const schema = buildSdl("type Query { a: Int }");
    const first = checkedDocument(schema, "{ a }");
    assert.equal(checkedDocument(schema, "{ a }").document, first.document);
    assert.throws(() => checkedDocument(schema, "{ a "));
    assert.equal(checkedDocument(schema, "{ nope }").invalid.length, 1);
    assert.equal(checkedDocument(schema, "{ nope }").invalid.length, 1);
    assert.throws(() => checkedDocument(schema, `{ ${"a ".repeat(MAX_TOKENS)} }`), /token/i);
    assert.equal(documentCacheOf(schema)!.size, 1);
  });

  test("schemas never share an entry", () => {
    const one = buildSdl("type Query { a: Int }");
    const two = buildSdl("type Query { b: Int }");
    assert.equal(checkedDocument(one, "{ a }").invalid.length, 0);
    assert.equal(checkedDocument(two, "{ a }").invalid.length, 1, "valid in one schema, still refused by the other");
    assert.equal(documentCacheOf(two)!.size, 0);
  });
});

// Each case is sent with the cache off (an empty cache: a fresh Storefront app, or the Admin and Customer caches cleared) and then twice with it on, the
// second time from the cache. Status, content type and body must be the same byte for byte.
type Send = { path: string; headers: Record<string, string>; body: string };
type Case = { name: string; send: Send; expect?: string };
const json = (query: string, variables?: object, operationName?: string) => JSON.stringify({ query, ...(variables ? { variables } : {}), ...(operationName ? { operationName } : {}) });
const nest = (depth: number) => `{ __type(name: "Query") { ${"ofType { ".repeat(depth)}name${" }".repeat(depth)} } }`;
type Answer = { status: number; type: string | null; body: string };
// A predictive search answer carries a random search id (`_psid`) in each result's trackingParameters, new on every request, cache or no cache.
const answer = async (res: Response | Promise<Response>): Promise<Answer> => {
  const r = await res;
  return { status: r.status, type: r.headers.get("content-type"), body: (await r.text()).replace(/_psid=[0-9a-f]+/g, "_psid=*") };
};

let t: Awaited<ReturnType<typeof testDatabase>>;
let restoreLog: () => void;
const DEMO_ORG = "00000000-0000-4000-8000-000000000001";
const root = new URL("../../", import.meta.url);

describe("responses with the cache on and off", () => {
  let owner: string;
  let staff: string;
  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("gqlcache", { seeded: true });
    owner = (await createKey(t.db, { orgId: DEMO_ORG, kind: "person", role: "owner", display: "Owner" })).key;
    staff = (await createKey(t.db, { orgId: DEMO_ORG, kind: "agent", display: "Agent", onBehalfOf: (await createKey(t.db, { orgId: DEMO_ORG, kind: "person", role: "owner", display: "O2" })).id })).key;
  });
  after(async () => { restoreLog(); await t.drop(); });

  // A fresh cost bucket for every request, so the Admin API's `extensions.cost` does not depend on the requests before it.
  const app = async () => createApp(t.db, fakeDeps(new FakeStripe()), { ...opsDepsFromEnv({}, t.db), adminGraphql: { get throttle() { return new CostThrottle({ now: () => 0 }); } } });
  const request = (a: { request: (p: string, i: RequestInit) => Response | Promise<Response> }, s: Send) =>
    answer(a.request(s.path, { method: "POST", headers: { "content-type": "application/json", ...s.headers }, body: s.body }));

  const differential = async (cases: Case[], fresh: () => Promise<{ request: (p: string, i: RequestInit) => Response | Promise<Response> }>, clear: () => Promise<void>, schema?: () => Promise<GraphQLSchema>) => {
    const shared = await fresh();
    let hits = 0;
    for (const c of cases) {
      await clear();
      const off = await request(await fresh(), c.send);
      const on = await request(shared, c.send);
      const query = (() => { try { return JSON.parse(c.send.body).query as unknown; } catch { return undefined; } })();
      if (schema && typeof query === "string" && documentCacheOf(await schema())?.get(query)) hits++;
      const again = await request(shared, c.send);
      if (c.expect) assert.ok(`${off.status} ${off.body}`.includes(c.expect), `${c.name}: ${off.status} ${off.body.slice(0, 300)}`);
      assert.deepEqual(on, off, `${c.name}: first answer with the cache on`);
      assert.deepEqual(again, off, `${c.name}: answer from the cache`);
    }
    return hits;
  };

  test("Storefront API: every recorded read and every error shape", async () => {
    const token = { "x-shopify-storefront-access-token": "prototype-not-a-secret" };
    const sf = (query: string, variables?: object, operationName?: string, headers: Record<string, string> = {}): Send =>
      ({ path: `/api/${API_VERSION}/graphql.json`, headers: { ...token, ...headers }, body: json(query, variables, operationName) });
    const reads = loadStorefrontQueries()
      .filter((f) => f.path.includes("graphql.json") && !/^\s*mutation\b/m.test(f.query))
      .map((f): Case => ({ name: f.file, send: sf(f.query, f.variables) }));
    assert.ok(reads.length > 20, `${reads.length} recorded reads`);
    const fanOut = "query($n: Int) { collections(first: $n) { nodes { products(first: $n) { nodes { variants(first: $n) { nodes { id } } } } } } }";
    const two = "query A { shop { name } } query B { shop { id } }";
    const errors: Case[] = [
      { name: "syntax", send: sf("{ shop { name }"), expect: "GRAPHQL_PARSE_FAILED" },
      { name: "too many tokens", send: sf(`{ ${"shop { name } ".repeat(MAX_TOKENS / 4)} }`) },
      { name: "unknown field", send: sf("{ shop { nope } }"), expect: "undefinedField" },
      { name: "two errors", send: sf("query($x: Int) { shop { nope } product { id } }") },
      { name: "no operation name", send: sf(two) },
      { name: "operation A", send: sf(two, {}, "A") },
      { name: "operation B", send: sf(two, {}, "B") },
      { name: "unknown operation", send: sf(two, {}, "C") },
      { name: "missing variable", send: sf("query($h: String!) { product(handle: $h) { id } }"), expect: "errors" },
      { name: "wrong variable", send: sf("query($h: String!) { product(handle: $h) { id } }", { h: 5 }) },
      { name: "within budget", send: sf(fanOut, { n: 1 }), expect: "\"data\"" },
      { name: "over budget by its variables", send: sf(fanOut, { n: 250 }), expect: "MAX_COMPLEXITY_EXCEEDED" },
      { name: "within budget again", send: sf(fanOut, { n: 2 }) },
      { name: "too deep", send: sf(nest(25)), expect: "MAX_DEPTH_EXCEEDED" },
      { name: "defer", send: sf("{ shop { ... @defer { name } } }") },
      { name: "inContext", send: sf("query($c: CountryCode) @inContext(country: $c) { localization { country { isoCode } } }", { c: "CA" }) },
      { name: "inContext other variables", send: sf("query($c: CountryCode) @inContext(country: $c) { localization { country { isoCode } } }", { c: "US" }) },
      { name: "no query", send: { ...sf(""), body: JSON.stringify({ variables: {} }) } },
      { name: "not JSON", send: { ...sf(""), body: "{" } },
      { name: "wrong token", send: sf("{ shop { name } }", undefined, undefined, { "x-shopify-storefront-access-token": "nope" }), expect: "401" },
    ];
    await differential([...reads, ...errors], app, async () => {});
  });

  test("Admin API: reads, errors, budgets and authorisation", async () => {
    const ad = (query: string, variables?: object, key: string | null = owner): Send =>
      ({ path: `/admin/api/${API_VERSION}/graphql.json`, headers: key ? { "x-shopify-access-token": key } : {}, body: json(query, variables) });
    const products = "query($first: Int) { products(first: $first, sortKey: ID) { edges { cursor node { id handle title variants(first: $first) { nodes { id price } } } } pageInfo { hasNextPage } } }";
    const customers = "{ customers(first: 3) { nodes { id displayName email } } }";
    const cases: Case[] = [
      { name: "shop", send: ad("{ shop { name currencyCode } }") },
      { name: "products", send: ad(products, { first: 3 }), expect: "\"edges\"" },
      { name: "products over cost by its variables", send: ad(products, { first: 250 }), expect: "MAX_COST_EXCEEDED" },
      { name: "products again", send: ad(products, { first: 2 }) },
      { name: "customers as owner", send: ad(customers) },
      { name: "customers as an agent without the PII scope", send: ad(customers, undefined, staff) },
      { name: "no key", send: ad(customers, undefined, null), expect: "401" },
      { name: "wrong key", send: ad(customers, undefined, "shpat_wrong"), expect: "401" },
      { name: "syntax", send: ad("{ shop { name }") },
      { name: "unknown field", send: ad("{ shop { nope } }") },
      { name: "missing variable", send: ad("query($id: ID!) { product(id: $id) { id } }") },
      { name: "too deep", send: ad(nest(25)), expect: "MAX_DEPTH_EXCEEDED" },
    ];
    const hits = await differential(cases, app, async () => documentCacheOf(await adminGraphqlSchema())?.clear(), adminGraphqlSchema);
    assert.ok(hits >= 6, `${hits} answers came from the cache`);
  });

  test("Customer Account API: reads, errors, budgets and authorisation", async () => {
    const c = customerApp(t.db, new FakeStripe());
    const shop = await seedShop(t.db);
    const client = await newClient(t.db, shop.orgId);
    const { tokens } = await signIn(c, client, "cache@example.com");
    const cu = (query: string, variables?: object, authorization: string | null = tokens.access_token): Send =>
      ({ path: `/${SHOP_ID}/account/customer/api/${API_VERSION}/graphql`, headers: authorization ? { authorization } : {}, body: json(query, variables) });
    const reads = readdirSync(new URL("conformance/customer-account/fixtures/", root)).filter((f) => f.endsWith(".json")).sort()
      .map((f) => [f, JSON.parse(readFileSync(new URL(`conformance/customer-account/fixtures/${f}`, root), "utf8"))] as const)
      .filter(([, f]) => f.kind === "graphql" && /^\s*query\b/.test(f.query))
      .map(([name, f]): Case => ({ name, send: cu(f.query, f.variables) }));
    const orders = "query($n: Int) { customer { orders(first: $n) { nodes { id lineItems(first: $n) { nodes { id } } } } } }";
    const cases: Case[] = [
      ...reads,
      { name: "orders", send: cu(orders, { n: 2 }) },
      { name: "orders over budget by its variables", send: cu(orders, { n: 250 }), expect: "THROTTLED" },
      { name: "no token", send: cu("{ customer { id } }", undefined, null), expect: "401" },
      { name: "wrong token", send: cu("{ customer { id } }", undefined, "nope") },
      { name: "syntax", send: cu("{ customer { id }") },
      { name: "unknown field", send: cu("{ customer { nope } }") },
      { name: "too deep", send: cu(nest(25)), expect: "MAX_DEPTH_EXCEEDED" },
    ];
    assert.ok(reads.length >= 5, `${reads.length} recorded reads`);
    const hits = await differential(cases, async () => c.app, async () => documentCacheOf(await customerAccountSchema())?.clear(), customerAccountSchema);
    assert.ok(hits >= 5, `${hits} answers came from the cache`);
  });
});
