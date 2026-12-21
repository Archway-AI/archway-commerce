// A product list with its own filters is read by a statement of its own, and its facets by several more. One request may read 500 of them: aliases
// of `collections(first: 250)` multiply them far past anything the cost estimate sees.
import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import * as s from "../db/schema.ts";
import { createApp } from "../server.ts";
import { API_VERSION } from "./api-version.ts";

const TOKEN = "storefront-token-filtered-lists";

describe("filtered product lists in one request", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: Awaited<ReturnType<typeof createApp>>;

  before(async () => {
    t = await testDatabase("filteredlists");
    const shop = await seedShop(t.db);
    await t.db.update(s.shops).set({ storefrontTokenSha256: createHash("sha256").update(TOKEN).digest("hex") }).where(eq(s.shops.orgId, shop.orgId));
    const [{ id: productId }] = await t.db.select({ id: s.products.id }).from(s.products).where(eq(s.products.orgId, shop.orgId));
    const made = Array.from({ length: 250 }, (_, i) => ({ orgId: shop.orgId, id: randomUUIDv7(), legacyId: BigInt(900_000 + i), handle: `c-${i}`, title: `C ${i}` }));
    await t.db.insert(s.collections).values(made);
    await t.db.insert(s.collectionProducts).values(made.map((c) => ({ orgId: shop.orgId, collectionId: c.id, productId, position: 0 })));
    app = await createApp(t.db);
  });
  after(async () => { await t.drop(); });

  const post = async (query: string) => {
    const res = await app.request(`/api/${API_VERSION}/graphql.json`, {
      method: "POST", headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": TOKEN }, body: JSON.stringify({ query }),
    });
    return await res.json() as { data?: any; errors?: { message: string; extensions: Record<string, unknown> }[] };
  };
  // Each alias filters differently, so that none shares another's read.
  const distinct = (i: number) => `filters: [{ price: { min: ${i / 100} } }]`;
  const lists = (aliases: number, selection: string, args: (i: number) => string = distinct) =>
    `{ ${Array.from({ length: aliases }, (_, i) => `a${i}: collections(first: 250) { nodes { products(first: 1, ${args(i)}) { ${selection} } } }`).join(" ")} }`;

  test("250 filtered collections with their facets, or two differently filtered lists of each, are answered", async () => {
    for (const query of [lists(1, "filters { id } nodes { id }"), lists(2, "nodes { id }")]) {
      const body = await post(query);
      assert.equal(body.errors, undefined);
      assert.equal(body.data.a0.nodes.length, 250);
      assert.equal(body.data.a0.nodes[249].products.nodes.length, 1);
    }
  });

  test("past 500 the whole answer is refused, and lists without filters do not count", async () => {
    // The last asks for the same list three times over: its facets alone are computed 750 times.
    for (const query of [lists(3, "nodes { id }"), lists(2, "filters { id }"), lists(10, "filters { id } nodes { id }"), lists(3, "filters { id }", () => distinct(0))]) {
      const body = await post(query);
      assert.deepEqual([body.data, body.errors?.map((e) => [e.message, e.extensions.code])], [undefined, [["Query reads more than the maximum of 500 filtered product lists", "MAX_COMPLEXITY_EXCEEDED"]]]);
    }
    assert.equal((await post(lists(10, "nodes { id }", () => "sortKey: PRICE"))).errors, undefined);
  });
});
