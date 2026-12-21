// A page cursor names a row. When that row no longer matches the query (an order is refunded between two page requests of a "paid" search), the next
// page must still continue after it: the cursor's row is found by shop alone, not by the query's filter.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { orders } from "../db/schema.ts";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { createKey } from "../governance/keys.ts";
import { API_VERSION } from "../http/api-version.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";

type Json = Record<string, any>;

describe("Admin GraphQL page cursors", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let app: Awaited<ReturnType<typeof createApp>>;
  let key: string;
  let restoreLog: () => void;

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("agqlcursor");
    shop = await seedShop(t.db, { stockA: 5 });
    const stripe = new FakeStripe();
    key = (await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Owner" })).key;
    app = await createApp(t.db, fakeDeps(stripe), {
      admin: adminDepsFromEnv({ ARCHWAY_ADMIN_TOKEN: "agql-cursor-token", ARCHWAY_ADMIN_TOKEN_ORG: shop.orgId }),
      outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}),
      events: { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false },
    });
    for (let i = 1; i <= 4; i++) {
      const started = await beginCheckout(app as never, shop, stripe, [{ variant: shop.B, quantity: 1 }], [], `buyer${i}@example.com`);
      assert.equal((await deliver(app as never, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({
        checkoutId: started.checkout.id, orgId: shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), paymentIntent: `pi_cursor_${i}`, email: `buyer${i}@example.com`,
      })))).status, 200);
    }
  });
  after(async () => { restoreLog(); await t.drop(); });

  const gql = async (query: string, variables: Json = {}): Promise<Json> => {
    const res = await app.request(`/admin/api/${API_VERSION}/graphql.json`, { method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": key }, body: JSON.stringify({ query, variables }) });
    return await res.json() as Json;
  };
  const PAGE = `query($after: String) { orders(first: 2, after: $after, query: "financial_status:paid") { nodes { legacyResourceId } pageInfo { hasNextPage hasPreviousPage endCursor } } }`;

  test("a cursor for an order the token may not see is not followed: an app limited to 60 days gets the first page, not a position in the hidden rows", async () => {
    const adminKey = key;
    const admin = async (method: string, path: string, body: unknown) => {
      const res = await app.request(`/admin/v1/orgs/${shop.orgId}${path}`, { method, headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      return await res.json() as Json;
    };
    const made2 = await admin("POST", "/apps", { title: "Window", kind: "custom", scopes: ["read_orders"] });
    const token = (await admin("POST", `/apps/${made2.app.id}/install`, {})).accessToken as string;
    const asApp = async (query: string, variables: Json = {}): Promise<Json> => {
      const res = await app.request(`/admin/api/${API_VERSION}/graphql.json`, { method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token }, body: JSON.stringify({ query, variables }) });
      return await res.json() as Json;
    };
    const LIST = `query($after: String) { orders(first: 10, after: $after, sortKey: CREATED_AT, reverse: true) { nodes { legacyResourceId } } }`;
    // Newest first (the default order): the hidden orders are the last ones, so the cursor of one of them marks a place after every order the token may see.
    const all = await gql(`{ orders(first: 10, sortKey: CREATED_AT, reverse: true) { nodes { legacyResourceId } edges { cursor } } }`);
    const ids: string[] = all.data.orders.nodes.map((n: Json) => n.legacyResourceId);
    assert.ok(ids.length >= 4);
    // The two oldest orders (the last two of this list) age past the 60-day window.
    for (const id of ids.slice(-2)) await t.pool.query("update base.cm__orders set created_at = now() - interval '90 days' where org_id = $1 and legacy_id = $2", [shop.orgId, id]);
    const visible = (await asApp(LIST)).data.orders.nodes.map((n: Json) => n.legacyResourceId);
    assert.deepEqual(visible.sort(), ids.slice(0, -2).sort(), "the token sees only the recent orders");
    // It sends the cursor of the oldest, hidden order.
    const hiddenCursor = all.data.orders.edges[ids.length - 1].cursor as string;
    const after = await asApp(LIST, { after: hiddenCursor });
    assert.equal(after.errors, undefined, JSON.stringify(after.errors));
    const got = after.data.orders.nodes.map((n: Json) => n.legacyResourceId);
    assert.deepEqual(got.sort(), visible.sort(), "a hidden row marks no place: the page is the first page of what the token sees");
  });

  test("a cursor whose row has left the filter continues after that row, with no repeat and hasPreviousPage true", async () => {
    const first = await gql(PAGE);
    assert.equal(first.errors, undefined, JSON.stringify(first.errors));
    const firstIds = first.data.orders.nodes.map((n: Json) => n.legacyResourceId);
    assert.equal(firstIds.length, 2);
    // The second order of the page is refunded after the page was served.
    await t.db.update(orders).set({ financialStatus: "refunded" }).where(and(eq(orders.orgId, shop.orgId), eq(orders.legacyId, BigInt(firstIds[1]))));

    const second = await gql(PAGE, { after: first.data.orders.pageInfo.endCursor });
    assert.equal(second.errors, undefined, JSON.stringify(second.errors));
    const secondIds = second.data.orders.nodes.map((n: Json) => n.legacyResourceId);
    assert.equal(secondIds.length, 2);
    assert.deepEqual(secondIds.filter((id: string) => firstIds.includes(id)), [], "no order of the first page comes back");
    assert.equal(second.data.orders.pageInfo.hasPreviousPage, true);
  });
});
