// Upgrading a database that holds history. The rows are written by the real flows, the database is taken back to the schema before db/0622 and db/0623
// (the objects they add are dropped, as on m1/v1 at 1913d8e617), the two files are run, and the labels must say who held each address WHEN THE ROW WAS WRITTEN, not who holds it today.
// Then an erasure of the first holder takes their rows, including the draft made before the address changed hands, and leaves the later holder's. Real Postgres.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { withTx } from "../db/client.ts";
import { redactCustomer } from "../customer/privacy.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { runMigrationFile, splitStatements } from "./migration-sql.ts";

const DB = new URL("../../db/", import.meta.url);
const file = (prefix: string) => readFileSync(new URL(readdirSync(DB).find((f) => f.startsWith(prefix))!, DB), "utf8");
const pause = () => new Promise((r) => setTimeout(r, 25));
const addr = (street: string, first: string) => ({ address1: street, city: "Toronto", countryCode: "CA", zip: "M5V 1A1", firstName: first });
const idOf = (r: any) => String(r.customer?.id ?? r.id);

/** Takes a migrated database back to the schema without db/0622 and db/0623 (every object they add, in every version of them). */
const DOWNGRADE = `
  drop trigger if exists cm__customers_email_history on base.cm__customers;
  drop trigger if exists cm__carts_scrub_buyer_runs on base.cm__carts;
  drop trigger if exists cm__carts_email_holder on base.cm__carts;
  drop trigger if exists cm__draft_orders_email_holder on base.cm__draft_orders;
  drop trigger if exists cm__outbox_subjects on base.cm__outbox;
  drop trigger if exists cm__gov_requests_subjects on base.cm__gov_requests;
  drop table if exists base.cm__customer_emails, base.cm__draft_owner_backfill;
  alter table base.cm__carts drop column if exists email_holder_id, drop column if exists email_written_at;
  alter table base.cm__draft_orders drop column if exists email_holder_id, drop column if exists email_written_at;
  alter table base.cm__outbox drop column if exists subject_customer_ids, drop column if exists subject_emails, drop column if exists subject_owner_id;
  alter table base.cm__gov_requests drop column if exists subject_customer_ids, drop column if exists subject_emails, drop column if exists subject_owner_id;
  drop function if exists base.cm_customer_email_history(), base.cm_cart_email_holder(), base.cm_draft_email_holder(), base.cm_outbox_subjects(), base.cm_gov_request_subjects(),
    base.cm_outbox_labels(uuid, text, jsonb, text, timestamptz), base.cm_outbox_labels(uuid, text, jsonb, text, timestamptz, boolean),
    base.cm_subject_owner(uuid, text, jsonb[], timestamptz), base.cm_subject_owner(uuid, text, jsonb[], timestamptz, boolean),
    base.cm_subject_customers(uuid, text, jsonb, timestamptz), base.cm_subject_customers(uuid, text, jsonb, timestamptz, boolean),
    base.cm_subject_tiers(uuid, text, jsonb, timestamptz), base.cm_subject_tiers(uuid, text, jsonb, timestamptz, boolean), base.cm_about_shop(text),
    base.cm_json_emails(jsonb), base.cm_email_belongs(uuid, text, timestamptz, uuid[]), base.cm_email_holder_at(uuid, text, timestamptz), base.cm_org_own_email(uuid, text)`;
const OBJECTS = `select (select count(*)::int from information_schema.columns where table_schema = 'base' and table_name in ('cm__carts', 'cm__draft_orders', 'cm__outbox', 'cm__gov_requests') and (column_name like 'subject\\_%' or column_name like 'email\\_holder\\_id' or column_name = 'email_written_at')) c,
  (select count(*)::int from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'base' and p.proname in ('cm_customer_email_history', 'cm_cart_email_holder', 'cm_draft_email_holder',
    'cm_outbox_subjects', 'cm_gov_request_subjects', 'cm_outbox_labels', 'cm_subject_owner', 'cm_subject_customers', 'cm_subject_tiers', 'cm_about_shop', 'cm_json_emails', 'cm_email_belongs',
    'cm_email_holder_at', 'cm_org_own_email')) f`;

