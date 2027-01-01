import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { adminDepsFromEnv } from "../../admin/routes.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../../checkout/test-support.ts";
import type { Shop } from "../../checkout/test-support.ts";
import { customers, orders } from "../../db/schema.ts";
import { emailDepsFromEnv } from "../../email/config.ts";
import { createKey } from "../../governance/keys.ts";
import { setLogSink } from "../../ops/log.ts";
import { createApp } from "../../server.ts";
import { shopIdOf } from "../../shop/domain.ts";
import { outboxDepsFromEnv } from "../../webhooks/outbox.ts";
import { deliverWebhooks, settleWebhookDeliveries, type EventsConfig } from "../webhooks.ts";

type WebhookMetafield = {
  namespace: string;
  key: string;
  value: string;
  owner_resource: string;
  owner_id: number;
};
type WebhookBody = Record<string, unknown> & { metafields?: WebhookMetafield[] };
type WebhookSubResponse = { webhookSubscription: { uuid: string; endpoint: { callbackUrl: string } } };

describe("webhook metafields parity, PII withholding, and PATCH uri parity", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: Awaited<ReturnType<typeof createApp>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let ownerKey: string;
  let agentKey: string;
  let restoreLog: () => void;

  const config: EventsConfig = {
    key: "test-webhook-key-not-a-secret",
    allowInsecure: false,
    shopDomain: "parity.myshopify.com",
    inline: false,
  };

  const sent: { url: string; topic: string; body: WebhookBody }[] = [];
  const sink: typeof fetch = async (input, init) => {
    sent.push({
      url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
      topic: String(new Headers(init?.headers).get("x-shopify-topic")),
      body: JSON.parse(String(init?.body)) as WebhookBody,
    });
    return new Response("", { status: 200 });
  };

  const api = async <T = Record<string, unknown>>(key: string, method: string, path: string, body?: unknown) => {
    const res = await app.request(`/admin/v1/orgs/${shop.orgId}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: (await res.json()) as T };
  };

  const drain = async () => {
    for (let i = 0; i < 4; i++) {
      const res = await deliverWebhooks(t.db, config, { fetch: sink, now: new Date(Date.now() + 1000 * (i + 1)) });
      if (!res.claimed) break;
    }
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("whkmeta");
    shop = await seedShop(t.db, { stockA: 20 });
    stripe = new FakeStripe();
    app = await createApp(t.db, fakeDeps(stripe), {
      admin: adminDepsFromEnv({}),
      outbox: outboxDepsFromEnv({}),
      email: emailDepsFromEnv({}),
      events: config,
    });
    const staff = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Sam" });
    ownerKey = (await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Olive" })).key;
    agentKey = (await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "Bot", onBehalfOf: staff.id })).key;
  });

  after(async () => {
    await settleWebhookDeliveries();
    restoreLog();
    await t.drop();
  });

  test("orders/updated includes ORDER metafields for PII subscribers and withholds them when personal_data=false", async () => {
    const piiUrl = "https://hooks.example.test/orders-meta-pii";
    const noPiiUrl = "https://hooks.example.test/orders-meta-nopii";
    const plainUrl = "https://hooks.example.test/orders-plain";

    const piiSub = await api(ownerKey, "POST", "/webhooks", {
      topic: "orders/updated",
      webhookSubscription: { uri: piiUrl, metafieldNamespaces: ["custom"] },
    });
    assert.equal(piiSub.status, 201);

    const noPiiSub = await api<WebhookSubResponse>(ownerKey, "POST", "/webhooks", {
      topic: "orders/updated",
      webhookSubscription: { uri: noPiiUrl, metafieldNamespaces: ["custom"] },
    });
    assert.equal(noPiiSub.status, 201);
    assert.equal(
      (await api(ownerKey, "PATCH", `/webhooks/${noPiiSub.json.webhookSubscription.uuid}`, {
        webhookSubscription: { personalData: false },
      })).status,
      200,
    );

    const plainSub = await api(ownerKey, "POST", "/webhooks", {
      topic: "orders/updated",
      webhookSubscription: { uri: plainUrl },
    });
    assert.equal(plainSub.status, 201);

    const co = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], "meta-order@example.test");
    assert.equal(
      (await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({
        checkoutId: co.checkout.id,
        orgId: shop.orgId,
        sessionId: co.sessionId,
        amountTotal: Number(co.checkout.totalMinor),
        email: "meta-order@example.test",
        paymentIntent: "pi_meta_order_1",
      })))).status,
      200,
    );
    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.checkoutId, co.checkout.id)));
    assert.ok(order);

    const madeApp = await api<{ app: { id: string } }>(ownerKey, "POST", "/apps", { title: "Order Meta Helper", kind: "custom", scopes: ["write_orders"] });
    assert.equal(madeApp.status, 201, JSON.stringify(madeApp.json));
    const installedApp = await api<{ accessToken: string }>(ownerKey, "POST", `/apps/${madeApp.json.app.id}/install`, {});
    assert.equal(installedApp.status, 200, JSON.stringify(installedApp.json));
    const setMfRes = await app.request("/admin/api/2026-10/graphql.json", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-shopify-access-token": installedApp.json.accessToken,
      },
      body: JSON.stringify({
        query: `mutation($metafields: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $metafields) { metafields { namespace key value ownerType } userErrors { field message code } } }`,
        variables: {
          metafields: [{
            ownerId: `gid://shopify/Order/${order.legacyId}`,
            namespace: "custom",
            key: "delivery_secret",
            type: "single_line_text_field",
            value: "Gate code 4815 for Alice",
          }],
        },
      }),
    });
    const setMf = {
      status: setMfRes.status,
      json: (await setMfRes.json()) as { data?: { metafieldsSet?: { userErrors: unknown[] } } },
    };
    assert.equal(setMf.status, 200, JSON.stringify(setMf.json));
    assert.deepEqual(setMf.json.data?.metafieldsSet?.userErrors, [], JSON.stringify(setMf.json));

    sent.length = 0;
    assert.equal((await api(ownerKey, "PATCH", `/orders/${order.number}`, { tags: ["meta-check"] })).status, 200);
    await drain();

    const piiDelivery = sent.find((d) => d.url === piiUrl && d.topic === "orders/updated");
    assert.ok(piiDelivery, "PII subscriber received orders/updated");
    assert.equal(piiDelivery.body.metafields?.length, 1);
    assert.equal(piiDelivery.body.metafields[0].namespace, "custom");
    assert.equal(piiDelivery.body.metafields[0].key, "delivery_secret");
    assert.equal(piiDelivery.body.metafields[0].value, "Gate code 4815 for Alice");
    assert.equal(piiDelivery.body.metafields[0].owner_resource, "order");
    assert.equal(piiDelivery.body.metafields[0].owner_id, Number(order.legacyId));

    const plainDelivery = sent.find((d) => d.url === plainUrl && d.topic === "orders/updated");
    assert.ok(plainDelivery);
    assert.equal("metafields" in plainDelivery.body, false, "omitted when no metafield selector was supplied");

    const noPiiDelivery = sent.find((d) => d.url === noPiiUrl && d.topic === "orders/updated");
    assert.ok(noPiiDelivery, "non-PII subscriber received orders/updated");
    assert.equal("metafields" in noPiiDelivery.body, false, "ORDER metafields must be withheld when personal_data=false");
    assert.ok(!JSON.stringify(noPiiDelivery.body).includes("Gate code 4815"), "ORDER metafield value must never leak");
  });

  test("customers/update includes CUSTOMER metafields for PII subscribers and withholds them when personal_data=false or redacted", async () => {
    const piiUrl = "https://hooks.example.test/customers-meta-pii";
    const noPiiUrl = "https://hooks.example.test/customers-meta-nopii";

    const piiSub = await api(ownerKey, "POST", "/webhooks", {
      topic: "customers/update",
      webhookSubscription: { uri: piiUrl, metafieldNamespaces: ["custom"] },
    });
    assert.equal(piiSub.status, 201);

    const noPiiSub = await api<WebhookSubResponse>(ownerKey, "POST", "/webhooks", {
      topic: "customers/update",
      webhookSubscription: { uri: noPiiUrl, metafieldNamespaces: ["custom"] },
    });
    assert.equal(noPiiSub.status, 201);
    assert.equal(
      (await api(ownerKey, "PATCH", `/webhooks/${noPiiSub.json.webhookSubscription.uuid}`, {
        webhookSubscription: { personalData: false },
      })).status,
      200,
    );

    const created = await api<{ id: string }>(ownerKey, "POST", "/customers", { email: "meta-cust@example.test", firstName: "Grace" });
    assert.equal(created.status, 201);
    const customerId = created.json.id;
    const [cust] = await t.db.select().from(customers).where(and(eq(customers.orgId, shop.orgId), eq(customers.id, customerId)));

    const setMf = await api(ownerKey, "PUT", "/metafields", {
      metafields: [{
        ownerType: "CUSTOMER",
        ownerId: customerId,
        namespace: "custom",
        key: "ssn_hint",
        type: "single_line_text_field",
        value: "Private VIP note",
      }],
    });
    assert.equal(setMf.status, 200, JSON.stringify(setMf.json));

    sent.length = 0;
    assert.equal((await api(ownerKey, "PATCH", `/customers/${customerId}`, { expectedVersion: cust.version, lastName: "Hopper" })).status, 200);
    await drain();

    const piiDelivery = sent.find((d) => d.url === piiUrl && d.topic === "customers/update");
    assert.ok(piiDelivery);
    assert.equal(piiDelivery.body.metafields?.length, 1);
    assert.equal(piiDelivery.body.metafields[0].owner_resource, "customer");
    assert.equal(piiDelivery.body.metafields[0].owner_id, Number(cust.legacyId));
    assert.equal(piiDelivery.body.metafields[0].value, "Private VIP note");

    const noPiiDelivery = sent.find((d) => d.url === noPiiUrl && d.topic === "customers/update");
    assert.ok(noPiiDelivery);
    assert.equal("metafields" in noPiiDelivery.body, false, "CUSTOMER metafields must be withheld when personal_data=false");
    assert.ok(!JSON.stringify(noPiiDelivery.body).includes("Private VIP note"));

    // Once the customer is redacted, even personal_data=true deliveries must withhold CUSTOMER metafields.
    await t.db.update(customers).set({ redactedAt: new Date() }).where(and(eq(customers.orgId, shop.orgId), eq(customers.id, customerId)));
    sent.length = 0;
    await t.pool.query(
      "insert into base.cm__outbox (org_id, id, topic, payload) values ($1, gen_random_uuid(), 'customers/update', $2::jsonb)",
      [shop.orgId, JSON.stringify({ id: Number(cust.legacyId) })],
    );
    await drain();
    const redactedDelivery = sent.find((d) => d.url === piiUrl && d.topic === "customers/update");
    assert.ok(redactedDelivery);
    assert.equal("metafields" in redactedDelivery.body, false, "redacted customers must not emit metafields");
    assert.ok(!JSON.stringify(redactedDelivery.body).includes("Private VIP note"));
  });

  test("shop/update includes SHOP metafields when subscribed", async () => {
    const shopUrl = "https://hooks.example.test/shop-meta";
    assert.equal(
      (await api(ownerKey, "POST", "/webhooks", {
        topic: "shop/update",
        webhookSubscription: { uri: shopUrl, metafieldNamespaces: ["custom"] },
      })).status,
      201,
    );

    const setMf = await api(ownerKey, "PUT", "/metafields", {
      metafields: [{
        ownerType: "SHOP",
        ownerId: shop.orgId,
        namespace: "custom",
        key: "tier",
        type: "single_line_text_field",
        value: "enterprise",
      }],
    });
    assert.equal(setMf.status, 200, JSON.stringify(setMf.json));

    sent.length = 0;
    assert.equal((await api(ownerKey, "PATCH", "/shop/details", { contactEmail: "shop-meta@example.test" })).status, 200);
    await drain();

    const shopDelivery = sent.find((d) => d.url === shopUrl && d.topic === "shop/update");
    assert.ok(shopDelivery);
    assert.equal(shopDelivery.body.metafields?.length, 1);
    assert.equal(shopDelivery.body.metafields[0].owner_resource, "shop");
    assert.equal(shopDelivery.body.metafields[0].owner_id, shopIdOf(shop.orgId));
    assert.equal(shopDelivery.body.metafields[0].value, "enterprise");
  });

  test("PATCH /webhooks/:id accepts uri for owners and refuses uri destination changes from non-PII agents", async () => {
    const created = await api<WebhookSubResponse>(ownerKey, "POST", "/webhooks", {
      topic: "orders/paid",
      webhookSubscription: { uri: "https://hooks.example.test/original" },
    });
    assert.equal(created.status, 201);
    const id = created.json.webhookSubscription.uuid;

    const blocked = await api(agentKey, "PATCH", `/webhooks/${id}`, {
      webhookSubscription: { uri: "https://attacker.example/steal" },
    });
    assert.equal(blocked.status, 403, JSON.stringify(blocked.json));

    const updated = await api<WebhookSubResponse>(ownerKey, "PATCH", `/webhooks/${id}`, {
      webhookSubscription: { uri: "https://hooks.example.test/updated-via-uri" },
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.json));
    assert.equal(updated.json.webhookSubscription.endpoint.callbackUrl, "https://hooks.example.test/updated-via-uri");
  });
});
