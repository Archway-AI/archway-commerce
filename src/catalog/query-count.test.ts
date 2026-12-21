// How many database statements one storefront request costs, through the real app against the seeded demo shop.
// The ceilings below hold the request-scoped loaders in place: without them a combined-listing product page runs
// one owner lookup per variant, the collections list runs one product lookup per collection, and the shop policies
// run one policy query per field.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { loadStorefrontQueries } from "../../conformance/lib/oracle.ts";
import { testDatabase } from "../checkout/test-support.ts";
import { createApp } from "../server.ts";
import { atSupportedVersion } from "../http/api-version.ts";

type Fixture = { op: string; path: string; query: string; variables: Record<string, any> };
const fixtures = loadStorefrontQueries().map((f) => ({ ...f, path: atSupportedVersion(f.path) }));
const fixture = (op: string, match: (v: Record<string, any>) => boolean = () => true) => {
  const f = fixtures.find((x) => x.op === op && match(x.variables));
  if (!f) throw new Error(`no recorded ${op} fixture`);
  return f;
};

// Count driver calls, including transaction setup. A compound BEGIN and bind is one call.
let statements: string[] = [];
const original = pg.Client.prototype.query as (...args: unknown[]) => unknown;
const textOf = (arg: unknown): string => (typeof arg === "string" ? arg : ((arg as { text?: string } | undefined)?.text ?? "?"));
function countStatements() {
  (pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown }).query = function (this: unknown, ...args: unknown[]) {
    statements.push(textOf(args[0]));
    return original.apply(this, args);
  };
}

// The application reads include the storefront token lookup. Enforce this separately
// from the total so a different number of RLS wrappers cannot hide a hydration regression.
function applicationReads(calls: string[]) {
  return calls.filter((q) => !/^\s*(?:begin\b|commit\b|select not \(rolsuper or rolbypassrls\))/i.test(q)).length;
}

// The count, then each distinct statement with how often it ran, so a failure shows which lookup repeats.
function summary(count: number, s: string[]) {
  const seen = new Map<string, number>();
  for (const x of s) seen.set(x.replace(/\s+/g, " ").slice(0, 60), (seen.get(x.replace(/\s+/g, " ").slice(0, 60)) ?? 0) + 1);
  return `${count} statements: ${[...seen].map(([text, n]) => `${n}x ${text}`).join(" | ")}`;
}

describe("database statements per storefront request", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: Awaited<ReturnType<typeof createApp>>;

  before(async () => {
    t = await testDatabase("qc", { seeded: true });
    app = await createApp(t.db);
    // The restricted harness grants its app role asynchronously. A setup query waits
    // for the grant so the first product request only counts its own database work.
    await t.pool.query("select 1");
    countStatements();
  });
  after(async () => {
    (pg.Client.prototype as unknown as { query: unknown }).query = original;
    await t.drop();
  });

  async function run(f: Fixture) {
    statements = [];
    const res = await app.request(f.path, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": "prototype-not-a-secret" },
      body: JSON.stringify({ query: f.query, variables: f.variables }),
    });
    const json = (await res.json()) as { data?: unknown; errors?: unknown };
    assert.equal(res.status, 200);
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    return { json, count: statements.length, statements: [...statements] };
  }

  test("a combined-listing product page (hoodie) takes at most 15 statements", async (tc) => {
    const f = fixture("getProductByHandleWithBundles", (v) => v.handle === "hoodie");
    const { count, statements: s } = await run(f);
    tc.diagnostic(`${count} statements`);
    assert.ok(count <= 15, summary(count, s));
    assert.ok(applicationReads(s) <= 4, summary(count, s));
  });

  // Three reads: token, product with its market, and selling plans.
  // The page asks for sellingPlanGroups and each variant's sellingPlanAllocations: one statement answers both for every product on the page.
  test("an ordinary product page stays at 11 statements", async (tc) => {
    const { count, statements: s } = await run(fixture("getProductByHandleWithBundles", (v) => v.handle === "sweatpants"));
    tc.diagnostic(`${count} statements`);
    assert.ok(count <= 11, summary(count, s));
    assert.ok(applicationReads(s) <= 3, summary(count, s));
  });

  test("the collections list with each collection's first product takes at most 14 statements", async (tc) => {
    const { count, statements: s, json } = await run(fixture("getCollectionsWithFeaturedImage"));
    const edges = (json.data as any).collections.edges;
    assert.ok(edges.length >= 5, "the seeded shop has several collections");
    assert.ok(edges.every((e: any) => e.node.products.edges.length === 1), "each collection answers its first product");
    tc.diagnostic(`${count} statements`);
    assert.ok(count <= 14, summary(count, s));
    assert.ok(applicationReads(s) <= 8, summary(count, s));
  });

  test("the shop policies take at most 3 statements", async (tc) => {
    const { count, statements: s, json } = await run(fixture("getShopPolicies"));
    assert.ok((json.data as any).shop.privacyPolicy.title, "the privacy policy is answered");
    tc.diagnostic(`${count} statements`);
    assert.ok(count <= 3, summary(count, s));
  });
});