describe("the 0622 and 0623 backfills label history by who held the address when each row was written", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("b10upgrade"); });
  after(async () => { await w.done(); });

  test("U held X, a draft was made with X and no customer, U changed address, V took X: upgrade, then erase U", async () => {
    const X = "upgrade-x@zqd-erase.test", X2 = "upgrade-x2@zqd-erase.test";
    const u = idOf(await w.ok("POST", "/customers", { email: X, firstName: "Zqdup", lastName: "Zqduplast", note: "cnote-zqdup" }, 201));
    await pause();
    await w.ok("POST", "/draft-orders", { email: X, note: "dnote-zqdup-held", shippingAddress: addr("1 Zqdup Street", "Zqdup"), lines: [{ title: "dline-zqdup-held", quantity: 1, priceMinor: 500 }] }, 201);
    await w.t.pool.query("update base.cm__draft_orders set customer_id = null where org_id = $1 and email = $2", [w.shop.orgId, X]);
    await pause();
    const got = (await w.admin("GET", `/customers/${u}`)).json;
    await w.ok("PATCH", `/customers/${u}`, { expectedVersion: got.version, email: X2 });
    await pause();
    const v = idOf(await w.ok("POST", "/customers", { email: X, firstName: "Zqdvee", note: "cnote-zqdvee" }, 201));
    await pause();
    await w.ok("POST", "/draft-orders", { customerId: v, email: X, note: "dnote-zqdvee", shippingAddress: addr("2 Zqdvee Street", "Zqdvee"), lines: [{ title: "dline-zqdvee", quantity: 1, priceMinor: 500 }] }, 201);

    const client = new pg.Client({ connectionString: w.t.url });
    await client.connect();
    try {
      await client.query(DOWNGRADE);
      assert.deepEqual((await client.query(OBJECTS)).rows[0], { c: 0, f: 0 }, "the schema is the old one");
      await runMigrationFile(client, file("0622_"));
      await runMigrationFile(client, file("0623_"));
      // As production runs it: 0811 labels the same rows the same way, from then on (src/db/subject-trigger-perf.test.ts).
      await runMigrationFile(client, file("0811_"));

      // The history says who held each address and when.
      const held = (await client.query("select customer_id::text c, email, valid_to is null open from base.cm__customer_emails where org_id = $1 order by valid_from", [w.shop.orgId])).rows;
      assert.deepEqual(held.filter((h) => h.c === u).map((h) => [h.email, h.open]), [[X, false], [X2, true]], "U held X, then X2");
      assert.deepEqual(held.filter((h) => h.c === v).map((h) => [h.email, h.open]), [[X, true]], "V holds X");
      // Labels: what was written while U held X is U's, not V's, though V holds X today.
      const labelOf = async (like: string) => (await client.query("select subject_customer_ids::text[] s, subject_owner_id::text o from base.cm__gov_requests where org_id = $1 and params::text like $2", [w.shop.orgId, `%${like}%`])).rows;
      const heldDraft = await labelOf("dline-zqdup-held");
      assert.equal(heldDraft.length, 1);
      assert.deepEqual([heldDraft[0].s, heldDraft[0].o], [[u], u], "the draft made while U held X is labelled U");
      const veeDraft = await labelOf("dline-zqdvee");
      assert.deepEqual([veeDraft[0].s, veeDraft[0].o], [[v], v], "V's draft is labelled V");
      const create = (await client.query("select subject_customer_ids::text[] s from base.cm__outbox where org_id = $1 and topic = 'customers/create' and payload ->> 'email' = $2", [w.shop.orgId, X])).rows;
      assert.equal(create.length, 2, "two customers/create events carry X");
      assert.deepEqual(create.map((r) => r.s.length), [1, 1]);
      assert.deepEqual((await client.query("select count(*)::int n from base.cm__outbox where org_id = $1 and subject_emails is null", [w.shop.orgId])).rows[0].n, 0);

      // Erase U: their rows go, V's stay.
      const veeBefore = (await client.query("select md5(string_agg(to_jsonb(d)::text, '|' order by id)) h from base.cm__draft_orders d where org_id = $1 and customer_id = $2", [w.shop.orgId, v])).rows[0].h;
      const veeRequestsBefore = (await client.query("select md5(string_agg(to_jsonb(r)::text, '|' order by id)) h from base.cm__gov_requests r where org_id = $1 and params::text like '%dline-zqdvee%'", [w.shop.orgId])).rows[0].h;
      await withTx(w.t.db, (tx) => redactCustomer(tx, w.shop.orgId, u, { by: "mike", reason: "upgrade test" }, true, new Date()));
      const { rows: cols } = await client.query(`select c.table_name, c.column_name from information_schema.columns c join information_schema.tables t using (table_schema, table_name)
        where t.table_type = 'BASE TABLE' and c.table_schema = 'base' and (c.data_type in ('text', 'jsonb') or (c.data_type = 'ARRAY' and c.udt_name = '_text'))`);
      const left: string[] = [];
      for (const { table_name: t, column_name: c } of cols) {
        const hit = await client.query(`select distinct tok from unnest($1::text[]) tok where exists (select 1 from base."${t}" where "${c}"::text ilike '%' || tok || '%')`, [["Zqdup", "Zqduplast", "dnote-zqdup", "dline-zqdup-held", "1 Zqdup Street", "cnote-zqdup", X2]]);
        for (const r of hit.rows) left.push(`${t}.${c}: ${r.tok}`);
      }
      assert.deepEqual(left, [], "U's data is gone, including the draft with no customer on it and its request and event (history labelled by the holder at write time)");
      assert.equal((await client.query("select md5(string_agg(to_jsonb(d)::text, '|' order by id)) h from base.cm__draft_orders d where org_id = $1 and customer_id = $2", [w.shop.orgId, v])).rows[0].h, veeBefore, "V's draft is untouched");
      assert.equal((await client.query("select md5(string_agg(to_jsonb(r)::text, '|' order by id)) h from base.cm__gov_requests r where org_id = $1 and params::text like '%dline-zqdvee%'", [w.shop.orgId])).rows[0].h, veeRequestsBefore, "and V's request");
      assert.equal((await client.query("select count(*)::int n from base.cm__customer_emails where org_id = $1 and customer_id = $2", [w.shop.orgId, u])).rows[0].n, 0, "U's address history is deleted with U");
    } finally { await client.end(); }
  });
});

