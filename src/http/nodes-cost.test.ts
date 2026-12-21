// `nodes(ids:)` answers one object for each id. Admin takes at most 250 ids, as the Storefront API does, and both charge it by the number of ids.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { shops } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { API_VERSION } from "./api-version.ts";

const TOKEN = "storefront-token-nodes";
type Body = { data?: any; errors?: { message: string; extensions: Record<string, unknown> }[]; extensions?: { cost: { requestedQueryCost: number; actualQueryCost: number | null } } };

describe("nodes(ids:) size and cost", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: Awaited<ReturnType<typeof createApp>>;
  let owner: string;
  let restoreLog: () => void;

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("nodescost");
    const shop = await seedShop(t.db);
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(TOKEN).digest("hex") }).where(eq(shops.orgId, shop.orgId));
    owner = (await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Owner" })).key;
    app = await createApp(t.db);
  });
  after(async () => { restoreLog(); await t.drop(); });

  const post = async (path: string, headers: Record<string, string>, query: string, variables: Record<string, unknown>) => {
    const res = await app.request(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ query, variables }) });
    assert.equal(res.status, 200);
    return await res.json() as Body;
  };
  const admin = (query: string, variables: Record<string, unknown> = {}) => post(`/admin/api/${API_VERSION}/graphql.json`, { "x-shopify-access-token": owner }, query, variables);
  const storefront = (query: string, variables: Record<string, unknown> = {}) => post(`/api/${API_VERSION}/graphql.json`, { "x-shopify-storefront-access-token": TOKEN }, query, variables);
  const ids = (n: number) => Array.from({ length: n }, () => "gid://shopify/Product/100");
  const NODES = "query($ids: [ID!]!) { nodes(ids: $ids) { id } }";

  test("Admin takes at most 250 ids", async () => {
    const over = await admin(NODES, { ids: ids(251) });
    assert.deepEqual([over.data ?? null, over.errors?.map((e) => [e.message, e.extensions.code])], [null, [["The input array size of 251 is greater than the maximum allowed of 250.", "MAX_INPUT_SIZE_EXCEEDED"]]]);
    const at = await admin(NODES, { ids: ids(250) });
    assert.equal(at.errors, undefined);
    assert.equal(at.data.nodes.length, 250);
  });

  test("Admin charges each id and what is selected on it", async () => {
    const cost = async (query: string, variables: Record<string, unknown> = {}) => (await admin(query, variables)).extensions?.cost.requestedQueryCost;
    assert.equal(await cost(NODES, { ids: ids(1) }), 1, "one id costs what node(id:) costs");
    assert.equal(await cost(NODES, { ids: ids(3) }), 3);
    assert.equal(await cost(NODES, { ids: [] }), 1);
    assert.equal(await cost('{ nodes(ids: ["gid://shopify/Product/100", "gid://shopify/Product/100"]) { id } }'), 2, "ids written in the query");
    assert.equal(await cost('query($ids: [ID!] = ["gid://shopify/Product/100", "gid://shopify/Product/100"]) { nodes(ids: $ids) { id } }'), 2, "a variable's default");
    // Each node is 1, and its variants(first: 10) connection 2 + 10.
    const wide = "query($ids: [ID!]!) { nodes(ids: $ids) { ... on Product { variants(first: 10) { nodes { id } } } } }";
    assert.equal(await cost(wide, { ids: ids(3) }), 3 * 13);
    const refused = await admin(wide, { ids: ids(100) });
    assert.deepEqual(refused.errors?.map((e) => [e.extensions.code, e.extensions.cost]), [["MAX_COST_EXCEEDED", 1300]]);
  });

  // Nothing names the operation to run, so none does: the cost walkers still read the first, whose variables graphql may be unable to read.
  test("a document with several operations and none named is answered with that error, whatever the first one's variables are", async () => {
    const two = [
      "query A($ids: [ID!]!) { nodes(ids: $ids) { id } } query B { shop { name } }",
      "query A($ids: [ID!]!) { ...F } query B { shop { name } } fragment F on QueryRoot { nodes(ids: $ids) { id } }",
      'query A($n: Int!) { nodes(ids: ["gid://shopify/Product/100"]) { id } products(first: $n) { nodes { id } } } query B { shop { name } }',
    ];
    for (const send of [storefront, admin]) {
      for (const query of two) {
        for (const variables of [{}, { ids: null }, { ids: {} }, { ids: [null], n: "many" }]) {
          const body = await send(query, variables);
          assert.deepEqual(body.errors?.map((e) => e.message), ["Must provide operation name if query contains multiple operations."], `${query} ${JSON.stringify(variables)}`);
        }
      }
    }
  });

  test("the Storefront cost cap counts the selection once for each id", async () => {
    const one = "nodes(ids: $ids) { ... on Product { variants(first: 250) { nodes { id } } } }";
    const under = await storefront(`query($ids: [ID!]!) { ${one} }`, { ids: ids(250) });
    assert.equal(under.errors, undefined);
    // 4,502 points for one id, 1,125,500 for 250
    const deeper = "nodes(ids: $ids) { ... on Product { variants(first: 250) { nodes { product { variants(first: 15) { nodes { id } } } } } } }";
    assert.equal((await storefront(`query($ids: [ID!]!) { ${deeper} }`, { ids: ids(1) })).errors, undefined);
    const over = await storefront(`query($ids: [ID!]!) { ${deeper} }`, { ids: ids(250) });
    assert.deepEqual(over.errors?.map((e) => e.extensions.code), ["MAX_COMPLEXITY_EXCEEDED"]);
  });

  // Each id is its own lookup, so aliases of `nodes` and `node` share one limit of 250 ids per request. Fields one response key merges run once.
  test("a request looks up at most 250 ids across all its nodes and node fields", async () => {
    const refused = (total: number) => [null, [[`The input array size of ${total} is greater than the maximum allowed of 250.`, "MAX_INPUT_SIZE_EXCEEDED"]]];
    const answer = (body: Body) => [body.data ?? null, body.errors?.map((e) => [e.message, e.extensions.code])];
    const node = (alias: string) => `${alias}: node(id: "gid://shopify/Product/100") { id }`;
    for (const send of [storefront, admin]) {
      const aliases = await send("query($ids: [ID!]!) { a: nodes(ids: $ids) { id } b: nodes(ids: $ids) { id } }", { ids: ids(200) });
      assert.deepEqual(answer(aliases), refused(400));
      const plusNode = await send(`query($ids: [ID!]!) { nodes(ids: $ids) { id } ${node("n")} }`, { ids: ids(250) });
      assert.deepEqual(answer(plusNode), refused(251));
      const manyNode = await send(`{ ${Array.from({ length: 251 }, (_, i) => node(`n${i}`)).join(" ")} }`);
      assert.deepEqual(answer(manyNode), refused(251));
      const fragments = await send("query($ids: [ID!]!) { ...A ...B } fragment A on QueryRoot { a: nodes(ids: $ids) { id } } fragment B on QueryRoot { b: nodes(ids: $ids) { id } }", { ids: ids(130) });
      assert.deepEqual(answer(fragments), refused(260));

      const at = await send(`query($ids: [ID!]!) { a: nodes(ids: $ids) { id } b: nodes(ids: $ids) { id } ${node("n")} }`, { ids: ids(120) });
      assert.equal(at.errors, undefined);
      assert.equal(at.data.a.length + at.data.b.length + 1, 241);
      const merged = await send("query($ids: [ID!]!) { ...A ...A nodes(ids: $ids) { id } } fragment A on QueryRoot { nodes(ids: $ids) { id } }", { ids: ids(250) });
      assert.equal(merged.errors, undefined, "one response key runs once");
      const skipped = await send("query($ids: [ID!]!, $no: Boolean!) { a: nodes(ids: $ids) { id } b: nodes(ids: $ids) @include(if: $no) { id } }", { ids: ids(250), no: false });
      assert.equal(skipped.errors, undefined, "a field left out does not run");
    }
  });
});
