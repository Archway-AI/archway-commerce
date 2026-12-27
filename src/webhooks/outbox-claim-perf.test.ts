// SCALE-OUTBOX-CLAIM1: the outbox claims read only the rows they can take, and a burst of background asks runs one drain, not one claim each.
//
// 1. The partial indexes of db/0809 and 0867 spell the same predicate as the claim queries (EMAIL_TOPICS, STOREFRONT_TOPICS, MAX_ATTEMPTS).
// 2. Against 20,000 pending rows of topics no claimer takes, each claim, as the code sends it, plans on its own index under both custom and
//    generic plans, never scans cm__outbox sequentially or through cm__outbox_pending_ix, and reads a small fraction of the buffers the claim
//    read without the new indexes. fanOut reads cm__outbox_org_topic_created_ix. The three shared (cross-shop) claims, storefront, email and
//    webhook delivery, with 20,015 due rows each over four shops, probe each shop through a singleton `any` sorted on org_id first, and on
//    several fresh ANALYZE samples read their own index, never cm__outbox_pending_ix or a seq scan, within fixed row and buffer bounds.
// 3. 100 simultaneous background asks for 60 queued rows send each row once in a few claims, and the settle functions wait for all of it.
// 4. One hot shop past the batch size: four shared claims of 25 held open at once over 100 due rows take 25 each, all 100 once, in every queue,
//    locking straight off the shop's claim index (claim.ts single_org) with no seq scan, no cm__outbox_pending_ix and no ranking.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Db } from "../db/client.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { CLAIM_PREDICATE as EMAIL_CLAIM, EMAIL_TOPICS, MAX_ATTEMPTS as EMAIL_MAX_ATTEMPTS, deliverEmails, deliverEmailsInBackground, settleBackgroundEmails } from "../email/deliver.ts";
import type { EmailDeps } from "../email/config.ts";
import type { EmailMessage, EmailTransport } from "../email/transport.ts";
import { MAX_ATTEMPTS as WEBHOOK_MAX_ATTEMPTS, deliverWebhooks, deliverWebhooksInBackground, fanOut, settleWebhookDeliveries } from "../events/webhooks.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import { MAX_INLINE_BATCHES } from "./coalesce.ts";
import { CLAIM_PREDICATE as STOREFRONT_CLAIM, MAX_ATTEMPTS as STOREFRONT_MAX_ATTEMPTS, STOREFRONT_TOPICS, deliverInBackground, deliverOutbox, settleBackgroundDeliveries } from "./outbox.ts";
import type { OutboxConfig } from "./outbox.ts";

