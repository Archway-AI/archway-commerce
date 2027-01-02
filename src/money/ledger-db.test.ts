// The model's cases through the database (LEDGER-DESIGN v3.2, 7.3 run on Postgres): every correct case is appended command by command
// with src/money/append.ts; at every group boundary the database holds the planner's entries and the SQL rules of db/0723 return no row.
// Every faulty input, written as its final state, gives the row of the rule named for it (or, for a constraint, is refused by it).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { testDatabase } from "../checkout/test-support.ts";
import { append, ensurePlaced, lockOrdersMoney, readEntries, ReplayConflict, type Sql } from "./append.ts";
import { append as appendModel, derive, newOrder, plan, type Command, type Entry } from "./ledger.ts";
import { CORRECT, driftCase, FAULTY, type Ctx } from "./ledger-cases.ts";
import { insertOrder, insertRequest, mapCommand, namedEntry, Names, ruleRows, writeToday } from "./ledger-test-support.ts";
import { bookedByLine, refundTaxScenarios } from "./refund-tax-test-support.ts";

const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? `${x}n` : x));
const noChecks = { check: () => {} };

async function inTx<T>(pool: pg.Pool, run: (tx: pg.PoolClient) => Promise<T>, commit = true): Promise<T> {
  const tx = await pool.connect();
  try {
    await tx.query("begin");
    const out = await run(tx);
    await tx.query(commit ? "commit" : "rollback");
    return out;
  } catch (error) {
    await tx.query("rollback");
    throw error;
  } finally {
    tx.release();
  }
}

// Every line id a case uses (FK of line_id), and every request id its commands name (FK of request_id).
function namesOf(c: Ctx) {
  const lines = new Set<string>(), requests = new Set<string>();
  const walk = (v: unknown, key: string) => {
    if (Array.isArray(v)) v.forEach((x) => walk(x, key));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
    else if (typeof v === "string" && (key === "line" || key === "line_id") && v !== "shipping") lines.add(v);
    else if (typeof v === "string" && (key === "requestId")) requests.add(v);
  };
  walk(c.history, "");
  for (const s of c.snaps) walk(s.entries, "");
  return { lines: [...lines], requests: [...requests] };
}

async function orderFor(pool: pg.Pool, c: Ctx) {
  const h = c.o.header;
  const { lines, requests } = namesOf(c);
  const o = await insertOrder(pool, { lines, currency: h.currency as string, taxesIncluded: !!h.taxesIncluded,
    shopCurrency: (h.shopCurrency as string | null) ?? null, shopTotal: h.shopTotal as bigint | undefined,
    exchangeRate: h.exchangeRate ?? undefined });
  const names = new Names({ ...o.lineIds, [h.orderId as string]: o.orderId }); // the model's order id names the sale entries' source
  for (const r of requests) await insertRequest(pool, o.orgId, names.id(r));
  return { ...o, names };
}

const comparable = (es: Entry[], names: Names) => es.map((e) => namedEntry(e, names));
const project = (model: Entry[], db: Record<string, unknown>[]) =>
  model.map((e, i) => Object.fromEntries(Object.keys(db[i] ?? e).filter((k) => k !== "command_hash").map((k) => [k, (e as unknown as Record<string, unknown>)[k] ?? null])));

/** Appends a model case's commands through `append`, one transaction each, and at every group boundary checks that the database holds
 * the planner's entries and that the SQL rules return no row (today's rows written in a rolled-back transaction). */
async function appendAll(pool: pg.Pool, id: string, c: Ctx) {
  const { orgId, orderId, names } = await orderFor(pool, c);
  let groups = 0;
  const done = new Map<string, Ctx["history"][number]>();
  let h = 0;
  for (const s of c.snaps) {
    if (s.tag.endsWith("(refused)")) continue; // a refusal writes nothing; the planner's refusals are checked in ledger.test.ts
    const next = c.history[h];
    const cmd = next?.key === s.tag ? (h++, next) : done.get(s.tag);
    assert.ok(cmd, `${id}: snapshot ${s.tag} has a command`);
    if (cmd.type === "cancel") await pool.query("update base.cm__orders set status = 'cancelled' where org_id = $1 and id = $2", [orgId, orderId]);
    const r = await inTx(pool, (tx) => append(tx as unknown as Sql, orgId, orderId, mapCommand(cmd, names)));
    assert.ok(!("refused" in r), `${id}: ${cmd.key} refused: ${"refused" in r ? r.refused.message : ""}`);
    assert.equal("replayed" in r && r.replayed, done.has(cmd.key), `${id}: ${cmd.key} replayed only when seen before`);
    done.set(cmd.key, cmd);
    const db = comparable(await readEntries(pool as unknown as Sql, orgId, orderId), names);
    assert.equal(json(db), json(project(s.entries, db)), `${id} at ${s.tag}: the database holds the planner's entries`);
    const rows = await inTx(pool, async (tx) => { await writeToday(tx, orgId, orderId, s, names); return ruleRows(tx, orgId, orderId); }, false);
    assert.deepEqual(rows, [], `${id} at ${s.tag}: no rule row`);
    groups++;
  }
  assert.equal(h, c.history.length, `${id}: every command was appended`);
  return { orgId, orderId, names, groups };
}

describe("model cases through the database: correct sequences", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let boundaries = 0, replays = 0, conflicts = 0;
  before(async () => { t = await testDatabase("money_cases"); });
  after(async () => {
    try {
      const { rows } = await t.pool.query("select rule, count(*)::int as n from base.cm_money_rule_rows(null, null) group by rule");
      assert.deepEqual(rows, [], "the rules over every order at once return no row");
      console.log(`# correct cases: ${Object.keys(CORRECT).length}, group boundaries checked: ${boundaries}, replays: ${replays}, conflicts: ${conflicts}`);
    } finally { await t?.drop(); }
  });

  for (const [id, fn] of Object.entries(CORRECT)) {
    test(id, async () => {
      const c = fn(noChecks);
      const { orgId, orderId, names, groups } = await appendAll(t.pool, id, c);
      boundaries += groups;
      // Replay (3.2): each command again writes nothing; each with changed inputs throws replay_conflict.
      const before = json(await readEntries(t.pool as unknown as Sql, orgId, orderId));
      const flags = json((await t.pool.query("select * from base.cm__money_flags where org_id = $1 order by id", [orgId])).rows);
      for (const cmd of c.history) {
        const r = await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, mapCommand(cmd, names)));
        assert.ok("replayed" in r && r.replayed, `${id}: ${cmd.key} replays`);
        replays++;
        await assert.rejects(inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, mapCommand({ ...cmd, changed: 1 }, names))), ReplayConflict);
        conflicts++;
      }
      assert.equal(json(await readEntries(t.pool as unknown as Sql, orgId, orderId)), before, `${id}: replay wrote no entry`);
      assert.equal(json((await t.pool.query("select * from base.cm__money_flags where org_id = $1 order by id", [orgId])).rows), flags, `${id}: replay changed no flag`);
      // Today's rows of the final state stay, so the rules over every order at once (after) read each case's end state.
      await inTx(t.pool, (tx) => writeToday(tx, orgId, orderId, c.snaps.at(-1)!, names));
    });
  }
});

describe("a refused command through the database", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("money_refused"); });
  after(async () => { await t?.drop(); });
  test("writes no entry, no flag and no command row, so a retry is planned again (1.4)", async () => {
    const c = CORRECT.S1(noChecks);
    const { orgId, orderId, names } = await orderFor(t.pool, c);
    for (const cmd of c.history.filter((x) => x.type === "place" || x.type === "pay"))
      await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, mapCommand(cmd, names)));
    const count = async () => (await t.pool.query(`select (select count(*) from base.cm__order_money_entries where org_id = $1)::int as e,
      (select count(*) from base.cm__money_commands where org_id = $1)::int as m, (select count(*) from base.cm__money_flags where org_id = $1)::int as f`, [orgId])).rows[0];
    const before = await count();
    const goodwill = { type: "refund", key: "rx", refundId: "rx", legs: [{ tender: "stripe", ref: "pi_1", amount: 1000n }], G: 0n };
    for (let i = 0; i < 2; i++) {
      const r = await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, mapCommand(goodwill, names)));
      assert.ok("refused" in r && r.refused.code === "goodwill_exceeded", json(r));
    }
    assert.deepEqual(await count(), before);
  });
});

