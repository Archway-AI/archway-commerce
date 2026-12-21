// CORRECT5: the crawl in agent-reads.test.ts plants a canary into every column of the types it can plant (agent-readable.ts PLANTED_TYPES), so a column of any other type is invisible to it.
// This test reads information_schema and fails on a column whose type nobody classified: each type is planted, wordless (an id, a number, a flag, a moment), or the column is named in
// CLASSIFIED_COLUMNS with the reason. A new `varchar`-like, enum, inet, bytea or `char(n)` column fails here, with the column named, until someone decides.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { testDatabase } from "../checkout/test-support.ts";
import { CLASSIFIED_COLUMNS, PLANTED_TYPES, WORDLESS_TYPES } from "./agent-readable.ts";

let t: Awaited<ReturnType<typeof testDatabase>>;
before(async () => { t = await testDatabase("colclasses"); });
after(async () => { await t?.drop(); });

test("every column of every table has a type the crawl plants, a wordless type, or a named classification", async () => {
  const columns: { name: string; type: string; format: string }[] = (await t.pool.query(`
    select regexp_replace(c.table_name, '^cm__', '') || '.' || c.column_name as name, c.udt_name as type, format_type(a.atttypid, a.atttypmod) as format
    from information_schema.columns c
    join information_schema.tables tb on tb.table_schema = c.table_schema and tb.table_name = c.table_name and tb.table_type = 'BASE TABLE'
    join pg_attribute a on a.attrelid = (quote_ident(c.table_schema) || '.' || quote_ident(c.table_name))::regclass and a.attname = c.column_name
    where c.table_schema = 'base' order by 1`)).rows;
  assert.ok(columns.length > 1000, `read only ${columns.length} columns`);
  const unclassified = columns.filter((c) => !PLANTED_TYPES.includes(c.type) && !(c.type in WORDLESS_TYPES) && !(c.name in CLASSIFIED_COLUMNS));
  assert.deepEqual(unclassified.map((c) => `${c.name} (${c.format})`), [],
    "a column of a type nobody classified: if it can hold words a person typed, plant it in agent-reads.test.ts (add its type to PLANTED_TYPES); if it cannot, name it in CLASSIFIED_COLUMNS in agent-readable.ts with the reason");
  const byName = new Map(columns.map((c) => [c.name, c]));
  assert.deepEqual(Object.keys(CLASSIFIED_COLUMNS).filter((k) => !byName.has(k)), [], "CLASSIFIED_COLUMNS names a column that no longer exists");
  assert.deepEqual(Object.keys(CLASSIFIED_COLUMNS).filter((k) => byName.has(k) && (PLANTED_TYPES.includes(byName.get(k)!.type) || byName.get(k)!.type in WORDLESS_TYPES)), [], "CLASSIFIED_COLUMNS names a column whose type is already planted or wordless: remove the entry");
});
