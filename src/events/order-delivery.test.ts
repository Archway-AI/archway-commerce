import assert from "node:assert/strict";
import { test } from "node:test";
import creationFixture from "../../conformance/events/subscriber-fixtures/orders-create.json" with { type: "json" };
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { orderWorld } from "../orders/test-support.ts";
import { createSubscription, deliverWebhooks, subscriptionInput } from "./webhooks.ts";
import { shopDomainOf } from "../shop/domain.ts";

const callbackUrl = "https://hooks.example.test/orders";
const config = { key: "webhook-test-fixture", shopDomain: "configured.myshopify.com", allowInsecure: false };
const subscription = (topic: string) => subscriptionInput({ topic, webhookSubscription: { callbackUrl } }, config);

test("the subscriber queue only sends deliveries for its configured shop", async (t) => {
  const w = await orderWorld("events_org");
  t.after(() => w.done());
  const other = await seedShop(w.db);
  for (const orgId of [w.shop.orgId, other.orgId]) {
    await withTx(w.db, (tx) => createSubscription(tx, orgId, { ...config, onlyOrgId: orgId }, subscription("webhook_subscriptions/create"), true));
  }
  await w.t.pool.query("insert into base.cm__outbox (org_id, id, topic, payload) values ($1, gen_random_uuid(), 'webhook_subscriptions/create', $2), ($3, gen_random_uuid(), 'webhook_subscriptions/create', $4)", [
    w.shop.orgId, { fixture: "configured" }, other.orgId, { fixture: "other" },
  ]);
  const seen: { domain: string | null; fixture: string }[] = [];
  await deliverWebhooks(w.db, { ...config, onlyOrgId: w.shop.orgId }, {
    fetch: async (_url, init) => {
      const { fixture } = JSON.parse(String(init?.body));
      if (fixture) seen.push({ domain: new Headers(init?.headers).get("x-shopify-shop-domain"), fixture });
      return new Response(null, { status: 204 });
    },
  });
  // Each delivery names its own shop's address, not a server-wide one.
  assert.deepEqual(seen, [{ domain: await shopDomainOf(w.db, w.shop.orgId), fixture: "configured" }]);
});

test("orders/create sends the saved order total and purchased lines", async (t) => {
  const w = await orderWorld("events_order");
  t.after(() => w.done());
  await withTx(w.db, (tx) => createSubscription(tx, w.shop.orgId, config, subscription("orders/create"), true));
  const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
  let received: { order_number: number; financial_status: string; total_price: string; line_items: { quantity: number; title: string; price: string }[] } | undefined;
  let body = "";
  await deliverWebhooks(w.db, config, { fetch: async (_url, init) => {
    body = String(init?.body);
    received = JSON.parse(body);
    return new Response(null, { status: 204 });
  } });
  assert.equal(received?.order_number, order.number);
  assert.ok(body.includes(`"id":${order.legacyId}`));
  assert.deepEqual({
    financial_status: received?.financial_status,
    total_price: received?.total_price,
    line_items: received?.line_items.map(({ quantity, title, price }) => ({ quantity, title, price })),
  }, creationFixture);
});
