// node scripts/backfill-payments.ts --org <uuid> --mode test [--apply] [--batch-size 500] [--cursor '<json>']
// Without --apply only the repeatable-read parity scan runs. Save each emitted cursor
// after commit. Repeat without a cursor after draining writers to cover skipped locks.
import { parseArgs } from "node:util";
import pg from "pg";
import { backfillPaymentsForOrg, PaymentBackfillError, verifyPaymentBackfillParity, type PaymentCursor } from "../src/payments/backfill.ts";
import { migrationTarget } from "./lib/database-url.ts";

function readArgs() {
  try {
    return parseArgs({ options: {
      org: { type: "string" }, mode: { type: "string" }, apply: { type: "boolean" },
      cursor: { type: "string" }, "batch-size": { type: "string", default: "500" },
    } }).values;
  } catch {
    // parseArgs may include raw argument values in its errors.
    throw new PaymentBackfillError("Invalid arguments. Use --org <uuid> --mode test|live [--apply] [--batch-size N] [--cursor <json>]");
  }
}

async function main() {
  const values = readArgs();
  if (!values.org || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(values.org)
    || (values.mode !== "test" && values.mode !== "live")) throw new PaymentBackfillError("Invalid org or mode. Use --org <uuid> --mode test|live");
  const batchSize = Number(values["batch-size"]);
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new PaymentBackfillError("Invalid --batch-size. Use a positive integer");
  let cursor: PaymentCursor | undefined;
  if (values.cursor !== undefined) {
    try {
      cursor = JSON.parse(values.cursor);
    } catch {
      throw new PaymentBackfillError("Invalid --cursor JSON");
    }
    if (!values.apply || !cursor || typeof cursor.table !== "string" || typeof cursor.after !== "string")
      throw new PaymentBackfillError("Invalid checkpoint. Use --apply and a cursor with table and after strings");
  }
  const options = {
    orgId: values.org.toLowerCase(), live: values.mode === "live", batchSize, cursor,
    async onBatch(checkpoint: PaymentCursor) { console.log(JSON.stringify({ cursor: checkpoint })); },
  };
  const pool = new pg.Pool({ connectionString: migrationTarget().url, max: 1 });
  try {
    const parity = await (values.apply ? backfillPaymentsForOrg : verifyPaymentBackfillParity)(pool, options);
    console.log(JSON.stringify(parity));
    if (parity.gaps || parity.quarantined || parity.reason) process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  // Only domain errors carry fixed messages. Driver errors may include connection details.
  const reason = error instanceof PaymentBackfillError ? error.message : "Check the direct database connection and permissions";
  console.error(`Payment backfill stopped. ${reason}. Resume from the last committed cursor.`);
  process.exitCode = 1;
});