// The model checks its shop drift sweep (2.5: 3600 runs per reversal) against every rule; here the rules are SQL, so a sample of the
// sweep runs through append on Postgres. A reversal that recomputes its shop share instead of copying it (mutation M19) shows here.
describe("shop money drift through the database (the model's sweep, sampled)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let orders = 0, groups = 0;
  before(async () => { t = await testDatabase("money_drift"); });
  after(async () => {
    try { console.log(`# shop drift: ${orders} orders, ${groups} group boundaries with no rule row`); } finally { await t?.drop(); }
  });
  for (const [reverse, step] of [["first", 7n], ["second", 13n]] as const) {
    test(`reverse the ${reverse} of two refunds, refund the rest: a and b from 100 to 6000 in steps of ${step * 100n}`, async () => {
      for (let a = 1n; a <= 60n; a += step) for (let b = 1n; b <= 60n; b += step) {
        const id = `drift ${reverse} a=${a * 100n} b=${b * 100n}`;
        const r = await appendAll(t.pool, id, driftCase(reverse, a * 100n, b * 100n));
        const { rows } = await t.pool.query("select sum(shop_amount_minor)::text as shop from base.cm__order_money_entries where org_id = $1 and kind = 'refund'", [r.orgId]);
        assert.equal(rows[0].shop, "-10000", `${id}: the refunds add up to the shop total`);
        orders++; groups += r.groups;
      }
    });
  }
});

describe("two appends at once on one order (section 6; lesson 39)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("money_concurrent"); });
  after(async () => { await t?.drop(); });
  test("different commands take the order lock in turn; the same command twice writes once and replays once", async () => {
    const c = CORRECT.S1(noChecks);
    const { orgId, orderId, names } = await orderFor(t.pool, c);
    const [place, pay] = c.history;
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, mapCommand(place, names)));
    const edit = { type: "edit", key: "e-concurrent", editId: "e-concurrent", changes: [{ line: "B", qty: 1n, amount: 1000n }] };
    const results = await Promise.all([pay, edit, pay].map((cmd) => inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, mapCommand(cmd, names)))));
    assert.equal(results.filter((r) => "replayed" in r && r.replayed).length, 1, json(results));
    const es = await readEntries(t.pool as unknown as Sql, orgId, orderId);
    assert.deepEqual(es.map((e) => e.seq), es.map((_, i) => i + 1), "seq 1..n with no gap");
    const { rows } = await t.pool.query("select group_key from base.cm__money_commands where org_id = $1 order by group_key", [orgId]);
    assert.deepEqual(rows.map((r) => r.group_key), ["e-concurrent", "pay", "place"]);
    assert.deepEqual(await ruleRows(t.pool, orgId, orderId).then((r) => r.filter((x) => !x.rule.startsWith("P1"))), []);
  });
  // The order row lock (FOR NO KEY UPDATE, taken before any read or insert) is what serialises appenders: without it, concurrent appenders read
  // the same last seq and all but one fail on cm_ome_seq.
  test("24 different commands at once on one order commit as seq 1..n with no duplicate error", async () => {
    const c = CORRECT.S1(noChecks);
    const { orgId, orderId, names } = await orderFor(t.pool, c);
    const pays = Array.from({ length: 24 }, (_, i) => ({ type: "pay", key: `pay${i}`, ref: `pi_${i}`, amount: 10n }));
    const results = await Promise.all(pays.map((cmd) => inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, mapCommand(cmd, names)))));
    assert.equal(results.filter((r) => "replayed" in r && !r.replayed).length, 24);
    const es = await readEntries(t.pool as unknown as Sql, orgId, orderId);
    assert.deepEqual(es.map((e) => e.seq), Array.from({ length: 24 }, (_, i) => i + 1));
  });
});

// LEDGERFIX2 4b: a caller writes today's child rows of the order (a refund row) before it appends. The child row's foreign key takes a
// key-share lock on the order; FOR UPDATE conflicts with it and two such transactions deadlock (40P01). FOR NO KEY UPDATE does not.
describe("a child row, then an append, in two transactions at once (section 6)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("money_childlock"); });
  after(async () => { await t?.drop(); });
  test("both transactions commit, with no deadlock", async () => {
    const c = CORRECT.S1(noChecks);
    const { orgId, orderId, names } = await orderFor(t.pool, c);
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, mapCommand(c.history[0], names)));
    const txs = [await t.pool.connect(), await t.pool.connect()];
    try {
      for (const [i, tx] of txs.entries()) {
        await tx.query("begin");
        await tx.query("set local deadlock_timeout = '100ms'");
        await tx.query("insert into base.cm__refunds (org_id, id, order_id, amount_minor, status) values ($1, gen_random_uuid(), $2, $3, 'pending')", [orgId, orderId, i + 1]);
      }
      const results = await Promise.allSettled(txs.map(async (tx, i) => {
        const r = await append(tx as unknown as Sql, orgId, orderId, { type: "pay", key: `pay-child${i}`, ref: `pi_c${i}`, amount: 10n });
        await tx.query("commit");
        return r;
      }));
      assert.deepEqual(results.map((r) => r.status === "rejected" ? (r.reason as { code?: string }).code : "committed"), ["committed", "committed"]);
    } finally {
      for (const tx of txs) { await tx.query("rollback").catch(() => {}); tx.release(); }
    }
    const { rows } = await t.pool.query("select group_key from base.cm__money_commands where org_id = $1 and group_key like 'pay-child%' order by 1", [orgId]);
    assert.deepEqual(rows.map((r) => r.group_key), ["pay-child0", "pay-child1"]);
  });
});

// LEDGER2A item 5: a transaction that appends to two orders locks both first, in id order (lockOrdersMoney), so two transactions naming
// the same orders in opposite order wait for each other instead of deadlocking. Ten pairs race; without the id order Postgres ends one
// transaction of most pairs with 40P01.
describe("two orders appended in opposite order by two transactions at once (section 6)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("money_twoorders"); });
  after(async () => { await t?.drop(); });
  test("each transaction locks both orders first; all ten pairs commit, with no deadlock", async () => {
    const outcomes: string[] = [];
    for (let pair = 0; pair < 10; pair++) {
      const a = await insertOrder(t.pool, { lines: [] });
      const b = await insertOrder(t.pool, { lines: [], orgId: a.orgId });
      const run = (ids: string[], k: number) => inTx(t.pool, async (tx) => {
        await tx.query("set local deadlock_timeout = '50ms'");
        await lockOrdersMoney(tx as unknown as Sql, a.orgId, ids);
        for (const id of ids) await append(tx as unknown as Sql, a.orgId, id, { type: "pay", key: `pay${k}`, ref: `pi_${k}`, amount: 10n });
      });
      const results = await Promise.allSettled([run([a.orderId, b.orderId], 0), run([b.orderId, a.orderId], 1)]);
      outcomes.push(...results.map((r) => (r.status === "rejected" ? (r.reason as { code?: string }).code ?? String(r.reason) : "committed")));
    }
    assert.deepEqual(outcomes, Array(20).fill("committed"));
  });
});

describe("replay through the database (PR #54 review)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("money_replay"); });
  after(async () => { await t?.drop(); });
  test("an identical command with its fields in another order, or a null field left out, returns its committed group", async () => {
    const { orgId, orderId, names } = await orderFor(t.pool, CORRECT.S1(noChecks));
    const cmd = mapCommand({ type: "place", key: "place", lines: [{ line: "B", qty: 3n, amount: 3000n }], shipping: { amount: 500n } }, names);
    const first = await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, cmd));
    const again = { shipping: { amount: 500n }, lines: [{ amount: 3000n, qty: 3n, line: cmd.lines![0].line }], tender: null, key: "place", type: "place" };
    const r = await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, again));
    assert.ok("replayed" in r && r.replayed, json(r));
    assert.equal(json(r.entries), json("entries" in first ? first.entries : null));
  });
});

describe("an imported order through the database (PR #54 review)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("money_import"); });
  after(async () => { await t?.drop(); });
  test("append keeps the stored financial status of an order marked source=shopify, as the planner does, and the rules agree", async () => {
    const { orgId, orderId, lineIds } = await insertOrder(t.pool, { lines: ["B"] });
    await t.pool.query(`update base.cm__orders set source = 'shopify', source_id = 'sh_1', financial_status = 'authorized', subtotal_minor = 100, total_minor = 100
      where org_id = $1 and id = $2`, [orgId, orderId]);
    const place: Command = { type: "place", key: "place", lines: [{ line: lineIds.B, qty: 1n, amount: 100n }] };
    const planned = derive({ orderId, currency: "EUR", taxesIncluded: false, shopCurrency: null, imported: true, importedStatus: "authorized" },
      plan(place, { orderId, currency: "EUR", taxesIncluded: false, shopCurrency: null, imported: true, importedStatus: "authorized" }, [], []).entries!).status;
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, place));
    const { rows: [o] } = await t.pool.query("select financial_status from base.cm__orders where org_id = $1 and id = $2", [orgId, orderId]);
    assert.deepEqual([o.financial_status, planned], ["authorized", "authorized"]);
    assert.deepEqual(await ruleRows(t.pool, orgId, orderId), []);
  });
});

