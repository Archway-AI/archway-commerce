// Engine for the INV lane's admin screens: the real Commerce engine (createApp + Postgres) with FakeStripe, seeded for inventory work.
// Run by scripts/inv-dev.sh under `node --watch`, so every restart must be harmless: the shop is seeded only when the fixture file is
// missing or its org is not in the database; otherwise the engine just serves the data that is already there.
// Never writes anything but the database named in DATABASE_URL and the fixture file. Credentials stay in the fixture file (mode 0600).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { serve } from "@hono/node-server";
import { eq } from "drizzle-orm";
import { adminDepsFromEnv } from "../../../src/admin/routes.ts";
import { FakeStripe, fakeDeps, seedShop } from "../../../src/checkout/test-support.ts";
import { createDb } from "../../../src/db/client.ts";
import * as cm from "../../../src/db/schema.ts";
import { emailDepsFromEnv } from "../../../src/email/config.ts";
import { createKey } from "../../../src/governance/keys.ts";
import { createApp } from "../../../src/server.ts";
import { outboxDepsFromEnv } from "../../../src/webhooks/outbox.ts";
import { RULE, checkE2eDatabaseUrl } from "./e2e-database-guard.mjs";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://postgres:dev@127.0.0.1:54418/commerce_inv_e2e";
if (!/\/commerce_inv_[A-Za-z0-9_]+(\?.*)?$/.test(DATABASE_URL) && !checkE2eDatabaseUrl(DATABASE_URL).ok) throw new Error(`inv-engine only runs against a commerce_inv_* database or ${RULE}`);
const PORT = Number(process.env.ENGINE_PORT ?? 4784);
const FIXTURE_FILE = process.env.E2E_FIXTURE_FILE ?? "/tmp/commerce-inv-fixture.json";

const { db, pool } = createDb(DATABASE_URL);
const stripe = new FakeStripe();
const app = await createApp(db, fakeDeps(stripe), {
  admin: adminDepsFromEnv({ ARCHWAY_ADMIN_TOKEN: "inv-local-admin-token-only" }),
  outbox: outboxDepsFromEnv({}),
  email: emailDepsFromEnv({}),
});

async function alreadySeeded() {
  if (!existsSync(FIXTURE_FILE)) return null;
  try {
    const fixture = JSON.parse(readFileSync(FIXTURE_FILE, "utf8"));
    const [shop] = await db.select().from(cm.shops).where(eq(cm.shops.orgId, fixture.orgId));
    return shop ? fixture : null;
  } catch {
    return null;
  }
}

