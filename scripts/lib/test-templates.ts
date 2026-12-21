// Template databases for the test suite. Migrations and tenant RLS (and, for a mock shop, the seed) are loaded once into a template, and every test database is
// `create database ... template <it>`: a file copy of about a tenth of a second, where loading 57 migration files cost 0.4s on an idle laptop and
// seconds on a loaded server, and each mock shop fetched the catalogue from mock.shop again.
//
// The template's name carries a hash of everything it was built from, so a changed migration or seed script builds a new one and an unchanged
// one is reused by every later run. Processes that need a template at the same moment build it once: a session advisory lock on the admin
// database serialises them, and the template is built under another name and renamed when complete, so nobody copies a half-built one.
// With no MOCKSHOP_SNAPSHOT the seeded template is read live from mock.shop, so its name carries the UTC date and the catalogue is fetched once a day.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { listConformanceFixtures } from "../../conformance/lib/oracle.ts";
import { runMigrationFile } from "../../src/db/migration-sql.ts";
import { mappingPath } from "./cloudinary-map.ts";
import { loadCommerceMigrations } from "./commerce-migrations.ts";

export type TemplateKind = "plain" | "seeded";

const ROOT = new URL("../../", import.meta.url);
const TENANT_RLS = new URL("db/activation/tenant_rls.sql", ROOT);
const SEED = new URL("scripts/seed-mockshop.ts", ROOT);
const FIXTURES = new URL("conformance/fixtures/", ROOT);
const SEED_INPUTS = [
  "scripts/seed-mockshop.ts", "scripts/lib/mockshop.ts", "scripts/lib/cloudinary-map.ts",
  "src/db/schema.ts", "src/db/client.ts",
];
const BUILD_SUFFIX = "_building";
const TEMPLATE_SUFFIX = /^(?:plain|seeded)_[0-9a-f]{10}(?:_building)?$/;

/**
 * The migrations a template is built from. TEST_MIGRATION_OVERRIDE=<name>=<path> replaces the text of migration <name> with the file at
 * <path>, for this process and its children only: the mutation run (scripts/money-mutate.ts) tests mutated rules from a scratch copy and
 * never rewrites the tracked file. The template's name hashes the text, so an override gets a template of its own.
 */
export function templateMigrations() {
  const override = process.env.TEST_MIGRATION_OVERRIDE;
  const migrations = loadCommerceMigrations();
  if (!override) return migrations;
  const at = override.indexOf("=");
  const name = override.slice(0, at), path = override.slice(at + 1);
  if (at < 1 || !migrations.some((m) => m.name === name)) throw new Error(`TEST_MIGRATION_OVERRIDE names no migration: ${override}`);
  return migrations.map((m) => (m.name === name ? { ...m, sql: readFileSync(path, "utf8") } : m));
}

/**
 * TEST_DB_UTF8=1 builds the templates, and so every test database copied from them, as UTF8 with ICU en-US, as production databases are, where
 * the server's template1 may be SQL_ASCII. The setting is part of the template's name, so both kinds can sit side by side.
 */
const utf8 = () => process.env.TEST_DB_UTF8 === "1";
const CREATE_UTF8 = " template template0 encoding 'UTF8' locale_provider icu icu_locale 'en-US' locale 'C.UTF-8'";

const readOr = (path: string | URL, fallback: string) => { try { return readFileSync(path, "utf8"); } catch { return fallback; } };

/** The database in `url` with its name replaced. */
export const databaseAt = (url: string, database: string) => { const u = new URL(url); u.pathname = `/${database}`; return u.toString(); };
const baseName = (url: string) => new URL(url).pathname.slice(1);

function digest(kind: TemplateKind): string {
  const h = createHash("sha256");
  for (const m of templateMigrations()) h.update(m.name).update(m.sql);
  h.update(readFileSync(TENANT_RLS));
  if (utf8()) h.update("utf8");
  if (kind === "seeded") {
    for (const f of SEED_INPUTS) h.update(f).update(readOr(new URL(f, ROOT), ""));
    const mapping = mappingPath(); // the seed stores the URLs of this file
    if (mapping) h.update("image mapping").update(readFileSync(mapping));
    const recommendations = listConformanceFixtures(
      fileURLToPath(FIXTURES),
      "conformance/fixtures",
      (f) => f.startsWith("productRecommendations--"),
    );
    for (const { file, fullPath } of recommendations) h.update(file).update(readFileSync(fullPath));
    const snapshot = process.env.MOCKSHOP_SNAPSHOT;
    h.update(snapshot ? readOr(snapshot, "no snapshot file") : new Date().toISOString().slice(0, 10));
  }
  return h.digest("hex").slice(0, 10);
}