// ---- faulty inputs: the final state of each, written as stored rows, gives the row of its rule ----
// A rule that is a constraint (CHECK_<x>, the unique indexes) must refuse the write by that name. A query rule whose state another
// constraint refuses first is checked with that constraint removed inside the rolled-back transaction, and listed (BLOCKED).
const CONSTRAINT_OF = (rule: string) =>
  rule === "CHECK_mc_command" ? "cm_mc_command" : rule.startsWith("CHECK_") ? `cm_ome_${rule.slice(6)}`
  : ({ P3_unique_reverses_seq: "cm_ome_reverses", P8_group_key_unique: "cm_ome_group_key", P8_flag_unique_open: "cm_mf_one_open" } as Record<string, string>)[rule];
const KEY = /^(sale|edit|units|return|xret|xline|fee|conc|cret|debt|pay|refund|dispute|res|tax|rev):[A-Za-z0-9_.:-]+$/;
const hashBytes = (h: string) => (/^([0-9a-f]{2})+$/.test(h) ? Buffer.from(h, "hex") : Buffer.from(h, "utf8"));
const ENTRY_COLUMNS = ["seq", "group_seq", "group_kind", "group_key", "kind", "target", "line_id", "quantity", "amount_minor", "tax_minor", "included_tax_minor",
  "currency", "shop_amount_minor", "shop_tax_minor", "tender", "tender_ref", "stripe_refundable", "destination", "destination_ref", "tax_owner", "tax_txn", "tax_ref",
  "source_kind", "source_id", "request_id", "base_request_id", "return_id", "return_generation", "scope_seq", "reverses_seq", "of_seq", "cause", "concession_reason",
  "replay_key", "origin"];
const UUID_COLUMNS = new Set(["line_id", "request_id", "return_id"]);
const ID_TEXT_COLUMNS = new Set(["source_id", "base_request_id", "tax_ref"]);

async function writeState(tx: pg.PoolClient, rule: string, c: Ctx, orgId: string, orderId: string, names: Names, universe: Set<string>) {
  const s = c.snaps.at(-1)!;
  const value = (k: string, v: unknown) => {
    if (v === undefined || v === null) return null;
    if (typeof v === "bigint") return v.toString();
    if (typeof v === "string" && UUID_COLUMNS.has(k)) return names.id(v);
    if (typeof v === "string" && ID_TEXT_COLUMNS.has(k) && universe.has(v)) return names.id(v);
    // Injected entries carry test keys (faulty:<key>:<i>); the key CHECK would refuse them first, so they get a known prefix.
    if (k === "replay_key" && rule !== "CHECK_replay_key" && !KEY.test(v as string)) return `fee:inject:${(v as string) || "empty"}`;
    return v;
  };
  const shopRun = rule === "CHECK_shop_run";
  for (const e of s.entries) {
    const row = e as unknown as Record<string, unknown>;
    const cols = [...ENTRY_COLUMNS, ...(shopRun ? ["shop_run"] : [])];
    await tx.query(`insert into base.cm__order_money_entries (org_id, order_id, id, command_hash, ${cols.join(", ")})
      values ($1, $2, gen_random_uuid(), $3, ${cols.map((_, i) => `$${i + 4}`).join(", ")})`,
      [orgId, orderId, hashBytes(String(row.command_hash ?? "")), ...cols.map((k) => value(k, row[k]))]);
  }
  for (const m of s.commands)
    await tx.query("insert into base.cm__money_commands (org_id, order_id, group_key, command_hash, command, first_seq) values ($1, $2, $3, $4, $5, $6)",
      [orgId, orderId, m.group_key, hashBytes(m.command_hash), m.command, m.first_seq]);
  for (const f of s.flags)
    await tx.query(`insert into base.cm__money_flags (org_id, id, order_id, rule, opened_seq, closed_seq, closed_at, closed_by_kind, resolution)
      values ($1, gen_random_uuid(), $2, $3, $4, $5, case when $5::int is null then null else now() end, $6, $7)`,
      [orgId, orderId, f.rule, f.opened_seq, f.closed_seq, f.closed_seq == null ? null : (f.closed_by_kind ?? "entry"), f.resolution]);
  await writeToday(tx, orgId, orderId, s, names, { financialStatus: s.financialStatus });
}

describe("model cases through the database: faulty inputs", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  const blocked: string[] = [];
  let named = 0;
  before(async () => { t = await testDatabase("money_faulty"); });
  after(async () => {
    console.log(`# faulty inputs: ${Object.keys(FAULTY).length}, named rule rows or constraint refusals: ${named}; checked with a blocker removed: ${blocked.length}`);
    for (const b of blocked) console.log(`#   BLOCKED ${b}`);
    await t?.drop();
  });

  for (const [id, { rule, build }] of Object.entries(FAULTY)) {
    test(`${id} -> ${rule}`, async () => {
      const c = build();
      await inTx(t.pool, async (tx) => {
        const h = c.o.header;
        const { lines, requests } = namesOf(c);
        const o = await insertOrder(tx, { lines, currency: h.currency, taxesIncluded: !!h.taxesIncluded, shopCurrency: h.shopCurrency ?? null, shopTotal: h.shopTotal });
        const names = new Names({ ...o.lineIds, [h.orderId]: o.orderId });
        for (const r of requests) await insertRequest(tx, o.orgId, names.id(r));
        const s = c.snaps.at(-1)!;
        const universe = new Set<string>([...lines, ...requests, h.orderId, ...s.stored.refunds.map((r) => r.id!), ...s.stored.edits.map((e) => e.id!),
          ...s.stored.paymentTxns.map((p) => p.id!), ...Object.keys(s.sources.status).map((k) => k.slice(k.indexOf(":") + 1)), ...Object.keys(s.sources.requests)]);
        const constraint = CONSTRAINT_OF(rule);
        const removed: string[] = [];
        for (;;) {
          await tx.query("savepoint state");
          try {
            await writeState(tx, rule, c, o.orgId, o.orderId, names, universe);
          } catch (error) {
            const err = error as { constraint?: string; message: string };
            await tx.query("rollback to savepoint state");
            if (rule === "CHECK_shop_run") { assert.match(err.message, /non-DEFAULT value into column "shop_run"/); named++; return; }
            if (constraint && (err.constraint === constraint || err.message.includes(constraint))) { named++; return; }
            assert.ok(!constraint, `${id}: refused by ${err.constraint ?? err.message}, not ${constraint}`);
            assert.ok(err.constraint && removed.length < 3, `${id}: refused: ${err.message}`);
            const { rows: [k] } = await tx.query("select conrelid::regclass::text as tb from pg_constraint where conname = $1", [err.constraint]);
            await tx.query(k ? `alter table ${k.tb} drop constraint ${err.constraint}` : `drop index base.${err.constraint}`);
            removed.push(err.constraint!);
            continue;
          }
          break;
        }
        assert.ok(!constraint, `${id}: ${constraint} did not refuse the state`);
        const rows = await ruleRows(tx, o.orgId, o.orderId);
        assert.ok(rows.some((r) => r.rule === rule), `${id}: no ${rule} row; rows: ${json(rows.map((r) => r.rule))}`);
        if (removed.length) blocked.push(`${id} -> ${rule}: first refused by ${removed.join(", ")}`);
        named++;
      }, false);
    });
  }
});

