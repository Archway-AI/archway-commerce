// The 0623 backfill runs in batches that each commit, labels every row, can be run again, and leaves the indexes valid. Real Postgres.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { runMigrationFile } from "./migration-sql.ts";

describe("the 0623 backfill", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("b9backfill"); });
  after(async () => { await w.done(); });

  test("labels more than one batch of rows that have no label, with their addresses, and a second run changes nothing", async () => {
    const email = "backfill.person@example.test";
    const made = await w.ok("POST", "/customers", { email, firstName: "Backfillperson" }, 201);
    const customerId = String(made.customer?.id ?? made.id);
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email });
    await w.ok("PATCH", `/orders/${order.number}`, { note: "a note" });
    const sql = readFileSync(new URL("../../db/0623_subject_customer_ids.sql", import.meta.url), "utf8");
    const client = new pg.Client({ connectionString: w.t.url });
    await client.connect();
    try {
      // 4500 more events and requests as an older database holds them: written without the trigger, so with no label.
      await client.query("set session_replication_role = replica");
      await client.query(`insert into base.cm__outbox (org_id, id, topic, payload, delivered_at)
        select t.org_id, gen_random_uuid(), t.topic, t.payload, now()
        from (select * from base.cm__outbox where topic = 'orders/updated' and payload ->> 'email' = $1 limit 1) t, generate_series(1, 4500)`, [email]);
      await client.query(`insert into base.cm__gov_requests select (jsonb_populate_record(null::base.cm__gov_requests, to_jsonb(t) || jsonb_build_object('id', gen_random_uuid(), 'idempotency_key', 'bf-' || i))).*
        from (select * from base.cm__gov_requests where subject_customer_ids @> array[$1::uuid] limit 1) t, generate_series(1, 4500) i`, [customerId]);
      await client.query("update base.cm__outbox set subject_customer_ids = null, subject_emails = null; update base.cm__gov_requests set subject_customer_ids = null, subject_emails = null");
      await client.query("set session_replication_role = origin");
      const unlabelled = async () => (await client.query("select (select count(*)::int from base.cm__outbox where subject_emails is null) ob, (select count(*)::int from base.cm__gov_requests where subject_emails is null) r")).rows[0];
      const before = await unlabelled();
      assert.ok(before.ob > 4500 && before.r > 4500, JSON.stringify(before));
      await runMigrationFile(client, sql);
      assert.deepEqual(await unlabelled(), { ob: 0, r: 0 });
      const copies = (await client.query("select count(*)::int n from base.cm__outbox where topic = 'orders/updated' and subject_customer_ids @> array[$1::uuid] and subject_emails @> array[$2::text]", [customerId, email])).rows[0].n;
      assert.ok(copies >= 4500, `the copies carry the customer and the address: ${copies}`);
      const requests = (await client.query("select count(*)::int n from base.cm__gov_requests where subject_customer_ids @> array[$1::uuid]", [customerId])).rows[0].n;
      assert.ok(requests >= 4500, `requests: ${requests}`);
      // Running it again changes no row and leaves no half-built or invalid index.
      const snapshot = async () => (await client.query("select md5(string_agg(id::text || coalesce(subject_customer_ids::text, '') || coalesce(subject_emails::text, ''), ',' order by id)) h from base.cm__outbox")).rows[0].h;
      const first = await snapshot();
      await runMigrationFile(client, sql);
      assert.equal(await snapshot(), first);
      const bad = (await client.query(`select c.relname from pg_index i join pg_class c on c.oid = i.indexrelid join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'base' and c.relname in ('cm__outbox_subjects_gin', 'cm__gov_requests_subjects_gin', 'cm__outbox_subject_emails_gin', 'cm__gov_requests_subject_emails_gin') and (not i.indisvalid or not i.indisready)`)).rows;
      assert.deepEqual(bad, []);
      const procs = (await client.query("select 1 from pg_proc where proname = 'cm_backfill_subjects'")).rowCount;
      assert.equal(procs, 0, "the procedure is dropped");
    } finally { await client.end(); }
  });

  test("the lookups erasure makes by subject and by address can use their indexes", async () => {
    const client = new pg.Client({ connectionString: w.t.url });
    await client.connect();
    try {
      await client.query("analyze base.cm__outbox, base.cm__gov_requests");
      await client.query("set enable_seqscan = off");
      const plan = async (q: string) => (await client.query(`explain ${q}`)).rows.map((r) => r["QUERY PLAN"]).join("\n");
      const org = w.shop.orgId;
      const probes: Array<[string, string]> = [
        [`select id from base.cm__outbox where org_id = '${org}' and subject_customer_ids && array['00000000-0000-0000-0000-000000000001'::uuid]`, "cm__outbox_subjects_gin"],
        [`select id from base.cm__outbox where org_id = '${org}' and subject_emails && array['a@example.test']`, "cm__outbox_subject_emails_gin"],
        [`select id from base.cm__gov_requests where org_id = '${org}' and subject_customer_ids && array['00000000-0000-0000-0000-000000000001'::uuid]`, "cm__gov_requests_subjects_gin"],
      ];
      for (const [q, index] of probes) assert.match(await plan(q), new RegExp(index), q);
      // (On this near-empty table the planner prefers the status index for the requests' address lookup; the index exists, is valid and is a GIN on the column.)
      const def = (await client.query("select indexdef from pg_indexes where schemaname = 'base' and indexname = 'cm__gov_requests_subject_emails_gin'")).rows[0]?.indexdef;
      assert.match(def, /USING gin \(subject_emails\)/);
    } finally { await client.end(); }
  });
});
