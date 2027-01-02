// One Storefront request of many aliased lookups (product(id:), product(handle:), nodes) must not fill the pool's wait queue, so that an unrelated
// request beside it is answered in its turn. One lookup runs a few statements at once, so the queue holds a few times MAX_LOOKUPS_AT_ONCE, not one per alias.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { createDb } from "../db/client.ts";
import { shops } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { API_VERSION } from "./api-version.ts";

const TOKEN = "storefront-token-lookups";

describe("lookups one request runs at once", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let small: ReturnType<typeof createDb>;
  let app: Awaited<ReturnType<typeof createApp>>;
  let restoreLog: () => void;

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("lookups");
    const shop = await seedShop(t.db);
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(TOKEN).digest("hex") }).where(eq(shops.orgId, shop.orgId));
    small = createDb(t.url, 3);
    app = await createApp(small.db);
  });
  after(async () => { restoreLog(); await small.pool.end(); await t.drop(); });

  const post = async (query: string, variables: Record<string, unknown> = {}) => {
    const res = await app.request(`/api/${API_VERSION}/graphql.json`, { method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": TOKEN }, body: JSON.stringify({ query, variables }) });
    return await res.json() as { data?: any; errors?: unknown[] };
  };

  // The most clients the pool's wait queue held while `run` ran, and when an unrelated request sent beside it was answered.
  const beside = async (attack: () => Promise<{ data?: any; errors?: unknown[] }>) => {
    let waiting = 0;
    const sample = setInterval(() => { waiting = Math.max(waiting, small.pool.waitingCount); }, 1);
    const order: string[] = [];
    const running = attack().then((body) => { order.push("attack"); return body; });
    await new Promise((r) => setTimeout(r, 50));
    const other = await post('{ product(handle: "tee") { id title } }');
    order.push("other");
    const body = await running;
    clearInterval(sample);
    assert.equal(other.errors, undefined);
    assert.equal(other.data.product.title, "Tee");
    return { body, waiting, order };
  };

  for (const field of ['product(id: "gid://shopify/Product/100")', 'product(handle: "tee")']) {
    test(`300 aliases of ${field} answer, and an unrelated request is answered first`, async () => {
      const { body, waiting, order } = await beside(() => post(`{ ${Array.from({ length: 300 }, (_, i) => `a${i}: ${field} { id }`).join(" ")} }`));
      assert.equal(body.errors, undefined);
      assert.equal(Object.values(body.data).filter((p: any) => p?.id === "gid://shopify/Product/100").length, 300);
      assert.deepEqual(order, ["other", "attack"]);
      assert.ok(waiting <= 32, `the pool's wait queue held ${waiting}`);
    });
  }

  test("nodes(ids:) with 250 ids answers without starving the pool or blocking an unrelated request", async () => {
    const ids = Array.from({ length: 250 }, () => "gid://shopify/Product/100");
    let waiting = 0;
    const sample = setInterval(() => { waiting = Math.max(waiting, small.pool.waitingCount); }, 1);
    const [body, other] = await Promise.all([
      post("query($ids: [ID!]!) { nodes(ids: $ids) { id } }", { ids }),
      post('{ product(handle: "tee") { id title } }'),
    ]);
    clearInterval(sample);
    assert.equal(body.errors, undefined);
    assert.equal(body.data.nodes.length, 250);
    assert.equal(other.errors, undefined);
    assert.equal(other.data.product.title, "Tee");
    assert.ok(waiting <= 32, `the pool's wait queue held ${waiting}`);
  });

  test("an ordinary page query answers as before", async () => {
    const body = await post('{ shop { name } product(handle: "tee") { id title variants(first: 5) { nodes { id } } } node(id: "gid://shopify/Product/100") { id } collections(first: 5) { nodes { id } } }');
    assert.equal(body.errors, undefined);
    assert.equal(body.data.product.title, "Tee");
    assert.equal(body.data.node.id, "gid://shopify/Product/100");
  });
});
