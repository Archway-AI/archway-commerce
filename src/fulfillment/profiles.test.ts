// Shipping profiles (db/0831): the REST routes and their governed actions, a zone's profile, a variant's measurements and customs facts, the
// static rates of a cart whose products sit in different profiles, tenant isolation under forced RLS, and db/0831's replay and constraints.
import assert from "node:assert/strict";
import type { ShippingOffer } from "../db/schema.ts";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { sql } from "drizzle-orm";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { newCart, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { prepareCheckout } from "../checkout/start.ts";
import { checkoutPage } from "../checkout/checkout-page.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { Json, OrderWorld } from "../orders/test-support.ts";
import { variantInput as rawVariantInput } from "../admin/input.ts";
import { runMigrationFile } from "../db/migration-sql.ts";
import { createProfile, deleteProfile, getProfile, listProfiles, productsInput, profileInput, requireProfile, setProfileProducts, updateProfile } from "./profiles.ts";

const productOf = async (pool: { query: (q: string, v: unknown[]) => Promise<{ rows: { id: string }[] }> }, orgId: string, handle = "tee") =>
  (await pool.query("select id from base.cm__products where org_id = $1 and handle = $2", [orgId, handle])).rows[0].id;

/** The patch a variant body makes, without the fields it leaves out. */
const variantInput = (body: Record<string, unknown>) => Object.fromEntries(Object.entries(rawVariantInput(body)).filter(([, v]) => v !== undefined));

describe("input", () => {
  test("a profile needs a name on create; an update names something; products are distinct uuids, at most 1000", () => {
    assert.deepEqual(profileInput({ name: "Fragile" }, true), { name: "Fragile" });
    assert.deepEqual(profileInput({ name: "General", isDefault: true }, true), { name: "General", isDefault: true });
    assert.throws(() => profileInput({}, true), /name/);
    assert.throws(() => profileInput({ name: "  " }, true), /name/);
    assert.throws(() => profileInput({}, false), /give name or isDefault/);
    assert.throws(() => profileInput({ name: "x", isDefault: "yes" }, true), /isDefault/);
    const id = randomUUID();
    assert.deepEqual(productsInput({ productIds: [id, id] }), { productIds: [id] });
    assert.deepEqual(productsInput({ productIds: [] }), { productIds: [] });
    assert.throws(() => productsInput({ productIds: ["nope"] }), /productIds\[0\]/);
    assert.throws(() => productsInput({ productIds: Array.from({ length: 1001 }, () => randomUUID()) }), /productIds/);
    assert.throws(() => productsInput({}), /productIds/);
  });

  test("a variant is measured on all three sides or none, in whole millimetres; its HS code and ISO country of origin are checked", () => {
    assert.deepEqual(variantInput({ lengthMm: 300, widthMm: 200, heightMm: 50 }), { lengthMm: 300, widthMm: 200, heightMm: 50 });
    assert.deepEqual(variantInput({ lengthMm: null, widthMm: null, heightMm: null }), { lengthMm: null, widthMm: null, heightMm: null });
    for (const bad of [{ lengthMm: 300 }, { lengthMm: 300, widthMm: 200 }, { lengthMm: 300, widthMm: 200, heightMm: null }]) {
      assert.throws(() => variantInput(bad), /given together/, JSON.stringify(bad));
    }
    for (const side of [0, -1, 5001, 1.5, "10"]) assert.throws(() => variantInput({ lengthMm: side, widthMm: 10, heightMm: 10 }), /lengthMm/, String(side));
    assert.deepEqual(variantInput({ hsCode: " 6109.10 ", countryOfOrigin: "pt" }), { hsCode: "6109.10", countryOfOrigin: "PT" });
    assert.deepEqual(variantInput({ hsCode: null, countryOfOrigin: null }), { hsCode: null, countryOfOrigin: null });
    for (const hs of ["61", "ABC123", "6109..10", "6109.10.", ""]) assert.throws(() => variantInput({ hsCode: hs }), /hsCode/, hs);
    for (const c of ["PRT", "P", "1A", ""]) assert.throws(() => variantInput({ countryOfOrigin: c }), /countryOfOrigin/, c);
  });
});

describe("shipping profiles, zones and variant measurements through the admin API", () => {
  let w: OrderWorld;
  let teeId: string;
  before(async () => {
    w = await orderWorld("ship_profiles");
    teeId = await productOf(w.t.pool, w.shop.orgId);
  });
  after(async () => { await w.done(); });
  const refused = async (method: string, path: string, body: unknown, status: number, message?: RegExp) => {
    const res = await w.admin(method, path, body);
    assert.equal(res.status, status, JSON.stringify(res.json));
    if (message) assert.match(JSON.stringify(res.json), message);
    return res.json;
  };

  let general: Json;
  let fragile: Json;
  test("create, list and read; a taken name and a second general profile are 409s", async () => {
    general = (await w.ok("POST", "/shipping-profiles", { name: "General", isDefault: true }, 201)).shippingProfile;
    fragile = (await w.ok("POST", "/shipping-profiles", { name: "Fragile" }, 201)).shippingProfile;
    assert.deepEqual([general.isDefault, fragile.isDefault, fragile.version, fragile.productIds, fragile.zoneIds], [true, false, 1, [], []]);
    await refused("POST", "/shipping-profiles", { name: "Fragile" }, 409, /already exists/);
    await refused("POST", "/shipping-profiles", { name: "Another general", isDefault: true }, 409, /general/);
    await refused("POST", "/shipping-profiles", { isDefault: true }, 400, /name/);
    const list = (await w.ok("GET", "/shipping-profiles", undefined)).shippingProfiles;
    assert.deepEqual(list.map((p: Json) => [p.name, p.productCount, p.zoneCount]), [["Fragile", 0, 0], ["General", 0, 0]]);
    assert.equal((await w.ok("GET", `/shipping-profiles/${fragile.id}`, undefined)).shippingProfile.name, "Fragile");
    await refused("GET", `/shipping-profiles/${randomUUID()}`, undefined, 404);
  });

  test("set_products assigns this shop's products, refuses another shop's and the general profile; update takes the version", async () => {
    const set = (await w.ok("PUT", `/shipping-profiles/${fragile.id}/products`, { productIds: [teeId] })).shippingProfile;
    assert.deepEqual([set.productIds, set.version], [[teeId], 2]);
    await refused("PUT", `/shipping-profiles/${fragile.id}/products`, { productIds: [randomUUID()] }, 400, /does not have/);
    await refused("PUT", `/shipping-profiles/${general.id}/products`, { productIds: [teeId] }, 422, /general profile/);
    await refused("PATCH", `/shipping-profiles/${fragile.id}`, { expectedVersion: 1, name: "Breakable" }, 409, /Version conflict/);
    const renamed = (await w.ok("PATCH", `/shipping-profiles/${fragile.id}`, { expectedVersion: 2, name: "Breakable" })).shippingProfile;
    assert.deepEqual([renamed.name, renamed.version, renamed.productIds], ["Breakable", 3, [teeId]]);
    // A profile with products cannot become the general one (that would leave its products' membership meaningless).
    await refused("PATCH", `/shipping-profiles/${fragile.id}`, { isDefault: true }, 409);
    // A product moves between custom profiles: it is in one profile at most.
    const other = (await w.ok("POST", "/shipping-profiles", { name: "Oversize" }, 201)).shippingProfile;
    assert.deepEqual((await w.ok("PUT", `/shipping-profiles/${other.id}/products`, { productIds: [teeId] })).shippingProfile.productIds, [teeId]);
    assert.deepEqual((await w.ok("GET", `/shipping-profiles/${fragile.id}`, undefined)).shippingProfile.productIds, []);
    assert.deepEqual((await w.ok("PUT", `/shipping-profiles/${other.id}/products`, { productIds: [] })).shippingProfile.productIds, []);
    await w.ok("DELETE", `/shipping-profiles/${other.id}`, {});
  });

  test("a zone takes one of this shop's profiles; another shop's profile id or an unknown one is a 400; the zone reads its profileId", async () => {
    const zone = await w.ok("POST", "/shipping/zones", { name: "US fragile", countries: ["US"], profileId: fragile.id }, 201);
    assert.equal(zone.profileId, fragile.id);
    const plain = await w.ok("POST", "/shipping/zones", { name: "US", countries: ["US"] }, 201);
    assert.equal(plain.profileId, null);
    // A profile of another shop, written directly for that shop.
    const stranger = randomUUID();
    await seedShop(w.db, { orgId: stranger });
    const theirs = (await w.t.pool.query("insert into base.cm__shipping_profiles (org_id, id, name) values ($1, gen_random_uuid(), 'Theirs') returning id", [stranger])).rows[0].id;
    await refused("POST", "/shipping/zones", { name: "Smuggled", countries: ["US"], profileId: theirs }, 400, /this shop's shipping profiles/);
    await refused("PATCH", `/shipping/zones/${plain.id}`, { expectedVersion: 1, profileId: theirs }, 400, /this shop's shipping profiles/);
    await refused("PATCH", `/shipping/zones/${plain.id}`, { expectedVersion: 1, profileId: randomUUID() }, 400);
    const moved = await w.ok("PATCH", `/shipping/zones/${plain.id}`, { expectedVersion: 1, profileId: general.id });
    assert.equal(moved.profileId, general.id);
    assert.equal((await w.ok("PATCH", `/shipping/zones/${plain.id}`, { expectedVersion: 2, profileId: null })).profileId, null);
    const read = (await w.ok("GET", `/shipping-profiles/${fragile.id}`, undefined)).shippingProfile;
    assert.deepEqual(read.zoneIds, [zone.id]);
    assert.equal((await w.ok("GET", "/shipping-profiles", undefined)).shippingProfiles.find((p: Json) => p.id === fragile.id).zoneCount, 1);
    assert.ok((await w.ok("GET", "/shipping", undefined)).zones.some((z: Json) => z.id === zone.id && z.profileId === fragile.id));
  });

  test("the general profile stays general while zones point at it: un-marking it is a 409 until they are moved", async () => {
    const zone = await w.ok("POST", "/shipping/zones", { name: "General US", countries: ["US"], profileId: general.id }, 201);
    await refused("PATCH", `/shipping-profiles/${general.id}`, { isDefault: false }, 409, /still has zones/);
    const kept = (await w.ok("GET", `/shipping-profiles/${general.id}`, undefined)).shippingProfile;
    assert.deepEqual([kept.isDefault, kept.zoneIds], [true, [zone.id]]);
    // Renaming it is not un-marking it.
    assert.equal((await w.ok("PATCH", `/shipping-profiles/${general.id}`, { name: "General", isDefault: true })).shippingProfile.isDefault, true);
    await w.ok("DELETE", `/shipping/zones/${zone.id}`, { expectedVersion: zone.version });
  });

  test("deleting a custom profile removes its zones and memberships; the general profile cannot be removed", async () => {
    await w.ok("PUT", `/shipping-profiles/${fragile.id}/products`, { productIds: [teeId] });
    const zoneIds = (await w.t.pool.query<{ id: string }>("select id from base.cm__shipping_zones where org_id = $1 and profile_id = $2 order by id", [w.shop.orgId, fragile.id])).rows.map((r) => r.id);
    assert.equal(zoneIds.length, 1);
    await refused("DELETE", `/shipping-profiles/${general.id}`, {}, 409, /general/);
    await refused("DELETE", `/shipping-profiles/${fragile.id}`, { expectedVersion: 1 }, 409, /Version conflict/);
    assert.deepEqual(await w.ok("DELETE", `/shipping-profiles/${fragile.id}`, {}), { deletedId: fragile.id });
    const left = (await w.t.pool.query(`select
      (select count(*)::int from base.cm__shipping_zones where org_id = $1 and profile_id = $2) zones,
      (select count(*)::int from base.cm__shipping_profile_products where org_id = $1 and profile_id = $2) members,
      (select count(*)::int from base.cm__shipping_zones where org_id = $1 and name = 'US') plain`, [w.shop.orgId, fragile.id])).rows[0];
    assert.deepEqual(left, { zones: 0, members: 0, plain: 1 });
    // Each zone that went with the profile is announced, as deleting the zone itself announces it.
    const announced = (await w.t.pool.query("select payload from base.cm__outbox where org_id = $1 and topic = 'shipping_zones/delete' and payload->>'id' = any($2::text[])", [w.shop.orgId, zoneIds])).rows;
    assert.deepEqual(announced.map((r) => r.payload), [{ id: zoneIds[0], name: "US fragile" }]);
    await refused("GET", `/shipping-profiles/${fragile.id}`, undefined, 404);
  });

  test("a variant's measurements, HS code and country of origin are written and read back; a partial measurement is a 400", async () => {
    const id = w.shop.B.id;
    const variant = async () => {
      const product = await w.ok("GET", `/products/${teeId}`, undefined);
      const v = (product.variants ?? product.product?.variants).find((x: Json) => x.id === id);
      return [v.lengthMm, v.widthMm, v.heightMm, v.hsCode, v.countryOfOrigin];
    };
    assert.deepEqual(await variant(), [null, null, null, null, null]);
    assert.equal((await w.ok("PATCH", `/variants/${id}`, { expectedVersion: 1, lengthMm: 300, widthMm: 200, heightMm: 40, hsCode: "6109.10", countryOfOrigin: "pt" })).version, 2);
    assert.deepEqual(await variant(), [300, 200, 40, "6109.10", "PT"]);
    await refused("PATCH", `/variants/${id}`, { expectedVersion: 2, lengthMm: 10 }, 400, /given together/);
    await refused("PATCH", `/variants/${id}`, { expectedVersion: 2, countryOfOrigin: "Portugal" }, 400, /countryOfOrigin/);
    await refused("PATCH", `/variants/${id}`, { expectedVersion: 2, hsCode: "shirt" }, 400, /hsCode/);
    await w.ok("PATCH", `/variants/${id}`, { expectedVersion: 2, lengthMm: null, widthMm: null, heightMm: null, hsCode: null });
    assert.deepEqual(await variant(), [null, null, null, null, "PT"]);
  });
});

describe("static rates for a cart across shipping profiles", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let mug: { id: string; gid: string; title: string };
  before(async () => {
    t = await testDatabase("ship_profiles_checkout");
    shop = await seedShop(t.db, { stockA: 50, stockB: 50 });
    const org = shop.orgId;
    // A second product, in a custom profile "Fragile"; the Tee stays in the general profile.
    const productId = (await t.pool.query("insert into base.cm__products (org_id, id, legacy_id, handle, title) values ($1, gen_random_uuid(), 200, 'mug', 'Mug') returning id", [org])).rows[0].id;
    const variantId = (await t.pool.query("insert into base.cm__variants (org_id, id, legacy_id, product_id, title, position, price_minor, currency, weight_grams) values ($1, gen_random_uuid(), 21, $2, 'Default Title', 1, 1500, 'CAD', 400) returning id", [org, productId])).rows[0].id;
    await t.pool.query("insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand) values ($1, $2, $3, 50)", [org, variantId, shop.locationId]);
    await t.pool.query("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, reason) values ($1, gen_random_uuid(), $2, $3, 50, 'seed')", [org, variantId, shop.locationId]);
    mug = { id: variantId, gid: "gid://shopify/ProductVariant/21", title: "Default Title" };
    const general = (await t.pool.query("insert into base.cm__shipping_profiles (org_id, id, name, is_default) values ($1, gen_random_uuid(), 'General', true) returning id", [org])).rows[0].id;
    const fragile = (await t.pool.query("insert into base.cm__shipping_profiles (org_id, id, name) values ($1, gen_random_uuid(), 'Fragile') returning id", [org])).rows[0].id;
    await t.pool.query("insert into base.cm__shipping_profile_products (org_id, profile_id, product_id) values ($1, $2, $3)", [org, fragile, productId]);
    const zone = async (name: string, countries: string[], profileId: string | null, rates: [string, number][]) => {
      const id = (await t.pool.query("insert into base.cm__shipping_zones (org_id, id, name, countries, profile_id) values ($1, gen_random_uuid(), $2, $3, $4) returning id", [org, name, countries, profileId])).rows[0].id;
      for (const [i, [rate, amount]] of rates.entries()) {
        await t.pool.query("insert into base.cm__shipping_rates (org_id, id, zone_id, name, kind, amount_minor, position) values ($1, gen_random_uuid(), $2, $3, 'flat', $4, $5)", [org, id, rate, amount, i]);
      }
    };
    // The general profile: its own zone (profile_id = General) for the US, and a legacy zone (null profile) for Canada, both general.
    await zone("US general", ["US"], general, [["Standard", 1000], ["Express", 2500]]);
    await zone("Canada", ["CA"], null, [["Standard", 800]]);
    // Fragile ships to the US only.
    await zone("US fragile", ["US"], fragile, [["Standard", 700], ["Overnight", 4000]]);
  });
  after(async () => { await t.drop(); });

  const US = { address1: "1 Main St", city: "Buffalo", province: "NY", zip: "14201", country: "US", firstName: "Ada", lastName: "Lovelace" };
  const CA = { address1: "1 Yonge St", city: "Toronto", province: "ON", zip: "M5E 1W7", country: "CA", firstName: "Ada", lastName: "Lovelace" };
  const prepare = async (lines: Parameters<typeof newCart>[1], delivery: Record<string, string>) => {
    const cart = await newCart(shop, lines, [], "ada@example.com", delivery);
    return withOrg(shop.orgId, () => prepareCheckout(t.db, { paymentsShop: undefined }, cart.token, cart.key));
  };
  const options = (out: Awaited<ReturnType<typeof prepare>>) => {
    assert.equal(out.kind, "created");
    return (out as { checkout: { offer: { options: { title: string; amountMinor: string }[] } | null } }).checkout.offer?.options.map((o) => [o.title, o.amountMinor]);
  };

  test("a cart in the general profile only gets the general zones, not the custom profile's", async () => {
    assert.deepEqual(options(await prepare([{ variant: shop.A, quantity: 1 }], US)), [["Standard", "1000"], ["Express", "2500"]]);
    assert.deepEqual(options(await prepare([{ variant: shop.A, quantity: 1 }], CA)), [["Standard", "800"]]);
  });

  test("a cart in one custom profile gets that profile's zones only", async () => {
    assert.deepEqual(options(await prepare([{ variant: mug, quantity: 1 }], US)), [["Standard", "700"], ["Overnight", "4000"]]);
    await assert.rejects(prepare([{ variant: mug, quantity: 1 }], CA), /do not ship to CA/);
  });

  test("a mixed cart adds each profile's rate of a shared name; a profile that does not reach the destination leaves the cart uncovered", async () => {
    // Standard is the one name both offer: 1000 (general) + 700 (fragile).
    assert.deepEqual(options(await prepare([{ variant: shop.A, quantity: 1 }, { variant: mug, quantity: 2 }], US)), [["Standard", "1700"]]);
    await assert.rejects(prepare([{ variant: shop.A, quantity: 1 }, { variant: mug, quantity: 1 }], CA), /do not ship to CA/);
  });

  test("a mixed cart is two shipments, each with all of its rates; the page's picks are charged as one rate", async () => {
    const start = async (shipmentRates?: Record<string, string>) => {
      const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }, { variant: mug, quantity: 1 }], [], "ada@example.com", US);
      return withOrg(shop.orgId, () => prepareCheckout(t.db, { paymentsShop: undefined }, cart.token, cart.key, { shipmentRates }));
    };
    const first = await start();
    assert.equal(first.kind, "created");
    const offer = (first as { checkout: { offer: ShippingOffer } }).checkout.offer;
    assert.deepEqual(offer.shipments?.map((m) => [m.title, m.lineIds.length, m.options.map((o) => [o.title, o.amountMinor])]), [
      ["Shipment 1 of 2", 1, [["Standard", "1000"], ["Express", "2500"]]],
      ["Shipment 2 of 2", 1, [["Standard", "700"], ["Overnight", "4000"]]],
    ]);
    const [general, fragile] = offer.shipments!;
    const picked = await start({ [general.groupKey]: general.options[1].id, [fragile.groupKey]: fragile.options[1].id });
    const again = (picked as { checkout: { offer: ShippingOffer; shippingMinor: bigint } }).checkout;
    assert.deepEqual(again.offer.options.map((o) => [o.title, o.amountMinor]), [["Express + Overnight", "6500"]]);
    assert.deepEqual(again.offer.selectedShipmentRates, { [general.groupKey]: general.options[1].id, [fragile.groupKey]: fragile.options[1].id });
    assert.equal(again.shippingMinor, 6500n);
  });

  test("a mixed cart keeps local pickup offered beside the shipments' one combined rate, and picks it on the page's list", async () => {
    const pickup = (await t.pool.query("insert into base.cm__shipping_rates (org_id, id, zone_id, name, kind, amount_minor, position) values ($1, gen_random_uuid(), null, 'Pick up in store', 'pickup', 0, 0) returning id", [shop.orgId])).rows[0].id;
    try {
      const out = await prepare([{ variant: shop.A, quantity: 1 }, { variant: mug, quantity: 1 }], US);
      const c = (out as { checkout: Parameters<typeof checkoutPage>[0]["checkout"] }).checkout;
      assert.equal(c.offer?.shipments?.length, 2);
      assert.deepEqual(c.offer?.options.map((o) => [o.title, o.kind, o.amountMinor]), [["Standard", "flat", "1700"], ["Pick up in store", "pickup", "0"]], "the combined rate is charged by default, pickup is offered beside it");
      const html = checkoutPage({
        checkout: c, clientSecret: "cs_test_secret", sessionId: "cs_test", publishableKey: "pk_test", storefrontUrl: "https://shop.example",
        context: { shopName: "Test shop", policies: [], images: new Map(), legacy: new Map() }, countries: ["US"],
      });
      assert.match(html, /data-shipments="1"[\s\S]*id="shipping-options"/, "the page lists the session's options (the shipments' rate, or pickup) below the shipments");
    } finally {
      await t.pool.query("delete from base.cm__shipping_rates where org_id = $1 and id = $2", [shop.orgId, pickup]);
    }
  });
});

