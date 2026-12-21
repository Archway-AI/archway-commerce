// db/0623's trigger labels each row it writes (about 0.3 ms a row), so one statement over a long history passes the 15 s statement timeout (57014).
// The requests, their receipts and their queued outcomes are written in runs of ids, each its own statement, in the same
// transaction. These tests hold that: a scrub slower than the timeout as one statement completes in runs; the number of statements follows the number
// of rows; and the database after an erasure in small runs is the same, row for row and column for column, as after one in a single run.
import { registerBillingRoute } from "../subscriptions/test-support.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { sql } from "drizzle-orm";
import { withTx } from "../db/client.ts";
import type { Tx } from "../db/client.ts";
import { seedShop } from "../checkout/test-support.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { mk } from "./erasure-test-support.ts";
import { redactCustomer } from "./privacy.ts";

const ORDERS = 700;
const NOW = new Date(Date.UTC(2026, 11, 16, 12));
const WORDS = "Zqc(req|refund|settle|addr|rcpt|out|cnote|dnote|decided)";

type Statement = { tbl: string; n: number; redacted: number };
type World = { w: OrderWorld; orgId: string; otherOrgId: string; buyer: string; recipient: string; history: Map<number, string> };

let world: World;
let opened: OrderWorld | undefined;

/** One erasure inside its own savepoint of `outer`, rolled back after `look` has read what it left; the erasure's statements are read from the counting trigger. */
async function attempt<T>(outer: Tx, customerId: string, chunk: number | undefined, look: (tx: Tx, requestId: string) => Promise<T>) {
  const rollback = new Error("rolled back on purpose");
  let seen!: { result: T; statements: Statement[] };
  await outer.transaction(async (tx) => {
    const erased = await redactCustomer(tx, world.orgId, customerId, { by: "mike", reason: "test" }, true, NOW, chunk);
    const statements = (await tx.execute<Statement>(sql`select tbl, n, redacted from public.zqc_statements order by seq`)).rows;
    seen = { result: await look(tx, String(erased.requestId)), statements };
    throw rollback;
  }).catch((error) => { if (error !== rollback) throw error; });
  return seen;
}
const inTx = <T>(run: (outer: Tx) => Promise<T>) => withTx(world.w.t.db, run, { orgId: world.orgId });
/** The statements that wiped requests whole (every row they wrote carries the marker), and those that wrote receipts. */
const scrubs = (s: Statement[]) => s.filter((x) => x.tbl === "cm__gov_requests" && x.n > 0 && x.redacted === x.n).map((x) => x.n);
const receiptWrites = (s: Statement[]) => s.filter((x) => x.tbl === "cm__gov_receipts" && x.n > 0).map((x) => x.n);

/** Every row of every table of the shop schema, as text, with what this erasure made up masked: the ids of its privacy request and of the event that announces it, and the clock's stamps. */
async function snapshot(tx: Tx, requestId: string) {
  const masks = [requestId, ...(await tx.execute<{ id: string }>(sql`select id::text from base.cm__outbox where topic = 'customers/redact'`)).rows.map((r) => r.id)];
  const tables = (await tx.execute<{ t: string }>(sql`select table_name t from information_schema.tables where table_schema = 'base' and table_type = 'BASE TABLE' order by 1`)).rows.map((r) => r.t);
  const out = new Map<string, string[]>();
  for (const t of tables) {
    // db/0622 stamps a cart's or draft's address with the clock when the erasure clears it: a stamp written during this transaction reads as such.
    const rows = (await tx.execute<{ r: string }>(sql`select (case when (j ->> 'email_written_at')::timestamptz >= now() then j || '{"email_written_at": "during this erasure"}' else j end)::text r
      from (select to_jsonb(x) j from ${sql.identifier("base")}.${sql.identifier(t)} x) x`)).rows;
    out.set(t, rows.map((row) => masks.reduce((text, m) => text.replaceAll(m, "<made by this erasure>"), row.r)).sort());
  }
  return out;
}

