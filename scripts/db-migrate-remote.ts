// Applies core and module migrations to a hosted PostgreSQL database you created for this app. Each numbered file runs once, in order, in
// a transaction, and is recorded in base.cm__schema_migrations with its sha256. Only pinned historical replay revisions can differ
// from that checksum (see scripts/lib/migrate.ts). It never drops anything. Loading the demo catalog requires --seed.
// Usage (with DATABASE_URL_UNPOOLED or DATABASE_URL in env): node scripts/db-migrate-remote.ts --expect-db commerce --expect-host db.example.internal
//          [--dry-run] [--adopt-existing] [--seed]
//   --dry-run         print what would be recorded and applied, change nothing
//   --adopt-existing  the database was built from db/0000 and db/0001 before the ledger existed: record those two as applied
//   --seed            after migrating, run scripts/seed-mockshop.ts (upserts the demo org's catalog: it overwrites edits made to it)
// Reads DATABASE_URL_UNPOOLED, else DATABASE_URL, and refuses an invalid URL and a pooled host (-pooler), as the preflight and the repair do
// (scripts/lib/database-url.ts). It refuses to run unless the database AND the host the driver connects to (read by the driver's own parser) match the
// two --expect flags. It prints no value read from the URL: only the flags' values and fixed sentences.
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import pg from "pg";
import { loadCommerceMigrations } from "./lib/commerce-migrations.ts";
import { hostMatches, migrationTarget, openTarget } from "./lib/database-url.ts";
import { migrate, MigrationError } from "./lib/migrate.ts";

const ZERO732_GUARDRAIL = [
  "Stop here: a listed order is not evidence that the database is disposable. Ask the database's owner before you change anything.",
  "Re-seed only a database its owner has declared disposable (a lane, CI or synthetic demo database). Never wipe a hosted or populated database on this evidence.",
];

const USAGE = `Usage: node scripts/db-migrate-remote.ts --expect-db <name> --expect-host <host> [options]

Apply numbered core and module migrations to a PostgreSQL 18 database using
DATABASE_URL_UNPOOLED (preferred) or DATABASE_URL.

Required flags:
  --expect-db <name>     Expected database name (must match the connection URL)
  --expect-host <host>   Expected hostname or first DNS label (for example db.example.internal)

Options:
  --dry-run              Print pending migrations without changing the database
  --adopt-existing       Record db/0000 and db/0001 as applied before the ledger existed
  --seed                 Run scripts/seed-mockshop.ts after migrating (overwrites demo catalog edits)
  -h, --help             Show this help message and exit
`;

const { values } = parseArgs({
  options: {
    "expect-db": { type: "string" },
    "expect-host": { type: "string" },
    "dry-run": { type: "boolean" },
    "adopt-existing": { type: "boolean" },
    seed: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});
if (values.help) {
  process.stdout.write(USAGE);
  process.exit(0);
}
const expectDb = values["expect-db"];
const expectHost = values["expect-host"];
if (!expectDb || !expectHost) {
  throw new Error("Pass --expect-db <database name> and --expect-host <hostname or first label, for example db.example.internal>");
}

let url: string, variable: string, host: string, database: string;
try {
  ({ url, variable, host, database } = migrationTarget());
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
// A DNS name or IP literal: brackets and case are normalised on both sides, and an endpoint name matches the host's first label. A socket
// directory is compared in full, as written (hostMatches). Only the flags' own values are printed.
const mismatched = [database !== expectDb && `the database ${variable} names is not --expect-db "${expectDb}"`,
  !hostMatches(host, expectHost) && `the host the driver connects to is not --expect-host "${expectHost}"`].filter(Boolean);
if (mismatched.length) {
  console.error(`Refusing to run: ${mismatched.join("; ")} (the URL's own values are not printed). Nothing was changed.`);
  process.exit(1);
}
console.log(`target ok: database "${expectDb}" on host "${expectHost}"`);

let client: pg.Client;
try {
  client = await openTarget(() => new pg.Client({ connectionString: url }), variable);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
try {
  client.on("notice", () => {});
  const report = await migrate(client, loadCommerceMigrations(), { adoptExisting: values["adopt-existing"], dryRun: values["dry-run"], log: console.log });
  if (values["dry-run"]) console.log(`dry run: would adopt [${report.adopted.join(", ")}], would apply [${report.pending.join(", ")}]; already applied [${report.upToDate.join(", ")}]`);
  else if (!report.applied.length && !report.adopted.length) console.log("up to date: nothing to apply");
} catch (error) {
  if (error instanceof MigrationError) {
    console.error(error.message);
    // db/0732's own stop says to re-seed (its text is a checksum and is not edited): the written procedure's guardrail follows it, as its own
    // lines (docs/migrations.md "Deploy contract for 0724-0732", step 4).
    if (error.message.startsWith("0732_money_timeline_seq.sql failed: db/0732: ") && error.message.includes("money history written by an earlier revision")) for (const line of ZERO732_GUARDRAIL) console.error(line);
    process.exitCode = 1;
  } else throw error;
} finally {
  await client.end();
}

if (values.seed && !values["dry-run"] && !process.exitCode) {
  console.log("seeding the demo catalog (--seed)");
  execFileSync(process.execPath, [new URL("./seed-mockshop.ts", import.meta.url).pathname], { env: { ...process.env, DATABASE_URL: url }, stdio: "inherit" });
}