test("forced RLS: a shop bound as itself never sees or changes another shop's profiles, memberships or packages", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "ship_profiles_rls");
  const [a, b] = [randomUUID(), randomUUID()];
  await seedShop(admin.db, { orgId: a });
  await seedShop(admin.db, { orgId: b });
  const teeA = await productOf(admin.pool, a);
  const teeB = await productOf(admin.pool, b);
  const now = new Date();
  const made = await withTx(admin.db, (tx) => createProfile(tx, a, { name: "Fragile" }, now), { orgId: a });
  await withTx(admin.db, (tx) => setProfileProducts(tx, a, made.shippingProfile.id, { productIds: [teeA] }), { orgId: a });
  await admin.pool.query("insert into base.cm__packages (org_id, id, name, length_mm, width_mm, height_mm, is_default) values ($1, gen_random_uuid(), 'Box', 300, 200, 100, true)", [a]);

  await withTx(app.db, async (tx) => {
    assert.deepEqual((await listProfiles(tx, b)).shippingProfiles, []);
    await assert.rejects(getProfile(tx, b, made.shippingProfile.id), { status: 404 });
    for (const table of ["cm__shipping_profiles", "cm__shipping_profile_products", "cm__packages"]) {
      assert.deepEqual((await tx.execute(sql.raw(`select org_id from base.${table} where org_id = '${a}'`))).rows, [], table);
      assert.equal((await tx.execute(sql.raw(`delete from base.${table} where org_id = '${a}'`))).rowCount, 0, table);
    }
    assert.equal((await tx.execute(sql`update base.cm__shipping_profiles set name = 'Stolen' where org_id = ${a}`)).rowCount, 0);
    // A's profile id is no profile of B's: a zone of B cannot take it.
    await assert.rejects(requireProfile(tx, b, made.shippingProfile.id), { status: 400 });
  }, { orgId: b });
  await withTx(app.db, (tx) => assert.rejects(updateProfile(tx, b, made.shippingProfile.id, null, { name: "Stolen" }, now), { status: 404 }), { orgId: b });
  await withTx(app.db, (tx) => assert.rejects(deleteProfile(tx, b, made.shippingProfile.id, null), { status: 404 }), { orgId: b });
  await withTx(app.db, (tx) => assert.rejects(setProfileProducts(tx, b, made.shippingProfile.id, { productIds: [teeB] }), { status: 404 }), { orgId: b });
  // B's own profile may not take A's product, and B may use the same name.
  const mine = await withTx(app.db, (tx) => createProfile(tx, b, { name: "Fragile" }, now), { orgId: b });
  await withTx(app.db, (tx) => assert.rejects(setProfileProducts(tx, b, mine.shippingProfile.id, { productIds: [teeA] }), { status: 400 }), { orgId: b });
  // Rows written for A while B is bound are refused by the policy.
  await assert.rejects(withTx(app.db, (tx) => tx.execute(sql`insert into base.cm__shipping_profiles (org_id, id, name) values (${a}, ${randomUUID()}, 'Smuggled')`), { orgId: b }));
  await assert.rejects(withTx(app.db, (tx) => tx.execute(sql`insert into base.cm__packages (org_id, id, name, length_mm, width_mm, height_mm) values (${a}, ${randomUUID()}, 'Smuggled', 1, 1, 1)`), { orgId: b }));
  await assert.rejects(withTx(app.db, (tx) => tx.execute(sql`insert into base.cm__shipping_profile_products (org_id, profile_id, product_id) values (${a}, ${made.shippingProfile.id}, ${teeA})`), { orgId: b }));
  const rows = (await admin.pool.query("select org_id, name from base.cm__shipping_profiles order by org_id")).rows;
  assert.deepEqual(rows.map((r) => r.name), ["Fragile", "Fragile"]);
  assert.equal((await admin.pool.query("select count(*)::int n from base.cm__shipping_profile_products where org_id = $1", [a])).rows[0].n, 1);
});

