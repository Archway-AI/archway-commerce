// Exports one shop's non-secret business data as deterministic NDJSON plus manifest.json (format archway.commerce.tenant_export.v1).
// Usage (DATABASE_URL in env): node scripts/export-tenant.ts --org <uuid> --out <dir> [--include-disabled] [--force]
// One read-only REPEATABLE READ transaction bound to the shop. Credentials, sessions and delivery queues are never exported; the classification
// and the redacted columns are in src/ops/tenant-export.ts, and the manifest lists both. The directory is created 0700 and every file 0600.
// --force replaces a verified earlier export's files (its manifest.json and the *.ndjson it lists) in a non-empty directory and refuses any other
// *.ndjson or manifest.json. Exit 0 on success, 2 on a refusal, 1 on an error.
import { parseArgs } from "node:util";
import { createDb } from "../src/db/client.ts";
import { exportTenant, TenantExportError } from "../src/ops/tenant-export.ts";

const USAGE = "Usage: node scripts/export-tenant.ts --org <uuid> --out <dir> [--include-disabled] [--force]  (needs DATABASE_URL)";

function args() {
  try {
    return parseArgs({
      options: { org: { type: "string" }, out: { type: "string" }, "include-disabled": { type: "boolean" }, force: { type: "boolean" } },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n${USAGE}\n`);
    process.exit(2);
  }
}
const values = args();
const url = process.env.DATABASE_URL;
if (!url || !values.org || !values.out) {
  process.stderr.write(`${USAGE}\n`);
  process.exit(2);
}

const { pool, db } = createDb(url, 1);
try {
  const { manifest, dir } = await exportTenant(db, {
    orgId: values.org, outDir: values.out, includeDisabled: values["include-disabled"] === true, force: values.force === true,
  });
  const rows = manifest.tables.reduce((n, t) => n + t.rowCount, 0);
  process.stdout.write(`Exported ${manifest.orgId} (${manifest.myshopifyDomain ?? manifest.handle ?? "no domain"}): ${manifest.tables.length} tables, ${rows} rows into ${dir}\n`);
} catch (error) {
  if (error instanceof TenantExportError) {
    process.stderr.write(`export-tenant: ${error.code}: ${error.message}\n`);
    process.exitCode = 2;
  } else {
    process.stderr.write(`export-tenant: ${(error as Error).message}\n`);
    process.exitCode = 1;
  }
} finally {
  await pool.end();
}