const EMAIL_MIGRATION = readFileSync(new URL("../../db/0930_reverse_delivery_email.sql", import.meta.url), "utf8");
const MIGRATION = readFileSync(new URL("../../db/0809_outbox_claim_indexes.sql", import.meta.url), "utf8");
const NEW_INDEXES = ["cm__outbox_email_org_claim_ix", "cm__outbox_email_claim_ix", "cm__outbox_storefront_claim_ix", "cm__outbox_org_topic_created_ix"];
const WEBHOOK_ORG_INDEX = "cm__webhook_deliveries_org_tryable_ix";
/** Fresh ANALYZE samples each shared claim is planned on, and the most buffers its pick may read (about 300 when on its index). */
const PLAN_ROUNDS = 4;
const PICK_BUFFERS = 1_000;
const dialect = new PgDialect();
const flat = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
/** The WHERE of `name`'s CREATE INDEX in db/0809 and 0930 (which rebuilt the email indexes of db/0867 and 0892). */
const predicateOf = (name: string) => {
  const m = new RegExp(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON [^\\n]+\\n\\s+WHERE ([^;]+);`).exec(name.startsWith("cm__outbox_email_") ? EMAIL_MIGRATION : MIGRATION);
  assert.ok(m, `the migration builds ${name} with a WHERE`);
  return flat(m[1]);
};
const topicsOf = (predicate: string) => [...(/topic in \(([^)]*)\)/.exec(predicate)?.[1] ?? "").matchAll(/'([^']+)'/g)].map((x) => x[1]);

describe("1. db/0809 and 0867's partial predicates are the claims' predicates", () => {
  test("the email indexes: the 25 EMAIL_TOPICS, attempts < MAX_ATTEMPTS, imported rows left out, spelled as deliverEmails spells its claim", () => {
    for (const name of ["cm__outbox_email_org_claim_ix", "cm__outbox_email_claim_ix"]) {
      const p = predicateOf(name);
      assert.deepEqual(topicsOf(p), [...EMAIL_TOPICS]);
      assert.equal(EMAIL_TOPICS.length, 25);
      assert.match(p, new RegExp(`attempts < ${EMAIL_MAX_ATTEMPTS}\\b`));
      assert.equal(p, flat(dialect.sqlToQuery(EMAIL_CLAIM).sql), `${name} and the email claim say the same thing`);
    }
  });

  test("the storefront index: the 22 STOREFRONT_TOPICS, attempts < MAX_ATTEMPTS, spelled as deliverOutbox spells its claim", () => {
    const p = predicateOf("cm__outbox_storefront_claim_ix");
    assert.deepEqual(topicsOf(p), [...STOREFRONT_TOPICS]);
    assert.equal(STOREFRONT_TOPICS.length, 22);
    assert.match(p, new RegExp(`attempts < ${STOREFRONT_MAX_ATTEMPTS}\\b`));
    assert.equal(p, flat(dialect.sqlToQuery(STOREFRONT_CLAIM).sql));
  });

  test("the webhook delivery claim's attempts bound is db/0482's tryable index's, and both migrations keep the legacy sentinel index", () => {
    const tryable = readFileSync(new URL("../../db/0482_webhook_parity.sql", import.meta.url), "utf8");
    assert.match(tryable, new RegExp(`cm__webhook_deliveries_tryable_ix[^;]+attempts < ${WEBHOOK_MAX_ATTEMPTS};`));
    assert.doesNotMatch((MIGRATION + EMAIL_MIGRATION).replace(/^--.*$/gm, ""), /cm__outbox_pending_ix/, "db/0001 checks cm__outbox_pending_ix exists");
  });
});

// ---- plans ------------------------------------------------------------------------------------

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Node = { "Node Type": string; "Relation Name"?: string; "Index Name"?: string; "Subplan Name"?: string; Plans?: Node[]; "Actual Rows"?: number; "Actual Loops"?: number; "Rows Removed by Filter"?: number; "Rows Removed by Index Recheck"?: number; "Shared Hit Blocks"?: number; "Shared Read Blocks"?: number };
const nodes = (n: Node): Node[] => [n, ...(n.Plans ?? []).flatMap(nodes)];
const textOf = (query: SQL) => dialect.sqlToQuery(query);

describe("2. each claim plans on its own index", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let orgA: string;
  let orgB: string;
  const transport: EmailTransport = { name: "recording", async send() {} };
  const emailDeps = (over: Partial<EmailDeps> = {}): EmailDeps => ({ from: "Shop <orders@shop.example>", transport, allowedRecipients: null, publicUrl: "http://archway.test", ...over });
  const storefront = (over: Partial<OutboxConfig> = {}): OutboxConfig => ({ url: "https://shop.example/api/webhooks/shopify", secret: "s", shopDomain: "shop.example", fetch: async () => new Response("ok"), ...over });

  before(async () => {
    t = await testDatabase("claimplan");
    orgA = (await seedShop(t.db)).orgId;
    orgB = (await seedShop(t.db)).orgId;
    // 20,000 pending rows of topics only fanOut reads, spread over the last six days, as a busy shop's outbox holds them.
    await t.pool.query(`
      insert into base.cm__outbox (org_id, id, topic, payload, created_at, next_attempt_at)
      select case when i % 2 = 0 then $1::uuid else $2::uuid end, gen_random_uuid(),
        (array['orders/paid', 'orders/updated', 'customers/create', 'inventory_levels/update', 'subscription_contracts/update', 'fulfillment_orders/moved'])[1 + i % 6],
        jsonb_build_object('id', i), at, at
      from generate_series(1, 20000) i, lateral (select now() - interval '6 days' * (i::float / 20000) - interval '10 minutes' as at) x`, [orgA, orgB]);
    // 25 pending emails (skipped at send: their invitation does not exist) and 25 pending storefront rows, queued in the last few minutes.
    await t.pool.query(`
      insert into base.cm__outbox (org_id, id, topic, payload, created_at, next_attempt_at)
      select $1::uuid, gen_random_uuid(), 'customer_invites/create', jsonb_build_object('invite_id', gen_random_uuid()), now() - interval '2 minutes', now() - interval '2 minutes' from generate_series(1, 25)
      union all
      select $1::uuid, gen_random_uuid(), 'products/update', jsonb_build_object('id', i), now() - interval '2 minutes', now() - interval '2 minutes' from generate_series(1, 25) i`, [orgA]);
    // A subscription made five minutes ago to a topic with 3,333 rows of this shop: fanOut copies only the rows since.
    await t.pool.query(`insert into base.cm__webhook_subscriptions (org_id, id, legacy_id, topic, callback_url, created_at) values ($1, $2, 1, 'orders/paid', 'https://hook.example/paid', now() - interval '5 minutes')`, [orgA, randomUUIDv7()]);
    await t.pool.query("analyze base.cm__outbox");
    await t.pool.query("analyze base.cm__webhook_subscriptions");
    await t.pool.query("analyze base.cm__webhook_deliveries");
  });
  after(async () => { await t?.drop(); });

  /** Runs `explain` on the statement the code sends, in a transaction that is rolled back, and with or without db/0809 and 0867's indexes. */
  async function explain(query: { sql: string; params: unknown[] }, opts: { withoutNewIndexes?: boolean; generic?: boolean; noSeqScan?: boolean; withoutWebhookOrgIndex?: boolean } = {}) {
    const client = await t.pool.connect();
    try {
      await client.query("begin");
      if (opts.withoutNewIndexes) for (const ix of NEW_INDEXES) await client.query(`drop index base.${ix}`);
      if (opts.withoutWebhookOrgIndex) await client.query(`drop index base.${WEBHOOK_ORG_INDEX}`);
      if (opts.noSeqScan) await client.query("set local enable_seqscan = off");
      const head = opts.generic ? "explain (generic_plan, format json)" : "explain (analyze, buffers, format json)";
      const { rows } = await client.query(`${head} ${query.sql}`, opts.generic ? [] : query.params);
      return rows[0]["QUERY PLAN"][0] as { Plan: Node; "Execution Time"?: number };
    } finally {
      await client.query("rollback");
      client.release();
    }
  }

  /** A db handle that, for the first statement matching `pick`, hands its SQL to `seen` and answers no rows without running it. */
  function capture(pick: RegExp) {
    const seen: { sql: string; params: unknown[] }[] = [];
    const db = new Proxy(t.db as Json, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== "execute") return typeof value === "function" ? value.bind(target) : value;
        return async (query: SQL) => {
          const q = textOf(query);
          if (pick.test(q.sql)) { seen.push(q); return { rows: [], rowCount: 0 }; }
          return target.execute(query);
        };
      },
    }) as Db;
    return { db, seen };
  }

  const buffers = (plan: Node) => (plan["Shared Hit Blocks"] ?? 0) + (plan["Shared Read Blocks"] ?? 0);
  /** What finding the rows cost: the `picked` CTE. The UPDATE that follows writes the same 25 rows either way. */
  const pickBuffers = (plan: Node) => {
    const picked = nodes(plan).find((n) => n["Subplan Name"] === "CTE picked");
    assert.ok(picked, "the claim picks its rows in a CTE");
    return buffers(picked);
  };

  /** The plan of `query` with and without db/0809 and 0867's indexes, generic too: on `index`, no seq scan or pending_ix scan of cm__outbox, and 10x fewer buffers to pick. */
  async function assertClaim(label: string, query: { sql: string; params: unknown[] }, index: string) {
    const runs = [await explain(query), await explain(query), await explain(query)];
    const best = Math.min(...runs.map((r) => r["Execution Time"]!));
    const plan = runs[0].Plan;
    const outboxScans = nodes(plan).filter((n) => n["Relation Name"] === "cm__outbox");
    assert.ok(nodes(plan).some((n) => n["Index Name"] === index), `${label} reads ${index}: ${JSON.stringify(outboxScans.map((n) => [n["Node Type"], n["Index Name"]]))}`);
    assert.ok(!outboxScans.some((n) => n["Node Type"] === "Seq Scan"), `${label} never scans cm__outbox sequentially`);
    assert.ok(!nodes(plan).some((n) => n["Index Name"] === "cm__outbox_pending_ix"), `${label} never reads cm__outbox_pending_ix`);
    assert.ok(best < 5, `${label} runs in under 5 ms (best of 3: ${best.toFixed(3)} ms)`);
    const generic = (await explain(query, { generic: true })).Plan;
    assert.ok(nodes(generic).some((n) => n["Index Name"] === index), `${label}'s generic plan reads ${index} too: the literal predicate is proved without parameter values`);
    const before = await explain(query, { withoutNewIndexes: true });
    const [was, now] = [pickBuffers(before.Plan), pickBuffers(plan)];
    assert.ok(was >= 10 * now, `${label}: picking read ${now} buffers against ${was} without db/0809 and 0867`);
    console.log(JSON.stringify({ claim: label, index, ms: Number(best.toFixed(3)), pickBuffers: now, beforeMs: Number(before["Execution Time"]!.toFixed(3)), beforePickBuffers: was,
      beforeIndexes: [...new Set(nodes(before.Plan).filter((n) => n["Relation Name"] === "cm__outbox").map((n) => n["Index Name"] ?? n["Node Type"]))] }));
  }

  test("deliverEmails bound to one shop reads cm__outbox_email_org_claim_ix", async () => {
    const { db, seen } = capture(/with picked as/);
    await deliverEmails(db, emailDeps({ onlyOrgId: orgA }));
    assert.equal(seen.length, 1);
    await assertClaim("deliverEmails(onlyOrgId)", seen[0], "cm__outbox_email_org_claim_ix");
  });

  test("deliverEmails across shops reads cm__outbox_email_claim_ix", async () => {
    const { db, seen } = capture(/with picked as/);
    await deliverEmails(db, emailDeps());
    assert.equal(seen.length, 1);
    await assertClaim("deliverEmails(*)", seen[0], "cm__outbox_email_claim_ix");
  });

  test("deliverOutbox, bound to one shop or not, reads cm__outbox_storefront_claim_ix", async () => {
    const { db, seen } = capture(/with picked as/);
    await deliverOutbox(db, storefront({ onlyOrgId: orgA }));
    await deliverOutbox(db, storefront());
    assert.equal(seen.length, 2);
    await assertClaim("deliverOutbox(onlyOrgId)", seen[0], "cm__outbox_storefront_claim_ix");
    await assertClaim("deliverOutbox(*)", seen[1], "cm__outbox_storefront_claim_ix");
  });

  test("fanOut reads cm__outbox_org_topic_created_ix for each subscription's (org, topic) and window", async () => {
    const { db, seen } = capture(/insert into base\.cm__webhook_deliveries/);
    await fanOut(db, new Date(), orgA);
    await fanOut(db, new Date());
    assert.equal(seen.length, 2);
    for (const q of seen) {
      const plan = (await explain(q)).Plan;
      assert.ok(nodes(plan).some((n) => n["Index Name"] === "cm__outbox_org_topic_created_ix"), JSON.stringify(nodes(plan).map((n) => [n["Node Type"], n["Relation Name"], n["Index Name"]])));
      assert.ok(!nodes(plan).some((n) => n["Relation Name"] === "cm__outbox" && n["Node Type"] === "Seq Scan"));
      const before = await explain(q, { withoutNewIndexes: true });
      console.log(JSON.stringify({ claim: "fanOut", ms: Number((await explain(q))["Execution Time"]!.toFixed(3)), buffers: buffers(plan), beforeMs: Number(before["Execution Time"]!.toFixed(3)), beforeBuffers: buffers(before.Plan) }));
    }
  });

  test("a busy shop under forced row security checks only candidate orders and delivery keys", async (ctx) => {
    const { admin, role } = await restrictedTestDatabase(ctx, "claim_rls");
    const { orgId } = await seedShop(admin.db);
    const fan = capture(/insert into base\.cm__webhook_deliveries/);
    await fanOut(fan.db, new Date(), orgId);
    const email = capture(/with picked as/);
    await deliverEmails(email.db, emailDeps({ onlyOrgId: orgId }));
    const client = await admin.pool.connect();
    async function run({ sql, params }: { sql: string; params: unknown[] }) {
      const { rows } = await client.query(`explain (analyze, buffers, timing off, format json) ${sql}`, params);
      return rows[0]["QUERY PLAN"][0].Plan as Node & { "Tuples Inserted": number };
    }

    try {
      // Keep the burst in one transaction so autovacuum cannot refresh statistics between seed and first fan-out.
      await client.query("begin");
      await client.query(`insert into base.cm__orders
        (org_id, id, legacy_id, number, currency, subtotal_minor, total_minor, stripe_amount_total_minor, financial_status, stripe_checkout_session_id, placed_at)
        select $1, gen_random_uuid(), i, i, 'USD', 100, 100, 100, case when i = 2 then 'pending' else 'paid' end,
          'cs_test_' || i, now() from generate_series(1, 4000) i`, [orgId]);
      await client.query(`insert into base.cm__outbox (org_id, id, topic, payload, created_at, next_attempt_at, delivered_at)
        select $1, gen_random_uuid(), case when i <= 4000 then 'orders/create' else 'orders/paid' end, jsonb_build_object('id', i),
          now() - case when i = 3 then interval '10 days' else interval '2 minutes' end, now() - interval '2 minutes',
          case when i between 6 and 4000 then now() end from generate_series(1, 24000) i`, [orgId]);
      await client.query(`insert into base.cm__webhook_subscriptions (org_id, id, legacy_id, topic, callback_url, created_at)
        select $1, gen_random_uuid(), i, 'orders/create', 'https://hook.example/' || i, now() - interval '15 days' from generate_series(1, 5) i`, [orgId]);
      await client.query(`insert into base.cm__webhook_deliveries (org_id, subscription_id, outbox_id)
        select o.org_id, s.id, o.id from base.cm__outbox o join base.cm__webhook_subscriptions s using (org_id, topic)
        where o.org_id = $1 and o.payload ->> 'id' not in ('3', '4000')`, [orgId]);
      await client.query(`set local role ${role}`);
      await client.query("select set_config('app.org_id', $1, true)", [orgId]);
      const forced = await client.query(`select count(*)::int as n from pg_class where relnamespace = 'base'::regnamespace
        and relname in ('cm__outbox', 'cm__orders', 'cm__webhook_deliveries', 'cm__webhook_subscriptions')
        and relforcerowsecurity and row_security_active(oid)`);
      assert.equal(forced.rows[0].n, 4);

      await ctx.test("before statistics catch up, an existing delivery does not scan earlier deliveries", async () => {
        const plan = await run(fan.seen[0]);
        assert.equal(plan["Tuples Inserted"], 5, "one recent unprocessed event for each subscriber, excluding the expired event");
        // A keyed lookup touches a few pages per pair. Scanning a subscriber's entire history per event takes millions.
        assert.ok(buffers(plan) < 4000 * 5 * 16, `fan-out read ${buffers(plan)} buffers for 20,000 pairs`);
      });

      await client.query("reset role; analyze base.cm__orders; analyze base.cm__outbox");
      await client.query(`set local role ${role}`);
      await ctx.test("a small email batch uses the order key even under RLS", async () => {
        const plan = await run(email.seen[0]);
        const claimed = await client.query("select payload ->> 'id' as id from base.cm__outbox where attempts = 1 order by id");
        assert.deepEqual(claimed.rows.map((row) => row.id), ["1", "3", "4", "5"], "a pending order waits and a recently updated old order qualifies");
        const orders = nodes(plan).filter((n) => n["Relation Name"] === "cm__orders");
        assert.ok(orders.length && orders.every((n) => n["Index Name"] === "cm__orders_org_id_legacy_id_key"),
          `order eligibility scans: ${orders.map((n) => n["Index Name"] ?? n["Node Type"])}`);
      });
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  test("the webhook delivery claim's literal predicate lets cm__webhook_deliveries_tryable_ix serve it, generic plan included", async () => {
    const { db, seen } = capture(/with picked as/);
    await deliverWebhooks(db, { key: "k", allowInsecure: true, fetch: async () => new Response("ok"), onlyOrgId: orgA });
    assert.equal(seen.length, 1);
    // Verify the legacy index still applies before 0848, even on an empty table.
    const plan = (await explain(seen[0], { generic: true, noSeqScan: true, withoutWebhookOrgIndex: true })).Plan;
    assert.ok(nodes(plan).some((n) => n["Index Name"] === "cm__webhook_deliveries_tryable_ix"), JSON.stringify(nodes(plan).map((n) => [n["Node Type"], n["Relation Name"], n["Index Name"]])));
  });

  test("shared claims rank 40 of 20,015 due rows per queue and lock only the batch", async () => {
    const { db, seen } = capture(/with picked as/);
    await deliverOutbox(db, storefront());
    await deliverEmails(db, emailDeps());
    // The webhook claim at the inline batch (25, deliverWebhooksInBackground's INLINE_BATCH): the cron drain's BATCH is larger, and every bound below scales with it.
    await deliverWebhooks(db, { key: "k", allowInsecure: true, fetch: async () => new Response("ok") }, { limit: 25 });
    assert.equal(seen.length, 3);
    const orgs = [orgA, orgB, (await seedShop(t.db)).orgId, (await seedShop(t.db)).orgId];
    // The first shop already has 25 due emails and storefront notifications. Top them up to 20,000.
    await t.pool.query(`
      insert into base.cm__outbox (org_id, id, topic, payload, created_at, next_attempt_at)
      select org, gen_random_uuid(), topic, '{}', due, due
      from unnest($1::uuid[]) with ordinality as shops(org, n)
      cross join unnest(array['products/update', 'customer_invites/create', 'fulfillment_orders/moved']) topic
      cross join lateral generate_series(1, case when n > 1 then 5 when topic = 'fulfillment_orders/moved' then 20000 else 19975 end)
      cross join lateral (select now() - case when n = 1 then interval '2 seconds' else interval '1 second' end as due) times`, [orgs]);
    await t.pool.query(`
      insert into base.cm__webhook_subscriptions (org_id, id, legacy_id, topic, callback_url)
      select org, gen_random_uuid(), 2, 'fulfillment_orders/moved', 'https://hook.example/moved'
      from unnest($1::uuid[]) org`, [orgs]);
    await t.pool.query(`
      insert into base.cm__webhook_deliveries (org_id, subscription_id, outbox_id, attempts, next_attempt_at)
      select s.org_id, s.id, gen_random_uuid(), 9, now()
      from base.cm__webhook_subscriptions s, generate_series(1, 20000) where s.topic = 'orders/paid'
      union all
      select s.org_id, s.id, o.id, 0, o.next_attempt_at
      from base.cm__webhook_subscriptions s join base.cm__outbox o on o.org_id = s.org_id and o.topic = s.topic
      where s.topic = 'fulfillment_orders/moved' and o.created_at > now() - interval '5 minutes'`);
    // Each shared claim's own indexes. The per-shop probe must read one of them, never the global pending queue.
    const queues = [
      { claim: "deliverOutbox(*)", indexes: ["cm__outbox_storefront_claim_ix"] },
      { claim: "deliverEmails(*)", indexes: ["cm__outbox_email_org_claim_ix", "cm__outbox_email_claim_ix"] },
      { claim: "deliverWebhooks(*)", indexes: [WEBHOOK_ORG_INDEX, "cm__webhook_deliveries_tryable_ix"] },
    ];
    // The probe's shape is what keeps it on those indexes (claim.ts). Plain `org_id = active_orgs.org_id` lets the planner drop org_id from
    // the sort and walk cm__outbox_pending_ix once per shop, but only on some ANALYZE samples, so the plans alone catch it intermittently.
    for (const [i, query] of seen.entries()) {
      const text = flat(query.sql);
      assert.ok(text.includes("where org_id = any(array[active_orgs.org_id]) and"), `${queues[i].claim} filters the per-shop probe with a singleton any`);
      assert.match(text, /order by org_id, next_attempt_at, created_at, (id|subscription_id, outbox_id) limit \$\d+ \) available/,
        `${queues[i].claim} sorts the per-shop probe on org_id first`);
      assert.ok(!text.includes("org_id = active_orgs.org_id"), `${queues[i].claim} has no plain-equality probe`);
    }
    const rows = (n: Node) => n["Actual Rows"]! * n["Actual Loops"]!;
    // ANALYZE samples at random, and the regressed plan appeared on some samples only. Plan each claim on several fresh samples.
    for (let round = 1; round <= PLAN_ROUNDS; round++) {
      await t.pool.query("analyze base.cm__outbox");
      await t.pool.query("analyze base.cm__webhook_deliveries");
      for (const [i, query] of seen.entries()) {
        const { claim, indexes } = queues[i];
        const { Plan: plan, "Execution Time": ms } = await explain(query);
        const steps = nodes(plan);
        const scans = steps.filter(n => n["Node Type"].includes("Scan") &&
          ["cm__outbox", "cm__webhook_deliveries"].includes(n["Relation Name"]!));
        const where = `${claim}, ANALYZE round ${round}: ${JSON.stringify(scans.map(n => [n["Node Type"], n["Relation Name"], n["Index Name"], rows(n)]))}`;
        assert.ok(!scans.some(n => n["Node Type"] === "Seq Scan"), `${where} never scans a queue sequentially`);
        // A branch the executor never starts (loops 0) reads nothing.
        assert.ok(!steps.some(n => n["Index Name"] === "cm__outbox_pending_ix" && n["Actual Loops"]), `${where} never reads cm__outbox_pending_ix`);
        // EXPLAIN averages rows over loops. Count rejected rows as well as returned ones.
        const scanned = scans.reduce((sum, n) => sum + rows(n) +
          ((n["Rows Removed by Filter"] ?? 0) + (n["Rows Removed by Index Recheck"] ?? 0)) * n["Actual Loops"]!, 0);
        const ranked = steps.filter(n => n["Node Type"] === "WindowAgg").reduce((sum, n) => sum + rows(n), 0);
        const locks = steps.filter(n => n["Node Type"] === "LockRows").reduce((sum, n) => sum + rows(n), 0);
        assert.ok(scans.some(n => indexes.includes(n["Index Name"]!) && rows(n) === 40), `${where} reads 25 + 5 + 5 + 5 candidates from ${indexes.join(" or ")}`);
        assert.ok(scanned <= 200, `${where} scanned ${scanned} queue rows`);
        assert.equal(ranked, 40, where);
        assert.equal(locks, 25, where);
        assert.ok(pickBuffers(plan) <= PICK_BUFFERS, `${where} read ${pickBuffers(plan)} buffers to pick`);
        console.log(JSON.stringify({ claim, round, scanned, ranked, locks, pickBuffers: pickBuffers(plan), buffers: buffers(plan), ms }));
      }
    }
    for (const [i, query] of seen.entries()) {
      const { claim } = queues[i];
      // Hold the first claim open so the second must skip its locks, even on a fast machine.
      const first = await t.pool.connect();
      try {
        await first.query("begin");
        const batch = await first.query(query.sql, query.params);
        assert.deepEqual(orgs.map(org => batch.rows.filter(row => row.org_id === org).length), [10, 5, 5, 5]);
        const second = await explain(query);
        assert.equal(second.Plan["Actual Rows"], 25, `${claim} fills the second batch despite 25 locks`);
      } finally {
        await first.query("rollback");
        first.release();
      }
    }
  });
});

// ---- coalescing -------------------------------------------------------------------------------

describe("3. a burst of background asks runs one drain that empties the queue", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("claimdrain"); });
  after(async () => { await t?.drop(); });

  /** `t.db`, counting the claim statements sent through it (and failing them while `fail` is set). */
  function counting() {
    const state = { claims: 0, fail: false };
    const db = new Proxy(t.db as Json, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== "execute") return typeof value === "function" ? value.bind(target) : value;
        return async (query: SQL) => {
          if (/with picked as/.test(textOf(query).sql)) {
            state.claims++;
            if (state.fail) throw new Error("database is down");
          }
          return target.execute(query);
        };
      },
    }) as Db;
    return { db, state };
  }
  const queue = (orgId: string, topic: string, n: number) => t.pool.query(`
    insert into base.cm__outbox (org_id, id, topic, payload, email_recipient, created_at, next_attempt_at)
    select $1::uuid, gen_random_uuid(), $2, jsonb_build_object('id', i, 'topic', 'orders/paid', 'address', 'https://x.example', 'reason', 'r'), $3, now() - interval '1 minute', now() - interval '1 minute'
    from generate_series(1, $4::int) i`, [orgId, topic, topic === "staff_notifications/webhook_removed" ? "staff@shop.example" : null, n]);
  const pendingOf = async (orgId: string, topic: string) => (await t.pool.query(
    "select count(*) filter (where delivered_at is null)::int as pending, count(*) filter (where attempts <> 1)::int as retried from base.cm__outbox where org_id = $1 and topic = $2", [orgId, topic])).rows[0];

  test("emails: 100 asks, 60 rows, each sent once in a few claims; settleBackgroundEmails waits for the last", async () => {
    const { orgId } = await seedShop(t.db);
    await t.pool.query("update base.cm__shops set staff_notification_addresses = '{staff@shop.example}' where org_id = $1", [orgId]);
    await queue(orgId, "staff_notifications/webhook_removed", 60);
    const sent: string[] = [];
    const transport: EmailTransport = { name: "recording", async send(_m: EmailMessage, key: string) { await new Promise((r) => setTimeout(r, 5)); sent.push(key); } };
    const deps: EmailDeps = { from: "Shop <orders@shop.example>", transport, allowedRecipients: null, publicUrl: "http://archway.test", onlyOrgId: orgId };
    const { db, state } = counting();
    const jobs = Array.from({ length: 100 }, () => deliverEmailsInBackground(db, deps));
    assert.equal(new Set(jobs).size, 1, "every ask shares the one drain");
    await settleBackgroundEmails();
    assert.equal(sent.length, 60);
    assert.equal(new Set(sent).size, 60, "no row was sent twice");
    assert.deepEqual(await pendingOf(orgId, "staff_notifications/webhook_removed"), { pending: 0, retried: 0 });
    assert.ok(state.claims <= 6, `${state.claims} claims for 100 asks`);
  });

  test("storefront: 100 asks, 60 rows, each posted once in a few claims; settleBackgroundDeliveries waits for the last", async () => {
    const { orgId } = await seedShop(t.db);
    await queue(orgId, "products/update", 60);
    const posted: string[] = [];
    const config: OutboxConfig = { url: "https://shop.example/hook", secret: "s", shopDomain: "shop.example", onlyOrgId: orgId,
      fetch: async (_u, init) => { await new Promise((r) => setTimeout(r, 5)); posted.push(String((init?.headers as Record<string, string>)["x-shopify-webhook-id"])); return new Response("ok"); } };
    const { db, state } = counting();
    for (let i = 0; i < 100; i++) deliverInBackground(db, config);
    await settleBackgroundDeliveries();
    assert.equal(posted.length, 60);
    assert.equal(new Set(posted).size, 60);
    assert.deepEqual(await pendingOf(orgId, "products/update"), { pending: 0, retried: 0 });
    assert.ok(state.claims <= 6, `${state.claims} claims for 100 asks`);
  });

  test("webhooks: 100 asks, 60 deliveries, each posted once in a few claims; settleWebhookDeliveries waits for the last", async () => {
    const { orgId } = await seedShop(t.db);
    await t.pool.query(`insert into base.cm__webhook_subscriptions (org_id, id, legacy_id, topic, callback_url, created_at) values ($1, $2, 1, 'fulfillment_orders/moved', 'https://hook.example/moved', now() - interval '1 hour')`, [orgId, randomUUIDv7()]);
    await queue(orgId, "fulfillment_orders/moved", 60);
    const posted: string[] = [];
    const config: EventsConfig = { key: "k", allowInsecure: true, onlyOrgId: orgId,
      fetch: async (_u, init) => { await new Promise((r) => setTimeout(r, 5)); posted.push(String((init?.headers as Record<string, string>)["x-shopify-webhook-id"])); return new Response("ok"); } };
    const { db, state } = counting();
    for (let i = 0; i < 100; i++) deliverWebhooksInBackground(db, config);
    await settleWebhookDeliveries();
    assert.equal(posted.length, 60);
    assert.equal(new Set(posted).size, 60);
    const { rows: [d] } = await t.pool.query("select count(*)::int as n, count(*) filter (where delivered_at is null)::int as pending, count(*) filter (where attempts <> 1)::int as retried from base.cm__webhook_deliveries where org_id = $1", [orgId]);
    assert.deepEqual(d, { n: 60, pending: 0, retried: 0 });
    assert.ok(state.claims <= 6, `${state.claims} claims for 100 asks`);
  });

  test("two configs on one database never share a drain: each runs, and settle waits for both", async () => {
    const { orgId } = await seedShop(t.db);
    await queue(orgId, "products/update", 30);
    const byConfig = { a: 0, b: 0 };
    const make = (k: "a" | "b"): OutboxConfig => ({ url: `https://${k}.example/hook`, secret: "s", shopDomain: "shop.example", onlyOrgId: orgId,
      fetch: async () => { await new Promise((r) => setTimeout(r, 5)); byConfig[k]++; return new Response("ok"); } });
    const { db, state } = counting();
    deliverInBackground(db, make("a"));
    deliverInBackground(db, make("b"));
    await settleBackgroundDeliveries();
    assert.ok(state.claims >= 2, "both configs claimed");
    assert.equal(byConfig.a + byConfig.b, 30, "every row went out once, through one config or the other");
    assert.deepEqual(await pendingOf(orgId, "products/update"), { pending: 0, retried: 0 });
  });

  test("a claim that throws is logged and ends the drain: no retry loop against a database that is down", async () => {
    const { orgId } = await seedShop(t.db);
    const { db, state } = counting();
    state.fail = true;
    const config: OutboxConfig = { url: "https://shop.example/hook", secret: "s", shopDomain: "shop.example", onlyOrgId: orgId, fetch: async () => new Response("ok") };
    for (let i = 0; i < 50; i++) deliverInBackground(db, config);
    await settleBackgroundDeliveries();
    assert.equal(state.claims, 1);
    // And the next ask starts a fresh drain.
    state.fail = false;
    deliverInBackground(db, config);
    await settleBackgroundDeliveries();
    assert.equal(state.claims, 2);
  });

  test("a backlog deeper than one ask's cap is left for the cron route after MAX_INLINE_BATCHES claims", async () => {
    const { orgId } = await seedShop(t.db);
    await queue(orgId, "products/update", 25 * MAX_INLINE_BATCHES + 10);
    const config: OutboxConfig = { url: "https://shop.example/hook", secret: "s", shopDomain: "shop.example", onlyOrgId: orgId, fetch: async () => new Response("ok") };
    const { db, state } = counting();
    deliverInBackground(db, config);
    await settleBackgroundDeliveries();
    assert.equal(state.claims, MAX_INLINE_BATCHES);
    assert.equal((await pendingOf(orgId, "products/update")).pending, 10);
  });
});


