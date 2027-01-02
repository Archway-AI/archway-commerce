// The ledger tables of db/0723 (LEDGER-DESIGN v3.2, 1.1, 1.4, 4 and 9.1): the catalog test, immutability, the command list and keys.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { testDatabase } from "../checkout/test-support.ts";
import { COMMANDS } from "./ledger.ts";
import { insertOrder } from "./ledger-test-support.ts";
import { readFileSync } from "node:fs";
import { runMigrationFile } from "../db/migration-sql.ts";

// 9.1: every text column of the three tables, and why it may hold text. "id": ids, refs or keys (the design's allow-list).
// "enum": a CHECK lists its values. "generated": computed from enum columns. A new text column fails until it is classified here.
const TEXT_COLUMNS: Record<string, Record<string, "id" | "enum" | "generated">> = {
  cm__order_money_entries: {
    group_kind: "enum", group_key: "id", kind: "enum", book: "generated", target: "enum", shop_run: "generated", tender: "enum",
    tender_ref: "id", destination: "enum", destination_ref: "id", tax_owner: "enum", tax_txn: "id", tax_ref: "id", source_kind: "enum",
    source_id: "id", base_request_id: "id", cause: "enum", concession_reason: "enum", replay_key: "id", origin: "enum",
  },
  cm__money_commands: { group_key: "id", command: "id" },
  cm__money_flags: { rule: "enum", tax_owner: "enum", tax_txn: "id", tax_ref: "id", closed_by_kind: "enum", closed_by_id: "id", resolution: "enum" },
};