// Step 2A condition 1: an empty zero-total placement on a foreign-currency market order uses the order's frozen exchange_rate
// (or an explicit shopTotal anchor on the first non-zero edit) rather than booking shop amount 0.
describe("an empty zero-total placement through the database (step 2A condition 1)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("money_empty"); });
  after(async () => { await t?.drop(); });
  test("an edit adding a line worth 100 converts at the order's frozen exchange rate, matching the planner", async () => {
    const { orgId, orderId, lineIds } = await insertOrder(t.pool, { lines: ["B"], shopCurrency: "USD", shopTotal: 0n, exchangeRate: "1.35" });
    const cmds: Command[] = [
      { type: "place", key: "place", lines: [] },
      { type: "edit", key: "e1", editId: "e1", changes: [{ line: lineIds.B, qty: 1n, amount: 100n }] },
      { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 100n },
    ];
    const model = newOrder(orderId, { shopCurrency: "USD", shopTotal: 0n, exchangeRate: "1.35" });
    for (const cmd of cmds) {
      const r = await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, cmd));
      const m = appendModel(model, cmd);
      assert.ok(!("refused" in r) && !m.refused, json([r, m]));
    }
    const db = await readEntries(t.pool as unknown as Sql, orgId, orderId);
    assert.deepEqual(db.map((e) => [e.kind, e.amount_minor, e.shop_amount_minor]), [["edit_change", 100n, 74n], ["payment", 100n, 74n]]);
    assert.deepEqual(db.map((e) => [e.kind, e.amount_minor, e.shop_amount_minor]), model.entries.map((e) => [e.kind, e.amount_minor, e.shop_amount_minor]));
  });
  test("an explicit shopTotal anchor on the first non-zero edit persists across transactions even when it matches rounded exchange_rate", async () => {
    // At exchange_rate 1.35, 100 rounds to 74, yet an explicit 74/100 anchor must persist so 10000 books 7400 (not 7407).
    const { orgId, orderId, lineIds } = await insertOrder(t.pool, { lines: ["B"], shopCurrency: "USD", shopTotal: 0n, exchangeRate: "1.35" });
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, { type: "place", key: "place", lines: [] }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, { type: "edit", key: "e1", editId: "e1", changes: [{ line: lineIds.B, qty: 1n, amount: 100n }], shopTotal: 74n }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 10000n }));
    const db = await readEntries(t.pool as unknown as Sql, orgId, orderId);
    assert.deepEqual(db.map((e) => [e.kind, e.amount_minor, e.shop_amount_minor]), [["edit_change", 100n, 74n], ["payment", 10000n, 7400n]]);
  });
  test("a rate-derived edit retains frozen exchange_rate across transactions (10000 books 7407)", async () => {
    const { orgId, orderId, lineIds } = await insertOrder(t.pool, { lines: ["B"], shopCurrency: "USD", shopTotal: 0n, exchangeRate: "1.35" });
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, { type: "place", key: "place", lines: [] }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, { type: "edit", key: "e1", editId: "e1", changes: [{ line: lineIds.B, qty: 1n, amount: 100n }] }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 10000n }));
    const db = await readEntries(t.pool as unknown as Sql, orgId, orderId);
    assert.deepEqual(db.map((e) => [e.kind, e.amount_minor, e.shop_amount_minor]), [["edit_change", 100n, 74n], ["payment", 10000n, 7407n]]);
  });
  test("a command-supplied exchangeRate on an empty placement persists across transactions", async () => {
    const { orgId, orderId, lineIds } = await insertOrder(t.pool, { lines: ["B"], shopCurrency: "USD", shopTotal: 0n, exchangeRate: "1" });
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, { type: "place", key: "place", lines: [], exchangeRate: "1.35" }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, { type: "edit", key: "e1", editId: "e1", changes: [{ line: lineIds.B, qty: 1n, amount: 100n }] }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 10000n }));
    const db = await readEntries(t.pool as unknown as Sql, orgId, orderId);
    assert.deepEqual(db.map((e) => [e.kind, e.amount_minor, e.shop_amount_minor]), [["edit_change", 100n, 74n], ["payment", 10000n, 7407n]]);
  });
  test("target-only zero-value return refunds cannot overclaim the same returned unit", async () => {
    const { orgId, orderId, lineIds } = await insertOrder(t.pool, { lines: ["Z"] });
    const retId = randomUUID();
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, { type: "place", key: "place", lines: [{ line: lineIds.Z, qty: 1n, amount: 0n }] }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, { type: "return_receive", key: "recv", returnId: retId, gen: 0, lines: [{ line: lineIds.Z, qty: 1n }] }));
    const first = await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, {
      type: "refund", key: "r1", refundId: randomUUID(), targets: [{ target: "line", line: lineIds.Z, amount: 0n, qty: 1n, returnId: retId }], legs: [], G: 0n,
    }));
    assert.ok(!("refused" in first), json(first));
    const second = await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, {
      type: "refund", key: "r2", refundId: randomUUID(), targets: [{ target: "line", line: lineIds.Z, amount: 0n, qty: 1n, returnId: retId }], legs: [], G: 0n,
    }));
    assert.ok("refused" in second && second.refused.code === "P4_return_units", json(second));

    // Duplicate target replay identities are refused cleanly before insert rather than colliding on cm_ome_replay.
    const o2 = await insertOrder(t.pool, { lines: ["Z"] });
    const ret2 = randomUUID();
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o2.orgId, o2.orderId, { type: "place", key: "place", lines: [{ line: o2.lineIds.Z, qty: 2n, amount: 0n }] }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o2.orgId, o2.orderId, { type: "return_receive", key: "recv", returnId: ret2, gen: 0, lines: [{ line: o2.lineIds.Z, qty: 2n }] }));
    const dup = await inTx(t.pool, (tx) => append(tx as unknown as Sql, o2.orgId, o2.orderId, {
      type: "refund", key: "r-dup", refundId: randomUUID(),
      targets: [
        { target: "line", line: o2.lineIds.Z, amount: 0n, qty: 1n, returnId: ret2 },
        { target: "line", line: o2.lineIds.Z, amount: 0n, qty: 1n, returnId: ret2 },
      ],
      legs: [], G: 0n,
    }));
    assert.ok("refused" in dup && dup.refused.code === "bad_command", json(dup));

    // Explicit cash targets omitting a zero-value returned line still book its return-unit cell so a second claim is refused.
    const o3 = await insertOrder(t.pool, { lines: ["F", "B"] });
    const ret3 = randomUUID();
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o3.orgId, o3.orderId, { type: "place", key: "place", lines: [{ line: o3.lineIds.F, qty: 1n, amount: 0n }, { line: o3.lineIds.B, qty: 2n, amount: 200n }] }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o3.orgId, o3.orderId, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 200n }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o3.orgId, o3.orderId, { type: "return_receive", key: "recv", returnId: ret3, gen: 0, lines: [{ line: o3.lineIds.F, qty: 1n }] }));
    const keep1 = await inTx(t.pool, (tx) => append(tx as unknown as Sql, o3.orgId, o3.orderId, {
      type: "refund", key: "r1", refundId: randomUUID(),
      lines: [{ line: o3.lineIds.F, qty: 1n }, { line: o3.lineIds.B, qty: 1n }],
      targets: [{ target: "line", line: o3.lineIds.B, amount: 100n }],
      legs: [{ tender: "manual", ref: "m_1", amount: 100n }], G: 0n,
    }));
    assert.ok(!("refused" in keep1), json(keep1));
    assert.ok(keep1.entries.some((e) => e.kind === "refund" && e.line_id === o3.lineIds.F && e.return_id === ret3 && e.quantity === -1n && e.amount_minor === 0n));
    const keep2 = await inTx(t.pool, (tx) => append(tx as unknown as Sql, o3.orgId, o3.orderId, {
      type: "refund", key: "r2", refundId: randomUUID(),
      lines: [{ line: o3.lineIds.F, qty: 1n }, { line: o3.lineIds.B, qty: 1n }],
      targets: [{ target: "line", line: o3.lineIds.B, amount: 100n }],
      legs: [{ tender: "manual", ref: "m_1", amount: 100n }], G: 0n,
    }));
    assert.ok("refused" in keep2 && keep2.refused.code === "P4_line", json(keep2));

    // Mixed gift card (300) + Stripe (700) on 1 returned unit: releasing failed Stripe leg retains the return-unit claim with zero SQL rule rows.
    const o4 = await insertOrder(t.pool, { lines: ["B"] });
    const ret4 = randomUUID();
    const ref4 = randomUUID();
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o4.orgId, o4.orderId, { type: "place", key: "place", lines: [{ line: o4.lineIds.B, qty: 1n, amount: 1000n }] }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o4.orgId, o4.orderId, { type: "pay", key: "pay:gc", ref: "gc_1", tender: "gift_card", amount: 300n }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o4.orgId, o4.orderId, { type: "pay", key: "pay:st", ref: "pi_1", tender: "stripe", amount: 700n }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o4.orgId, o4.orderId, { type: "return_receive", key: "recv", returnId: ret4, gen: 0, lines: [{ line: o4.lineIds.B, qty: 1n }] }));
    const m1 = await inTx(t.pool, (tx) => append(tx as unknown as Sql, o4.orgId, o4.orderId, {
      type: "refund", key: "r1", refundId: ref4, lines: [{ line: o4.lineIds.B, qty: 1n }],
      legs: [{ tender: "gift_card", ref: "gc_1", amount: 300n }, { tender: "stripe", ref: "pi_1", amount: 700n }], G: 0n,
    }));
    assert.ok(!("refused" in m1), json(m1));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o4.orgId, o4.orderId, {
      type: "release", key: "r1:fail", scope: m1.entries[0].group_seq, ref: "pi_1", failedLeg: true,
    }));
    const m2 = await inTx(t.pool, (tx) => append(tx as unknown as Sql, o4.orgId, o4.orderId, {
      type: "refund", key: "r2", refundId: randomUUID(), lines: [{ line: o4.lineIds.B, qty: 1n }],
      legs: [{ tender: "stripe", ref: "pi_1", amount: 700n }], G: 0n,
    }));
    assert.ok("refused" in m2 && m2.refused.code === "P4_line", json(m2));

    // Zero-value returned F + paid B with Stripe paid before gift card, and with two Stripe legs failing before booking: F stays claimed in PG 18.
    const o5 = await insertOrder(t.pool, { lines: ["F", "B"] });
    const ret5 = randomUUID();
    const ref5 = randomUUID();
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o5.orgId, o5.orderId, { type: "place", key: "place", lines: [{ line: o5.lineIds.F, qty: 1n, amount: 0n }, { line: o5.lineIds.B, qty: 1n, amount: 1000n }] }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o5.orgId, o5.orderId, { type: "pay", key: "pay:a", ref: "pi_a", tender: "stripe", amount: 300n }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o5.orgId, o5.orderId, { type: "pay", key: "pay:b", ref: "pi_b", tender: "stripe", amount: 700n }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o5.orgId, o5.orderId, { type: "return_receive", key: "recv", returnId: ret5, gen: 0, lines: [{ line: o5.lineIds.F, qty: 1n }] }));
    const s5 = await inTx(t.pool, (tx) => append(tx as unknown as Sql, o5.orgId, o5.orderId, {
      type: "refund", key: "r1", refundId: ref5, lines: [{ line: o5.lineIds.F, qty: 1n }, { line: o5.lineIds.B, qty: 1n }],
      legs: [{ tender: "stripe", ref: "pi_a", amount: 300n }, { tender: "stripe", ref: "pi_b", amount: 700n }], G: 0n,
    }));
    assert.ok(!("refused" in s5), json(s5));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o5.orgId, o5.orderId, {
      type: "release", key: "r1:fail-a", scope: s5.entries[0].group_seq, ref: "pi_a", failedLeg: true,
    }));
    const s5Mid = await inTx(t.pool, (tx) => append(tx as unknown as Sql, o5.orgId, o5.orderId, {
      type: "refund", key: "r-mid", refundId: randomUUID(), lines: [{ line: o5.lineIds.F, qty: 1n }], legs: [], G: 0n,
    }));
    assert.ok("refused" in s5Mid && s5Mid.refused.code === "P4_line", json(s5Mid));
    const s5Book = await inTx(t.pool, (tx) => append(tx as unknown as Sql, o5.orgId, o5.orderId, {
      type: "book_refund", key: "r1:book-b", scope: s5.entries[0].group_seq, ref: "pi_b", refundId: ref5, amount: 700n,
    }));
    assert.ok(!("refused" in s5Book), json(s5Book));
    assert.ok(s5Book.entries.some((e) => e.kind === "refund" && e.line_id === o5.lineIds.F && e.return_id === ret5 && e.quantity === -1n && e.amount_minor === 0n));
    const s5After = await inTx(t.pool, (tx) => append(tx as unknown as Sql, o5.orgId, o5.orderId, {
      type: "refund", key: "r2", refundId: randomUUID(), lines: [{ line: o5.lineIds.F, qty: 1n }], legs: [], G: 0n,
    }));
    assert.ok("refused" in s5After && s5After.refused.code === "P4_line", json(s5After));

    // Two zero-amount Stripe legs on zero-value returned F, and bank-return (refund_failed) on one of two distinct booked Stripe refund IDs in PG 18.
    const o6 = await insertOrder(t.pool, { lines: ["F"] });
    const ret6 = randomUUID();
    const ref6 = randomUUID();
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o6.orgId, o6.orderId, { type: "place", key: "place", lines: [{ line: o6.lineIds.F, qty: 1n, amount: 0n }] }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o6.orgId, o6.orderId, { type: "pay", key: "pay:a", ref: "pi_a", tender: "stripe", amount: 0n }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o6.orgId, o6.orderId, { type: "pay", key: "pay:b", ref: "pi_b", tender: "stripe", amount: 0n }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o6.orgId, o6.orderId, { type: "return_receive", key: "recv", returnId: ret6, gen: 0, lines: [{ line: o6.lineIds.F, qty: 1n }] }));
    const s6 = await inTx(t.pool, (tx) => append(tx as unknown as Sql, o6.orgId, o6.orderId, {
      type: "refund", key: "r1", refundId: ref6, lines: [{ line: o6.lineIds.F, qty: 1n }],
      legs: [{ tender: "stripe", ref: "pi_a", amount: 0n }, { tender: "stripe", ref: "pi_b", amount: 0n }], G: 0n,
    }));
    assert.ok(!("refused" in s6), json(s6));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o6.orgId, o6.orderId, {
      type: "release", key: "r1:fail-a", scope: s6.entries[0].group_seq, ref: "pi_a", failedLeg: true,
    }));
    const s6Mid = await inTx(t.pool, (tx) => append(tx as unknown as Sql, o6.orgId, o6.orderId, {
      type: "refund", key: "r-mid", refundId: randomUUID(), lines: [{ line: o6.lineIds.F, qty: 1n }], legs: [], G: 0n,
    }));
    assert.ok("refused" in s6Mid && s6Mid.refused.code === "P4_line", json(s6Mid));

    // Booking the quantity-holding leg first on a two-zero-amount-Stripe-leg return refund keeps a pending cm__refunds row clean under P1c_refund_cells_without_refund while the zero-amount sibling reservation remains open, and flags it once the sibling is released while still pending.
    const o6b = await insertOrder(t.pool, { lines: ["F"] });
    const ret6b = randomUUID();
    const ref6b = randomUUID();
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o6b.orgId, o6b.orderId, { type: "place", key: "place", lines: [{ line: o6b.lineIds.F, qty: 1n, amount: 0n }] }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o6b.orgId, o6b.orderId, { type: "pay", key: "pay:a", ref: "pi_a", tender: "stripe", amount: 0n }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o6b.orgId, o6b.orderId, { type: "pay", key: "pay:b", ref: "pi_b", tender: "stripe", amount: 0n }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o6b.orgId, o6b.orderId, { type: "return_receive", key: "recv", returnId: ret6b, gen: 0, lines: [{ line: o6b.lineIds.F, qty: 1n }] }));
    const s6b = await inTx(t.pool, (tx) => append(tx as unknown as Sql, o6b.orgId, o6b.orderId, {
      type: "refund", key: "r1", refundId: ref6b, lines: [{ line: o6b.lineIds.F, qty: 1n }],
      legs: [{ tender: "stripe", ref: "pi_a", amount: 0n }, { tender: "stripe", ref: "pi_b", amount: 0n }], G: 0n,
    }));
    assert.ok(!("refused" in s6b), json(s6b));
    await t.pool.query(
      "insert into base.cm__refunds (org_id, id, order_id, amount_minor, status) values ($1, $2, $3, 0, 'pending')",
      [o6b.orgId, ref6b, o6b.orderId],
    );
    const s6bBookA = await inTx(t.pool, (tx) => append(tx as unknown as Sql, o6b.orgId, o6b.orderId, {
      type: "book_refund", key: "r1:book-a", scope: s6b.entries[0].group_seq, ref: "pi_a", refundId: ref6b, amount: 0n,
    }));
    assert.ok(!("refused" in s6bBookA), json(s6bBookA));
    assert.deepEqual((await ruleRows(t.pool, o6b.orgId, o6b.orderId)).filter((r) => r.rule === "P1c_refund_cells_without_refund"), []);
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o6b.orgId, o6b.orderId, {
      type: "release", key: "r1:fail-b", scope: s6b.entries[0].group_seq, ref: "pi_b", failedLeg: true,
    }));
    assert.equal((await ruleRows(t.pool, o6b.orgId, o6b.orderId)).filter((r) => r.rule === "P1c_refund_cells_without_refund").length, 1);

    const o7 = await insertOrder(t.pool, { lines: ["B"] });
    const ret7 = randomUUID();
    const ref7a = randomUUID();
    const ref7b = randomUUID();
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o7.orgId, o7.orderId, { type: "place", key: "place", lines: [{ line: o7.lineIds.B, qty: 1n, amount: 1000n }] }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o7.orgId, o7.orderId, { type: "pay", key: "pay:a", ref: "pi_a", tender: "stripe", amount: 300n }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o7.orgId, o7.orderId, { type: "pay", key: "pay:b", ref: "pi_b", tender: "stripe", amount: 700n }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o7.orgId, o7.orderId, { type: "return_receive", key: "recv", returnId: ret7, gen: 0, lines: [{ line: o7.lineIds.B, qty: 1n }] }));
    const s7 = await inTx(t.pool, (tx) => append(tx as unknown as Sql, o7.orgId, o7.orderId, {
      type: "refund", key: "r1", refundId: ref7a, lines: [{ line: o7.lineIds.B, qty: 1n }],
      legs: [{ tender: "stripe", ref: "pi_a", amount: 300n }, { tender: "stripe", ref: "pi_b", amount: 700n }], G: 0n,
    }));
    assert.ok(!("refused" in s7), json(s7));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o7.orgId, o7.orderId, {
      type: "book_refund", key: "r1:book-a", scope: s7.entries[0].group_seq, ref: "pi_a", refundId: ref7a, amount: 300n,
    }));
    await inTx(t.pool, (tx) => append(tx as unknown as Sql, o7.orgId, o7.orderId, {
      type: "book_refund", key: "r1:book-b", scope: s7.entries[0].group_seq, ref: "pi_b", refundId: ref7b, amount: 700n,
    }));
    const s7Fail = await inTx(t.pool, (tx) => append(tx as unknown as Sql, o7.orgId, o7.orderId, {
      type: "refund_failed", key: "r1:failed-b", refundId: ref7b,
    }));
    assert.ok(!("refused" in s7Fail), json(s7Fail));
    const s7Retry = await inTx(t.pool, (tx) => append(tx as unknown as Sql, o7.orgId, o7.orderId, {
      type: "refund", key: "r2", refundId: randomUUID(), lines: [{ line: o7.lineIds.B, qty: 1n }],
      legs: [{ tender: "stripe", ref: "pi_b", amount: 700n }], G: 0n,
    }));
    assert.ok("refused" in s7Retry && s7Retry.refused.code === "P4_line", json(s7Retry));
  });
});

