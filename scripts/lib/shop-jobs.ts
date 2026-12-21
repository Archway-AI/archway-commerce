import type { Db } from "../../src/db/client.ts";
import { cleanText } from "../../src/ops/log.ts";
import { activeShopIds } from "../../src/shop/jobs.ts";

export async function runShopJobs(db: Db, org: string | undefined, run: (orgId: string) => Promise<void>) {
  for (const orgId of org ? [org] : await activeShopIds(db)) {
    try {
      await run(orgId);
    } catch (error) {
      console.error("Shop %s: %s", orgId, cleanText(error instanceof Error ? error.message : "job failed"));
      process.exitCode = 1;
    }
  }
}
