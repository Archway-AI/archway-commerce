// The migration runner behind scripts/db-migrate-remote.ts. Each numbered core or module file is applied once, in order, in one
// transaction (a file marked `-- migrate: no-transaction` runs a statement at a time instead) together with its row in base.cm__schema_migrations
// (name, sha256 of the file, time). A file that was applied and has changed since is refused except for the pinned m1/v1 replay fixes. An
// out-of-order file or a missing applied file is refused. A database
// built before the ledger existed is adopted in one transaction with the creation of the ledger, after its tables are checked.
// db-reset.sh and the tests load the SQL straight into a throwaway database and keep no ledger.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import type pg from "pg";
import { isNoTransaction, splitStatements } from "../../src/db/migration-sql.ts";
import { obsoleteLaneRevisions } from "./obsolete-lane-revisions.ts";
import { replayRevisions } from "./migration-replay-revisions.ts";

export const LEDGER = "base.cm__schema_migrations";
/** The two files every database built before the ledger existed was made from. `adoptExisting` records them as applied. */
export const PRE_LEDGER = ["0000_scratch_core.sql", "0001_core.sql"];
const NAME = /^\d{4}_[A-Za-z0-9_-]+\.sql$/;
const LOCK_KEY = 7243901; // pg_advisory_lock key: one migrator at a time per database
const CONCURRENT_INDEX = /^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\b/i;

export type Migration = { name: string; sql: string; checksum: string };
export type Report = { applied: string[]; adopted: string[]; pending: string[]; upToDate: string[] };
export class MigrationError extends Error {}

/**
 * What a recorded checksum of a file of the tax chain (db/0724-db/0732) shows: "current" when it is the file's, "obsolete" when it is a text an
 * earlier #39 head carried (scripts/lib/obsolete-lane-revisions.ts: it ran only on a lane or CI database), "unknown" otherwise (a changed local
 * file, a wrong checkout, an edit after a hosted database ran the chain). undefined for a file outside the chain.
 */
export function chainEvidence(name: string, recorded: string, current: string): "current" | "obsolete" | "unknown" | undefined {
  const obsolete = obsoleteLaneRevisions.get(name);
  if (!obsolete) return undefined;
  return recorded === current ? "current" : obsolete.has(recorded) ? "obsolete" : "unknown";
}
/** What the runner's checksum refusal adds for each: only a known lane text earns the advice to re-seed (Codex TAXREV10 P2). */
const CHAIN_ADVICE = {
  current: "",
  obsolete: " The recorded text is an earlier lane revision of 0724-0732, which ran only on lane and CI databases: re-seed this lane database (docs/migrations.md \"Deploy contract for 0724-0732\").",
  unknown: " The recorded checksum does not match this file; verify the checkout and the migration ledger; do not delete data on this evidence.",
};

export function migrationFiles(dir: URL): string[] {
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql") && f !== "schema.sql").sort();
  const odd = files.filter((f) => !NAME.test(f));
  if (odd.length) throw new MigrationError(`Migration files must be named NNNN_name.sql: ${odd.join(", ")}`);
  return files;
}

export function loadMigrations(dir: URL, prefix = ""): Migration[] {
  return migrationFiles(dir).map((name) => {
    const bytes = readFileSync(new URL(name, dir));
    return { name: `${prefix}${name}`, sql: bytes.toString("utf8"), checksum: createHash("sha256").update(bytes).digest("hex") };
  });
}

/**
 * The runner supplies the transaction. A file that opens its own (a first statement BEGIN; and a last COMMIT;, as 0000 and 0001 do)
 * has those two lines taken off, so the file and its ledger row commit or roll back together.
 */
export function unwrapTransaction(sql: string): string {
  const lines = sql.split("\n");
  const meaningful = (i: number) => lines[i].trim() !== "" && !lines[i].trim().startsWith("--");
  const first = lines.findIndex((_, i) => meaningful(i));
  let last = lines.length - 1;
  while (last >= 0 && !meaningful(last)) last--;
  if (first < 0 || !/^BEGIN;$/i.test(lines[first].trim()) || !/^COMMIT;$/i.test(lines[last].trim())) return sql;
  return lines.filter((_, i) => i !== first && i !== last).join("\n");
}

/** The tables a file creates (`CREATE TABLE [IF NOT EXISTS] schema.name`), comments left out. */
export function tablesCreatedBy(sql: string): string[] {
  const code = sql.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");
  return [...code.matchAll(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][\w]*\.[A-Za-z_][\w]*)/gi)].map((m) => m[1]);
}

export type MigrateOptions = { adoptExisting?: boolean; dryRun?: boolean; log?: (line: string) => void };