// Step 2A condition 2: pre-ledger orders cannot produce orphan P1a alerts from cancel or tax_refused; ensurePlaced books first-touch placement once.
describe("first-touch placement before cancel and tax_refused through the database (step 2A condition 2)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("money_first_touch"); });
  after(async () => { await t?.drop(); });
  test("cancel and tax_refused are refused placement_required before placement and leave P1a clean", async () => {
    const { orgId, orderId } = await insertOrder(t.pool, { lines: ["B"] });
    await t.pool.query("update base.cm__orders set subtotal_minor = 1000, total_minor = 1000 where org_id = $1 and id = $2", [orgId, orderId]);
    for (const cmd of [{ type: "cancel", key: "cancel" }, { type: "tax_refused", key: "tax_refused" }] as Command[]) {
      const r = await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, cmd));
      assert.ok("refused" in r && r.refused.code === "placement_required", json(r));
    }
    assert.deepEqual(await ruleRows(t.pool, orgId, orderId), [], "refused commands leave no command row and no P1a alert");
  });
  test("ensurePlaced books a first_touch placement idempotently so cancel and tax_refused succeed with zero P1a rows", async () => {
    const { orgId, orderId, lineIds } = await insertOrder(t.pool, { lines: ["B"] });
    await t.pool.query("update base.cm__orders set subtotal_minor = 1000, total_minor = 1000, status = 'cancelled' where org_id = $1 and id = $2", [orgId, orderId]);
    const first = await inTx(t.pool, (tx) => ensurePlaced(tx as unknown as Sql, orgId, orderId, () => ({
      type: "place", key: "first-touch:place", lines: [{ line: lineIds.B, qty: 1n, amount: 1000n }],
    })));
    assert.ok(first && !("refused" in first) && !first.replayed);
    assert.deepEqual(first.entries.map((e) => [e.kind, e.origin, e.amount_minor]), [["sale", "first_touch", 1000n]]);
    const second = await inTx(t.pool, (tx) => ensurePlaced(tx as unknown as Sql, orgId, orderId, () => {
      throw new Error("should not rebuild placement when already placed");
    }));
    assert.equal(second, null);
    const cancelRes = await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, { type: "cancel", key: "cancel" }));
    assert.ok(!("refused" in cancelRes), json(cancelRes));
    const trRes = await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, { type: "tax_refused", key: "tax_refused" }));
    assert.ok(!("refused" in trRes), json(trRes));
    assert.deepEqual(await ruleRows(t.pool, orgId, orderId), []);
  });
});

