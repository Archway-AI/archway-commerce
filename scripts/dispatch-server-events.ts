// Sends the server-side events (paid orders, refunds, fulfillments) the outbox holds to the platforms the environment configures
// (GA4_MEASUREMENT_ID + GA4_API_SECRET, META_PIXEL_ID + META_CAPI_TOKEN, TIKTOK_PIXEL_CODE + TIKTOK_EVENTS_TOKEN, SEGMENT_WRITE_KEY).
// The adapters are stubs: they build each platform's request and send nothing over the network. Run it on a schedule like deliver-outbox.ts.
// Usage: DATABASE_URL=... node scripts/dispatch-server-events.ts
import { runShopJobs } from "./lib/shop-jobs.ts";
import { loadShopSettings } from "../src/shop/settings.ts";
import { createDb } from "../src/db/client.ts";
import { dispatchServerEvents } from "../src/serverevents/dispatch.ts";
import { adaptersFromEnv } from "../src/serverevents/adapters.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL");
const { pool, db } = createDb(url);
try {
  await runShopJobs(db, undefined, async orgId => {
    const adapters = adaptersFromEnv({}, undefined, await loadShopSettings(db, orgId));
    console.log(orgId, adapters.length ? await dispatchServerEvents(db, adapters, { orgId }) : "no platform is configured");
  });
} finally {
  await pool.end();
}
