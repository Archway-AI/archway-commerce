import assert from "node:assert/strict";
import { randomBytes, randomUUIDv7 } from "node:crypto";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { customers, fulfillments, orders, outbox, refunds, shopDomains, shopSecrets, shopSettingsRows, webhookDeliveries, webhookSubscriptions } from "../db/schema.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { createShopApp, opsDepsFromEnv } from "../server.ts";
import { sealSecret } from "../shop/secrets.ts";
import { loadShopSettings } from "../shop/settings.ts";
import { deliverWebhooks } from "./webhooks.ts";
import type { TestNotification } from "./webhooks.ts";

const outcomes = [
  { name: "502 echo", status: 502, error: "HTTP 502", reply: (link: string) => new Response(link, { status: 502 }) },
  { name: "redirect", status: 302, error: "HTTP 302", reply: (link: string) => new Response(null, { status: 302, headers: { location: link } }) },
  { name: "thrown error", status: null, error: "Error", reply: (link: string) => {
    const error = new Error(link);
    error.name = link;
    throw error;
  } },
  { name: "400 body", status: 400, error: "HTTP 400", reply: (link: string) => new Response(link, { status: 400 }) },
  { name: "200 echo", status: 200, error: null, reply: (link: string) => new Response(link) },
];

const quoteIdentifier = (value: string) => `"${value.replaceAll('"', '""')}"`;