// LEDGER2A item 8: under forced row-level security (db/activation/tenant_rls.sql) a transaction with no org bound sees no order, and
// append answered "order not found". It now refuses no_org_bound, naming what is bound; with the org bound it appends as before.
describe("append under forced row-level security (db/activation/tenant_rls.sql)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  const role = `cm_ledger_rls_${process.pid}`;
  const TABLES = ["cm__orders", "cm__order_money_entries", "cm__money_commands", "cm__money_flags"];
  before(async () => {
    t = await testDatabase("money_rls");
    await t.pool.query(`drop role if exists ${role}`);
    await t.pool.query(`create role ${role} nologin nobypassrls`);
    await t.pool.query(`grant usage on schema base to ${role}; grant select, insert, update on all tables in schema base to ${role}`);
    for (const n of TABLES) await t.pool.query(`alter table base.${n} enable row level security; alter table base.${n} force row level security;
      drop policy if exists tenant_org on base.${n}; create policy tenant_org on base.${n} using (org_id = (select nullif(current_setting('app.org_id', true), '')::uuid))
      with check (org_id = (select nullif(current_setting('app.org_id', true), '')::uuid))`);
  });
  after(async () => {
    const url = t ? new URL("/postgres", t.url).href : null;
    await t?.drop();
    if (!url) return;
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    try { await admin.query(`drop role if exists ${role}`); } finally { await admin.end(); }
  });
  const asRole = (orgId: string, bound: string | null, cmd: Command) => inTx(t.pool, async (tx) => {
    await tx.query(`set local role ${role}`);
    if (bound != null) await tx.query("select set_config('app.org_id', $1, true)", [bound]);
    return append(tx as unknown as Sql, orgId, (cmd as { order: string } & Command).order, cmd);
  });
  test("no org bound, or another org bound: refused no_org_bound, nothing written; the org bound: appended", async () => {
    const { orgId, orderId } = await insertOrder(t.pool, { lines: [] });
    const other = await insertOrder(t.pool, { lines: [] });
    const place = { type: "place", key: "place", lines: [], order: orderId } as unknown as Command;
    const unbound = await asRole(orgId, null, place);
    assert.equal("refused" in unbound && unbound.refused.code, "no_org_bound", json(unbound));
    assert.match("refused" in unbound ? unbound.refused.message : "", /no org bound/);
    const wrong = await asRole(orgId, other.orgId, place);
    assert.equal("refused" in wrong && wrong.refused.code, "no_org_bound", json(wrong));
    assert.equal((await t.pool.query("select count(*)::int as n from base.cm__money_commands where org_id = $1", [orgId])).rows[0].n, 0);
    const bound = await asRole(orgId, orgId, place);
    assert.ok("replayed" in bound && bound.replayed === false, json(bound));
  });
  test("the org bound in uppercase and passed in lowercase, or the reverse: appended", async () => {
    for (const [bind, pass] of [[(s: string) => s.toUpperCase(), (s: string) => s], [(s: string) => s, (s: string) => s.toUpperCase()]]) {
      const { orgId, orderId } = await insertOrder(t.pool, { lines: [] });
      const r = await asRole(pass(orgId), bind(orgId), { type: "place", key: "place", lines: [], order: orderId } as unknown as Command);
      assert.ok("replayed" in r && r.replayed === false, json(r));
    }
  });
});

// PR #108 review (LEDGER2A2, Codex P2 2): the planner gave a refund cell more tax than gross, which cm_ome_tax_within_amount
// (db/0723:92) refuses with 23514. Both exact inputs now append on Postgres, every cell within its gross.
describe("a refund cell's tax within its gross through the database (cm_ome_tax_within_amount)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("money_cell_tax"); });
  after(async () => { await t?.drop(); });
  const run = async (lines: string[], cmds: Command[]) => {
    const { orgId, orderId, lineIds } = await insertOrder(t.pool, { lines });
    const names = new Names(lineIds);
    for (const cmd of cmds) {
      const r = await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, mapCommand(cmd, names)));
      assert.ok(!("refused" in r), `${cmd.key}: ${json(r)}`);
    }
    const cells = (await readEntries(t.pool as unknown as Sql, orgId, orderId)).filter((e) => e.kind === "reserve");
    for (const e of cells) assert.ok(e.tax_minor + e.included_tax_minor <= e.amount_minor, `cell ${json(e)}`);
    return Object.fromEntries(cells.map((e) => [`${e.tender_ref}:${e.line_id ? names.name(e.line_id) : e.target}`, [e.amount_minor, e.tax_minor]]));
  };
  test("untaxed B on a Stripe-kept charge, A added by edit and paid on an engine-tax link, both refunded with the link leg first", async () => {
    const cells = await run(["A", "B"], [
      { type: "place", key: "place", lines: [{ line: "B", qty: 1n, amount: 1080n, tax: 0n }] },
      { type: "pay", key: "pay", ref: "pi_orig", amount: 1080n, tax: 0n, taxOwner: "stripe_kept" },
      { type: "edit", key: "e1", editId: "e1", changes: [{ line: "A", qty: 1n, amount: 120n, tax: 20n }] },
      { type: "pay", key: "pay:link", ref: "pi_link", amount: 120n, tax: 20n, taxOwner: "engine", taxTxn: "tx_edit" },
      { type: "tax", key: "tax:edit", facts: [{ owner: "engine", txn: "tx_edit", ref: "A", amount: 120n, tax: 20n, id: "tx_edit" }] },
      { type: "refund", key: "r1", refundId: "r1", G: 0n, lines: [{ line: "A", qty: 1n }, { line: "B", qty: 1n }],
        legs: [{ tender: "stripe", ref: "pi_link", amount: 120n }, { tender: "stripe", ref: "pi_orig", amount: 1080n }] },
    ]);
    assert.deepEqual(cells, { "pi_link:A": [120n, 20n], "pi_orig:B": [1080n, 0n] });
  });
  test("A removed by edit leaves 120 credit with 20 tax; B and 1 of the credit refunded in one leg of 101", async () => {
    const cells = await run(["A", "B"], [
      { type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 120n, tax: 20n }, { line: "B", qty: 1n, amount: 100n, tax: 0n }] },
      { type: "pay", key: "pay", ref: "pi_1", amount: 220n, tax: 20n },
      { type: "edit", key: "e1", editId: "e1", changes: [{ line: "A", qty: -1n, amount: -120n, tax: -20n }] },
      { type: "refund", key: "r1", refundId: "r1", G: 0n, lines: [{ line: "B", qty: 1n }], legs: [{ tender: "stripe", ref: "pi_1", amount: 101n }] },
    ]);
    assert.deepEqual(cells["pi_1:B"], [100n, 0n]);
    assert.equal(cells["pi_1:order"][0], 1n);
  });
});