function prefix(url: string): string {
  const base = baseName(url);
  const tree = createHash("sha256").update(ROOT.href).update("\0").update(base).digest("hex").slice(0, 10);
  const suffix = `_tpl_${tree}_`;
  const maxBase = 63 - suffix.length - `seeded_0123456789${BUILD_SUFFIX}`.length;
  return `${base.slice(0, maxBase)}${suffix}`;
}

export const templateName = (url: string, kind: TemplateKind) => `${prefix(url)}${kind}_${digest(kind)}`;

export async function loadMigrations(url: string, database: string) {
  const loader = new pg.Client({ connectionString: databaseAt(url, database) });
  try {
    await loader.connect();
    loader.on("notice", () => {});
    for (const migration of templateMigrations()) await runMigrationFile(loader, migration.sql);
    await runMigrationFile(loader, readFileSync(TENANT_RLS, "utf8"));
  } finally {
    await loader.end();
  }
}

async function build(admin: pg.Client, url: string, kind: TemplateKind, name: string) {
  const building = `${name}${BUILD_SUFFIX}`;
  await admin.query(`drop database if exists "${building}" with (force)`);
  await admin.query(`create database "${building}"${utf8() ? CREATE_UTF8 : ""}`);
  try {
    await loadMigrations(url, building);
    if (kind === "seeded") {
      execFileSync(process.execPath, [SEED.pathname], { env: { ...process.env, DATABASE_URL: databaseAt(url, building) }, stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" });
    }
    await admin.query(`alter database "${building}" rename to "${name}"`);
  } catch (error) {
    await admin.query(`drop database if exists "${building}" with (force)`).catch(() => {});
    throw error;
  }
}

const ready = new Map<string, Promise<string>>();

/** The name of the template for `kind` beside the database in `url`, built first if no run has built it yet. One check per process. */
export function ensureTemplate(url: string, kind: TemplateKind): Promise<string> {
  const name = templateName(url, kind);
  let promise = ready.get(name);
  if (!promise) {
    promise = (async () => {
      const admin = new pg.Client({ connectionString: databaseAt(url, "postgres") });
      await admin.connect();
      try {
        // Polled like the runner's lock (migrate.ts): a session blocked inside pg_advisory_lock is an open statement.
        while (!(await admin.query("select pg_try_advisory_lock(hashtext($1)) as ok", [name])).rows[0].ok) await new Promise((r) => setTimeout(r, 200));
        const { rowCount } = await admin.query("select 1 from pg_database where datname = $1", [name]);
        if (!rowCount) await build(admin, url, kind, name);
        return name;
      } finally {
        await admin.end(); // ends the session, and with it the lock
      }
    })();
    ready.set(name, promise);
    promise.catch(() => ready.delete(name)); // a failed build is tried again by the next caller
  }
  return promise;
}

/** Drops this checkout's stale templates and any abandoned builds beside the database in `url`. */
export async function dropStaleTemplates(url: string): Promise<string[]> {
  const current = new Set((["plain", "seeded"] as const).map((k) => templateName(url, k)));
  const checkout = prefix(url);
  const legacy = `${baseName(url)}_tpl_`;
  const admin = new pg.Client({ connectionString: databaseAt(url, "postgres") });
  await admin.connect();
  try {
    const { rows } = await admin.query<{ datname: string }>(
      "select datname from pg_database where starts_with(datname::text, $1) or starts_with(datname::text, $2)", [checkout, legacy],
    );
    const dropped: string[] = [];
    for (const { datname } of rows) {
      const own = datname.startsWith(checkout);
      const building = datname.endsWith(BUILD_SUFFIX);
      const suffix = datname.slice((own ? checkout : legacy).length);
      if (!TEMPLATE_SUFFIX.test(suffix) || (!own && !building) || current.has(datname)) continue;

      const name = building ? datname.slice(0, -BUILD_SUFFIX.length) : datname;
      const { rows: [lock] } = await admin.query<{ locked: boolean }>("select pg_try_advisory_lock(hashtext($1)) as locked", [name]);
      if (!lock.locked) continue;
      try {
        await admin.query(`drop database if exists ${admin.escapeIdentifier(datname)} with (force)`);
        dropped.push(datname);
      } finally {
        await admin.query("select pg_advisory_unlock(hashtext($1))", [name]);
      }
    }
    return dropped;
  } finally {
    await admin.end();
  }
}
