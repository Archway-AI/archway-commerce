// Registers the OAuth client a LOCAL storefront signs in with, for the demo org seeded by scripts/seed-mockshop.ts.
// Usage: DATABASE_URL=postgres://...@127.0.0.1:.../commerce_x node scripts/seed-customer-account.ts [redirect-uri ...]
// Local only: it refuses a database that is not on this machine. The client id and secret are fixed, public development values that
// protect nothing; a real shop registers a client through the admin API (POST /admin/v1/orgs/:orgId/customer-account/clients).
import { eq } from "drizzle-orm";
import { createDb } from "../src/db/client.ts";
import { customerAccountClients } from "../src/db/schema.ts";
import { registerClient } from "../src/customer/clients.ts";
import { sha256 } from "../src/customer/crypto.ts";

export const DEV_ORG_ID = "00000000-0000-4000-8000-000000000001";
export const DEV_CLIENT_ID = "shp_dev_archway_shop_local";
export const DEV_CLIENT_SECRET = "dev-only-client-secret-not-a-secret";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL");
const host = new URL(url).hostname;
if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(host)) throw new Error(`Refusing to seed a development client into ${host}: this script is for a local database only`);

const redirects = process.argv.slice(2).length ? process.argv.slice(2) : ["https://127.0.0.1:3443/account/authorize"];
const { db, pool } = createDb(url, 2);
try {
  const [existing] = await db.select().from(customerAccountClients).where(eq(customerAccountClients.clientId, DEV_CLIENT_ID));
  if (existing) {
    await db.update(customerAccountClients).set({ redirectUris: redirects, clientSecretSha256: sha256(DEV_CLIENT_SECRET) }).where(eq(customerAccountClients.clientId, DEV_CLIENT_ID));
  } else {
    await registerClient(db, DEV_ORG_ID, { clientId: DEV_CLIENT_ID, clientSecret: DEV_CLIENT_SECRET, redirectUris: redirects });
  }
  console.log(`customer account client ${DEV_CLIENT_ID} ready for ${redirects.join(", ")}`);
} finally {
  await pool.end();
}
