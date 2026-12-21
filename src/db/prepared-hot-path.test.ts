// The order path's fixed statements (PERF-TRACK1) run through prepared(): on the owner login and on a login row-level security applies to, as an
// unnamed statement (the default, and PgBouncer transaction pooling) and as a named one (ARCHWAY_PG_PREPARED=1). Each must return what the
// drizzle builder it replaced returned (bigints, arrays, Dates), stay inside the org its transaction binds, and have a name no other statement uses.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadCart } from "../cart/store.ts";
import { bundleParts } from "../bundles/stock.ts";
import { seedShop } from "../checkout/test-support.ts";
import { lockCustomersOf } from "../customer/holders.ts";
import { coveringZones } from "../fulfillment/local-delivery.ts";
import { editPayments } from "../orders/payment-intents.ts";
import { storedChargesQuery } from "../orders/risk.ts";
import { cancelReleaseIds } from "../orders/stock.ts";
import { withTx } from "./client.ts";
import type { Db } from "./client.ts";
import { restrictedTestDatabase } from "./rls-test-support.ts";
import { bundleComponents, carts, customers, localDeliverySettings, localDeliveryZones, providerEvents } from "./schema.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("every prepared statement in src has its own name", () => {
  const seen = new Map<string, string>();
  for (const file of globSync("src/**/*.ts", { cwd: root }).filter((f) => !f.endsWith(".test.ts"))) {
    for (const [, name] of readFileSync(root + file, "utf8").matchAll(/\bprepared\s*(?:<[^()]*?>)?\(\s*"([^"]+)"/g)) {
      assert.ok(!seen.has(name), `prepared statement "${name}" is named in ${seen.get(name)} and ${file}`);
      seen.set(name, file);
    }
  }
  for (const name of ["bundle_parts", "local_delivery_zones_of_country", "stored_stripe_charges", "customers_key_share", "order_edit_stripe_sales", "mark_order_paid"]) {
    assert.ok(seen.has(name), name);
  }
});

