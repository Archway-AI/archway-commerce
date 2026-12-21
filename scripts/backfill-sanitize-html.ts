// Counts the stored rich-text HTML that sanitizeHtml would change today: page bodies, shop policies and article bodies and
// summaries written before they were sanitized on write, and product and collection descriptions written under older sanitizer
// rules (each with the profile its write path uses). Also counts the rows longer than MAX_RICH_TEXT_CHARS, which a write now refuses.
// Usage: DATABASE_URL=... node scripts/backfill-sanitize-html.ts            (dry run: counts, writes nothing)
//        DATABASE_URL=... node scripts/backfill-sanitize-html.ts --apply    (rewrites each changed row)
// --apply needs sign-off before it runs against any shared or production database. It rewrites the HTML columns of a row in one
// update, bumps the row's version once (so an editor holding the old version gets a conflict), sets the page summary from the new
// body, and queues no webhook. Rows longer than the limit are sanitized too, never truncated. Running it twice writes nothing the
// second time. A policy whose body would be empty once sanitized is left unchanged and named: the write path never stores an
// empty policy (an empty body deletes it, a body that sanitizes to empty is refused), so a person decides what it should say.
// The tables have forced row-level security: run it as a role that bypasses RLS (every org), or set app.org_id (one org, e.g.
// PGOPTIONS="-c app.org_id=<uuid>"). Any other role sees no rows, and an app.org_id that names no shop sees none either, so the
// script refuses to run in both cases rather than report "0 would change".
// Nothing runs it automatically: no CI job, migration, cron or package.json script names it.
import pg from "pg";
import { htmlToText } from "../src/format.ts";
import { MAX_RICH_TEXT_CHARS, sanitizeHtml } from "../src/admin/sanitize.ts";
import type { RichTextProfile } from "../src/admin/sanitize.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL");
const unknown = process.argv.slice(2).filter((a) => a !== "--apply");
if (unknown.length) throw new Error(`Unknown argument ${unknown.join(" ")}; the only flag is --apply`);
const apply = process.argv.includes("--apply");

type Target = {
  table: string; key: "id" | "kind"; profile: RichTextProfile; columns: string[]; updatedAt: boolean;
  /** The column that holds the plain-text summary of the first column, rewritten with it. */
  summary?: string;
  /** A row that would become empty is left unchanged and named, because the write path never stores one. */
  keepIfEmptied?: boolean;
};
const TARGETS: Target[] = [
  { table: "base.cm__pages", key: "id", profile: "page", columns: ["body_html"], summary: "body_summary", updatedAt: true },
  { table: "base.cm__shop_policies", key: "kind", profile: "page", columns: ["body_html"], updatedAt: false, keepIfEmptied: true },
  { table: "base.cm__articles", key: "id", profile: "page", columns: ["content_html", "excerpt"], updatedAt: true },
  { table: "base.cm__products", key: "id", profile: "description", columns: ["description_html"], updatedAt: true },
  { table: "base.cm__collections", key: "id", profile: "description", columns: ["description_html"], updatedAt: true },
];
const BATCH = 500;
type Row = { org_id: string; key: string; [column: string]: string };

const pool = new pg.Pool({ connectionString: url, max: 2 });
try {
  const { rows: [who] } = await pool.query<{ bypass: boolean; org: string | null; rls: boolean }>(
    `select (select rolsuper or rolbypassrls from pg_roles where rolname = current_user) as bypass,
            nullif(current_setting('app.org_id', true), '') as org,
            coalesce(bool_or(relrowsecurity), false) as rls
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname || '.' || c.relname = any($1::text[])`, [TARGETS.map((t) => t.table)]);
  if (who.rls && !who.bypass && !who.org) throw new Error("0 rows visible: set app.org_id or use a bypass role");
  if (who.org) {
    const { rows: [shop] } = await pool.query<{ found: boolean }>("select exists (select 1 from base.cm__shops where org_id::text = $1) as found", [who.org]);
    if (!shop.found) throw new Error(`0 rows visible: app.org_id ${JSON.stringify(who.org)} names no shop`);
  }
  console.log(who.org ? `Only org ${who.org}.` : "Every org is visible.");

  for (const { table, key, profile, columns, updatedAt, summary, keepIfEmptied } of TARGETS) {
    let rows = 0, changed = 0, emptied = 0, tooLong = 0, written = 0;
    const perColumn = Object.fromEntries(columns.map((c) => [c, 0]));
    const needsPerson: string[] = [];
    let after: [string, string] | null = null;
    for (;;) {
      const batch: Row[] = (await pool.query<Row>(
        `select org_id, ${key}::text as key, ${columns.join(", ")} from ${table}
          ${after ? `where (org_id, ${key}) > ($1::uuid, $2${key === "id" ? "::uuid" : "::text"})` : ""} order by org_id, ${key} limit ${BATCH}`,
        after ? [...after] : [])).rows;
      if (!batch.length) break;
      after = [batch.at(-1)!.org_id, batch.at(-1)!.key];
      for (const row of batch) {
        rows++;
        if (columns.some((c) => row[c].length > MAX_RICH_TEXT_CHARS)) tooLong++;
        const clean = Object.fromEntries(columns.map((c) => [c, sanitizeHtml(row[c], profile)]));
        const dirty = columns.filter((c) => clean[c] !== row[c]);
        if (!dirty.length) continue;
        changed++;
        for (const c of dirty) perColumn[c]++;
        const empties = dirty.some((c) => !clean[c].trim());
        if (empties) emptied++;
        if (empties && keepIfEmptied) {
          needsPerson.push(`  org ${row.org_id} ${key} ${row.key}: would be empty after sanitizing: left unchanged, needs a person`);
          continue;
        }
        if (!apply) continue;
        const values: string[] = [row.org_id, row.key];
        const param = (v: string) => `$${values.push(v)}`;
        const sets = dirty.map((c) => `${c} = ${param(clean[c])}`);
        if (summary && dirty.includes(columns[0])) sets.push(`${summary} = ${param(htmlToText(clean[columns[0]]))}`);
        sets.push("version = version + 1", ...(updatedAt ? ["updated_at = now()"] : []));
        const unchanged = dirty.map((c) => `${c} = ${param(row[c])}`);
        const result = await pool.query(`update ${table} set ${sets.join(", ")} where org_id = $1 and ${key} = $2 and ${unchanged.join(" and ")}`, values);
        written += result.rowCount ?? 0;
      }
    }
    const byColumn = columns.length > 1 ? ` (${columns.map((c) => `${c} ${perColumn[c]}`).join(", ")})` : "";
    console.log(`${table} ${columns.join(", ")} (${profile}): ${rows} row(s), ${changed} would change${byColumn}, ${emptied} to empty, ` +
      `${tooLong} longer than ${MAX_RICH_TEXT_CHARS} characters${apply ? `, ${written} written` : ""}${needsPerson.length ? `, ${needsPerson.length} left unchanged` : ""}`);
    for (const line of needsPerson) console.log(line);
  }
  if (!apply) console.log("Dry run: nothing written. Add --apply to rewrite the changed rows.");
} finally {
  await pool.end();
}
