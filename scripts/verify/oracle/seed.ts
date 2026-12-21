// The empty shop an oracle run imports into: one org, its shop (currency and IANA timezone from the fixtures or --shop-tz), a default location, a
// storefront token and an owner key. Like .agents/skills/verify-commerce/scripts/seed-minimal.ts, without its sample product (the catalog
// comparison must see only the export's products). The keys are returned to the caller and never printed.
import { createHash, randomBytes, randomUUIDv7 } from "node:crypto";
import { createDb } from "../../../src/db/client.ts";
import { locations, orgs, shops } from "../../../src/db/schema.ts";
import { createKey } from "../../../src/governance/keys.ts";

export type OracleShop = { orgId: string; adminKey: string; storefrontToken: string };

export async function seedOracleShop(url: string, shop: { currency: string; timezone: string; country?: string }): Promise<OracleShop> {
  const orgId = randomUUIDv7();
  const storefrontToken = `oracle-${randomBytes(16).toString("hex")}`;
  const { pool, db } = createDb(url, 2);
  try {
    await db.insert(orgs).values({ id: orgId, name: "Oracle replay" });
    await db.insert(shops).values({
      orgId, name: "Oracle replay", currency: shop.currency, country: shop.country ?? "US", ianaTimezone: shop.timezone,
      storefrontTokenSha256: createHash("sha256").update(storefrontToken).digest("hex"),
    });
    await db.insert(locations).values({ orgId, id: randomUUIDv7(), name: "Oracle warehouse", isDefault: true });
    const owner = await createKey(db, { orgId, kind: "person", display: "Oracle replay", role: "owner" });
    return { orgId, adminKey: owner.key, storefrontToken };
  } finally {
    await pool.end();
  }
}