test("the order path's prepared statements answer as the builders did, bound to the transaction's org, on both logins and in every statement mode", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "prepared_hot", { max: 1 });
  const [a, b] = await Promise.all([seedShop(admin.db), seedShop(admin.db)]);
  const cartOf = new Map<string, typeof carts.$inferSelect>();
  const customerOf = new Map<string, string>();
  for (const shop of [a, b]) {
    const [cart] = await admin.db.insert(carts).values({
      orgId: shop.orgId, id: randomUUIDv7(), token: randomUUIDv7(), keySha256: "a".repeat(64), currency: "USD",
      discountCodes: ["A,B", "C"], giftCardKeys: [randomUUIDv7()], attributes: [{ key: "color", value: "blue" }],
    }).returning();
    cartOf.set(shop.orgId, cart);
    const customerId = randomUUIDv7();
    customerOf.set(shop.orgId, customerId);
    await admin.db.insert(bundleComponents).values({ orgId: shop.orgId, bundleVariantId: shop.A.id, componentVariantId: shop.B.id, quantity: 2 });
    await admin.db.insert(localDeliverySettings).values({ orgId: shop.orgId, locationId: shop.locationId, enabled: true });
    await admin.db.insert(localDeliveryZones).values({
      orgId: shop.orgId, id: randomUUIDv7(), locationId: shop.locationId, name: "Downtown", kind: "postcodes", country: "CA", postcodes: ["M5V*"], priceMinor: 9007199254740993n,
    });
    await admin.db.insert(providerEvents).values({
      orgId: shop.orgId, provider: "stripe", eventId: `evt_${shop.orgId}`, type: "charge.succeeded",
      payload: { data: { object: { id: `ch_${shop.orgId}`, payment_intent: `pi_${shop.orgId}`, created: 1_800_000_000 } } },
    });
    await admin.db.insert(customers).values({ orgId: shop.orgId, id: customerId, legacyId: 700n, email: `buyer-${shop.orgId}@example.com` });
  }

  const saved = { prepared: process.env.ARCHWAY_PG_PREPARED, pgbouncer: process.env.ARCHWAY_PG_PGBOUNCER_TRANSACTION };
  const restore = (name: string, value: string | undefined) => (value === undefined ? delete process.env[name] : (process.env[name] = value));
  t.after(() => {
    restore("ARCHWAY_PG_PREPARED", saved.prepared);
    restore("ARCHWAY_PG_PGBOUNCER_TRANSACTION", saved.pgbouncer);
  });
  const modes = { unnamed: [undefined, undefined], pgbouncer: ["1", "1"], named: ["1", undefined] } as const;

  const check = async (login: "owner" | "restricted", db: Db, mode: string) => withTx(db, async (tx) => {
    const what = `${login} ${mode}`;
    const cart = cartOf.get(a.orgId)!;
    const other = cartOf.get(b.orgId)!;
    assert.deepEqual(await loadCart(tx, a.orgId, cart.token, cart.keySha256, true), cart, what);
    assert.deepEqual(await loadCart(tx, b.orgId, other.token, other.keySha256, false), login === "owner" ? other : undefined, what);
    const parts = await bundleParts(tx, a.orgId, [a.A.id, a.B.id, a.A.id]);
    assert.deepEqual([...parts.keys()], [a.A.id], what);
    assert.deepEqual(parts.get(a.A.id), [{ variantId: a.B.id, quantity: 2, tracked: true, productId: parts.get(a.A.id)![0].productId, productTitle: "Tee", variantTitle: a.B.title, sku: null }], what);

    const [zone, ...more] = await coveringZones(tx, a.orgId, { countryCode: "ca", zip: "m5v 1a1" });
    assert.equal(more.length, 0, what);
    assert.equal(zone.zone.priceMinor, 9007199254740993n, what);
    assert.deepEqual(zone.zone.postcodes, ["M5V*"], what);
    assert.equal(zone.zone.minOrderMinor, null, what);
    assert.equal(zone.settings.enabled, true, what);
    assert.equal(zone.location.id, a.locationId, what);
    assert.deepEqual(await coveringZones(tx, a.orgId, { countryCode: "US", zip: "M5V 1A1" }), [], what);

    const charges = await storedChargesQuery(tx, a.orgId, [`pi_${a.orgId}`, "pi_missing"]);
    assert.deepEqual(charges, [{ intent: `pi_${a.orgId}`, charge: { id: `ch_${a.orgId}`, payment_intent: `pi_${a.orgId}`, created: 1_800_000_000 } }], what);
    // Another org's charge: the owner login reads whatever it is asked for; row-level security hides it from the restricted login.
    assert.equal((await storedChargesQuery(tx, b.orgId, [`pi_${b.orgId}`])).length, login === "owner" ? 1 : 0, what);

    const customerId = customerOf.get(a.orgId)!;
    assert.deepEqual(await lockCustomersOf(tx, a.orgId, async () => [customerId, customerId]), [customerId], what);
    assert.deepEqual(await cancelReleaseIds(tx, a.orgId, randomUUIDv7()), [], what);
    assert.deepEqual(await editPayments(tx, { orgId: a.orgId, id: randomUUIDv7(), stripePaymentIntentId: null }), [], what);
  }, { orgId: a.orgId });

  for (const [mode, [prepared, pgbouncer]] of Object.entries(modes)) {
    restore("ARCHWAY_PG_PREPARED", prepared);
    restore("ARCHWAY_PG_PGBOUNCER_TRANSACTION", pgbouncer);
    await check("owner", admin.db, mode);
    await check("restricted", app.db, mode);
    // Twice on the same connection: a named statement is parsed once and reused.
    await check("restricted", app.db, mode);
    const { rows } = await app.pool.query<{ name: string }>("select name from pg_prepared_statements where name = any($1::text[]) order by name",
      [["cart_by_key", "cart_by_key_lock", "bundle_parts", "local_delivery_zones_of_country", "stored_stripe_charges", "customers_key_share", "order_restocked_refund_plans", "order_edit_stripe_sales"]]);
    assert.deepEqual(rows.map((r) => r.name), mode === "named"
      ? ["bundle_parts", "cart_by_key", "cart_by_key_lock", "customers_key_share", "local_delivery_zones_of_country", "order_edit_stripe_sales", "order_restocked_refund_plans", "stored_stripe_charges"] : [], mode);
  }
});
