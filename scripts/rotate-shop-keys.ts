// Run with both KEKs installed on all writers and the new KEK active.
// --all covers enabled shops, one transaction each. Run --dry-run to exercise
// the same writes with rollback. Keep old keys for disabled shops, pending
// proposals, MIT vault references and backups until separately retired.
import { parseArgs } from "node:util";
import { eq, isNull } from "drizzle-orm";
import { createDb, withTx } from "../src/db/client.ts";
import { withOrg } from "../src/db/org-scope.ts";
import { shops } from "../src/db/schema.ts";
import { resealShopSecrets, rewrapShopDeks } from "../src/shop/shop-keys.ts";

async function main() {
  const { values: { org, all, "dry-run": dryRun = false } } = parseArgs({
    options: { org: { type: "string" }, all: { type: "boolean" }, "dry-run": { type: "boolean" } },
  });
  if ((org !== undefined) === Boolean(all) || org === "" || !process.env.DATABASE_URL) {
    console.error("Set DATABASE_URL and run node scripts/rotate-shop-keys.ts (--org <orgId> | --all) [--dry-run]");
    process.exitCode = 1;
    return;
  }
  const { db, pool } = createDb(process.env.DATABASE_URL);
  try {
    const targets = org ? [{ orgId: org }] : await db.select({ orgId: shops.orgId }).from(shops)
      .where(isNull(shops.disabledAt)).orderBy(shops.orgId);
    console.error(all ? `Found ${targets.length} enabled shops to process` : "Selected 1 shop to process");
    if (all && targets.length === 0) {
      console.error("No enabled shops were visible. Check the database role and row-level security (RLS) policies.");
      process.exitCode = 1;
      return;
    }
    for (const { orgId } of targets) {
      const rollback = new Error("dry run");
      try {
        const result = await withOrg(orgId, () => withTx(db, async tx => {
          const [shop] = await tx.select({ disabledAt: shops.disabledAt }).from(shops).where(eq(shops.orgId, orgId)).for("share");
          if (!shop || shop.disabledAt) throw new Error("Shop unavailable");
          const rewrap = await rewrapShopDeks(tx, orgId);
          const reseal = await resealShopSecrets(tx, orgId);
          const counts = { orgId, dryRun, rewrap, reseal };
          if (dryRun) {
            console.log(JSON.stringify(counts));
            throw rollback;
          }
          return counts;
        }));
        console.log(JSON.stringify(result));
      } catch (error) {
        if (error === rollback) continue;
        if (all) console.error("Failed shop", orgId);
        throw error;
      }
    }
  } finally {
    await pool.end();
  }
}

// Database errors can include query parameters. Never print them.
main().catch(() => {
  console.error("Shop key rotation failed. Check shop status, database access and keyring.");
  process.exitCode = 1;
});
