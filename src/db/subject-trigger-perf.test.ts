// SCALE-SUBJECT-TRIGGER1 (db/0811, db/0861): the subject labels are the same as db/0623's, at a fraction of the cost. The 0623 functions are installed beside 0811's in a schema of their own
// (cm0623), each row is written twice, once under each trigger, and the two labels must be identical. Then the same 1,000 outbox inserts and 500 request writes are timed and counted
// under each. Real Postgres.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { beginCheckout, deliver, fakeDeps, FakeStripe, seedShop, sessionObject, stripeEvent, testApp } from "../checkout/test-support.ts";
import { restrictedTestDatabase } from "./rls-test-support.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

const DB = new URL("../../db/", import.meta.url);
const NAMES = ["cm_json_emails", "cm_subject_tiers", "cm_subject_customers", "cm_subject_owner", "cm_outbox_labels", "cm_outbox_subjects", "cm_gov_request_subjects"];
const DEFINES = new RegExp(`FUNCTION\\s+base\\.(cm_subject_scan|${NAMES.join("|")})\\s*\\(`, "i");
const pause = () => new Promise((r) => setTimeout(r, 25));
const idOf = (r: any) => String(r.customer?.id ?? r.id);

/** db/0623's functions, renamed into cm0623 and calling each other there. The unchanged cm_about_shop and cm_email_holder_at are shared. */
function baselineSql(): string {
  const sql = readFileSync(new URL("0623_subject_customer_ids.sql", DB), "utf8");
  const defs = [...sql.matchAll(new RegExp(`CREATE OR REPLACE FUNCTION base\\.(?:${NAMES.join("|")})\\([\\s\\S]*?\\$fn\\$[\\s\\S]*?\\$fn\\$`, "g"))].map((m) => m[0]);
  assert.equal(defs.length, NAMES.length, "0623 defines each function once");
  const rename = new RegExp(`base\\.(${NAMES.join("|")})\\b`, "g");
  return ["create schema if not exists cm0623", ...defs.map((s) => s.replace(rename, "cm0623.$1"))].join(";\n") + ";";
}

/** A replayed event's payload, with the keys a partial unique index holds once per event (a refund, an abandoned cart) made unique. They name no customer. */
const replayed = (salt: string) => `case when jsonb_typeof(x.payload) = 'object' then x.payload || (select coalesce(jsonb_object_agg(k, (x.payload ->> k) || '/' || ${salt}), '{}')
  from unnest(array['stripeRefundId', 'refundId', 'cartId']) k where x.payload ? k) else x.payload end`;

type Variant = "cm0623" | "base";
const useTriggers = (c: pg.Client, schema: Variant) => c.query(`
  create or replace trigger cm__outbox_subjects before insert or update of payload on base.cm__outbox for each row execute function ${schema}.cm_outbox_subjects();
  create or replace trigger cm__gov_requests_subjects before insert or update of params, outcome, execution_result on base.cm__gov_requests for each row execute function ${schema}.cm_gov_request_subjects()`);

type Label = { ids: string[] | null; owner: string | null; emails: string[] | null };
const labels = async (c: pg.Client, table: "cm__outbox" | "cm__gov_requests", ids: string[]) => new Map<string, Label>((await c.query(
  `select id::text, subject_customer_ids::text[] ids, subject_owner_id::text owner, subject_emails emails from base.${table} where id = any ($1::uuid[])`, [ids])).rows.map((r) => [r.id, { ids: r.ids, owner: r.owner, emails: r.emails }]));