describe("the backfills start a customer's history at its creation, resolve a draft to its customer then, and add nothing when replayed", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("b11upgrade"); });
  after(async () => { await w.done(); });

  test("a customer made by checkout who changed address, a walk-in draft under the old address, a draft given to another customer: upgrade, replay, erase", async () => {
    const X = "checkout-x@zqu-erase.test", X2 = "checkout-x2@zqu-erase.test";
    const placed = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: X });
    const c = String(placed.customerId);
    assert.equal((await w.t.pool.query("select count(*)::int n from base.cm__outbox where org_id = $1 and topic = 'customers/create'", [w.shop.orgId])).rows[0].n, 0, "checkout makes the customer with no customers/create event");
    await pause();
    const walk = (await w.ok("POST", "/draft-orders", { email: X, note: "dnote-zquwalk", shippingAddress: addr("1 Zquwalk Street", "Zquwalk"), lines: [{ title: "dline-zquwalk", quantity: 1, priceMinor: 500 }] }, 201)).draftOrder;
    await pause();
    const got = (await w.admin("GET", `/customers/${c}`)).json;
    await w.ok("PATCH", `/customers/${c}`, { expectedVersion: got.version, email: X2 });
    await pause();
    const d = idOf(await w.ok("POST", "/customers", { email: X, firstName: "Yqudee", note: "cnote-yqudee" }, 201));
    // A draft made for P, then given to Q.
    const p = idOf(await w.ok("POST", "/customers", { email: "zqupee@zqu-erase.test", firstName: "Zqupee" }, 201));
    const q = idOf(await w.ok("POST", "/customers", { email: "yquque@zqu-erase.test", firstName: "Yquque" }, 201));
    const pd = (await w.ok("POST", "/draft-orders", { customerId: p, note: "dnote-zqupdraft", lines: [{ title: "dline-zqupdraft", quantity: 1, priceMinor: 500 }] }, 201)).draftOrder;
    await pause();
    await w.ok("PATCH", `/draft-orders/${pd.id}`, { expectedVersion: pd.version, customerId: q });

    const client = new pg.Client({ connectionString: w.t.url });
    await client.connect();
    client.on("notice", () => {});
    try {
      await client.query(DOWNGRADE);
      assert.deepEqual((await client.query(OBJECTS)).rows[0], { c: 0, f: 0 }, "the schema is the old one");
      await runMigrationFile(client, file("0622_"));
      await runMigrationFile(client, file("0623_"));

      // The checkout customer held X from their creation, not only from their first event.
      const held = (await client.query("select email, valid_to is null open from base.cm__customer_emails where org_id = $1 and customer_id = $2 order by valid_from", [w.shop.orgId, c])).rows;
      assert.deepEqual(held.map((h) => [h.email, h.open]), [[X, false], [X2, true]], "C held X from the checkout that made them, then X2");
      assert.equal((await client.query("select email_holder_id::text h from base.cm__draft_orders where id = $1", [walk.id])).rows[0].h, c, "the walk-in draft was written while C held X");
      // The draft's create event was written while the draft was P's; the update that gave it to Q is Q's.
      const ev = async (topic: string) => (await client.query("select subject_owner_id::text o, subject_customer_ids::text[] s from base.cm__outbox where org_id = $1 and topic = $2 and payload ->> 'id' = $3",
        [w.shop.orgId, topic, String(pd.legacyId)])).rows;
      assert.deepEqual((await ev("draft_orders/create")).map((r) => [r.o, r.s]), [[p, [p]]], "the draft's create event is P's: it was written while the draft was P's");
      assert.deepEqual((await ev("draft_orders/update")).map((r) => r.o), [q], "the update that gave it to Q is Q's");

      // A customer made by checkout after the upgrade (its history written by the trigger), then the file again: nothing is added twice.
      await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "after-upgrade@zqu-erase.test" });
      await w.ok("PATCH", `/customers/${p}`, { expectedVersion: (await w.admin("GET", `/customers/${p}`)).json.version, email: "zqupee2@zqu-erase.test" });
      const state = async () => (await client.query(`select md5(string_agg(to_jsonb(h)::text, '|' order by customer_id, valid_from, email)) h, count(*)::int n,
        (select count(*)::int from base.cm__customer_emails a join base.cm__customer_emails b on a.org_id = b.org_id and a.customer_id = b.customer_id and a.valid_from < b.valid_from
           and a.valid_to is null) open_before_later from base.cm__customer_emails h where org_id = $1`, [w.shop.orgId])).rows[0];
      const once = await state();
      await runMigrationFile(client, file("0622_"));
      await runMigrationFile(client, file("0623_"));
      assert.deepEqual(await state(), once, "replaying 0622 and 0623 changes nothing");
      assert.equal(once.open_before_later, 0, "no customer has an open interval before a later one");

      // Erase C: the walk-in draft made while they held X goes; D (who holds X now) keeps everything.
      const dRows = async () => (await client.query("select md5(string_agg(to_jsonb(o)::text, '|' order by id)) h from base.cm__outbox o where org_id = $1 and subject_customer_ids && array[$2::uuid]", [w.shop.orgId, d])).rows[0].h;
      const dBefore = await dRows();
      await withTx(w.t.db, (tx) => redactCustomer(tx, w.shop.orgId, c, { by: "mike", reason: "upgrade test" }, true, new Date()));
      const wr = (await client.query("select email, note from base.cm__draft_orders where id = $1", [walk.id])).rows[0];
      assert.deepEqual([wr.email, wr.note], [null, null], "the walk-in draft is C's and goes");
      assert.equal(await dRows(), dBefore, "D's rows are unchanged");
      assert.equal((await client.query("select count(*)::int n from base.cm__customers where id = $1 and redacted_at is null and email = $2", [d, X])).rows[0].n, 1);
      // Erase P: the create event written while the draft was P's loses its note; the draft (Q's now) stays as it is.
      const qDraft = (await client.query("select to_jsonb(d)::text j from base.cm__draft_orders d where id = $1", [pd.id])).rows[0].j;
      await withTx(w.t.db, (tx) => redactCustomer(tx, w.shop.orgId, p, { by: "mike", reason: "upgrade test" }, true, new Date()));
      const created = (await client.query("select payload from base.cm__outbox where org_id = $1 and topic = 'draft_orders/create' and payload ->> 'id' = $2", [w.shop.orgId, String(pd.legacyId)])).rows[0].payload;
      assert.equal(JSON.stringify(created).match(/zqupee|dnote-zqupdraft/), null, `P's create event keeps nothing of P: ${JSON.stringify(created)}`);
      assert.equal((await client.query("select to_jsonb(d)::text j from base.cm__draft_orders d where id = $1", [pd.id])).rows[0].j, qDraft, "Q's draft is unchanged");
    } finally { await client.end(); }
  });
});

