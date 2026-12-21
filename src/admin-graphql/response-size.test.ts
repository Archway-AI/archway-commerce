// The Admin GraphQL API answers under the same response-size cap as the Storefront and Customer Account APIs (src/http/query-budget.ts): an alias
// of a text field costs 0 in its cost model too, so a 252-point query could ask for tens of MB.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { FakeStripe, fakeDeps, testDatabase } from "../checkout/test-support.ts";
import { createKey } from "../governance/keys.ts";
import { API_VERSION } from "../http/api-version.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";

const ORG = "00000000-0000-4000-8000-000000000001"; // the seeded demo shop
const LONG = 262_144; // Shopify's documented cap for rich text, in UTF-16 units
const aliases = (field: string, n: number) => Array.from({ length: n }, (_, i) => `a${i}: ${field}`).join(" ");
type Answer = { data?: any; errors?: { message: string; extensions: { code: string; maxResponseBytes?: number; operationExecuted?: boolean } }[]; extensions?: { cost?: unknown } };

describe("Admin GraphQL API response size", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let key: string;
  let restoreLog: () => void;
  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("agql_size", { seeded: true });
    await t.pool.query("update base.cm__products set description_html = repeat('x', $1), description = repeat('x', $1)", [LONG]);
    key = (await createKey(t.db, { orgId: ORG, kind: "person", role: "owner", display: "Owner" })).key;
  });
  after(async () => { await t.drop(); restoreLog(); });
  const post = async (query: string, variables: object = {}) => {
    const app = await createApp(t.db, fakeDeps(new FakeStripe()));
    return app.request(`/admin/api/${API_VERSION}/graphql.json`, { method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": key }, body: JSON.stringify({ query, variables }) });
  };
  const refused = async (res: Response): Promise<Answer> => {
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.length < 1000, `the refusal is a short body, not the answer: ${text.length} bytes`);
    const body = JSON.parse(text) as Answer;
    assert.equal(body.data, undefined);
    assert.equal(body.errors?.length, 1);
    assert.equal(body.errors?.[0].extensions.code, "MAX_RESPONSE_SIZE_EXCEEDED");
    assert.equal(body.errors?.[0].extensions.maxResponseBytes, 16 * 1024 * 1024);
    assert.ok(body.extensions?.cost, "the refusal keeps the cost, as every other Admin answer does");
    return body;
  };
  /** A refused mutation says it ran, that only its answer was not sent, and how to retry without running it twice. */
  const ranButRefused = (body: Answer) => {
    const error = body.errors![0];
    assert.equal(error.extensions.operationExecuted, true);
    assert.match(error.message, /mutation ran/);
    assert.match(error.message, /not sent/);
    assert.match(error.message, /Idempotency-Key/);
  };

  test("a query under the cost limit whose answer would be over the size cap is refused whole, HTTP 200, with the cost", async () => {
    const body = await refused(await post(`{ products(first: 250) { nodes { ${aliases("descriptionHtml", 8)} } } }`)); // 29 products x 8 x 262,144: about 58 MiB
    assert.equal(body.errors![0].extensions.operationExecuted, undefined, "a query changed nothing");
    assert.equal(body.errors![0].message, "Response exceeds the maximum size of 16777216 bytes");
  });

  test("a mutation's answer passes through the same cap", async () => {
    const { data } = await (await post("{ products(first: 1) { nodes { id } } }")).json() as Answer;
    const id = data.products.nodes[0].id as string;
    ranButRefused(await refused(await post(`mutation($id: ID!) { productUpdate(product: { id: $id }) { product { ${aliases("descriptionHtml", 80)} } } }`, { id }))); // about 20 MiB
  });

  test("a productCreate whose answer is over the cap has run: one product exists, and the refusal says so", async () => {
    const title = `Over the cap ${Date.now()}`;
    const body = await refused(await post(`mutation($p: ProductCreateInput!) { productCreate(product: $p) { product { ${aliases("descriptionHtml", 70)} } userErrors { message } } }`,
      { p: { title, descriptionHtml: "x".repeat(LONG) } })); // 70 x 262,144: about 18 MiB
    ranButRefused(body);
    const { rows: [{ n }] } = await t.pool.query<{ n: number }>("select count(*)::int as n from base.cm__products where org_id = $1 and title = $2", [ORG, title]);
    assert.equal(n, 1);
  });

  test("a large but reasonable query runs: every product's description at the cap, once each (about 7 MiB)", async () => {
    const body = await (await post("{ products(first: 250) { nodes { id descriptionHtml } } }")).json() as Answer;
    assert.equal(body.errors, undefined, JSON.stringify(body.errors)?.slice(0, 300));
    assert.ok(body.data.products.nodes.length > 20);
    assert.ok(body.data.products.nodes.every((n: { descriptionHtml: string }) => n.descriptionHtml.length === LONG));
  });
});
