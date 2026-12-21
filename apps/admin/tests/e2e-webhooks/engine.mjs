// The real Commerce engine for the webhooks screen's Playwright test: createApp on Postgres, with webhook signing switched on, plain http
// addresses allowed (the test's receiver is local) and no delivery behind the test's back (inline: false), so the test decides when the cron route runs.
// Run from the repository root: DATABASE_URL=... ENGINE_PORT=4779 E2E_WHK_FIXTURE=... node apps/admin/tests/e2e-webhooks/engine.mjs
import { writeFileSync } from "node:fs";
import { serve } from "@hono/node-server";
import { adminDepsFromEnv } from "../../../../src/admin/routes.ts";
import { FakeStripe, fakeDeps, seedShop } from "../../../../src/checkout/test-support.ts";
import { createDb } from "../../../../src/db/client.ts";
import { emailDepsFromEnv } from "../../../../src/email/config.ts";
import { createKey } from "../../../../src/governance/keys.ts";
import { createApp } from "../../../../src/server.ts";
import { outboxDepsFromEnv } from "../../../../src/webhooks/outbox.ts";

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL || !/\/commerce_whk(_[a-z0-9]+)*(\?|$)/.test(DATABASE_URL)) throw new Error("DATABASE_URL must name a commerce_whk or commerce_whk_* database");
const PORT = Number(process.env.ENGINE_PORT ?? 4779);
const FIXTURE_FILE = process.env.E2E_WHK_FIXTURE ?? "/tmp/commerce-whk-e2e-fixture.json";
const CRON_SECRET = "e2e-whk-cron-secret";

const { db, pool } = createDb(DATABASE_URL);
const stripe = new FakeStripe();
const events = { key: "e2e-whk-webhook-signing-key", allowInsecure: true, inline: false };
const app = await createApp(db, fakeDeps(stripe), {
  admin: adminDepsFromEnv({ ARCHWAY_ADMIN_TOKEN: "e2e-whk-admin-token-only" }),
  outbox: outboxDepsFromEnv({ CRON_SECRET }),
  email: emailDepsFromEnv({}),
  events,
});

const shop = await seedShop(db, { stockA: 25, flatShippingMinor: 500n });
const owner = await createKey(db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Olive Owner" });
const staff = await createKey(db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Sam Staff" });
const agent = await createKey(db, { orgId: shop.orgId, kind: "agent", display: "Ops Bot", onBehalfOf: staff.id });

writeFileSync(FIXTURE_FILE, JSON.stringify({ orgId: shop.orgId, engineUrl: `http://127.0.0.1:${PORT}`, cronSecret: CRON_SECRET, keys: { owner: owner.key, staff: staff.key, agent: agent.key } }, null, 2), { mode: 0o600 });

const server = serve({ fetch: app.fetch, port: PORT, hostname: "127.0.0.1" }, () => {
  console.log(`E2E_ENGINE_READY port=${PORT}`);
});

const shutdown = async () => {
  server.close();
  await pool.end();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