export async function migrate(client: pg.Client, migrations: Migration[], { adoptExisting = false, dryRun = false, log = () => {} }: MigrateOptions = {}): Promise<Report> {
  const report: Report = { applied: [], adopted: [], pending: [], upToDate: [] };
  // Polled with a try-lock rather than waiting inside `pg_advisory_lock`: a waiting statement holds a snapshot, and a CREATE INDEX CONCURRENTLY of the
  // runner that has the lock waits for every snapshot, so the two would deadlock.
  while (!(await client.query("select pg_try_advisory_lock($1) as got", [LOCK_KEY])).rows[0].got) await new Promise((resolve) => setTimeout(resolve, 100));
  try {
    const has = async (table: string) => (await client.query("select to_regclass($1) as t", [table])).rows[0].t !== null;
    const ledgerExists = await has(LEDGER);
    const legacy = !ledgerExists && (await has("base.cm__shops"));
    if (legacy && !adoptExisting) {
      throw new MigrationError(
        `This database has the commerce tables but no ${LEDGER}: it was built before the ledger existed. Check which db/ files it was built from, then run again with --adopt-existing to record ${PRE_LEDGER.join(" and ")} as applied. Nothing was changed.`,
      );
    }

    const recorded = new Map<string, string>();
    if (ledgerExists) for (const r of (await client.query(`select name, checksum from ${LEDGER}`)).rows) recorded.set(r.name, r.checksum);
    const known = new Set(migrations.map((m) => m.name));
    for (const name of recorded.keys()) {
      const directory = name.includes("/") ? "the installed module migrations" : "db/";
      if (!known.has(name)) throw new MigrationError(`${name} is recorded as applied but its file is not in ${directory}. This database is ahead of this checkout. Nothing was changed.`);
    }
    for (const m of migrations) {
      const was = recorded.get(m.name);
      if (was === undefined || was === m.checksum) continue;
      const revisions = replayRevisions.get(m.name);
      if (revisions?.at(-1) !== m.checksum || !revisions.slice(0, -1).includes(was)) {
        throw new MigrationError(`${m.name} was applied with a different content (recorded sha256 ${was.slice(0, 12)}, file now ${m.checksum.slice(0, 12)}). Put schema and data changes in a new numbered file. Nothing was changed.${CHAIN_ADVICE[chainEvidence(m.name, was, m.checksum) ?? "current"]}`);
      }
    }
    const series = (name: string) => name.slice(0, name.lastIndexOf("/") + 1);
    const lastApplied = new Map<string, string>();
    for (const { name } of migrations) if (recorded.has(name)) lastApplied.set(series(name), name);
    for (const { name } of migrations) {
      const last = lastApplied.get(series(name));
      if (!recorded.has(name) && last !== undefined && name < last) {
        throw new MigrationError(`${name} sorts before ${last}, which is already applied. Number a new file above the highest applied one in its folder. Nothing was changed.`);
      }
    }

    const toAdopt = legacy ? migrations.filter((m) => PRE_LEDGER.includes(m.name)) : [];
    // Adoption says "these files are already in the database", so check that they are: every table they create must exist.
    for (const m of toAdopt) {
      for (const table of tablesCreatedBy(m.sql)) {
        if (!(await has(table))) throw new MigrationError(`The database has base.cm__shops but not ${table}, which ${m.name} creates, so it is not a database built from ${PRE_LEDGER.join(" and ")}. It cannot be adopted. Nothing was changed.`);
      }
    }
    const toApply = migrations.filter((m) => !recorded.has(m.name) && !toAdopt.includes(m));
    report.upToDate = migrations.filter((m) => recorded.has(m.name)).map((m) => m.name);
    if (dryRun) {
      report.adopted = toAdopt.map((m) => m.name);
      report.pending = toApply.map((m) => m.name);
      return report;
    }

    const record = (m: Migration) => client.query(`insert into ${LEDGER} (name, checksum) values ($1, $2)`, [m.name, m.checksum]);
    if (!ledgerExists) {
      // The ledger and every adopted row commit together: an interruption leaves no ledger, so a retry still sees a legacy database.
      await client.query("begin");
      try {
        await client.query(`create schema if not exists base; create table if not exists ${LEDGER} (
          name text PRIMARY KEY, checksum text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'), applied_at timestamptz NOT NULL DEFAULT now())`);
        for (const m of toAdopt) await record(m);
        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw error;
      }
      for (const m of toAdopt) {
        report.adopted.push(m.name);
        log(`adopted ${m.name} (already in the database)`);
      }
    }
    for (const m of toApply) {
      if (isNoTransaction(m.sql)) {
        // CREATE INDEX CONCURRENTLY cannot run in a transaction: a statement at a time, the ledger row after the last one. A file that stops
        // part way is not recorded and runs again from its first statement (src/db/migration-sql.ts).
        await client.query("set lock_timeout = '30s'");
        let statement = "";
        try {
          for (const sql of splitStatements(m.sql)) {
            statement = sql;
            await client.query(sql);
          }
          statement = "";
          await record(m);
        } catch (error) {
          const hint = CONCURRENT_INDEX.test(statement)
            ? " If the failed build left an INVALID index, run DROP INDEX CONCURRENTLY on that index before retrying."
            : "";
          throw new MigrationError(`${m.name} failed: ${(error as Error).message}. It runs outside a transaction, so earlier statements remain applied. The ledger has no entry for this file. A retry starts from its first statement.${hint}`);
        } finally {
          await client.query("reset lock_timeout").catch(() => {});
        }
        report.applied.push(m.name);
        log(`applied ${m.name} (no transaction)`);
        continue;
      }
      await client.query("begin");
      try {
        await client.query("set local lock_timeout = '30s'");
        await client.query(unwrapTransaction(m.sql));
        await record(m);
        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw new MigrationError(`${m.name} failed and was rolled back: ${(error as Error).message}`);
      }
      report.applied.push(m.name);
      log(`applied ${m.name}`);
    }
    return report;
  } finally {
    await client.query("select pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => {});
  }
}
