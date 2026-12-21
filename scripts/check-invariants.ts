// Prints every violated money and stock invariant of the database in DATABASE_URL (read-only). Exit code 1 when any is violated.
// Usage: DATABASE_URL=... node scripts/check-invariants.ts
import pg from "pg";
import { checkInvariants, formatViolations } from "../src/checkout/invariants.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL");
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query("set default_transaction_read_only = on");
  const violations = await checkInvariants(client);
  console.log(violations.length ? formatViolations(violations) : "all invariants hold");
  console.log(`${violations.length} violation(s)`);
  process.exitCode = violations.length ? 1 : 0;
} finally {
  await client.end();
}
