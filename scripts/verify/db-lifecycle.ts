// The throwaway databases of one `pnpm verify` run. Each suite that needs Postgres gets commerce_t_verify_<suite>_<runid> (and names that start with it)
// on a LOOPBACK server, created and migrated by scripts/db-reset.sh, and dropped at the end of the suite: on success, on failure and on SIGINT.
// A name must pass apps/admin/scripts/e2e-database-guard.mjs unchanged (the rule every admin e2e engine applies), so a family run by the ui suite is
// never refused by its engine; on top of that rule the name must start with commerce_t_ (the guard also allows older lane names; this CLI does not).
import pg from "pg";
import { checkE2eDatabaseUrl } from "../../apps/admin/scripts/e2e-database-guard.mjs";
import { databaseAt, templateName } from "../lib/test-templates.ts";

export const NAME_PREFIX = "commerce_t_";
const MAX_IDENTIFIER = 63;

/** commerce_t_verify_<suite>_<runid>[_<part>], with "-" in a suite name written as "_". */
export function databaseName(suite: string, runid: string, part?: string): string {
  return [`${NAME_PREFIX}verify`, suite.replaceAll("-", "_"), runid, part].filter(Boolean).join("_");
}

/** `base` (the server's URL) pointed at another database: same user, password, host, port and query. */
export const databaseUrl = databaseAt;

export type Check = { ok: true; url: string } | { ok: false; reason: string };

/** Whether `name` on the server of `base` is a database this CLI may create, fill and drop. The reason never holds the URL (it carries a password). */
export function checkTarget(base: string | undefined, name: string): Check {
  if (!base) return { ok: false, reason: "DATABASE_URL is not set (it names the local Postgres server the run makes its databases on)" };
  if (!name.startsWith(NAME_PREFIX)) return { ok: false, reason: `the database name ${name} does not start with ${NAME_PREFIX}` };
  if (name.length > MAX_IDENTIFIER) return { ok: false, reason: `the database name ${name} is longer than ${MAX_IDENTIFIER} characters` };
  let url: string;
  try { url = databaseUrl(base, name); } catch { return { ok: false, reason: "DATABASE_URL is not a URL" }; }
  const guard = checkE2eDatabaseUrl(url) as { ok: true; name: string } | { ok: false; reason: string };
  if (!guard.ok) return { ok: false, reason: `apps/admin/scripts/e2e-database-guard.mjs refuses it: ${guard.reason}` };
  if (guard.name !== name) return { ok: false, reason: `the guard reads the database name as ${guard.name}, not ${name}` };
  return { ok: true, url };
}

/**
 * The names a suite's run leaves on the server: its own databases (prefix `own`), and the template databases scripts/test.ts copies test databases
 * from, whose names scripts/lib/test-templates.ts derives from the database name in DATABASE_URL (truncated, so they do not start with `own`).
 */
export function leftoverPrefixes(base: string, own: string): string[] {
  const template = templateName(databaseUrl(base, own), "plain").replace(/plain_[0-9a-f]+$/, "");
  return [...new Set([own, template])];
}

/** Drops every database whose name starts with one of the prefixes (each must start with commerce_t_). Returns the names dropped. */
export async function dropDatabases(base: string, prefixes: string[]): Promise<string[]> {
  for (const prefix of prefixes) if (!prefix.startsWith(NAME_PREFIX)) throw new Error(`refusing to drop databases named ${prefix}*: not ${NAME_PREFIX}`);
  const admin = new pg.Client({ connectionString: databaseUrl(base, "postgres") });
  await admin.connect();
  try {
    const { rows } = await admin.query<{ datname: string }>(
      "select datname from pg_database where exists (select 1 from unnest($1::text[]) p where left(datname, length(p)) = p) order by datname", [prefixes]);
    for (const { datname } of rows) await admin.query(`drop database if exists "${datname.replaceAll('"', '""')}" with (force)`);
    return rows.map((r) => r.datname);
  } finally {
    await admin.end();
  }
}

/** The server's version string ("18.7"), or undefined when it cannot be reached. */
export async function serverVersion(base: string | undefined): Promise<string | undefined> {
  if (!base) return undefined;
  const client = new pg.Client({ connectionString: databaseUrl(base, "postgres"), connectionTimeoutMillis: 3000 });
  try {
    await client.connect();
    const { rows } = await client.query<{ server_version: string }>("show server_version");
    return rows[0]?.server_version;
  } catch {
    return undefined;
  } finally {
    await client.end().catch(() => {});
  }
}

/** Creates an EMPTY database (no migrations) after checkTarget accepts it. For the db suite's migrator check. */
export async function createEmptyDatabase(base: string | undefined, name: string): Promise<void> {
  const target = checkTarget(base, name);
  if (!target.ok) throw new Error(`Refusing to create ${name}: ${target.reason}`);
  const admin = new pg.Client({ connectionString: databaseUrl(base!, "postgres") });
  await admin.connect();
  try {
    await admin.query(`drop database if exists "${name}" with (force)`);
    await admin.query(`create database "${name}"`);
  } finally {
    await admin.end();
  }
}

// node scripts/verify/db-lifecycle.ts create-empty <name>   (server from DATABASE_URL; the name must pass checkTarget)
if (import.meta.main) {
  const [command, name] = process.argv.slice(2);
  if (command !== "create-empty" || !name) { console.error("usage: node scripts/verify/db-lifecycle.ts create-empty <name>"); process.exit(2); }
  try {
    await createEmptyDatabase(process.env.DATABASE_URL, name);
    console.log(`created empty database ${name}`);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