async function seed() {
  const shop = await seedShop(db, { stockA: 25, flatShippingMinor: 500n });
  await db
    .update(cm.shops)
    .set({ name: "Archway Goods", currency: "USD", ianaTimezone: "America/New_York" })
    .where(eq(cm.shops.orgId, shop.orgId));
  await db.update(cm.locations).set({ name: "Brooklyn warehouse" }).where(eq(cm.locations.orgId, shop.orgId));
  await db.update(cm.variants).set({ currency: "USD", sku: "TEE-S-BLK", title: "Small / Black" }).where(eq(cm.variants.id, shop.A.id));
  await db.update(cm.variants).set({ currency: "USD", sku: "TEE-L-BLK", title: "Large / Black" }).where(eq(cm.variants.id, shop.B.id));
  await db
    .update(cm.products)
    .set({ title: "Heavyweight Cotton Tee", handle: "heavyweight-cotton-tee", vendor: "Archway Studio", productType: "Apparel" })
    .where(eq(cm.products.orgId, shop.orgId));

  const owner = await createKey(db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Olive Owner" });
  const staff = await createKey(db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Sam Staff" });

  const call = async (method, path, body, key = owner.key) => {
    const res = await app.request(`/admin/v1/orgs/${shop.orgId}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  // A seed step that the engine refuses is a seed bug, except the steps that depend on engine work still in progress (optional).
  const must = async (label, method, path, body) => {
    const res = await call(method, path, body);
    if (res.status >= 300) throw new Error(`seed ${label}: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
  };

  const downtown = await must("location", "POST", "/locations", { name: "Downtown store", address: { countryCode: "US", city: "New York" }, fulfillsOnlineOrders: false });
  const downtownId = downtown.location?.id ?? downtown.id;
  if (!downtownId) throw new Error(`seed location returned no id: ${JSON.stringify(downtown)}`);

  // Two more products with several variants each, made through the real catalog routes.
  const newProduct = async (title, handle, vendor, productType, variantRows) => {
    const p = await must(`product ${handle}`, "POST", "/products", { title, handle, vendor, productType, status: "active" });
    const productId = p.id ?? p.product?.id;
    const ids = [];
    for (const v of variantRows) {
      const created = await must(`variant ${v.sku}`, "POST", `/products/${productId}/variants`, {
        priceMinor: v.price,
        sku: v.sku,
        options: [{ name: "Style", value: v.option }],
      });
      ids.push(created.id ?? created.variant?.id);
    }
    return { productId, variantIds: ids };
  };
  const tote = await newProduct("Canvas Tote Bag", "canvas-tote-bag", "Archway Studio", "Bags", [
    { sku: "TOTE-NAT", option: "Natural", price: 2800 },
    { sku: "TOTE-BLK", option: "Black", price: 2800 },
  ]);
  const mug = await newProduct("Ceramic Mug", "ceramic-mug", "Kiln & Co", "Homeware", [
    { sku: "MUG-8", option: "8 oz", price: 1800 },
    { sku: "MUG-12", option: "12 oz", price: 2200 },
    { sku: "MUG-16", option: "16 oz", price: 2600 },
  ]);

  const stock = async (variantId, locationId, delta, name = "available", reason = "received") => {
    const res = await call("POST", "/inventory/adjustments", { reason, name, changes: [{ delta, inventoryItemId: variantId, locationId }] });
    return res;
  };
  const brooklynId = shop.locationId;
  for (const [variantId, qty] of [
    [tote.variantIds[0], 40],
    [tote.variantIds[1], 6],
    [mug.variantIds[0], 60],
    [mug.variantIds[1], 35],
    [mug.variantIds[2], 12],
  ]) {
    const r = await stock(variantId, brooklynId, qty);
    if (r.status >= 300) throw new Error(`seed stock: ${r.status} ${JSON.stringify(r.body)}`);
  }
  for (const [variantId, qty] of [
    [shop.A.id, 5],
    [tote.variantIds[0], 12],
    [mug.variantIds[1], 8],
  ]) {
    const r = await stock(variantId, downtownId, qty);
    if (r.status >= 300) throw new Error(`seed stock downtown: ${r.status} ${JSON.stringify(r.body)}`);
  }

  // Low-stock thresholds (existing route).
  await call("PUT", `/variants/${tote.variantIds[1]}/low-stock-threshold`, { locationId: brooklynId, lowStockThreshold: 10 });
  await call("PUT", `/variants/${mug.variantIds[2]}/low-stock-threshold`, { locationId: brooklynId, lowStockThreshold: 15 });

  // Unavailable units (damaged, quality control, safety stock): move them out of available with inventoryMoveQuantities. A refusal is not a seed
  // failure, so the harness still comes up while the engine work behind it is unfinished; the fixture records what happened.
  const unavailable = [];
  for (const [variantId, locationId, name, quantity, reason] of [
    [mug.variantIds[0], brooklynId, "damaged", 3, "damaged"],
    [tote.variantIds[0], brooklynId, "quality_control", 2, "quality_control"],
    [shop.B.id, brooklynId, "safety_stock", 1, "safety_stock"],
  ]) {
    const r = await call("POST", "/inventory/moves", {
      reason,
      changes: [{ quantity, from: { locationId, inventoryItemId: variantId, name: "available" }, to: { locationId, inventoryItemId: variantId, name } }],
    });
    unavailable.push({ name, status: r.status });
  }

  // One draft transfer, Brooklyn warehouse to Downtown store.
  const transfer = await must("transfer", "POST", "/inventory/transfers", {
    originLocationId: brooklynId,
    destinationLocationId: downtownId,
    referenceName: "Spring restock",
    note: "Weekly top-up for the shop floor",
    lineItems: [
      { inventoryItemId: mug.variantIds[0], quantity: 10 },
      { inventoryItemId: tote.variantIds[0], quantity: 8 },
    ],
  });

  const fixture = {
    orgId: shop.orgId,
    keys: { owner: owner.key, staff: staff.key },
    locations: { brooklyn: brooklynId, downtown: downtownId },
    products: { tee: shop.A && (await db.select().from(cm.products).where(eq(cm.products.orgId, shop.orgId)))[0]?.id, tote: tote.productId, mug: mug.productId },
    variants: {
      teeSmall: shop.A.id,
      teeLarge: shop.B.id,
      toteNatural: tote.variantIds[0],
      toteBlack: tote.variantIds[1],
      mug8: mug.variantIds[0],
      mug12: mug.variantIds[1],
      mug16: mug.variantIds[2],
    },
    draftTransferId: (transfer.inventoryTransfer ?? transfer).id,
    unavailableSeed: unavailable,
  };
  writeFileSync(FIXTURE_FILE, JSON.stringify(fixture, null, 2), { mode: 0o600 });
  return fixture;
}

const existing = await alreadySeeded();
const fixture = existing ?? (await seed());

const server = serve({ fetch: app.fetch, port: PORT, hostname: "127.0.0.1" }, () => {
  console.log(`INV_ENGINE_READY port=${PORT} org=${fixture.orgId} seeded=${existing ? "reused" : "fresh"}`);
});

const shutdown = async () => {
  server.close();
  await pool.end();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