describe("SCALE-SUBJECT-TRIGGER1: db/0811 labels rows exactly as db/0623 did", () => {
  let w: OrderWorld;
  let c: pg.Client;
  let org: string;
  const people: Record<string, string> = {};
  const refs: Record<string, any> = {};

  before(async () => {
    w = await orderWorld("subjtrig");
    org = w.shop.orgId;
    // Customers, one of whom changes address (so an address's holder depends on when), orders with fulfilments and a refund, a draft for a customer.
    for (const [k, email] of [["ann", "Ann.Subject@Example.test"], ["bob", "bob.subject@example.test"], ["cat", "cat.subject@example.test"], ["mover", "mover.old@example.test"]]) {
      people[k] = idOf(await w.ok("POST", "/customers", { email, firstName: k.toUpperCase() + "subj" }, 201));
    }
    await pause();
    const mover = (await w.admin("GET", `/customers/${people.mover}`)).json;
    await w.ok("PATCH", `/customers/${people.mover}`, { expectedVersion: mover.version, email: "mover.new@example.test" });
    await pause();
    people.taker = idOf(await w.ok("POST", "/customers", { email: "mover.old@example.test", firstName: "Takersubj" }, 201));
    const orders = [];
    for (let i = 0; i < 12; i++) orders.push(await w.place([{ variant: w.shop.B, quantity: 1 + (i % 3) }], { email: i % 3 === 0 ? "ann.subject@example.test" : `buyer.subj${i}@example.test` }));
    for (const o of orders.slice(0, 6)) await w.ok("POST", `/orders/${o.number}/fulfillments`, {}, 201);
    assert.equal((await w.admin("POST", `/orders/${orders[1].id}/refunds`, { amountMinor: 100, reason: "Goodwill" })).status, 201);
    const draft = (await w.ok("POST", "/draft-orders", { customerId: people.bob, email: "bob.subject@example.test", lines: [{ title: "subj line", quantity: 1, priceMinor: 700 }] }, 201)).draftOrder;
    c = new pg.Client({ connectionString: w.t.url });
    await c.connect();
    await c.query(baselineSql());
    const one = async (sql: string) => (await c.query(sql, [org])).rows[0];
    refs.order = await one("select id::text, legacy_id::text legacy, number::text, customer_id::text customer from base.cm__orders where org_id = $1 and customer_id is not null order by number limit 1");
    refs.order2 = await one("select id::text, legacy_id::text legacy, number::text, customer_id::text customer from base.cm__orders where org_id = $1 and customer_id is not null order by number desc limit 1");
    refs.fo = await one("select id::text, order_id::text from base.cm__fulfillment_orders where org_id = $1 limit 1");
    refs.fulfillment = await one("select id::text from base.cm__fulfillments where org_id = $1 limit 1");
    refs.draft = await one(`select id::text, legacy_id::text legacy from base.cm__draft_orders where org_id = $1 and id = '${draft.id}'`);
    refs.ann = await one(`select legacy_id::text legacy from base.cm__customers where org_id = $1 and id = '${people.ann}'`);
    // What the flows wrote, before the tests below add their own rows.
    refs.outbox = (await c.query("select topic, payload, email_recipient from base.cm__outbox where org_id = $1 order by created_at, id", [org])).rows;
    refs.requests = (await c.query("select id, action, params, outcome, execution_result, created_at from base.cm__gov_requests where org_id = $1 order by created_at, id", [org])).rows;
  });
  after(async () => {
    await c?.end();
    await w.done();
  });

  test("only db/0623, db/0811, db/0861 and db/0877 define the subject functions", () => {
    const others = readdirSync(DB).filter((f) => /^\d{4}_.*\.sql$/.test(f) && !f.startsWith("0623_") && !f.startsWith("0811_") && !f.startsWith("0861_") && !f.startsWith("0877_"))
      .filter((f) => DEFINES.test(readFileSync(new URL(f, DB), "utf8")));
    assert.deepEqual(others, []);
  });

  /** Documents that exercise each tier, each key kind, conflicts, nested and camelCase addresses, and the shapes that name nobody. */
  const documents = () => {
    const { order, order2, fo, fulfillment, draft, ann } = refs;
    return [
      { customer: { id: people.ann, email: "ann.subject@example.test" }, email: "ann.subject@example.test" },
      { customer_id: Number(ann.legacy) },
      { customer: { id: ann.legacy } },
      { id: Number(order.legacy), email: "  BUYER.SUBJ1@example.test ", line_items: [{ id: 1, title: "x" }] },
      { order_id: order.legacy, note: `free text ${people.bob} bob.subject@example.test` },
      { order: { id: order2.legacy } },
      { idOrNumber: order.number },
      { idOrNumber: order.legacy },
      { idOrNumber: "0000000" },
      { fulfillment_order: { id: fo.id, order_id: order.legacy } },
      { original_fulfillment_order: { order_id: order2.legacy }, fulfillmentId: fulfillment.id },
      { id: draft.legacy, email: "bob.subject@example.test" },
      { draftOrder: { id: draft.id, customerId: people.bob } },
      { a: people.ann.toUpperCase(), b: [people.bob, { c: people.cat }] },
      { customer: { id: people.ann }, order_id: order2.legacy },
      { order_id: order.legacy, customer: { id: people.bob } },
      { contactEmail: "cat.subject@example.test", nested: [{ shipping_email: "bob.subject@example.test" }, { buyerEmail: "nobody.subj@example.test" }] },
      { email: "mover.old@example.test" },
      { email: "mover.new@example.test", other_email: "ann.subject@example.test" },
      { email: "ab" },
      { inventory_item_id: 77001, location_id: 88001, available: 4 },
      { id: 99887766, sku: "SKU-1" },
      { email: "nobody.subj@example.test", id: randomUUID() },
      [{ email: "ann.subject@example.test" }, { customer_id: ann.legacy }],
      { list: ["ann.subject@example.test", 3, null, false, [[{ Email: "BOB.subject@example.test" }], "x"]], n: 1.5, t: true, z: null, o: {}, a: [], EMAIL: "cat.subject@example.test", eMail: "x@y.z" },
      ["bob.subject@example.test", [{ user_email: "ann.subject@example.test", id: people.cat }], 7, {}],
      {}, [], "a string", 42, true, null,
    ];
  };
  const TOPICS = ["orders/create", "orders/paid", "refunds/create", "customers/update", "draft_orders/create", "fulfillment_orders/order_routing_complete", "inventory_levels/update", "shop/update"];

  test("the helper functions return the same customers, owner and tiers for every document, topic, moment and backfill flag", async () => {
    const docs = documents();
    const at = ["now()", "now() - interval '1 hour'", "'2000-01-01'::timestamptz"];
    const { rows } = await c.query(`
      with d as (select doc, ord from jsonb_array_elements($2::jsonb) with ordinality x(doc, ord)), tp as (select unnest($3::text[]) topic union all select null),
      at as (select unnest(array[${at.join(", ")}]) at), bf as (select unnest(array[false, true]) bf)
      select d.ord, tp.topic, at.at, bf.bf,
        cm0623.cm_subject_customers($1, tp.topic, d.doc, at.at, bf.bf)::text[] old_c, base.cm_subject_customers($1, tp.topic, d.doc, at.at, bf.bf)::text[] new_c,
        cm0623.cm_subject_owner($1, tp.topic, array[d.doc, '{"email": "cat.subject@example.test"}'], at.at, bf.bf)::text old_o,
        base.cm_subject_owner($1, tp.topic, array[d.doc, '{"email": "cat.subject@example.test"}'], at.at, bf.bf)::text new_o,
        (select array[to_jsonb(array(select unnest(t.t_customer) order by 1)), to_jsonb(array(select unnest(t.t_order) order by 1)), to_jsonb(array(select unnest(t.t_draft) order by 1)),
          to_jsonb(array(select unnest(t.t_record) order by 1)), to_jsonb(array(select unnest(t.t_email) order by 1))] from cm0623.cm_subject_tiers($1, tp.topic, d.doc, at.at, bf.bf) t) old_t,
        (select array[to_jsonb(array(select unnest(t.t_customer) order by 1)), to_jsonb(array(select unnest(t.t_order) order by 1)), to_jsonb(array(select unnest(t.t_draft) order by 1)),
          to_jsonb(array(select unnest(t.t_record) order by 1)), to_jsonb(array(select unnest(t.t_email) order by 1))] from base.cm_subject_tiers($1, tp.topic, d.doc, at.at, bf.bf) t) new_t,
        cm0623.cm_outbox_labels($1, tp.topic, d.doc, $4, at.at, bf.bf)::text[] old_l, base.cm_outbox_labels($1, tp.topic, d.doc, $4, at.at, bf.bf)::text[] new_l,
        cm0623.cm_json_emails(d.doc) old_e, base.cm_json_emails(d.doc) new_e
      from d, tp, at, bf`, [org, JSON.stringify(docs), TOPICS, people.cat]);
    assert.equal(rows.length, docs.length * (TOPICS.length + 1) * at.length * 2);
    let named = 0;
    for (const r of rows) {
      const where = JSON.stringify({ doc: docs[Number(r.ord) - 1], topic: r.topic, at: r.at, backfill: r.bf });
      assert.deepEqual(r.new_c, r.old_c, where);
      assert.equal(r.new_o, r.old_o, where);
      assert.deepEqual(r.new_t, r.old_t, where);
      assert.deepEqual(r.new_l, r.old_l, where);
      assert.deepEqual(r.new_e, r.old_e, where);
      if (r.old_c.length) named++;
    }
    assert.ok(named > rows.length / 3, `most documents name someone: ${named} of ${rows.length}`);
  });

  test("an outbox row is labelled the same on insert and on a payload update, for the events the flows wrote and for each document", async () => {
    const real: any[] = refs.outbox;
    assert.ok(new Set(real.map((r) => r.topic)).size >= 5, `the flows wrote several kinds of event: ${[...new Set(real.map((r) => r.topic))]}`);
    const rows = [
      ...real.map((r) => ({ topic: r.topic, payload: r.payload, rcpt: r.email_recipient })),
      ...documents().filter((d) => d !== null).flatMap((payload) => TOPICS.map((topic) => ({ topic, payload, rcpt: null as string | null }))),
      // A gift card email to a customer: the recipient is their id, added after the customers the payload names, even when it is one of them.
      { topic: "gift_cards/create", payload: { code: "GC1" }, rcpt: people.ann },
      { topic: "gift_cards/create", payload: { customer: { id: people.ann } }, rcpt: people.ann },
      { topic: "gift_cards/create", payload: { customer: { id: people.bob } }, rcpt: "not-a-uuid@example.test" },
      { topic: "shop/update", payload: { email: "ann.subject@example.test" }, rcpt: people.ann },
    ];
    const ids = { cm0623: rows.map(() => randomUUID()), base: rows.map(() => randomUUID()) };
    for (const v of ["cm0623", "base"] as const) {
      await useTriggers(c, v);
      await c.query(`insert into base.cm__outbox (org_id, id, topic, payload, email_recipient, delivered_at)
        select $1, x.id, x.topic, ${replayed("x.id")}, x.rcpt, now() from jsonb_to_recordset($2::jsonb) x(id uuid, topic text, payload jsonb, rcpt text)`,
      [org, JSON.stringify(rows.map((r, i) => ({ ...r, id: ids[v][i] })))]);
    }
    const check = async (stage: string) => {
      const [old, now] = [await labels(c, "cm__outbox", ids.cm0623), await labels(c, "cm__outbox", ids.base)];
      rows.forEach((r, i) => assert.deepEqual(now.get(ids.base[i]), old.get(ids.cm0623[i]), `${stage}: ${JSON.stringify(r)}`));
      return [...old.values()];
    };
    const inserted = await check("insert");
    assert.ok(inserted.some((l) => l.owner) && inserted.some((l) => l.ids!.length > 1 && !l.owner), "owners and conflicts are both covered");
    assert.ok(inserted.some((l) => l.ids!.length !== new Set(l.ids).size), "a recipient who is also named is kept twice, as 0623 keeps it");
    // An erasure scrubs the payload: the addresses follow it, who the row is about does not.
    for (const v of ["cm0623", "base"] as const) {
      await useTriggers(c, v);
      await c.query(`update base.cm__outbox set payload = case when jsonb_typeof(payload) = 'object' then payload - 'email' || '{"note": "scrubbed"}' else payload end where id = any ($1::uuid[])`, [ids[v]]);
    }
    await check("payload update");
    await useTriggers(c, "base");
  });

  test("a governed request is labelled the same on insert, on each update, when unchanged text is written again, and when labelled late (the backfill path)", async () => {
    const real: any[] = refs.requests;
    const template = real[0];
    assert.ok(template, "the flows wrote a governed request to copy");
    const docs = documents().filter((d) => d !== null);
    const late = `late.subj.${randomUUID().slice(0, 8)}@example.test`;
    type Step = { insert?: { params: unknown; outcome?: unknown; execution_result?: unknown; unlabelled?: boolean; created_at?: string }; set?: Record<string, unknown>; touch?: true };
    const scenarios: { action: string; steps: Step[] }[] = [
      ...real.flatMap((r) => [
        { action: r.action, steps: [{ insert: { params: r.params, outcome: r.outcome, execution_result: r.execution_result } }, { touch: true as const }] },
        { action: r.action, steps: [{ insert: { params: r.params } }, { set: { outcome: r.outcome } }, { set: { execution_result: r.execution_result } }, { touch: true as const }] },
        { action: r.action, steps: [{ insert: { params: r.params, outcome: r.outcome, execution_result: r.execution_result, unlabelled: true, created_at: r.created_at.toISOString() } }, { touch: true as const }] },
      ]),
      ...docs.map((d, i) => ({ action: "cm.order.update", steps: [{ insert: { params: d } }, { set: { outcome: docs[(i + 3) % docs.length] } },
        { set: { params: docs[(i + 7) % docs.length], execution_result: docs[(i + 11) % docs.length] } }] })),
      ...docs.map((d, i) => ({ action: "cm.customer.update", steps: [{ insert: { params: d, outcome: docs[(i + 5) % docs.length], execution_result: docs[(i + 9) % docs.length] } }, { touch: true as const }] })),
      // Labelled late, at the moment it was written: an address that changed hands since resolves to who held it then.
      { action: "cm.customer.update", steps: [{ insert: { params: { email: "mover.old@example.test" }, unlabelled: true, created_at: new Date(Date.now() - 3_600_000).toISOString() } }, { touch: true as const }] },
      { action: "cm.customer.update", steps: [{ insert: { params: { email: "mover.old@example.test" }, unlabelled: true, created_at: "2000-01-01T00:00:00Z" } }, { touch: true as const }] },
      // The first document that names anyone decides the owner: params naming two customers leaves no owner, whatever the outcome names.
      { action: "cm.order.update", steps: [{ insert: { params: { customer: { id: people.ann }, a: people.bob } } }, { set: { outcome: { customer: { id: people.cat } } } }] },
      { action: "cm.order.update", steps: [{ insert: { params: { sku: "none" } } }, { set: { outcome: { customer: { id: people.ann }, a: people.bob } } }, { set: { execution_result: { customer: { id: people.cat } } } }] },
      { action: "cm.order.update", steps: [{ insert: { params: { customer: { id: people.ann } } } }, { set: { outcome: { customer: { id: people.bob } } } }] },
      // Unchanged params that name someone only later (the address had no holder when written) give the owner on the next update; their customers are not added.
      { action: "cm.customer.update", steps: [{ insert: { params: { email: late } } }, {}, { set: { outcome: { status: "done" } } }] },
      { action: "shop.update", steps: [{ insert: { params: { email: "ann.subject@example.test" } } }, { set: { outcome: { customer: { id: people.ann } } } }] },
      { action: "cm.shop.update", steps: [{ insert: { params: { email: "ann.subject@example.test" } } }, { set: { outcome: { customer: { id: people.ann } } } }] },
    ];
    const ids = { cm0623: scenarios.map(() => randomUUID()), base: scenarios.map(() => randomUUID()) };
    const steps = Math.max(...scenarios.map((s) => s.steps.length));
    for (let k = 0; k < steps; k++) {
      if (k === 1) await w.ok("POST", "/customers", { email: late, firstName: "Latesubj" }, 201);
      for (const v of ["cm0623", "base"] as const) {
        await useTriggers(c, v);
        for (const [i, s] of scenarios.entries()) {
          const step = s.steps[k];
          if (step?.insert) {
            const { unlabelled, created_at, ...docsOf } = step.insert;
            if (unlabelled) await c.query("set session_replication_role = replica");
            await c.query(`insert into base.cm__gov_requests select (jsonb_populate_record(null::base.cm__gov_requests, to_jsonb(t) || $3::jsonb
                || jsonb_build_object('id', $2::uuid, 'idempotency_key', 'subjtrig-' || $2, 'write_seq', nextval('base.cm__money_write_seq'), 'created_at', coalesce($4::timestamptz, now())))).*
              from base.cm__gov_requests t where t.org_id = $1 and t.id = $5`,
            [org, ids[v][i], JSON.stringify({ action: s.action, outcome: null, execution_result: null, subject_customer_ids: null, subject_owner_id: null, subject_emails: null, ...docsOf }), created_at ?? null, template.id]);
            if (unlabelled) await c.query("set session_replication_role = origin");
          } else if (step?.set) {
            const cols = Object.keys(step.set);
            await c.query(`update base.cm__gov_requests set ${cols.map((col, j) => `${col} = $${j + 2}::jsonb`).join(", ")} where id = $1`, [ids[v][i], ...cols.map((col) => JSON.stringify(step.set![col]))]);
          } else if (step?.touch) {
            await c.query("update base.cm__gov_requests set params = params, outcome = outcome where id = $1", [ids[v][i]]);
          }
        }
      }
      const [old, now] = [await labels(c, "cm__gov_requests", ids.cm0623), await labels(c, "cm__gov_requests", ids.base)];
      scenarios.forEach((s, i) => assert.deepEqual(now.get(ids.base[i]), old.get(ids.cm0623[i]), `step ${k}: ${JSON.stringify(s)}`));
      if (k === steps - 1) {
        const all = [...old.values()];
        assert.ok(all.some((l) => l.owner) && all.some((l) => l.ids!.length > 1 && !l.owner), "owners and conflicts are both covered");
        const lateRow = old.get(ids.cm0623[scenarios.findIndex((s) => (s.steps[0].insert?.params as any)?.email === late)])!;
        assert.ok(lateRow.owner && lateRow.ids!.length === 0, `the late holder becomes the owner and is not added: ${JSON.stringify(lateRow)}`);
      }
    }
    await useTriggers(c, "base");
  });

  test("1,000 outbox inserts and 500 request writes: at least 2x fewer subject function calls and document scans, fewer table reads and buffers, less trigger time", async () => {
    const outbox: any[] = refs.outbox, requests: any[] = refs.requests;
    assert.ok(outbox.length >= 30 && requests.length >= 5, `${outbox.length} events, ${requests.length} requests`);
    const outboxRows = JSON.stringify(Array.from({ length: 1000 }, (_, i) => ({ topic: outbox[i % outbox.length].topic, payload: outbox[i % outbox.length].payload, rcpt: outbox[i % outbox.length].email_recipient })));
    const requestIds = Array.from({ length: 250 }, (_, i) => requests[i % requests.length].id);
    await c.query("set track_functions = 'all'");
    const tracked = ["cm_subject_scan", ...NAMES, "cm_email_holder_at"];
    const run = async (v: Variant) => {
      // The pg_stat_xact views show what is not yet flushed: flush first, so they count this run's transaction only.
      await c.query("select pg_stat_force_next_flush()");
      await c.query("begin");
      try {
        await useTriggers(c, v);
        const plan = async (sql: string, args: unknown[]) => {
          const [p] = (await c.query(`explain (analyze, buffers, format json) ${sql}`, args)).rows[0]["QUERY PLAN"];
          const trig = (p.Triggers ?? []).filter((t: any) => /subjects$/.test(t["Trigger Name"])).reduce((n: number, t: any) => n + t.Time, 0);
          return { trig, blocks: p.Plan["Shared Hit Blocks"] + p.Plan["Shared Read Blocks"] };
        };
        const counted = async (): Promise<Record<string, number>> => Object.fromEntries((await c.query(`select f.funcname, coalesce(f.calls, 0)::int calls from pg_stat_xact_user_functions f
          where f.schemaname = $1 or (f.schemaname = 'base' and f.funcname = 'cm_email_holder_at')`, [v])).rows.filter((r) => tracked.includes(r.funcname)).map((r) => [r.funcname, r.calls]));
        const reads = async () => (await c.query(`select sum(idx_scan + seq_scan)::int n from pg_stat_xact_user_tables where schemaname = 'base' and relname in
          ('cm__customers', 'cm__orders', 'cm__draft_orders', 'cm__fulfillment_orders', 'cm__fulfillments', 'cm__returns', 'cm__order_edits', 'cm__customer_emails')`)).rows[0].n ?? 0;
        const started = performance.now();
        const ob = await plan(`insert into base.cm__outbox (org_id, id, topic, payload, email_recipient, delivered_at)
          select $1, gen_random_uuid(), x.topic, ${replayed("gen_random_uuid()")}, x.rcpt, now() from jsonb_to_recordset($2::jsonb) x(topic text, payload jsonb, rcpt text)`, [org, outboxRows]);
        const obWall = performance.now() - started;
        const [obCalls, obReads] = [await counted(), await reads()];
        const govStarted = performance.now();
        // 250 requests written as the flows wrote them, without their outcome, then 250 updates that record it.
        const ins = await plan(`insert into base.cm__gov_requests select p.*
          from unnest($2::uuid[]) with ordinality r(id, n) join base.cm__gov_requests t on t.org_id = $1 and t.id = r.id
          cross join lateral jsonb_populate_record(null::base.cm__gov_requests, to_jsonb(t) || jsonb_build_object('id', gen_random_uuid(),
            'idempotency_key', 'subjperf/' || r.id || '/' || r.n, 'write_seq', nextval('base.cm__money_write_seq'), 'outcome', null, 'execution_result', null,
            'subject_customer_ids', null, 'subject_owner_id', null, 'subject_emails', null)) p`, [org, requestIds]);
        const upd = await plan(`update base.cm__gov_requests g set outcome = s.outcome, execution_result = s.execution_result
          from base.cm__gov_requests s where g.org_id = $1 and g.idempotency_key like 'subjperf/%' and s.org_id = $1 and s.id = split_part(g.idempotency_key, '/', 2)::uuid`, [org]);
        const govWall = performance.now() - govStarted;
        const [calls, allReads] = [await counted(), await reads()];
        const minus = (a: Record<string, number>, b: Record<string, number>): Record<string, number> => Object.fromEntries(Object.entries(a).map(([k, n]) => [k, n - (b[k] ?? 0)]).filter(([, n]) => n));
        return {
          outbox: { wall: obWall, trigger_ms: ob.trig, blocks: ob.blocks, lookups: obReads, calls: obCalls },
          requests: { wall: govWall, trigger_ms: ins.trig + upd.trig, blocks: ins.blocks + upd.blocks, lookups: allReads - obReads, calls: minus(calls, obCalls) },
        };
      } finally {
        await c.query("rollback");
      }
    };
    await run("cm0623");
    await run("base");
    const results: Record<Variant, Awaited<ReturnType<typeof run>>[]> = { cm0623: [], base: [] };
    for (let i = 0; i < 3; i++) for (const v of ["cm0623", "base"] as const) results[v].push(await run(v));
    const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[1];
    const sum = (v: Variant, part: "outbox" | "requests") => ({
      wall_ms: median(results[v].map((r) => r[part].wall)), trigger_ms: median(results[v].map((r) => r[part].trigger_ms)),
      blocks: results[v][0][part].blocks, lookups: results[v][0][part].lookups, calls: results[v][0][part].calls,
    });
    for (const part of ["outbox", "requests"] as const) {
      const old = sum("cm0623", part), now = sum("base", part);
      console.log(`subject-trigger-perf ${part} ${JSON.stringify({ before_0811: old, after_0811: now })}`);
      const trigger = part === "outbox" ? "cm_outbox_subjects" : "cm_gov_request_subjects";
      assert.equal(old.calls[trigger], part === "outbox" ? 1000 : 500);
      assert.equal(now.calls[trigger], part === "outbox" ? 1000 : 500);
      // Every function the labels call, the triggers themselves left out.
      const work = (s: typeof old) => Object.entries(s.calls).filter(([k]) => k !== trigger).reduce((n, [, x]) => n + x, 0);
      const scans = (s: typeof old) => (s.calls.cm_subject_tiers ?? 0) + (s.calls.cm_subject_scan ?? 0);
      const label = `${part}: ${JSON.stringify({ before: old.calls, after: now.calls })}`;
      assert.ok(work(old) >= 2 * work(now), `function calls, ${label}`);
      assert.ok(scans(old) >= 2 * scans(now), `document scans, ${label}`);
      assert.ok(old.calls.cm_json_emails >= 2 * now.calls.cm_json_emails, `cm_json_emails calls, ${label}`);
      assert.ok(now.lookups < old.lookups, `${part} table reads: ${old.lookups} before, ${now.lookups} after`);
      assert.ok(now.blocks < old.blocks, `${part} buffers: ${old.blocks} before, ${now.blocks} after`);
      assert.ok(now.trigger_ms < old.trigger_ms, `${part} trigger time: ${old.trigger_ms} ms before, ${now.trigger_ms} ms after`);
    }
  });
});

