// Writes the snapshot crates/reconciler reads (format: scripts/lib/reconciler-snapshot.ts), in one read-only transaction. Calls no Stripe API.
// Usage (DATABASE_URL in env): node scripts/export-reconciler-snapshot.ts --org <orgId> [--org <orgId> ...] [--provider-export <file>] [--out <file>]
// --provider-export: Stripe's own listing of the shops for a period, made offline by scripts/stripe-listing-to-provider-export.ts. Without it the
// provider set is only the events Commerce stored, which the reconciler never counts as Stripe's word, so the report is never "agree". An --org
// that names no shop is an error. Then:
//   cargo run --locked --manifest-path crates/reconciler/Cargo.toml -- <snapshot file>
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import pg from "pg";
import { exportSnapshot, parseProviderExport, snapshotJson } from "./lib/reconciler-snapshot.ts";

const { values } = parseArgs({ options: { org: { type: "string", multiple: true }, "provider-export": { type: "string" }, out: { type: "string" } } });
const url = process.env.DATABASE_URL;
const orgs = values.org ?? [];
if (!url || orgs.length === 0) throw new Error("Usage: export-reconciler-snapshot.ts --org <orgId> [--provider-export <file>] [--out <file>]; needs DATABASE_URL");
const providerExport = values["provider-export"] ? parseProviderExport(readFileSync(values["provider-export"], "utf8")) : null;

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  const text = `${snapshotJson(await exportSnapshot(client, orgs, providerExport))}\n`;
  if (values.out) writeFileSync(values.out, text);
  else process.stdout.write(text);
} finally {
  await client.end();
}
