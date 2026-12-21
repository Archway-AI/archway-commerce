// How a file of db/ is run. Most files run whole, in the transaction the runner (scripts/lib/migrate.ts) opens for them. A file whose first
// comment lines include `-- migrate: no-transaction` is run a statement at a time with no transaction around it, because CREATE INDEX
// CONCURRENTLY cannot run inside one (and not in a multi-statement query string either). Such a file is not atomic: it can stop part way, is
// not recorded in the ledger until its last statement is done, and runs again from its first statement, so each of its statements must be
// safe to repeat (DROP INDEX CONCURRENTLY IF EXISTS before CREATE INDEX CONCURRENTLY). scripts/db-reset.sh and CI load files with psql, which
// already sends a statement at a time.
import type pg from "pg";

export const NO_TRANSACTION_MARKER = "-- migrate: no-transaction";

/** True when the file asks to run outside a transaction: the marker is among the comment lines before the first statement. */
export function isNoTransaction(sql: string): boolean {
  for (const line of sql.split("\n")) {
    const t = line.trim();
    if (t === "") continue;
    if (!t.startsWith("--")) return false;
    if (t === NO_TRANSACTION_MARKER) return true;
  }
  return false;
}

/**
 * Splits SQL into statements at the semicolons that end them: not those in a comment (-- or block), a single-quoted string, a quoted
 * identifier or a dollar-quoted body. Comments are kept inside the statement they precede. Empty pieces are dropped.
 */
export function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let start = 0;
  let i = 0;
  const push = (end: number) => {
    const piece = sql.slice(start, end).trim();
    if (piece.split("\n").some((l) => l.trim() !== "" && !l.trim().startsWith("--"))) out.push(piece);
    start = end;
  };
  while (i < sql.length) {
    const c = sql[i];
    const two = sql.slice(i, i + 2);
    if (two === "--") { const nl = sql.indexOf("\n", i); i = nl < 0 ? sql.length : nl + 1; continue; }
    if (two === "/*") { const end = sql.indexOf("*/", i + 2); i = end < 0 ? sql.length : end + 2; continue; }
    if (c === "'" || c === '"') {
      i++;
      while (i < sql.length) {
        if (sql[i] === c) { if (sql[i + 1] === c) { i += 2; continue; } break; }
        i++;
      }
      i++;
      continue;
    }
    if (c === "$") {
      const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(i))?.[0];
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length);
        i = end < 0 ? sql.length : end + tag.length;
        continue;
      }
    }
    if (c === ";") { i++; push(i); continue; }
    i++;
  }
  push(sql.length);
  return out;
}

/** Runs a file the way its marker asks: whole, or a statement at a time. For the loaders that build a throwaway database. */
export async function runMigrationFile(client: Pick<pg.Client, "query">, sql: string): Promise<void> {
  if (!isNoTransaction(sql)) { await client.query(sql); return; }
  for (const statement of splitStatements(sql)) await client.query(statement);
}