test("one fulfillment reference does not re-scan the four record tables for every shop order", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "subjectprobes");
  const shop = await seedShop(admin.db, { stockA: 24 });
  const stripe = new FakeStripe();
  const api = testApp(app.db, fakeDeps(stripe));
  for (let i = 0; i < 24; i++) {
    const email = `subject${i}@example.test`;
    const { checkout, sessionId } = await beginCheckout(api, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], email);
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: checkout.id, orgId: shop.orgId, sessionId, amountTotal: Number(checkout.totalMinor), email, paymentIntent: `pi_subject_${i}`,
    }));
    assert.equal((await deliver(api, shop.orgId, event)).status, 200);
  }
  const refs = await admin.pool.query<{ id: string; customer_id: string }>(`
    select f.id, o.customer_id from base.cm__fulfillment_orders f
    join base.cm__orders o on o.org_id = f.org_id and o.id = f.order_id where f.org_id = $1`, [shop.orgId]);
  assert.equal(refs.rowCount, 24);
  const client = await app.pool.connect();
  try {
    await client.query("begin");
    await client.query("select set_config('app.org_id', $1, true)", [shop.orgId]);
    // A connection can reuse a plan made before the first autoanalyze. Count work, independent of host speed.
    await client.query("set local plan_cache_mode = force_generic_plan");
    const scans = async (): Promise<number> => (await client.query<{ n: number }>(`
      select coalesce(sum(coalesce(idx_scan, 0) + seq_scan), 0)::int as n from pg_stat_xact_user_tables
      where schemaname = 'base' and relname in ('cm__fulfillment_orders', 'cm__fulfillments', 'cm__returns', 'cm__order_edits')`)).rows[0].n;
    const before = await scans();
    const ref = refs.rows[0];
    const result = await client.query(`
      select t_record, owner from base.cm_subject_scan($1, 'fulfillment_orders/order_routing_complete', $2, now(), false)`,
      [shop.orgId, { fulfillment_order: { id: ref.id } }]);
    assert.deepEqual(result.rows, [{ t_record: [ref.customer_id], owner: ref.customer_id }]);
    const reads = await scans() - before;
    assert.ok(reads > 0 && reads <= 4, `one record key started ${reads} scans across four tables`);
  } finally {
    try { await client.query("rollback"); } finally { client.release(); }
  }
});