describe("order money ledger tables", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let orgId: string, orderId: string;
  before(async () => {
    t = await testDatabase("money_schema");
    ({ orgId, orderId } = await insertOrder(t.pool, { lines: ["B"] }));
  });
  after(async () => { await t?.drop(); });

  test("catalog: every text column is an id, a CHECK-listed enum or generated (9.1)", async () => {
    const { rows } = await t.pool.query<{ table_name: string; column_name: string; is_generated: string }>(`
      select table_name, column_name, is_generated from information_schema.columns
      where table_schema = 'base' and table_name = any($1) and data_type in ('text', 'character varying', 'character', 'json', 'jsonb')
        and column_name <> 'currency'`, [Object.keys(TEXT_COLUMNS)]);
    const found = Object.fromEntries(Object.keys(TEXT_COLUMNS).map((tb) => [tb, rows.filter((r) => r.table_name === tb).map((r) => r.column_name).sort()]));
    assert.deepEqual(found, Object.fromEntries(Object.entries(TEXT_COLUMNS).map(([tb, cols]) => [tb, Object.keys(cols).sort()])));
    const { rows: checks } = await t.pool.query<{ table_name: string; column_name: string; def: string }>(`
      select c.relname as table_name, a.attname as column_name, pg_get_constraintdef(k.oid) as def
      from pg_constraint k join pg_class c on c.oid = k.conrelid join pg_namespace n on n.oid = c.relnamespace
      join pg_attribute a on a.attrelid = k.conrelid and a.attnum = any(k.conkey)
      where n.nspname = 'base' and k.contype = 'c' and c.relname = any($1) and array_length(k.conkey, 1) = 1`, [Object.keys(TEXT_COLUMNS)]);
    for (const [tb, cols] of Object.entries(TEXT_COLUMNS)) for (const [col, why] of Object.entries(cols)) {
      if (why === "enum") assert.ok(checks.some((k) => k.table_name === tb && k.column_name === col && /= ANY \(ARRAY\[/.test(k.def)), `${tb}.${col} has a value list`);
      if (why === "generated") assert.equal(rows.find((r) => r.table_name === tb && r.column_name === col)?.is_generated, "ALWAYS", `${tb}.${col} is generated`);
    }
  });

  test("cm_mc_command lists exactly the planner's commands", async () => {
    const { rows: [k] } = await t.pool.query<{ def: string }>("select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'cm_mc_command'");
    const listed = [...k.def.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1]).sort();
    assert.deepEqual(listed, [...COMMANDS].sort());
    await assert.rejects(t.pool.query("insert into base.cm__money_commands (org_id, order_id, group_key, command_hash, command) values ($1, $2, 'k', '\\x00', 'corrected')",
      [orgId, orderId]), /cm_mc_command/);
  });

  const entry = (key: string, extra = "") => t.pool.query(`
    insert into base.cm__order_money_entries (org_id, order_id, seq, id, group_seq, group_kind, group_key, command_hash, kind, target, amount_minor, currency, replay_key${extra ? ", source_id" : ""})
    values ($1, $2, 1, $3, 1, 'debt', $4, '\\x00', 'debt', 'order', 1, 'EUR', $5${extra ? ", $6" : ""})`,
    [orgId, orderId, randomUUID(), "g1", key, ...(extra ? [extra] : [])]);

  test("keys hold ids only: a known prefix and id characters (1.3, 9.1)", async () => {
    for (const bad of ["", "debt:", "note:x", "debt:a b", "debt:a@b.c", "sale:Ünïcode"]) await assert.rejects(entry(bad), /cm_ome_replay_key/, bad);
    await assert.rejects(t.pool.query(`
      insert into base.cm__money_commands (org_id, order_id, group_key, command_hash, command) values ($1, $2, 'a key', '\\x00', 'place')`, [orgId, orderId]), /check/);
  });

  test("entries and command rows are immutable: update, delete and truncate are refused", async () => {
    await entry("debt:q1");
    await t.pool.query("insert into base.cm__money_commands (org_id, order_id, group_key, command_hash, command, first_seq) values ($1, $2, 'g1', '\\x00', 'debt', 1)", [orgId, orderId]);
    for (const table of ["cm__order_money_entries", "cm__money_commands"]) {
      await assert.rejects(t.pool.query(`update base.${table} set group_key = 'g2' where org_id = $1`, [orgId]), /immutable/, `${table} update`);
      await assert.rejects(t.pool.query(`delete from base.${table} where org_id = $1`, [orgId]), /immutable/, `${table} delete`);
      await assert.rejects(t.pool.query(`truncate base.${table} cascade`), /immutable/, `${table} truncate`);
    }
    await assert.rejects(t.pool.query(`
      insert into base.cm__order_money_entries (org_id, order_id, seq, id, group_seq, group_kind, group_key, command_hash, kind, target, amount_minor, currency, replay_key, shop_run)
      values ($1, $2, 2, $3, 2, 'debt', 'g3', '\\x00', 'debt', 'order', 1, 'EUR', 'debt:q2', 'value_plus')`, [orgId, orderId, randomUUID()]), /non-DEFAULT value into column "shop_run"/,
      "CHECK_shop_run: shop_run is computed by the database");
  });

  test("one open flag per rule and subject; nulls are equal (P8_flag_unique_open)", async () => {
    const open = () => t.pool.query("insert into base.cm__money_flags (org_id, id, order_id, rule, opened_seq) values ($1, $2, $3, 'stripe_tax_due', 1)", [orgId, randomUUID(), orderId]);
    await open();
    await assert.rejects(open(), /cm_mf_one_open/);
    await t.pool.query("update base.cm__money_flags set closed_seq = 1, closed_at = now(), resolution = 'corrected' where org_id = $1", [orgId]);
    await open();
  });
  // LEDGERFIX2 A2: the rule function is replaced on every replay, so a database holding an older definition gets the current rules.
  test("replaying 0723 replaces an older rule function, and a second replay changes nothing", async () => {
    await t.pool.query(`create or replace function base.cm_money_rule_rows(p_org uuid, p_order uuid)
      returns table (rule text, org_id uuid, order_id uuid, detail jsonb) language sql stable as $$ select 'old_rules'::text, p_org, p_order, '{}'::jsonb $$`);
    const rules = async () => (await t.pool.query("select rule from base.cm_money_rule_rows($1, $2)", [orgId, orderId])).rows.map((r) => r.rule);
    assert.deepEqual(await rules(), ["old_rules"]);
    const sql = readFileSync(new URL("../../db/0723_order_money_ledger.sql", import.meta.url), "utf8");
    for (let i = 0; i < 2; i++) {
      const c = await t.pool.connect();
      try { await runMigrationFile(c, sql); } finally { c.release(); }
      assert.ok(!(await rules()).includes("old_rules"), `replay ${i + 1} installed the current rules`);
    }
  });

  // Step 2A (db/0947): return-tied line reserve/unreserve/refund cells must carry quantity (zero amount allowed); non-return cells must keep quantity null; replay is idempotent.
  test("db/0947 cm_ome_quantity enforces quantity on return-tied line cells and replays cleanly", async () => {
    const sql0947 = readFileSync(new URL("../../db/0947_money_ledger_step2_prep.sql", import.meta.url), "utf8");
    for (let i = 0; i < 2; i++) {
      const c = await t.pool.connect();
      try { await runMigrationFile(c, sql0947); } finally { c.release(); }
    }
    const { orgId: o2, orderId: ord2, lineIds } = await insertOrder(t.pool, { lines: ["F"] });
    const retId = randomUUID();
    // Missing quantity on return-tied line refund cell is refused by cm_ome_quantity.
    await assert.rejects(t.pool.query(`
      insert into base.cm__order_money_entries (org_id, order_id, seq, id, group_seq, group_kind, group_key, command_hash, kind, target, line_id, quantity, amount_minor, currency, tender, scope_seq, return_id, replay_key)
      values ($1, $2, 1, $3, 1, 'refund_plan', 'r1', '\\x00', 'refund', 'line', $4, null, 0, 'EUR', 'manual', 1, $5, 'refund:r1:line:f:nullqty')`,
      [o2, ord2, randomUUID(), lineIds.F, retId]), /cm_ome_quantity/);
    // Quantity on a non-return line refund cell is refused by cm_ome_quantity.
    await assert.rejects(t.pool.query(`
      insert into base.cm__order_money_entries (org_id, order_id, seq, id, group_seq, group_kind, group_key, command_hash, kind, target, line_id, quantity, amount_minor, currency, tender, scope_seq, return_id, replay_key)
      values ($1, $2, 1, $3, 1, 'refund_plan', 'r1', '\\x00', 'refund', 'line', $4, -1, -100, 'EUR', 'manual', 1, null, 'refund:r1:line:f:extraqty')`,
      [o2, ord2, randomUUID(), lineIds.F]), /cm_ome_quantity/);
    // Zero-amount return-tied line refund cell with explicit quantity succeeds.
    await t.pool.query(`
      insert into base.cm__order_money_entries (org_id, order_id, seq, id, group_seq, group_kind, group_key, command_hash, kind, target, line_id, quantity, amount_minor, currency, tender, scope_seq, return_id, replay_key)
      values ($1, $2, 1, $3, 1, 'refund_plan', 'r1', '\\x00', 'refund', 'line', $4, -1, 0, 'EUR', 'manual', 1, $5, 'refund:r1:line:f:zero')`,
      [o2, ord2, randomUUID(), lineIds.F, retId]);
  });
});
