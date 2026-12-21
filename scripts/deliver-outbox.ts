// Sends the storefront webhooks waiting in cm__outbox (see src/webhooks/outbox.ts). Run it from a scheduler every minute.
// Usage: node scripts/deliver-outbox.ts
//   needs DATABASE_URL, ARCHWAY_STOREFRONT_WEBHOOK_URL and SHOPIFY_WEBHOOK_SECRET. Safe to run at any time and from several places at once.
import { runShopJobs } from "./lib/shop-jobs.ts";
import { loadShopSettings } from "../src/shop/settings.ts";
import { createDb } from "../src/db/client.ts";
import { deliverOutbox, outboxConfigFromEnv } from "../src/webhooks/outbox.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL");
const { pool, db } = createDb(url, 2);
try {
  await runShopJobs(db, undefined, async orgId => {
    const config = outboxConfigFromEnv({}, await loadShopSettings(db, orgId));
    if (!config.url || !config.secret) return;
    const { claimed, delivered, failed } = await deliverOutbox(db, { ...config, onlyOrgId: orgId });
    console.log(`shop ${orgId}: claimed ${claimed}, delivered ${delivered}, failed ${failed}`);
  });
} finally {
  await pool.end();
}
