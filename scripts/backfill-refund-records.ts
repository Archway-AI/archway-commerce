// Creates the cm__refunds rows that refund payment transactions are missing (refunds recorded before refund rows existed).
// Usage: DATABASE_URL_UNPOOLED=<direct url> node scripts/backfill-refund-records.ts            (dry run: lists what it would write)
//        DATABASE_URL_UNPOOLED=<direct url> node scripts/backfill-refund-records.ts --apply    (writes)
// It connects as the migration runner does (scripts/lib/database-url.ts: DATABASE_URL_UNPOOLED, else DATABASE_URL; no value read from the URL is
// printed), and runs as the role the chain 0724-0732 ran as: one that sees every row. Where row-level security applies to the role on any table
// the chain reads (scripts/sql/tax-chain-hidden.sql), it refuses before it reads a row: under forced tenant policies the application role sees no
// transaction and would report nothing missing (Codex TAXREV13 P1).
// Run it against a database only after reading the dry run. Running it twice writes nothing the second time.
import { readFileSync } from "node:fs";
import pg from "pg";
import { backfillRefundRecords } from "../src/checkout/backfill-refunds.ts";
import { createDb } from "../src/db/client.ts";
import { migrationTarget, openTarget } from "./lib/database-url.ts";

const unknown = process.argv.slice(2).filter((a) => a !== "--apply");
if (unknown.length) throw new Error(`Unknown argument ${unknown.join(" ")}; the only flag is --apply`);
const apply = process.argv.includes("--apply");

let url: string, variable: string;
try {
  ({ url, variable } = migrationTarget());
  const client = await openTarget(() => new pg.Client({ connectionString: url }), variable);
  try {
    const { rows: [{ hidden }] } = await client.query(readFileSync(new URL("./sql/tax-chain-hidden.sql", import.meta.url), "utf8"));
    const { rows: [{ role }] } = await client.query("select current_user as role");
    if (hidden) throw new Error(`The refund backfill must run as a role that sees every row (superuser or BYPASSRLS), the role the chain ran as; role ${role} is subject to row-level security on ${hidden}: nothing was written.`);
  } finally {
    await client.end();
  }
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}

const { pool, db } = createDb(url, 2);
try {
  const { missing, written, shared } = await backfillRefundRecords(db, { apply });
  for (const m of missing) console.log(`${apply ? "WRITE" : "WOULD WRITE"}  org ${m.orgId}  order ${m.orderId}  ${m.stripeRefundId}  ${m.amountMinor} (${m.status})  ${m.createdAt.toISOString()}`);
  console.log(apply ? `${written} refund row(s) written, ${missing.length - written} already existed` : `${missing.length} refund row(s) missing. Dry run: nothing written. Add --apply to write them.`);
  for (const x of shared) console.error(`SHARED  org ${x.orgId}  order ${x.orderId}  ${x.transactions} refund transactions carry one Stripe id`);
  if (shared.length) {
    console.error(`${shared.length} ${shared.length === 1 ? "charge holds" : "charges hold"} more than one refund under one Stripe id: a refund record holds one Stripe id, so the backfill wrote none for ${shared.length === 1 ? "it" : "them"}. Those orders read refunds they do not record: stop, and ask the database's owner.`);
    process.exitCode = 1;
  }
} finally {
  await pool.end();
}