// ---- one hot shop -----------------------------------------------------------------------------

describe("4. shared claims on one hot shop never cap below the batch", () => {
  const LIMIT = 25;
  const DUE = 100;
  const CLAIMERS = 4;
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let orgId: string;
  const now = new Date();
  const fetch: typeof globalThis.fetch = async () => new Response("ok");
  const transport: EmailTransport = { name: "recording", async send() {} };

  before(async () => {
    t = await testDatabase("claimhot");
    orgId = (await seedShop(t.db)).orgId;
    await t.pool.query("update base.cm__shops set staff_notification_addresses = '{staff@shop.example}' where org_id = $1", [orgId]);
    const subId = randomUUIDv7();
    await t.pool.query(`insert into base.cm__webhook_subscriptions (org_id, id, legacy_id, topic, callback_url, created_at)
      values ($1, $2, 1, 'fulfillment_orders/moved', 'https://hook.example/moved', $3::timestamptz - interval '1 hour')`, [orgId, subId, now]);
    // 100 due rows for each queue, all for this one shop.
    await t.pool.query(`
      insert into base.cm__outbox (org_id, id, topic, payload, email_recipient, created_at, next_attempt_at)
      select $1::uuid, gen_random_uuid(), topic, jsonb_build_object('id', i, 'topic', 'orders/paid', 'address', 'https://x.example', 'reason', 'r'),
        case when topic = 'staff_notifications/webhook_removed' then 'staff@shop.example' end, due, due
      from generate_series(1, $3::int) i
      cross join unnest(array['products/update', 'staff_notifications/webhook_removed', 'fulfillment_orders/moved']) topic
      cross join lateral (select $2::timestamptz - interval '1 second' - interval '1 millisecond' * i as due) times`, [orgId, now, DUE]);
    assert.equal(await fanOut(t.db, now), DUE);
    await t.pool.query(`update base.cm__webhook_deliveries d set next_attempt_at = o.next_attempt_at, created_at = o.created_at
      from base.cm__outbox o where d.org_id = o.org_id and d.outbox_id = o.id`);
    // Historical non-due deliveries keep cm__webhook_deliveries above a 2-page table so the planner picks the partial claim index as in production.
    await t.pool.query(`insert into base.cm__webhook_deliveries (org_id, subscription_id, outbox_id, attempts, next_attempt_at, delivered_at)
      select $1::uuid, $2::uuid, gen_random_uuid(), 1, $3::timestamptz - interval '1 hour', $3::timestamptz - interval '1 hour'
      from generate_series(1, 2000)`, [orgId, subId, now]);
    await t.pool.query("analyze base.cm__outbox; analyze base.cm__webhook_deliveries; analyze base.cm__webhook_subscriptions; analyze base.cm__app_installations; analyze base.cm__apps");
  });
  after(async () => { await t?.drop(); });

  /** The claim statement a shared (not shop-bound) `run` sends, captured unrun. */
  async function claimOf(run: (db: Db) => Promise<unknown>) {
    const seen: { sql: string; params: unknown[] }[] = [];
    const db = new Proxy(t.db as Json, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== "execute") return typeof value === "function" ? value.bind(target) : value;
        return async (query: SQL) => {
          const q = textOf(query);
          if (/with picked as/.test(q.sql)) { seen.push(q); return { rows: [], rowCount: 0 }; }
          return target.execute(query);
        };
      },
    }) as Db;
    await run(db);
    assert.equal(seen.length, 1);
    return seen[0];
  }

  const queues = [
    { claim: "deliverOutbox(*)", index: "cm__outbox_storefront_claim_ix", key: (r: Json) => r.id,
      run: (db: Db) => deliverOutbox(db, { url: "https://shop.example/hook", secret: "s", shopDomain: "shop.example", fetch }, { limit: LIMIT, now }) },
    { claim: "deliverEmails(*)", index: "cm__outbox_email_org_claim_ix", key: (r: Json) => r.id,
      run: (db: Db) => deliverEmails(db, { from: "Shop <orders@shop.example>", transport, allowedRecipients: null, publicUrl: "http://archway.test" }, { limit: LIMIT, now }) },
    { claim: "deliverWebhooks(*)", index: WEBHOOK_ORG_INDEX, key: (r: Json) => `${r.subscription_id}/${r.outbox_id}`,
      run: (db: Db) => deliverWebhooks(db, { key: "k", allowInsecure: true, fetch }, { limit: LIMIT, now }) },
  ];

  for (const { claim, index, key, run } of queues) {
    test(`${claim}: ${CLAIMERS} overlapping claims of ${LIMIT} over ${DUE} due rows take ${LIMIT} each, every row once`, async () => {
      const query = await claimOf(run);

      // Four claimers at once, each holding its locks until all four have claimed.
      const clients = await Promise.all(Array.from({ length: CLAIMERS }, () => t.pool.connect()));
      try {
        await Promise.all(clients.map((c) => c.query("begin")));
        const batches = await Promise.all(clients.map((c) => c.query(query.sql, query.params)));
        assert.deepEqual(batches.map((b) => b.rowCount), Array(CLAIMERS).fill(LIMIT), `${claim}: each claimer fills its batch`);
        const keys = batches.flatMap((b) => b.rows.map(key));
        assert.equal(keys.length, DUE);
        assert.equal(new Set(keys).size, DUE, `${claim}: no row claimed twice, none left behind`);
        assert.ok(batches.every((b) => b.rows.every((r) => r.org_id === orgId)));
      } finally {
        await Promise.all(clients.map((c) => c.query("rollback")));
        for (const c of clients) c.release();
      }

      // The plan, in a transaction rolled back: the single-shop branch locks off the shop's claim index.
      const client = await t.pool.connect();
      let plan: Node;
      try {
        await client.query("begin");
        const { rows } = await client.query(`explain (analyze, buffers, format json) ${query.sql}`, query.params);
        plan = rows[0]["QUERY PLAN"][0].Plan;
      } finally {
        await client.query("rollback");
        client.release();
      }
      // The pick, not the UPDATE that joins its 25 rows back to a table this small.
      const picked = nodes(plan).find((n) => n["Subplan Name"] === "CTE picked");
      assert.ok(picked, "the claim picks its rows in a CTE");
      const steps = nodes(picked);
      const ran = (n: Node) => (n["Actual Loops"] ?? 0) > 0;
      const scans = steps.filter((n) => n["Node Type"].includes("Scan") && ["cm__outbox", "cm__webhook_deliveries"].includes(n["Relation Name"]!));
      const where = `${claim}: ${JSON.stringify(scans.map((n) => [n["Node Type"], n["Index Name"], n["Actual Rows"], n["Actual Loops"]]))}`;
      // The multi-shop branch never starts here (loops 0); section 2 holds its plan at 20,015 rows.
      assert.ok(!scans.some((n) => n["Node Type"] === "Seq Scan" && ran(n)), `${where} never scans a queue sequentially`);
      assert.ok(!steps.some((n) => n["Index Name"] === "cm__outbox_pending_ix" && ran(n)), `${where} never reads cm__outbox_pending_ix`);
      assert.ok(scans.some((n) => n["Index Name"] === index && ran(n) && n["Actual Rows"]! * n["Actual Loops"]! === LIMIT), `${where} locks ${LIMIT} rows off ${index}`);
      assert.ok(!steps.some((n) => n["Node Type"] === "WindowAgg" && ran(n)), `${where} ranks nothing for one shop`);
      assert.equal(steps.filter((n) => n["Node Type"] === "LockRows" && ran(n)).reduce((sum, n) => sum + n["Actual Rows"]! * n["Actual Loops"]!, 0), LIMIT, where);
      console.log(JSON.stringify({ claim, index, pickBuffers: (picked["Shared Hit Blocks"] ?? 0) + (picked["Shared Read Blocks"] ?? 0) }));
    });
  }
});