describe("refund planner regressions through the database (LEDGER2A3)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("money_refund_tax"); });
  after(async () => { await t?.drop(); });

  async function scenario(lines: string[], taxesIncluded = false) {
    const { orgId, orderId, lineIds } = await insertOrder(t.pool, { lines, taxesIncluded });
    const names = new Names(lineIds);
    const run = async (cmd: Command) => {
      const r = await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, mapCommand(cmd, names)));
      assert.ok(!("refused" in r), `${cmd.key}: ${json(r)}`);
      return r.entries;
    };
    return { orgId, orderId, names, run };
  }

  for (const partial of [false, true]) {
    test(`a ${partial ? "partial" : "full"} Stripe-kept refund carries the engine edit's tax in either leg order`, async () => {
      for (const reverse of [false, true]) {
        const { orgId, orderId, names, run } = await scenario(["A", "B"]);
        const original = partial ? 2160n : 1080n;
        const tax = partial ? 2n : 0n;
        await run({ type: "place", key: "place", lines: [{ line: "B", qty: partial ? 2n : 1n, amount: original, tax }] });
        await run({ type: "pay", key: "pay", ref: "pi_orig", amount: original, tax, taxOwner: "stripe_kept" });
        await run({ type: "edit", key: "edit", editId: "edit", changes: [{ line: "A", qty: 1n, amount: 120n, tax: 20n }] });
        await run({ type: "pay", key: "link", ref: "pi_link", amount: 120n, tax: 20n, taxOwner: "engine", taxTxn: "tx_edit" });
        await run({ type: "tax", key: "fact", facts: [{ owner: "engine", txn: "tx_edit", ref: "A", amount: 120n, tax: 20n, id: "f1" }] });
        const legs = [{ tender: "stripe", ref: "pi_orig", amount: 1080n }, { tender: "stripe", ref: "pi_link", amount: 120n }];
        const [first] = await run({ type: "refund", key: "r1", refundId: "r1", G: 0n, lines: [{ line: "A", qty: 1n }, { line: "B", qty: 1n }], legs: reverse ? legs.toReversed() : legs });
        for (const ref of ["pi_orig", "pi_link"]) await run({ type: "book_refund", key: `b:${ref}`, scope: first.group_seq, ref, refundId: "r1" });
        const entries = await readEntries(t.pool as unknown as Sql, orgId, orderId);
        const booked = entries.filter((e) => e.kind === "refund");
        assert.deepEqual(booked.map((e) => [e.tender_ref, names.name(e.line_id!), e.amount_minor, e.tax_minor]), [
          ["pi_orig", "B", -1080n, partial ? -1n : 0n], ["pi_link", "A", -120n, -20n],
        ]);
        if (partial) {
          const [next] = await run({ type: "refund", key: "r2", refundId: "r2", G: 0n, lines: [{ line: "B", qty: 1n }], legs: legs.slice(0, 1) });
          await run({ type: "book_refund", key: "b2", scope: next.group_seq, ref: "pi_orig", refundId: "r2" });
        }
        const d = derive(newOrder(orderId).header, await readEntries(t.pool as unknown as Sql, orgId, orderId));
        assert.deepEqual([d.cashTax, d.taxOnCredit], [0n, 0n]);
      }
    });
  }

  for (const editFirst of [true, false]) {
    test(`the taxed original charge carries A's full refund with the ${editFirst ? "edit" : "original"} leg first`, async () => {
      const { orgId, orderId, names, run } = await scenario(["A", "E"]);
      await run({ type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 12000n, tax: 2000n }] });
      await run({ type: "pay", key: "pay", ref: "pi_1", amount: 12000n, tax: 2000n, taxOwner: "engine", taxTxn: "tx_1" });
      await run({ type: "tax", key: "t1", facts: [{ owner: "engine", txn: "tx_1", ref: "A", amount: 12000n, tax: 2000n, id: "f1" }] });
      await run({ type: "edit", key: "e1", editId: "e1", changes: [{ line: "E", qty: 1n, amount: 108000n, tax: 0n }] });
      await run({ type: "pay", key: "pay2", ref: "pi_2", amount: 108000n, tax: 0n, taxOwner: "engine", taxTxn: "tx_2" });
      await run({ type: "tax", key: "t2", facts: [{ owner: "engine", txn: "tx_2", ref: "E", amount: 108000n, tax: 0n, id: "f2" }] });
      const legs = [{ tender: "stripe", ref: "pi_1", amount: 12000n }, { tender: "stripe", ref: "pi_2", amount: 108000n }];
      const [first] = await run({ type: "refund", key: "r0", refundId: "r0", G: 0n,
        lines: [{ line: "A", qty: 1n }, { line: "E", qty: 1n }], legs: editFirst ? legs.toReversed() : legs });
      for (const ref of ["pi_2", "pi_1"]) await run({ type: "book_refund", key: `book:${ref}`, scope: first.group_seq, ref, refundId: "r0" });
      await run({ type: "tax", key: "t3", facts: [{ owner: "engine", txn: "tx_1", ref: "A", amount: -12000n, tax: -2000n, id: "f3" }] });
      const entries = await readEntries(t.pool as unknown as Sql, orgId, orderId);
      const booked = entries.filter((e) => e.kind === "refund");
      assert.deepEqual(booked.map((e) => [e.tender_ref, names.name(e.line_id!), e.amount_minor, e.tax_minor]), [
        ["pi_2", "E", -108000n, 0n], ["pi_1", "A", -12000n, -2000n],
      ]);
      const d = derive(newOrder(orderId).header, entries);
      assert.deepEqual([d.credit, d.taxOnCredit, d.cashTax], [0n, 0n, 0n]);
      const { rows } = await t.pool.query("select rule from base.cm__money_flags where org_id = $1 and order_id = $2 and closed_seq is null", [orgId, orderId]);
      assert.deepEqual(rows, []);
    });
  }

  test("three partial refunds lower exactly 864 tax on a 5412 Stripe-kept charge", async () => {
    const { orgId, orderId, run } = await scenario(["A"]);
    await run({ type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 5412n, tax: 864n }] });
    await run({ type: "pay", key: "pay", ref: "pi_1", amount: 5412n, tax: 864n, taxOwner: "stripe_kept" });
    const lowered = [];
    for (const [i, amount] of [486n, 1540n, 3386n].entries()) {
      const refundId = `r${i}`;
      const entries = await run({ type: "outside_refund", key: refundId, refundId, ref: "pi_1", amount });
      lowered.push(entries.find((e) => e.kind === "stripe_tax")?.tax_minor);
    }
    assert.deepEqual(lowered, [-78n, -245n, -541n]);
    assert.deepEqual((await ruleRows(t.pool, orgId, orderId)).filter((r) => r.rule === "P7_bounds"), []);
  });

  test("two Stripe-kept charges book both legs of the same refund", async () => {
    const { orgId, orderId, run } = await scenario(["A", "B"]);
    await run({ type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 10000n, tax: 1000n }] });
    await run({ type: "pay", key: "pay", ref: "pi_1", amount: 10000n, tax: 1000n, taxOwner: "stripe_kept" });
    await run({ type: "edit", key: "e1", editId: "e1", changes: [{ line: "B", qty: 1n, amount: 5000n, tax: 500n }] });
    await run({ type: "pay", key: "pay2", ref: "pi_2", amount: 5000n, tax: 500n, taxOwner: "stripe_kept" });
    const [first] = await run({ type: "refund", key: "r0", refundId: "r0", G: 0n,
      lines: [{ line: "A", qty: 1n }, { line: "B", qty: 1n }],
      legs: [{ tender: "stripe", ref: "pi_2", amount: 5000n }, { tender: "stripe", ref: "pi_1", amount: 10000n }] });
    const booked = [];
    for (const ref of ["pi_2", "pi_1"]) booked.push(...await run({ type: "book_refund", key: `book:${ref}`, scope: first.group_seq, ref, refundId: "r0" }));
    assert.deepEqual(booked.filter((e) => e.kind === "stripe_tax").map((e) => [e.tax_txn, e.amount_minor, e.tax_minor]), [
      ["pi_2", -5000n, -500n], ["pi_1", -10000n, -1000n],
    ]);
    assert.deepEqual((await ruleRows(t.pool, orgId, orderId)).filter((r) => r.rule.startsWith("P7")), []);
  });

  test("refunding remaining shipping after a failed leg lowers at most the shipping tax still unpaid", async () => {
    const { orgId, orderId, run } = await scenario(["L"]);
    await run({ type: "place", key: "place", lines: [{ line: "L", qty: 1n, amount: 1000n }], shipping: { amount: 1221n, tax: 93n } });
    await run({ type: "pay", key: "pay0", ref: "pi_0", amount: 221n, tax: 9n });
    await run({ type: "pay", key: "pay1", ref: "pi_1", amount: 2000n, tax: 84n });
    const [first] = await run({ type: "refund", key: "r0", refundId: "r0", G: 0n, shippingRefund: { amount: 1221n },
      legs: [{ tender: "stripe", ref: "pi_0", amount: 20n }, { tender: "stripe", ref: "pi_1", amount: 1201n }] });
    await run({ type: "release", key: "fail", scope: first.group_seq, ref: "pi_0", failedLeg: true });
    await run({ type: "book_refund", key: "book", scope: first.group_seq, ref: "pi_1", refundId: "r0" });
    const before = derive(newOrder(orderId).header, await readEntries(t.pool as unknown as Sql, orgId, orderId));
    assert.deepEqual([before.lines.shipping.value, before.lines.shipping.outTax], [20n, 91n]);
    const retry = await run({ type: "refund", key: "r1", refundId: "r1", G: 0n, lines: [{ line: "L", qty: 1n }], shippingRefund: { amount: 20n },
      legs: [{ tender: "stripe", ref: "pi_1", amount: 799n }, { tender: "stripe", ref: "pi_0", amount: 201n }] });
    const lowering = retry.find((e) => e.kind === "units_refunded" && e.target === "shipping");
    assert.deepEqual([lowering?.amount_minor, lowering?.tax_minor], [-20n, -2n]);
    for (const ref of ["pi_1", "pi_0"]) await run({ type: "book_refund", key: `b1:${ref}`, scope: retry[0].group_seq, ref, refundId: "r1" });
  });

  test("declared cash amounts preserve the tax on the units refunded in each round", async () => {
    const { run } = await scenario(["A", "B"]);
    await run({ type: "place", key: "place", lines: [{ line: "A", qty: 3n, amount: 33n, tax: 5n }, { line: "B", qty: 3n, amount: 36n, tax: 6n }] });
    await run({ type: "pay", key: "pay", ref: "pi_1", amount: 69n, tax: 11n });
    for (const [index, taxA] of [2n, 1n].entries()) {
      const refundId = `r${index}`;
      const [first] = await run({ type: "refund", key: refundId, refundId, G: 0n, lines: [{ line: "A", qty: 1n }, { line: "B", qty: 1n }],
        targets: [{ target: "line", line: "A", amount: 11n }, { target: "line", line: "B", amount: 12n }], legs: [{ tender: "stripe", ref: "pi_1", amount: 23n }] });
      const booked = await run({ type: "book_refund", key: `b${index}`, scope: first.group_seq, ref: "pi_1", refundId });
      assert.deepEqual(booked.filter((e) => e.kind === "refund").map((e) => [e.amount_minor, e.tax_minor]), [[-11n, -taxA], [-12n, -2n]]);
    }
  });

  for (const taxesIncluded of [false, true]) {
    test(`return payouts use the selected credit's ${taxesIncluded ? "included" : "exclusive"} tax in either order`, async () => {
      for (const declared of [false, true]) for (const order of [["A", "B"], ["B", "A"]]) {
        const { orgId, orderId, run } = await scenario(["A", "B"], taxesIncluded);
        await run({ type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 120n, [taxesIncluded ? "incl" : "tax"]: 20n }, { line: "B", qty: 1n, amount: 100n }] });
        await run({ type: "pay", key: "pay", ref: "pi_1", amount: 220n, tax: 20n });
        await run({ type: "return_receive", key: "received", returnId: "ret1", gen: 0, lines: [{ line: "A", qty: 1n }, { line: "B", qty: 1n }] });
        for (const line of order) {
          const amount = line === "A" ? 120n : 100n;
          const refundId = `r${line}`;
          const [first] = await run({ type: "refund", key: refundId, refundId, G: 0n,
            ...(declared ? { targets: [{ target: "line", line, amount, returnId: "ret1", gen: 0 }] } : { lines: [{ line, qty: 1n }] }),
            legs: [{ tender: "stripe", ref: "pi_1", amount }] });
          const booked = await run({ type: "book_refund", key: `b${line}`, scope: first.group_seq, ref: "pi_1", refundId });
          const paid = booked.find((e) => e.kind === "refund")!;
          assert.deepEqual([paid.amount_minor, paid.tax_minor + paid.included_tax_minor], [-amount, line === "A" ? -20n : 0n]);
        }
        const d = derive(newOrder(orderId, { taxesIncluded }).header, await readEntries(t.pool as unknown as Sql, orgId, orderId));
        assert.deepEqual([d.cashTax, d.taxOnCredit], [0n, 0n]);
      }
    });
  }

  test("a null command returns bad_command and writes no rows", async () => {
    const { orgId, orderId } = await scenario([]);
    const r = await inTx(t.pool, (tx) => append(tx, orgId, orderId, null as unknown as Command));
    assert.ok("refused" in r);
    assert.equal(r.refused.code, "bad_command");
    assert.deepEqual(await readEntries(t.pool as unknown as Sql, orgId, orderId), []);
    for (const table of ["cm__money_commands", "cm__money_flags"]) {
      const { rows } = await t.pool.query(`select 1 from base.${table} where org_id = $1 and order_id = $2`, [orgId, orderId]);
      assert.deepEqual(rows, []);
    }
  });

  test("seeded unit and return payouts preserve per-line cash and tax after booking", async () => {
    for (const [i, sample] of refundTaxScenarios(20261212, 8).entries()) {
      const { lines, taxesIncluded, total, unitPayouts, returnPayouts, funded } = sample;
      for (const returning of [false, true]) for (const declared of [false, true]) {
        const context = `order ${i}; returning ${returning}; declared ${declared}`;
        const { orgId, orderId, names, run } = await scenario(lines.map((l) => l.line), taxesIncluded);
        await run({ type: "place", key: "place", lines });
        const payouts = returning ? returnPayouts : unitPayouts;
        for (const paid of funded(payouts)) await run(paid);
        if (returning) await run({ type: "return_receive", key: "receive", returnId: "ret", gen: 0, lines });
        for (const { expected, refund, targets } of returning && declared ? payouts.toReversed() : payouts) {
          const planned = await run(declared ? { ...refund, targets, lines: returning ? undefined : refund.lines, legs: refund.legs.toReversed() } : refund);
          for (const leg of refund.legs) if (leg.tender === "stripe") await run({ type: "book_refund", key: `${refund.key}:${leg.ref}`,
            scope: planned[0].group_seq, ref: leg.ref, refundId: refund.refundId });
          const rows = await readEntries(t.pool as unknown as Sql, orgId, orderId);
          assert.deepEqual(bookedByLine(rows.filter((e) => e.scope_seq === planned[0].group_seq), (l) => names.name(l)), expected, context);
        }
        const rows = await readEntries(t.pool as unknown as Sql, orgId, orderId);
        const d = derive(newOrder(orderId, { taxesIncluded }).header, rows);
        assert.deepEqual(bookedByLine(rows, (l) => names.name(l)), total, context);
        assert.deepEqual([d.credit, d.cashTax, d.taxOnCredit], [0n, 0n, 0n], context);
      }
    }
  });
});

// PR #108 review (LEDGER2A2, Codex P3): uuids compare as text in append, so a caller's case must not change the org check or the lock order.
describe("uuid case in append (PR #108 review)", () => {
  test("lockOrdersMoney locks in the order Postgres sorts the ids, whatever case the caller used", async () => {
    const locked: string[] = [];
    const tx: Sql = { query: async (_text, values) => { locked.push(values![1] as string); return { rows: [{}] }; } };
    const a = "0a000000-0000-4000-8000-000000000000", b = "b0000000-0000-4000-8000-000000000000";
    await lockOrdersMoney(tx, "org", [a.toUpperCase(), b, a]);
    assert.deepEqual(locked, [a, b]);
  });
});
