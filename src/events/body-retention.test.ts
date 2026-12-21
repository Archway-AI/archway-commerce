// A delivery body holds personal data and is dropped 30 days after its last try (BODY_RETENTION_MS), in every shop, whichever shop the worker
// run is pinned to (`onlyOrgId`): the cron runs once per enabled shop, so a body of a disabled shop is dropped only by another shop's run.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { BODY_RETENTION_MS, deliverWebhooks } from "./webhooks.ts";

test("a worker run pinned to one shop drops the expired delivery bodies of every shop", async (t) => {
  const db = await testDatabase("body_retention");
  t.after(() => db.drop());
  const now = new Date();
  const old = new Date(now.getTime() - BODY_RETENTION_MS - 60_000);
  const recent = new Date(now.getTime() - BODY_RETENTION_MS + 3_600_000);
  const a = (await seedShop(db.db)).orgId;
  const b = (await seedShop(db.db)).orgId;
  await db.pool.query("update base.cm__shops set disabled_at = now() where org_id = $1", [b]);
  for (const [orgId, lastAttemptAt] of [[a, old], [b, old], [b, recent]] as const) {
    const subscription = randomUUID();
    await db.pool.query(`insert into base.cm__webhook_subscriptions (org_id, id, legacy_id, topic, callback_url)
      values ($1, $2, (select coalesce(max(legacy_id), 0) + 1 from base.cm__webhook_subscriptions), 'orders/create', $3)`, [orgId, subscription, `https://hooks.test/${subscription}`]);
    await db.pool.query(`insert into base.cm__webhook_deliveries (org_id, subscription_id, outbox_id, attempts, delivered_at, body, last_attempt_at)
      values ($1, $2, $3, 1, $4, '{"email":"shopper@example.com"}', $4)`, [orgId, subscription, randomUUID(), lastAttemptAt]);
  }

  const fetch = (async () => new Response("", { status: 200 })) as unknown as typeof globalThis.fetch;
  await deliverWebhooks(db.db, { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false, onlyOrgId: a } as never, { fetch, now });

  const { rows } = await db.pool.query<{ org: string; old: boolean; body: string | null }>(`select case org_id when $1 then 'a' else 'b' end as org,
    last_attempt_at < $2 as old, body from base.cm__webhook_deliveries order by 1, 2`, [a, new Date(now.getTime() - BODY_RETENTION_MS)]);
  assert.deepEqual(rows.map((r) => [r.org, r.old, r.body === null]), [["a", true, true], ["b", false, false], ["b", true, true]]);
});
