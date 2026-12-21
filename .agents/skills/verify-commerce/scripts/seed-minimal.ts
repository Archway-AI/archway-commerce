// Offline verification seeder: inserts one shop, default location, one product + variant with stock, and one owner governance key.
// Usage: DATABASE_URL=postgres://... node .agents/skills/verify-commerce/scripts/seed-minimal.ts
import { createHash, randomUUIDv7 } from "node:crypto";
import { createDb } from "../../../../src/db/client.ts";
import { inventoryAdjustments, inventoryLevels, locations, orgs, products, shops, variants } from "../../../../src/db/schema.ts";
import { createKey } from "../../../../src/governance/keys.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL");

const ORG_ID = "00000000-0000-4000-8000-000000000099";
const STOREFRONT_TOKEN = "verify-storefront-token";
const tokenHash = createHash("sha256").update(STOREFRONT_TOKEN).digest("hex");

const { pool, db } = createDb(url, 4);
try {
  await db.insert(orgs).values({ id: ORG_ID, name: "Verify Org" }).onConflictDoNothing();
  await db.insert(shops).values({
    orgId: ORG_ID,
    name: "Verify Shop",
    currency: "USD",
    country: "US",
    storefrontTokenSha256: tokenHash,
    flatShippingMinor: 500n,
  }).onConflictDoNothing();

  const locationId = randomUUIDv7();
  await db.insert(locations).values({ orgId: ORG_ID, id: locationId, name: "Verify Warehouse", isDefault: true });

  const productId = randomUUIDv7();
  await db.insert(products).values({
    orgId: ORG_ID,
    id: productId,
    legacyId: 1001n,
    handle: "verify-tee",
    title: "Verify Tee",
    description: "Verification test product",
    descriptionHtml: "Verification test product",
    status: "active",
  });

  const variantId = randomUUIDv7();
  await db.insert(variants).values({
    orgId: ORG_ID,
    id: variantId,
    legacyId: 2001n,
    productId,
    title: "Medium",
    position: 1,
    priceMinor: 2500n,
    currency: "USD",
  });

  await db.insert(inventoryLevels).values({
    orgId: ORG_ID,
    variantId,
    locationId,
    onHand: 10,
  });
  await db.insert(inventoryAdjustments).values({
    orgId: ORG_ID,
    id: randomUUIDv7(),
    variantId,
    locationId,
    onHandDelta: 10,
    reason: "seed",
  });

  const owner = await createKey(db, {
    orgId: ORG_ID,
    kind: "person",
    display: "Verify Owner",
    role: "owner",
  });

  console.log(JSON.stringify({
    orgId: ORG_ID,
    storefrontToken: STOREFRONT_TOKEN,
    ownerKey: owner.key,
    productId,
    variantId,
    variantGid: "gid://shopify/ProductVariant/2001",
  }, null, 2));
} finally {
  await pool.end();
}