describe("erasure writes a long history in runs of ids", () => {
  before(async () => {
    const w = opened = await orderWorld("erasechunks");
    const orgId = w.shop.orgId;
    const q = (text: string, args: unknown[] = []) => w.t.pool.query(text, args);
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "zqc-buyer@zqc-erase.test" });
    const buyer = order.customerId!;
    const recipient = await mk(w, "zqc-recipient@zqc-erase.test", "Zqcrecipient");
    // The gift case through the real route (db/0623 makes the recipient its owner), and the seed every copy below is made from.
    await w.ok("PATCH", `/orders/${order.number}`, { shippingAddress: { firstName: "Ada", lastName: "Buyer", address1: "1 Zqcgift St", address2: recipient, city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 1A1" } });
    await w.ok("PATCH", `/orders/${order.number}`, { note: "Zqcseed" });
    const theirs = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "zqc-recipient@zqc-erase.test" });
    await w.ok("PATCH", `/orders/${theirs.number}`, { note: "Zqcown keep this" });
    const [seed] = (await q(`select id from base.cm__gov_requests where org_id = $1 and action = 'cm.order.update' and params #>> '{body,note}' = 'Zqcseed'`, [orgId])).rows;

    await q(`insert into base.cm__orders select c.* from base.cm__orders o, generate_series(1, $3::int) g, jsonb_populate_record(null::base.cm__orders, to_jsonb(o) || jsonb_build_object(
        'id', uuidv7(), 'legacy_id', 7300000000 + g, 'number', 600000 + g, 'checkout_id', null, 'note', 'Zqcnote ' || g, 'status', 'closed', 'fulfillment_status', 'fulfilled',
        'stripe_checkout_session_id', 'cs_zqc_' || g, 'stripe_payment_intent_id', 'pi_zqc_' || g, 'stripe_charge_id', 'ch_zqc_' || g, 'stripe_invoice_id', null)) c
      where o.org_id = $1 and o.id = $2`, [orgId, order.id, ORDERS]);
    const route = await registerBillingRoute(w.db, orgId);
    await q(`insert into base.cm__subscription_contracts (org_id, id, legacy_id, customer_id, status, currency, stripe_subscription_id, billing_interval, billing_interval_count,
        delivery_interval, delivery_interval_count, lines, note, payment_provider, provider_account_id, merchant_account_id)
      select $1, uuidv7(), 7400000000 + g, $2, 'active', 'CAD', 'sub_zqc_' || g, 'MONTH', 1, 'MONTH', 1, '[]', 'Zqccnote ' || g, 'stripe', $3, $4 from generate_series(1, 20) g`, [orgId, buyer, route.providerAccountId, route.merchantAccountId]);
    await q(`insert into base.cm__subscription_drafts (org_id, id, contract_id, base_version, status, delivery_price_minor, lines, note)
      select org_id, uuidv7(), id, 1, 'open', 0, '[]', 'Zqcdnote ' || legacy_id from base.cm__subscription_contracts where org_id = $1 and customer_id = $2`, [orgId, buyer]);
    await q("analyze base.cm__orders, base.cm__subscription_contracts, base.cm__subscription_drafts");
    // A copy of the seed request per record of `records` (aliased x); db/0623's trigger labels each copy as it labels any request.
    const copy = (records: string, key: string, set: string, args: unknown[] = []) => q(`insert into base.cm__gov_requests select c.* from base.cm__gov_requests r, ${records},
        jsonb_populate_record(null::base.cm__gov_requests, to_jsonb(r) || jsonb_build_object('id', uuidv7(), 'idempotency_key', 'zqc-' || ${key}) || ${set}) c
      where r.org_id = $1 and r.id = $2`, [orgId, seed.id, ...args]);
    const ordersWhere = (also: string) => `(select * from base.cm__orders where org_id = $1 and note like 'Zqcnote %' ${also}) x`;
    const theirOrders = ordersWhere("");
    // Two edits of each order, every tenth naming the recipient as a whole value (the recipient owns it, the order makes it the buyer's); some never ran, some were decided with a note.
    for (const n of [1, 2]) {
      await copy(theirOrders, `'e${n}-' || x.number`, `jsonb_build_object('params', jsonb_build_object('idOrNumber', x.id::text, 'body', case when x.number % 10 = 0
          then jsonb_build_object('shippingAddress', jsonb_build_object('address1', 'Zqcreq street ' || x.number, 'address2', $3::text)) else jsonb_build_object('note', 'Zqcreq ' || x.number) end),
        'execution_result', case when x.number % 3 = 0 then null else r.execution_result end, 'decision_note', case when x.number % 4 = 0 then 'Zqcdecided' end)`, [recipient]);
    }
    // A refund of each order and a settled exchange of every fifth: they keep the ids and the amount the books read.
    await copy(theirOrders, "'rf-' || x.number", `jsonb_build_object('action', 'cm.payment.refund', 'params', jsonb_build_object('idOrNumber', x.id::text, 'amountMinor', 500, 'mode', 'refund', 'reason', 'Zqcrefund 9 Side Ave'))`);
    await copy(ordersWhere("and number % 5 = 0"),"'sx-' || x.number", `jsonb_build_object('action', 'cm.return.settle_exchange', 'params', jsonb_build_object('idOrNumber', x.id::text, 'returnId', uuidv7()::text, 'amountMinor', 900, 'note', 'Zqcsettle'))`);
    // Requests on their subscriptions and drafts, naming the recipient in an attribute.
    await copy("base.cm__subscription_contracts x", "'c-' || x.id", `jsonb_build_object('action', 'cm.subscription.update', 'params', jsonb_build_object('contractId', x.id::text, 'body', jsonb_build_object('note', 'Zqcreq', 'customAttributes', jsonb_build_array(jsonb_build_object('key', 'gift_for', 'value', $3::text)))))`, [recipient]);
    await copy("base.cm__subscription_drafts x", "'d-' || x.id", `jsonb_build_object('action', 'cm.subscription.draft_edit', 'params', jsonb_build_object('draftId', x.id::text, 'body', jsonb_build_object('note', 'Zqcreq', 'customAttributes', jsonb_build_array(jsonb_build_object('key', 'gift_for', 'value', $3::text)))))`, [recipient]);
    // Requests made before subjects were recorded, found by the buyer's address; and requests that name the buyer and the recipient together (theirs and another's).
    await copy("generate_series(1, 30) x(g)", "'a-' || x.g", `jsonb_build_object('action', 'cm.customer.update', 'params', jsonb_build_object('body', jsonb_build_object('email', 'zqc-buyer@zqc-erase.test', 'note', 'Zqcaddr ' || x.g)), 'outcome', null, 'execution_result', null)`);
    await q(`update base.cm__gov_requests set subject_customer_ids = '{}', subject_owner_id = null where org_id = $1 and idempotency_key like 'zqc-a-%'`, [orgId]);
    await copy("generate_series(1, 40) x(g)", "'s-' || x.g", `jsonb_build_object('action', 'cm.customer.update', 'params', jsonb_build_object('body', jsonb_build_object('customers', jsonb_build_array($3::text, $4::text), 'note', 'Zqcshared ' || x.g)), 'outcome', null, 'execution_result', null)`, [buyer, recipient]);
    // Customers whose histories are 0, 1, 10, 11 and 35 requests long, each request on their own order.
    const history = new Map<number, string>();
    for (const k of [0, 1, 10, 11, 35]) {
      const placed = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: `zqc-k${k}@zqc-erase.test` });
      history.set(k, placed.customerId!);
      await copy("generate_series(1, $4::int) x(g)", `'k${k}-' || x.g`, `jsonb_build_object('params', jsonb_build_object('idOrNumber', $3::text, 'body', jsonb_build_object('note', 'Zqcreq k')), 'outcome', null, 'execution_result', null)`, [placed.id, k]);
    }
    // Each request's receipts (one with a detail and a note, one with neither), and the outcome still to be told to Base of every third.
    await q(`insert into base.cm__gov_receipts (org_id, id, request_id, mode, action, event, requester_id, requester_display, note, params_sha256, detail)
      select r.org_id, uuidv7(), r.id, 'base', r.action, e.event, 'staff', 'Staff', e.note, r.params_sha256, e.detail from base.cm__gov_requests r,
        (values ('requested', 'Zqcrcpt note', '{"address1": "Zqcrcpt St"}'::jsonb), ('executed', null, null)) e(event, note, detail)
      where r.org_id = $1`, [orgId]);
    await q(`insert into base.cm__gov_outcome_outbox (org_id, request_id, outcome) select org_id, id, jsonb_build_object('status', 'executed', 'detail', jsonb_build_object('address1', 'Zqcout St'))
      from base.cm__gov_requests where org_id = $1 and abs(hashtext(id::text)) % 3 = 0`, [orgId]);
    // Another shop holding the same requests, receipts and outcomes under the same ids: no run may reach across the shop.
    const other = await seedShop(w.t.db, { stockA: 1, stockB: 1 });
    await q(`insert into base.cm__gov_requests select c.* from base.cm__gov_requests r, jsonb_populate_record(null::base.cm__gov_requests, to_jsonb(r) || jsonb_build_object('org_id', $2::uuid)) c where r.org_id = $1`, [orgId, other.orgId]);
    await q(`insert into base.cm__gov_receipts select c.* from base.cm__gov_receipts r, jsonb_populate_record(null::base.cm__gov_receipts, to_jsonb(r) || jsonb_build_object('org_id', $2::uuid)) c where r.org_id = $1`, [orgId, other.orgId]);
    await q(`insert into base.cm__gov_outcome_outbox select c.* from base.cm__gov_outcome_outbox r, jsonb_populate_record(null::base.cm__gov_outcome_outbox, to_jsonb(r) || jsonb_build_object('org_id', $2::uuid)) c where r.org_id = $1`, [orgId, other.orgId]);
    await q("analyze base.cm__gov_requests, base.cm__gov_receipts, base.cm__gov_outcome_outbox");
    // What the tests read: each statement that writes requests or receipts, with how many rows it wrote and how many of them carry the marker. A trigger that
    // slows each request written while `zqc.slow` is on, as a loaded runner slows db/0623's.
    await q(`create table public.zqc_statements (seq bigserial primary key, tbl text not null, n int not null, redacted int not null)`);
    await q(`create function public.zqc_count() returns trigger language plpgsql as $f$ begin
        if TG_TABLE_NAME = 'cm__gov_requests' then insert into public.zqc_statements (tbl, n, redacted) select TG_TABLE_NAME, count(*), count(*) filter (where params ? 'redacted') from n;
        else insert into public.zqc_statements (tbl, n, redacted) select TG_TABLE_NAME, count(*), count(*) filter (where detail = '{"redacted": true}' or note = '[redacted]') from n; end if;
        return null; end $f$`);
    await q("create trigger zqc_count after update on base.cm__gov_requests referencing new table as n for each statement execute function public.zqc_count()");
    await q("create trigger zqc_count after update on base.cm__gov_receipts referencing new table as n for each statement execute function public.zqc_count()");
    await q(`create function public.zqc_slow() returns trigger language plpgsql as $f$ begin if current_setting('zqc.slow', true) = 'on' then perform pg_sleep(0.002); end if; return new; end $f$`);
    await q("create trigger zqc_slow before update on base.cm__gov_requests for each row execute function public.zqc_slow()");

    const counted = (await q(`select count(*) filter (where idempotency_key like 'zqc-%' and idempotency_key not like 'zqc-k%')::int requests,
        count(*) filter (where subject_owner_id = $2 and idempotency_key like 'zqc-e%')::int "recipientOwned",
        count(*) filter (where $3 = any(subject_customer_ids) and subject_owner_id is distinct from $3 and not (subject_customer_ids <@ array[$3]::uuid[]) and idempotency_key like 'zqc-s-%')::int shared
      from base.cm__gov_requests where org_id = $1`, [orgId, recipient, buyer])).rows[0];
    assert.ok(counted.requests > 2_000, `the setup: more than two runs of 1,000 requests (${counted.requests})`);
    assert.equal(counted.recipientOwned, 2 * ORDERS / 10, "the setup: db/0623 gave every tenth edit to the recipient");
    assert.equal(counted.shared, 40, "the setup: the requests that name both are theirs and another's (not wholly the buyer's)");
    world = { w, orgId, otherOrgId: other.orgId, buyer, recipient, history };
  });
  after(async () => { await opened?.done(); });

  test("a scrub that runs past the statement timeout as one statement completes in runs", async () => {
    const left = await inTx(async (outer) => {
      await outer.execute(sql`select set_config('zqc.slow', 'on', true), set_config('statement_timeout', '3000', true)`);
      return (await attempt(outer, world.buyer, 100, async (tx) => (await tx.execute<{ n: number }>(sql`select count(*)::int n from base.cm__gov_requests
        where org_id = ${world.orgId} and idempotency_key like 'zqc-%' and idempotency_key not like 'zqc-k%' and idempotency_key not like 'zqc-s-%' and params::text ~ ${WORDS}`)).rows[0].n)).result;
    });
    assert.equal(left, 0, "every request of the buyer is wiped");
  });

  test("the number of statements follows the length of the history, at most one run of ids each", async () => {
    for (const [k, expected] of [[0, 0], [1, 1], [10, 1], [11, 2], [35, 4]] as const) {
      const { statements } = await inTx((outer) => attempt(outer, world.history.get(k)!, 10, async () => null));
      const requests = scrubs(statements), receipts = receiptWrites(statements);
      assert.equal(requests.length, expected, `${k} requests: ${JSON.stringify(requests)}`);
      assert.equal(requests.reduce((a, b) => a + b, 0), k, `${k} requests are wiped`);
      assert.ok(requests.every((n) => n <= 10), `${k} requests: no statement writes more than 10 (${JSON.stringify(requests)})`);
      assert.equal(receipts.length, expected, `${k} requests' receipts: ${JSON.stringify(receipts)}`);
      assert.equal(receipts.reduce((a, b) => a + b, 0), 2 * k, `${k} requests' receipts are written`);
    }
  });

  test("the database after an erasure in runs of 7 and of the default size is the one after a single run", async () => {
    const runs = await inTx(async (outer) => {
      const of = async (chunk: number | undefined) => attempt(outer, world.buyer, chunk, (tx, requestId) => snapshot(tx, requestId));
      return { seven: await of(7), byDefault: await of(undefined), whole: await of(1_000_000_000) };
    });
    const whole = runs.whole.result;
    assert.equal(scrubs(runs.whole.statements).length, 1, "the reference run wipes the requests in one statement");
    assert.ok(scrubs(runs.byDefault.statements).length >= 3, `the default run splits the requests (${JSON.stringify(scrubs(runs.byDefault.statements))})`);
    assert.ok(scrubs(runs.seven.statements).length > 300, "the run of 7 splits them many times");
    const requests = whole.get("cm__gov_requests")!.map((r) => JSON.parse(r) as { org_id: string; params: unknown });
    const shop = requests.filter((r) => r.org_id === world.orgId).map((r) => JSON.stringify(r.params));
    assert.ok(requests.some((r) => r.org_id === world.otherOrgId && JSON.stringify(r.params).includes("Zqcreq")), "the snapshot reads the other shop's requests, which keep their words");
    assert.ok(shop.some((p) => p.includes("Zqcown keep this")), "the recipient's own request keeps its words");
    assert.ok(shop.some((p) => p.includes("Zqcshared")), "the shared requests keep the other customer's part");
    assert.ok(shop.some((p) => p.includes("Zqcreq k")), "the other customers' requests keep their words");
    assert.deepEqual(shop.filter((p) => /Zqc(req(?! k)|refund|settle|addr)/.test(p)), [], "the buyer's requests are wiped");
    for (const [name, run] of [["7", runs.seven.result], ["default", runs.byDefault.result]] as const) {
      const differ = [...whole.keys()].filter((t) => JSON.stringify(run.get(t)) !== JSON.stringify(whole.get(t)));
      const first = differ.map((t) => ({ t, only: run.get(t)!.filter((r) => !whole.get(t)!.includes(r)).slice(0, 2), missing: whole.get(t)!.filter((r) => !run.get(t)!.includes(r)).slice(0, 2) }));
      assert.deepEqual(first, [], `runs of ${name}: these tables differ from the single run`);
    }
  });
});
