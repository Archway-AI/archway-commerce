// Makes a paid order for a checkout that Stripe reports paid but that has no order (the sweep prints these as "PAID WITHOUT AN ORDER", by session id),
// or settles the order of one whose delayed payment succeeded but whose success event never arrived (the order is still pending).
// Reads the session from Stripe and, only when it is complete, paid, and names this checkout, runs it through the webhook's own order code.
// Safe to repeat: an order that is already paid is reported and left alone, and the real webhook arriving later changes nothing.
// Usage (with DATABASE_URL and shop Stripe key in env): node scripts/recover-checkout.ts --org <orgId> <checkout id | cs_... session id>...
// DATABASE_URL and a shop Stripe key required. Exit code 1 when any checkout could not be recovered (the reason is on its line).
import { parseArgs } from "node:util";
import { createDb } from "../src/db/client.ts";
import { recoverCheckout, RecoverError } from "../src/ops/recover.ts";
import { withShopPayments } from "./lib/stripe-env.ts";

const { values, positionals } = parseArgs({ options: { org: { type: "string" } }, allowPositionals: true });
const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL");
const orgId = values.org?.toLowerCase();
if (!orgId || !positionals.length) throw new Error("Usage: recover-checkout.ts --org <orgId> <checkout id | session id>...");

const { pool, db } = createDb(url, 2);
try {
  await withShopPayments(db, orgId, async ({ stripe }) => {
    if (!stripe) throw new Error("Shop has no Stripe key");
    for (const ref of positionals) {
      try {
        const { outcome, order } = await recoverCheckout(db, { stripe }, orgId, ref);
        console.log(`${outcome === "created" ? "CREATED " : outcome === "settled" ? "SETTLED " : "EXISTS  "} ${ref}  order #${order.number} (${order.id}) ${order.financialStatus}${order.holdReason ? `  ON HOLD: ${order.holdReason}` : ""}`);
      } catch (error) {
        if (!(error instanceof RecoverError)) throw error;
        console.log(`REFUSED  ${ref}  ${error.message}`);
        process.exitCode = 1;
      }
    }
  });
} finally {
  await pool.end();
}