test("receivers cannot retain an order status link in any subscriber delivery path", async (t) => {
  const logs: string[] = [];
  t.after(setLogSink((line) => logs.push(line)));
  const keyring = process.env.ARCHWAY_SECRETS_KEY;
  process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
  t.after(() => {
    if (keyring === undefined) delete process.env.ARCHWAY_SECRETS_KEY;
    else process.env.ARCHWAY_SECRETS_KEY = keyring;
  });

  const handle = await testDatabase("receivererrors");
  t.after(() => handle.drop());
  const { db, pool } = handle;
  const { orgId, locationId } = await seedShop(db);
  const host = "receiver-errors.test";
  const origin = `http://${host}`;
  const callbackUrl = "https://receiver.test/status";
  await db.insert(shopDomains).values({ host, verified: true, orgId });
  await db.insert(shopSettingsRows).values({ orgId, settings: { "urls.publicUrl": origin } });
  for (const name of ["customer.secret", "webhooks.signingKey"]) {
    await db.insert(shopSecrets).values({ orgId, ...sealSecret(orgId, name, randomBytes(32).toString("hex"), "fixture") });
  }

  const signatures = new Set<string>();
  let receiverLink = "";
  let reply: (link: string) => Response = () => new Response(null, { status: 204 });
  const calls: { address: string; topic: string | null; redirect: RequestRedirect | undefined }[] = [];
  const receiver: typeof fetch = async (address, init) => {
    const topic = new Headers(init?.headers).get("x-shopify-topic");
    calls.push({ address: String(address), topic, redirect: init?.redirect });
    const { order_status_url: link } = JSON.parse(String(init?.body)) as { order_status_url?: unknown };
    if (typeof link === "string" && link.startsWith(`${origin}/orders/status/`)) {
      receiverLink = link;
      const signature = new URL(link).searchParams.get("sig");
      if (signature) signatures.add(signature);
    }
    return reply(receiverLink);
  };
  const owner = testKey("webhook-receiver-errors");
  await seedKey(db, orgId, owner);
  // The deployment limiters capture Date.now at construction. Give each topic
  // its own ten-minute quota window without moving the delivery clock.
  let limiterTime = Date.now();
  const clock = t.mock.method(Date, "now", () => limiterTime);
  const app = await createShopApp(db, {
    env: {},
    forShop: (_org, _checkout, ops) => { Object.assign(ops.events!, { fetch: receiver, inline: false }); },
  });
  clock.mock.restore();
  const admin = (path: string, method: string, body: unknown = {}) => app.request(`${origin}/admin/v1/orgs/${orgId}${path}`, {
    method,
    headers: { authorization: `Bearer ${owner}`, "content-type": "application/json", "idempotency-key": randomUUIDv7() },
    body: JSON.stringify(body),
  });
  const setting = (value: "true" | null) => admin("/settings", "PATCH", { webhooks: { includeOrderStatusUrl: value } });
  const deliveryTime = new Date(Date.now() + 5 * 60_000);
  const deliver = async () => {
    const { events } = opsDepsFromEnv({}, db, await loadShopSettings(db, orgId));
    await deliverWebhooks(db, { ...events!, onlyOrgId: orgId }, { fetch: receiver, now: deliveryTime });
  };

  const orderId = randomUUIDv7();
  const fulfillmentId = randomUUIDv7();
  await db.insert(orders).values({
    orgId, id: orderId, number: 4501, legacyId: 4501n, placedAt: new Date(),
    currency: "CAD", subtotalMinor: 1031n, totalMinor: 1031n, stripeAmountTotalMinor: 1031n, capturedMinor: 1031n,
    financialStatus: "paid", stripeCheckoutSessionId: "receiver-errors-order",
  });
  await db.insert(fulfillments).values({ orgId, id: fulfillmentId, orderId, locationId, status: "success" });
  await db.insert(customers).values({ orgId, id: randomUUIDv7(), legacyId: 4001n, email: "buyer@example.test" });
  const fixtures = [
    { topic: "refunds/create", payload: { id: "4501" } },
    { topic: "orders/updated", payload: { id: "4501" } },
    { topic: "customers/update", payload: { id: "4001" } },
    { topic: "fulfillments/create", payload: { id: "4501", fulfillmentId } },
    { topic: "products/update", payload: { id: "100" } },
  ];
  const subscriptions = await db.insert(webhookSubscriptions).values(fixtures.map(({ topic }, index) => ({
    orgId, id: randomUUIDv7(), legacyId: BigInt(index + 1), topic, personalData: true, callbackUrl,
  }))).returning({ id: webhookSubscriptions.id, topic: webhookSubscriptions.topic });
  const enqueue = async ({ topic, payload }: typeof fixtures[number]) => {
    const id = randomUUIDv7();
    let eventPayload: Record<string, unknown> = payload;
    if (topic === "refunds/create") {
      const refundId = randomUUIDv7();
      await db.insert(refunds).values({ orgId, id: refundId, orderId, status: "succeeded", amountMinor: 100n });
      eventPayload = { ...payload, refundId };
    }
    await db.insert(outbox).values({ orgId, id, topic, payload: eventPayload });
    return id;
  };

  assert.equal((await setting("true")).status, 200);
  await enqueue(fixtures[1]);
  await deliver();
  assert.equal(signatures.size, 1, "the callback received a signed link");
  assert.equal((await setting(null)).status, 200);
  assert.equal((await app.request(receiverLink)).status, 200, "the callback's remembered link still works after opt-out");

  const { rows: tables } = await pool.query<{ table_schema: string; table_name: string }>(`
    select table_schema, table_name from information_schema.tables
    where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')
    order by table_schema, table_name`);
  const tableNames = tables.map(({ table_schema, table_name }) => `${quoteIdentifier(table_schema)}.${quoteIdentifier(table_name)}`);
  assert.ok(tableNames.length > 0);
  const scan = tableNames.map((table, index) => `
    select ${index} as table_index where exists (select from ${table} as row where exists (
      select from unnest($1::text[]) as needle where strpos(to_jsonb(row)::text, needle) > 0))`).join(" union all ");
  const assertNoLink = async (label: string) => {
    const { rows } = await pool.query<{ table_index: number }>(scan, [[...signatures]]);
    const matchedTables = rows.map(({ table_index }) => tableNames[table_index]);
    const matchedLogs = logs.filter((line) => [...signatures].some((signature) => line.includes(signature))).length;
    assert.deepEqual({ matchedTables, matchedLogs }, { matchedTables: [], matchedLogs: 0 }, label);
  };
  const checkCall = (topic: string, label: string) => {
    assert.deepEqual(calls.splice(0), [{ address: callbackUrl, topic, redirect: "manual" }], label);
  };
  checkCall("orders/updated", "initial signed delivery");

  for (const fixture of fixtures) {
    limiterTime += 10 * 60_000;
    const { topic } = fixture;
    const sub = subscriptions.find((row) => row.topic === topic)!;
    if (topic === "orders/updated") assert.equal((await setting("true")).status, 200);
    for (const outcome of outcomes) {
      const label = `${topic}, ${outcome.name}`;
      const eventId = await enqueue(fixture);
      const storedDelivery = () => db.select().from(webhookDeliveries).where(and(eq(webhookDeliveries.orgId, orgId), eq(webhookDeliveries.outboxId, eventId)));
      const checkDelivery = async (path: string) => {
        const since = logs.length;
        await deliver();
        const name = `${path}, ${label}`;
        checkCall(topic, name);
        await assertNoLink(name);
        const [row] = await storedDelivery();
        assert.equal(row.responseCode, outcome.status, name);
        assert.equal(Boolean(row.deliveredAt), outcome.error === null, name);
        assert.ok(row.lastError === outcome.error, `stored delivery diagnostic for ${name}`);
        const log = logs.slice(since).map((line) => JSON.parse(line)).findLast((entry) => entry.event === "webhook.delivery" && entry.outboxId === eventId);
        assert.ok(log && (log.error ?? null) === outcome.error, `process log diagnostic for ${name}`);
      };
      reply = outcome.reply;
      await checkDelivery("queue");

      assert.equal((await admin(`/webhooks/${sub.id}/deliveries/${eventId}/retry`, "POST")).status, 200, label);
      await checkDelivery("manual retry");

      const notification = await admin(`/webhooks/${sub.id}/test`, "POST");
      assert.equal(notification.status, 200, label);
      const result = await notification.json() as TestNotification;
      checkCall(topic, `test notification, ${label}`);
      assert.equal(result.status, outcome.status, label);
      assert.equal(result.sent, outcome.error === null, label);
      assert.ok(result.error === outcome.error, `test notification diagnostic for ${label}`);
      await assertNoLink(`test notification, ${label}`);
    }
    if (topic === "orders/updated") assert.equal((await setting(null)).status, 200);
  }
  t.diagnostic(`Scanned ${tables.length} application tables and the process log after each of ${fixtures.length * outcomes.length * 3} attempts.`);
});