describe("a customer who changes address while 0622 runs, after its trigger and before its backfill reaches them", () => {
  test("the address they gave up, which no event carries, is still theirs for the time they held it", async () => {
    const w = await orderWorld("b11window");
    const client = new pg.Client({ connectionString: w.t.url });
    await client.connect();
    client.on("notice", () => {});
    try {
      const org = w.shop.orgId, k = randomUUID();
      // Written straight to the table, as data from before the outbox recorded customer events: no event carries the address.
      await client.query("insert into base.cm__customers (org_id, id, legacy_id, email, created_at, updated_at) values ($1, $2, $3, 'window-w1@zqw-window.test', now() - interval '2 hours', now() - interval '1 hour')",
        [org, k, String(9_100_000_000 + Math.floor(Math.random() * 1e6))]);
      await client.query(DOWNGRADE);
      const statements = splitStatements(file("0622_"));
      const at = statements.findIndex((q) => q.includes("CREATE OR REPLACE TRIGGER cm__customers_email_history"));
      assert.ok(at > 0);
      for (const q of statements.slice(0, at + 1)) await client.query(q);
      await client.query("update base.cm__customers set email = 'window-w2@zqw-window.test', updated_at = now() where org_id = $1 and id = $2", [org, k]);
      for (const q of statements.slice(at + 1)) await client.query(q);
      await runMigrationFile(client, file("0623_"));
      const history = (await client.query("select email, valid_to is null open from base.cm__customer_emails where org_id = $1 and customer_id = $2 order by valid_from", [org, k])).rows.map((r) => [r.email, r.open]);
      assert.deepEqual(history, [["window-w1@zqw-window.test", false], ["window-w2@zqw-window.test", true]]);
      const held = (await client.query("select base.cm_email_holder_at($1, 'window-w1@zqw-window.test', now() - interval '30 minutes') = $2 h", [org, k])).rows[0].h;
      assert.equal(held, true, "half an hour ago the customer held the address they gave up");
    } finally { await client.end(); await w.done(); }
  });
});

