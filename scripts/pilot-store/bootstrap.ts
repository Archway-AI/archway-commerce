// The founding rows of a shop: the org, the shop (name, currency, storefront token) and its two locations. The engine has no admin route for these
// (a shop is created by whoever deploys it, as scripts/seed-mockshop.ts does), so this is the one place the pilot build writes SQL, apart from the
// database reset. Everything else goes through the importer, the governed admin API and the Storefront API. Safe to run twice: rows that exist are left alone.
// It also loads Shopify's product taxonomy through the engine's own scripts/import-taxonomy.ts, and makes the builder's key through src/governance/keys.ts
// (what scripts/gov-keys.ts calls). The key is written to a file only the owner reads and is never printed.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { and, eq } from "drizzle-orm";
import { createDb } from "../../src/db/client.ts";
import { govKeys, locations, orgs, shops } from "../../src/db/schema.ts";
import { createKey } from "../../src/governance/keys.ts";
import { DEFAULTS, readState, writeState } from "./lib.ts";
import type { State } from "./lib.ts";

export const LOCATIONS = [
  { id: "00000000-0000-4000-8000-0000000007a1", name: "Warehouse", isDefault: true },
  { id: "00000000-0000-4000-8000-0000000007a2", name: "Retail store", isDefault: false },
] as const;

export type Bootstrapped = State & { database: string; created: { shop: boolean; key: boolean; locations: number } };

export async function bootstrap(databaseUrl: string, opts: { orgId?: string; storefrontToken?: string; skipTaxonomy?: boolean } = {}): Promise<Bootstrapped> {
  const orgId = opts.orgId ?? DEFAULTS.orgId;
  const token = opts.storefrontToken ?? process.env.PILOT_STOREFRONT_TOKEN ?? DEFAULTS.storefrontToken;
  const database = new URL(databaseUrl).pathname.slice(1);
  const { pool, db } = createDb(databaseUrl, 2);
  const created = { shop: false, key: false, locations: 0 };
  try {
    await db.insert(orgs).values({ id: orgId, name: DEFAULTS.shopName }).onConflictDoNothing();
    const shop = await db.insert(shops).values({
      orgId, name: DEFAULTS.shopName, currency: DEFAULTS.currency, country: DEFAULTS.country, storefrontTokenSha256: createHash("sha256").update(token).digest("hex"),
    }).onConflictDoNothing().returning({ orgId: shops.orgId });
    created.shop = shop.length > 0;
    for (const l of LOCATIONS) {
      const row = await db.insert(locations).values({ orgId, id: l.id, name: l.name, isDefault: l.isDefault }).onConflictDoNothing().returning({ id: locations.id });
      created.locations += row.length;
    }

    let state = readState(database);
    if (state && state.orgId !== orgId) state = null;
    if (state) {
      const active = await db.select({ id: govKeys.id }).from(govKeys).where(and(eq(govKeys.orgId, orgId), eq(govKeys.id, state.keyId)));
      if (!active.length) state = null; // the database was reset: the key in the file is from the old one
    }
    if (!state) {
      const made = await createKey(db, { orgId, kind: "person", role: "owner", display: "Pilot store builder" });
      state = { orgId, keyId: made.id, key: made.key };
      writeState(database, state);
      created.key = true;
    }

    if (!opts.skipTaxonomy) {
      const [{ n }] = (await pool.query<{ n: number }>("select count(*)::int as n from base.cm__taxonomy_categories where org_id = $1", [orgId])).rows;
      if (n === 0) execFileSync("node", ["scripts/import-taxonomy.ts", "--org", orgId], { env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: ["ignore", "ignore", "inherit"] });
    }
    return { ...state, database, created };
  } finally {
    await pool.end();
  }
}
