import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { deliverEmails } from "../email/deliver.ts";
import { deliverWebhooks, fanOut } from "../events/webhooks.ts";
import { setLogSink } from "../ops/log.ts";
import { deliverOutbox } from "./outbox.ts";

for (const noisy of [500, 5000, 20000]) for (const workers of [1, 2]) {
  describe(`shared delivery with ${noisy} older rows and ${workers} worker(s)`, () => {
    let t: Awaited<ReturnType<typeof testDatabase>>;
    const orgs: string[] = [];
    const now = new Date();
    const opts = { limit: 25, now };
    const sent: string[] = [];
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      const id = new Headers(init?.headers).get("x-shopify-webhook-id");
      assert.ok(id);
      sent.push(id);
      return new Response("ok");
    };
    let restore: () => void;
    before(async () => {
      restore = setLogSink(() => {});
      t = await testDatabase("fairness");
      for (let i = 0; i < 4; i++) orgs.push((await seedShop(t.db)).orgId);
      await t.pool.query("update base.cm__shops set staff_notification_addresses = '{staff@shop.example}'");
      await t.pool.query(`
        insert into base.cm__webhook_subscriptions (org_id, id, legacy_id, topic, callback_url, created_at)
        select org_id, gen_random_uuid(), 1, 'fulfillment_orders/moved', 'https://hook.example/moved', $2::timestamptz - interval '1 hour'
        from unnest($1::uuid[]) org_id`, [orgs, now]);
      await t.pool.query(`
        insert into base.cm__outbox (org_id, id, topic, payload, email_recipient, created_at, next_attempt_at)
        select org, gen_random_uuid(), topic, jsonb_build_object('id', i, 'topic', 'orders/paid', 'address', 'https://x.example', 'reason', 'r'),
          case when topic = 'staff_notifications/webhook_removed' then 'staff@shop.example' end, due, due
        from unnest($1::uuid[]) with ordinality as shops(org, n)
        cross join lateral generate_series(1, case when n = 1 then $3::int else 5 end) i
        cross join lateral (select $2::timestamptz - case when n = 1 then interval '2 seconds' else interval '1 second' end as due) times
        cross join unnest(array['products/update', 'staff_notifications/webhook_removed', 'fulfillment_orders/moved']) topic`, [orgs, now, noisy]);
      assert.equal(await fanOut(t.db, now), noisy + 15);
      await t.pool.query(`
        update base.cm__webhook_deliveries d set next_attempt_at = o.next_attempt_at, created_at = o.created_at
        from base.cm__outbox o where d.org_id = o.org_id and d.outbox_id = o.id`);
      await t.pool.query("analyze base.cm__outbox; analyze base.cm__webhook_deliveries");
    });
    after(async () => { restore(); await t?.drop(); });

    const queues = {
      storefront: () => deliverOutbox(t.db, { url: "https://shop.example/hook", secret: "s", shopDomain: "shop.example", fetch }, opts),
      email: () => deliverEmails(t.db, {
        from: "Shop <orders@shop.example>", allowedRecipients: null, publicUrl: "http://archway.test",
        transport: { name: "recording", async send(_message, key) { sent.push(key); } },
      }, opts),
      webhook: () => deliverWebhooks(t.db, { key: "k", allowInsecure: true, fetch }, opts),
    };
    for (const [queue, deliver] of Object.entries(queues)) {
      test(`${queue} reaches all three quiet shops immediately and sends each claim once`, async () => {
        sent.length = 0;
        const results = await Promise.all(Array.from({ length: workers }, () => deliver()));
        for (const result of results) {
          assert.equal(result.claimed, opts.limit);
          assert.equal(result.failed, 0);
          assert.equal("sent" in result ? result.sent : result.delivered, opts.limit);
        }
        const count = opts.limit * workers;
        assert.equal(sent.length, count);
        assert.equal(new Set(sent).size, count);
        const source = queue === "webhook" ? "base.cm__webhook_deliveries"
          : queue === "email" ? "base.cm__outbox where topic = 'staff_notifications/webhook_removed'"
          : "base.cm__outbox where topic = 'products/update'";
        const { rows } = await t.pool.query(`
          select org_id, count(delivered_at)::int as delivered, sum(attempts)::int as attempts
          from ${source} group by org_id order by array_position($1::uuid[], org_id)`, [orgs]);
        const delivered = rows.map((row) => row.delivered);
        console.log(JSON.stringify({ queue, noisy, workers, delivered, duplicates: sent.length - new Set(sent).size }));
        assert.deepEqual(rows.map((row) => row.attempts), delivered);
        assert.deepEqual(delivered, [count - 15, 5, 5, 5]);
      });
    }
  });
}