describe("the history trigger orders changes by when they happen, not by when their transactions began", () => {
  test("a change whose transaction began first but committed last, and a handover whose taker began first: no inverted or overlapping interval", async () => {
    const w = await orderWorld("b11clock");
    const c1 = new pg.Client({ connectionString: w.t.url }), c2 = new pg.Client({ connectionString: w.t.url });
    await c1.connect(); await c2.connect();
    try {
      const org = w.shop.orgId;
      const mkRow = async (email: string) => idOf(await w.ok("POST", "/customers", { email, firstName: "Zqclock" }, 201));
      const set = (c: pg.Client, id: string, email: string) => c.query("update base.cm__customers set email = $3 where org_id = $1 and id = $2", [org, id, email]);
      // Commit order reversed: c1 begins, c2 changes the address and commits, then c1 changes it and commits.
      const a = await mkRow("clock-e0@zqc-clock.test");
      await c1.query("begin"); await c1.query("select now()"); await pause();
      await set(c2, a, "clock-e2@zqc-clock.test"); await pause();
      await set(c1, a, "clock-e1@zqc-clock.test"); await c1.query("commit");
      // A handover where the taker's transaction began before the holder gave the address up.
      const h = await mkRow("clock-x@zqc-clock.test");
      await c2.query("begin"); await c2.query("select now()"); await pause();
      await set(c1, h, "clock-h2@zqc-clock.test");
      await c2.query("insert into base.cm__customers (org_id, id, legacy_id, email) values ($1, $2, $3, 'clock-x@zqc-clock.test')", [org, randomUUID(), String(9_000_000_000 + Math.floor(Math.random() * 1e6))]);
      await c2.query("commit");
      const bad = (await w.t.pool.query(`select (select count(*)::int from base.cm__customer_emails where org_id = $1 and valid_to < valid_from) inverted,
        (select count(*)::int from base.cm__customer_emails x join base.cm__customer_emails y on x.org_id = y.org_id and x.email = y.email and x.customer_id <> y.customer_id
           and x.valid_from < coalesce(y.valid_to, 'infinity') and y.valid_from < coalesce(x.valid_to, 'infinity') where x.org_id = $1) overlapping`, [org])).rows[0];
      assert.deepEqual(bad, { inverted: 0, overlapping: 0 });
      const open = (await w.t.pool.query("select email from base.cm__customer_emails where org_id = $1 and customer_id = $2 and valid_to is null", [org, a])).rows.map((r) => r.email);
      assert.deepEqual(open, ["clock-e1@zqc-clock.test"], "the last change to commit is the address held now");
    } finally { await c1.end(); await c2.end(); await w.done(); }
  });
});

