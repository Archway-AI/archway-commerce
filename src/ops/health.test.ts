import assert from "node:assert/strict";
import { test } from "node:test";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { FakeStripe, fakeDeps, seedShop } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { providerEvents } from "../db/schema.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { opsHealth } from "./health.ts";

test("health counts waiting provider receipts under RLS for each shop and across shops", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "health_stripe");
  const a = await seedShop(admin.db);
  const b = await seedShop(admin.db);
  const receipt = { orgId: a.orgId, provider: "stripe", type: "invoice.paid", payload: {} };
  await admin.db.insert(providerEvents).values([
    { ...receipt, eventId: "evt_pending" },
    { ...receipt, provider: "braintree", eventId: "bt_retry", attemptCount: 1 },
    { ...receipt, provider: "adyen", eventId: "other_dead", terminalDisposition: "dead_letter" },
    { ...receipt, eventId: "evt_done", processedAt: new Date() },
    { ...receipt, eventId: "evt_retry", payload: { archway_replay: { attempts: 2 } } },
    { ...receipt, eventId: "evt_dead", orgId: b.orgId, payload: { archway_replay: { attempts: 3, deadLetteredAt: new Date().toISOString() } } },
  ]);
  const health = await withOrg(a.orgId, () => opsHealth(app.db, { orgId: a.orgId }));
  assert.deepEqual(health.stripeEvents, { pending: 1, retrying: 2, deadLettered: 1 });
  const server = await createApp(app.db, fakeDeps(new FakeStripe()), {
    admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({ CRON_SECRET: "test-cron" }), email: emailDepsFromEnv({}),
  });
  const res = await server.request("/internal/ops/health", { headers: { authorization: "Bearer test-cron" } });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json() as typeof health).stripeEvents, { pending: 1, retrying: 2, deadLettered: 2 });
});

test("health counts the Braintree and Adyen receipt backlog with Stripe's, including worker dead letters and attempts", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "health_providers");
  const shop = await seedShop(admin.db);
  const base = { orgId: shop.orgId, type: "AUTHORISATION", payload: {} };
  await admin.db.insert(providerEvents).values([
    { ...base, provider: "adyen", eventId: "adyen_pending" },
    { ...base, provider: "adyen", eventId: "adyen_retry", attemptCount: 2, nextAttemptAt: new Date(Date.now() + 60_000) },
    { ...base, provider: "adyen", eventId: "adyen_dead", attemptCount: 5, terminalDisposition: "dead_letter" },
    { ...base, provider: "adyen", eventId: "adyen_done", processedAt: new Date() },
    { ...base, provider: "braintree", eventId: "bt_pending", type: "transaction_settled" },
    { ...base, provider: "stripe", eventId: "evt_pending", type: "invoice.paid" },
  ]);
  const health = await withOrg(shop.orgId, () => opsHealth(app.db, { orgId: shop.orgId }));
  assert.deepEqual(health.stripeEvents, { pending: 3, retrying: 1, deadLettered: 1 });
});