test("db/0831 replays cleanly; RLS is forced on its tables and its constraints are validated and hold", async (t) => {
  const { admin } = await restrictedTestDatabase(t, "ship_profiles_mig");
  const migration = readFileSync(new URL("../../db/0831_shipping_profiles_and_packages.sql", import.meta.url), "utf8");
  // A no-transaction file runs a statement at a time, as scripts/lib/migrate.ts runs it.
  const client = await admin.pool.connect();
  try {
    await runMigrationFile(client, migration);
    await runMigrationFile(client, migration);
  } finally {
    client.release();
  }
  for (const table of ["cm__shipping_profiles", "cm__shipping_profile_products", "cm__packages"]) {
    const [rls] = (await admin.pool.query(`select relrowsecurity, relforcerowsecurity from pg_class where oid = ('base.' || $1)::regclass`, [table])).rows;
    assert.deepEqual(rls, { relrowsecurity: true, relforcerowsecurity: true }, table);
    assert.deepEqual((await admin.pool.query(`select policyname from pg_policies where schemaname = 'base' and tablename = $1`, [table])).rows.map((r) => r.policyname), ["tenant_org"], table);
  }
  const unvalidated = (await admin.pool.query(`select conrelid::regclass::text rel, conname from pg_constraint
    where conrelid in ('base.cm__shipping_profiles'::regclass, 'base.cm__shipping_profile_products'::regclass, 'base.cm__packages'::regclass, 'base.cm__shipping_zones'::regclass, 'base.cm__variants'::regclass)
      and not convalidated`)).rows;
  assert.deepEqual(unvalidated, []);
  const named = (await admin.pool.query(`select conname from pg_constraint where conname like any (array['cm__variants_%_check', 'cm__shipping_zones_profile_fk'])`)).rows.map((r) => r.conname);
  for (const c of ["cm__variants_length_mm_check", "cm__variants_width_mm_check", "cm__variants_height_mm_check", "cm__variants_hs_code_check", "cm__variants_country_of_origin_check", "cm__shipping_zones_profile_fk"]) {
    assert.ok(named.includes(c), c);
  }
  const [index] = (await admin.pool.query(`select i.indisvalid, pg_get_indexdef(i.indexrelid) def from pg_index i where i.indexrelid = 'base.cm__shipping_zones_profile_idx'::regclass`)).rows;
  assert.equal(index.indisvalid, true);
  assert.match(index.def, /WHERE \(profile_id IS NOT NULL\)/);

  const org = randomUUID();
  await seedShop(admin.db, { orgId: org });
  const variant = (await admin.pool.query("select id from base.cm__variants where org_id = $1 limit 1", [org])).rows[0].id;
  const setVariant = (assignments: string) => admin.pool.query(`update base.cm__variants set ${assignments} where org_id = $1 and id = $2`, [org, variant]);
  for (const bad of ["length_mm = 0", "width_mm = 5001", "height_mm = -3", "hs_code = 'shirt'", "country_of_origin = 'pt'", "country_of_origin = 'PRT'"]) {
    await assert.rejects(setVariant(bad), /check/i, bad);
  }
  await setVariant("length_mm = 300, width_mm = 200, height_mm = 40, hs_code = '6109.10', country_of_origin = 'PT'");
  const profile = (name: string, isDefault = false) => admin.pool.query("insert into base.cm__shipping_profiles (org_id, id, name, is_default) values ($1, gen_random_uuid(), $2, $3) returning id", [org, name, isDefault]);
  const general = (await profile("General", true)).rows[0].id;
  await assert.rejects(profile("Second general", true), /unique|duplicate/i);
  await assert.rejects(profile("General"), /unique|duplicate/i);
  const pkg = (name: string, extra: string) => admin.pool.query(`insert into base.cm__packages (org_id, id, name, length_mm, width_mm, height_mm, kind, empty_weight_grams, is_default) values ($1, gen_random_uuid(), $2, ${extra})`, [org, name]);
  await pkg("Box", "300, 200, 100, 'box', 150, true");
  await assert.rejects(pkg("Box 2", "300, 200, 100, 'box', 150, true"), /unique|duplicate/i);
  await assert.rejects(pkg("Crate", "300, 200, 100, 'crate', 0, false"), /check/i);
  await assert.rejects(pkg("Flat", "0, 200, 100, 'box', 0, false"), /check/i);
  // A zone's profile is the same shop's: deleting the profile takes its zones.
  const zone = (await admin.pool.query("insert into base.cm__shipping_zones (org_id, id, name, countries, profile_id) values ($1, gen_random_uuid(), 'Z', '{US}', $2) returning id", [org, general])).rows[0].id;
  await assert.rejects(admin.pool.query("insert into base.cm__shipping_zones (org_id, id, name, countries, profile_id) values ($1, gen_random_uuid(), 'Z2', '{US}', $2)", [org, randomUUID()]), /foreign key/i);
  await admin.pool.query("delete from base.cm__shipping_profiles where org_id = $1 and id = $2", [org, general]);
  assert.equal((await admin.pool.query("select 1 from base.cm__shipping_zones where org_id = $1 and id = $2", [org, zone])).rowCount, 0);
});