describe("the migrations run on the schema before them", () => {
  test("0621, 0622 and 0623 apply on a database made from the files before 0621, in order, twice", async () => {
    const base = process.env.DATABASE_URL!;
    const name = `${new URL(base).pathname.slice(1)}_up10_${process.pid}`;
    const at = (database: string) => { const u = new URL(base); u.pathname = `/${database}`; return u.toString(); };
    const admin = new pg.Client({ connectionString: at("postgres") });
    await admin.connect();
    await admin.query(`drop database if exists "${name}" with (force)`);
    await admin.query(`create database "${name}"`);
    const client = new pg.Client({ connectionString: at(name) });
    try {
      await client.connect();
      client.on("notice", () => {});
      const files = readdirSync(DB).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
      for (const f of files.filter((n) => n < "0621")) await runMigrationFile(client, readFileSync(new URL(f, DB), "utf8"));
      await client.query("insert into base.cm__shops (org_id, name, currency, storefront_token_sha256) select id, 'upgrade', 'CAD', 'sha-up10' from base.cm__orgs limit 1").catch(() => undefined);
      for (const f of files.filter((n) => n >= "0621")) { await runMigrationFile(client, readFileSync(new URL(f, DB), "utf8")); await runMigrationFile(client, readFileSync(new URL(f, DB), "utf8")); }
      const objects = (await client.query(`select (select count(*)::int from information_schema.tables where table_schema = 'base' and table_name = 'cm__customer_emails') t,
        (select count(*)::int from pg_trigger where tgname in ('cm__customers_email_history', 'cm__outbox_subjects', 'cm__gov_requests_subjects') and not tgisinternal) g,
        (select count(*)::int from pg_index i join pg_class c on c.oid = i.indexrelid where c.relname in ('cm__outbox_subjects_gin', 'cm__gov_requests_subjects_gin', 'cm__outbox_subject_emails_gin', 'cm__gov_requests_subject_emails_gin', 'cm__customer_emails_email_ix') and i.indisvalid) i`)).rows[0];
      assert.deepEqual(objects, { t: 1, g: 3, i: 5 });
    } finally {
      await client.end().catch(() => undefined);
      await admin.query(`drop database if exists "${name}" with (force)`);
      await admin.end();
    }
  });
});