test("cm_queue_staff_order_mail skips empty recipient lists and normalizes configured addresses", async () => {
  const w = await orderWorld("staffmailfast");
  const c = new pg.Client({ connectionString: w.t.url });
  await c.connect();
  try {
    const org = w.shop.orgId;
    await c.query("update base.cm__shops set staff_notification_addresses = '{}' where org_id = $1", [org]);
    await c.query("insert into base.cm__outbox (org_id, id, topic, payload, delivered_at) values ($1, gen_random_uuid(), 'orders/create', $2::jsonb, now())", [org, JSON.stringify({ id: "900001" })]);
    const emptyCount = (await c.query<{ n: number }>("select count(*)::int n from base.cm__outbox where org_id = $1 and topic = 'staff_notifications/new_order' and payload ->> 'id' = '900001'", [org])).rows[0].n;
    assert.equal(emptyCount, 0);
    await c.query("update base.cm__shops set staff_notification_addresses = array['  Owner@Shop.Example ', 'owner@shop.example', '', '  ', 'Ops@Shop.Example'] where org_id = $1", [org]);
    await c.query("insert into base.cm__outbox (org_id, id, topic, payload, delivered_at) values ($1, gen_random_uuid(), 'orders/create', $2::jsonb, now())", [org, JSON.stringify({ id: "900002" })]);
    const queued = (await c.query<{ email_recipient: string; order_id: string }>(
      "select email_recipient, payload ->> 'id' as order_id from base.cm__outbox where org_id = $1 and topic = 'staff_notifications/new_order' and payload ->> 'id' = '900002' order by email_recipient",
      [org],
    )).rows;
    assert.deepEqual(queued, [
      { email_recipient: "ops@shop.example", order_id: "900002" },
      { email_recipient: "owner@shop.example", order_id: "900002" },
    ]);
  } finally {
    await c.end();
    await w.done();
  }
});
