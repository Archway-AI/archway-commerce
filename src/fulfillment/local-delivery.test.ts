// Local delivery: zones and settings through the admin API, what checkout offers, what the order keeps, and the move to the zone's location.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { deliver, fakeDeps, FakeStripe, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { writeCart } from "../cart/cart.ts";
import { orders, shops } from "../db/schema.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { createApp } from "../server.ts";
import { setGeocoder, StubGeocoder } from "./geocoder.ts";
import { postcodeMatches, shippingKindOf, zoneIdOfRate } from "./local-delivery.ts";

describe("zone matching", () => {
  test("a postcode matches an exact entry or a prefix, without spaces or case", () => {
    assert.equal(postcodeMatches(["M5V1A1"], "m5v 1a1"), true);
    assert.equal(postcodeMatches(["M5V*"], "M5V 2T6"), true);
    assert.equal(postcodeMatches(["M5V*"], "M4V 2T6"), false);
    assert.equal(postcodeMatches(["10001", "10002"], "10003"), false);
  });
  test("a rate id names its zone; the order keeps what kind of delivery it chose", () => {
    assert.equal(zoneIdOfRate("local:abc"), "abc");
    assert.equal(zoneIdOfRate("abc"), null);
    assert.equal(shippingKindOf({ id: "local:abc", kind: "flat" }), "local_delivery");
    assert.equal(shippingKindOf({ id: "x", kind: "pickup" }), "pickup");
    assert.equal(shippingKindOf({ id: "x", kind: "flat" }), "shipping");
  });
});

describe("local delivery at work", () => {
  let w: OrderWorld;
  let first: string;
  let second: string;
  let geo: StubGeocoder;
  let restoreGeo: ReturnType<typeof setGeocoder>;
  before(async () => {
    w = await orderWorld("lcl");
    geo = new StubGeocoder();
    restoreGeo = setGeocoder(geo);
    first = (await w.t.pool.query("select id from base.cm__locations where org_id = $1 and is_default", [w.shop.orgId])).rows[0].id;
    second = crypto.randomUUID();
    await w.t.pool.query("insert into base.cm__locations (org_id, id, name, is_default, fulfillment_priority) values ($1, $2, 'Downtown store', false, 100)", [w.shop.orgId, second]);
    for (const v of [w.shop.A, w.shop.B]) {
      await w.t.pool.query("insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand) values ($1, $2, $3, 50)", [w.shop.orgId, v.id, second]);
      await w.t.pool.query("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, reason) values ($1, gen_random_uuid(), $2, $3, 50, 'seed')", [w.shop.orgId, v.id, second]);
    }
  });
  after(async () => { setGeocoder(restoreGeo); await w.done(); });

  async function cartAt(lines: { variant: { gid: string }; quantity: number }[], zip: string) {
    const { cart, userErrors } = await writeCart(w.shop.ctx, {
      kind: "create",
      input: {
        lines: lines.map((l) => ({ merchandiseId: l.variant.gid, quantity: l.quantity })),
        buyerIdentity: { email: "local@example.com", deliveryAddressPreferences: [{ deliveryAddress: { address1: "1 Main St", city: "Toronto", province: "ON", country: "CA", zip } }] },
      },
    });
    if (!cart) throw new Error(JSON.stringify(userErrors));
    return cart.credentials;
  }
  const offered = async (lines: { variant: { gid: string }; quantity: number }[], zip: string) => {
    const cart = await cartAt(lines, zip);
    const res = await w.app.request(`/checkout/${cart.token}?key=${cart.key}`);
    assert.ok([200, 303].includes(res.status), String(res.status));
    const [checkout] = (await w.t.pool.query("select id, stripe_session_id from base.cm__checkouts where org_id = $1 order by created_at desc limit 1", [w.shop.orgId])).rows;
    const session = w.stripe.sessions.get(checkout.stripe_session_id)!;
    return { checkoutId: checkout.id as string, sessionId: checkout.stripe_session_id as string, names: (session.params.shipping_options ?? []).map((o) => o.shipping_rate_data?.display_name as string), session };
  };
  const placeLocal = async (lines: { variant: { id: string; gid: string; title: string }; quantity: number }[], zip: string, paidZip = zip) => {
    const o = await offered(lines, zip);
    const index = o.names.findIndex((n) => n.startsWith("Local delivery"));
    assert.ok(index >= 0, `local delivery offered: ${o.names.join(", ")}`);
    const amounts = (o.session.params.shipping_options ?? []).map((s) => s.shipping_rate_data?.fixed_amount?.amount as number);
    const [checkout] = (await w.t.pool.query("select total_minor from base.cm__checkouts where id = $1", [o.checkoutId])).rows;
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: o.checkoutId, orgId: w.shop.orgId, sessionId: o.sessionId, amountTotal: Number(checkout.total_minor) - amounts[0] + amounts[index], email: "local@example.com",
      paymentIntent: `pi_local_${o.checkoutId}`, address: { country: "CA", state: "ON", postalCode: paidZip }, shipping: { amount: amounts[index], offered: amounts, pickedIndex: index },
    }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const [order] = await w.t.db.select().from(orders).where(eq(orders.stripeCheckoutSessionId, o.sessionId));
    return order;
  };
  const fos = async (number: number) => (await w.admin("GET", `/orders/${number}/fulfillment-orders`)).json.fulfillmentOrders as any[];

  test("settings and zones are governed writes with Shopify-style refusals", async () => {
    await w.ok("PUT", `/locations/${first}/local-delivery`, { enabled: true, instructions: "Ring the bell twice", latitude: 43.6426, longitude: -79.3871 });
    const made = await w.ok("POST", `/locations/${first}/local-delivery/zones`, { name: "Waterfront", kind: "postcodes", country: "CA", postcodes: ["M5V*", "m5j 1a1"], priceMinor: 500, minOrderMinor: "2000" }, 201);
    assert.equal(made.zone.priceMinor, "500");
    assert.deepEqual(made.zone.postcodes, ["M5V*", "M5J1A1"]);
    const view = (await w.admin("GET", `/locations/${first}/local-delivery`)).json;
    assert.equal(view.settings.enabled, true);
    assert.equal(view.zones.length, 1);
    for (const [body, field] of [[{ name: "x", kind: "radius", country: "CA", priceMinor: 1 }, "radiusKm"], [{ name: "x", kind: "postcodes", country: "CA", priceMinor: 1 }, "postcodes"], [{ name: "x", kind: "postcodes", country: "Canada", postcodes: ["A"], priceMinor: 1 }, "country"]] as const) {
      const bad = await w.admin("POST", `/locations/${first}/local-delivery/zones`, body);
      assert.equal(bad.status, 400);
      assert.equal(bad.json.userErrors[0].field[0], field);
    }
    const changed = await w.ok("PATCH", `/local-delivery/zones/${made.zone.id}`, { expectedVersion: made.zone.version, priceMinor: 600 });
    assert.equal(changed.zone.priceMinor, "600");
    assert.equal((await w.admin("PATCH", `/local-delivery/zones/${made.zone.id}`, { expectedVersion: made.zone.version, priceMinor: 700 })).status, 409);
    assert.ok((await w.events("local_delivery/update")).length >= 3);
    assert.equal((await w.admin("PUT", `/locations/${first}/local-delivery`, { enabled: true }, null)).status, 401);
  });

  test("a zone that covers the address, and a cart that reaches the minimum, is offered beside the shop's rates; others are not", async () => {
    const big = await offered([{ variant: w.shop.B, quantity: 3 }], "M5V 1A1");
    assert.ok(big.names.some((n) => n.startsWith("Local delivery: Waterfront")), big.names.join(", "));
    assert.ok(big.names.length >= 2, "the shop's own shipping is still there");
    const small = await offered([{ variant: w.shop.B, quantity: 1 }], "M5V 1A1");
    assert.ok(!small.names.some((n) => n.startsWith("Local delivery")), "under the minimum order");
    const far = await offered([{ variant: w.shop.B, quantity: 3 }], "K1A 0B1");
    assert.ok(!far.names.some((n) => n.startsWith("Local delivery")), "outside the zone");
  });

  test("an order that chose local delivery keeps it: the kind, the zone, a LOCAL fulfilment order", async () => {
    const order = await placeLocal([{ variant: w.shop.B, quantity: 3 }], "M5V 1A1");
    assert.equal((order.shippingMethod as any).kind, "local_delivery");
    assert.match((order.shippingMethod as any).rateId, /^local:/);
    const list = await fos(order.number);
    assert.equal(list[0].deliveryMethod, "LOCAL");
    assert.equal(list[0].locationId, first);
    assert.deepEqual(await w.violations(), []);
  });

  test("an address given at the payment page that the zone does not cover holds the order and says so", async () => {
    const wrong = await placeLocal([{ variant: w.shop.B, quantity: 3 }], "M5V 1A1", "K1A 0B1");
    assert.equal((wrong.shippingMethod as any).kind, "local_delivery");
    assert.match(String(wrong.attentionReason), /outside the zone/);
    const right = await placeLocal([{ variant: w.shop.B, quantity: 3 }], "M5V 1A1", "m5v 2t6");
    assert.doesNotMatch(String(right.attentionReason ?? ""), /outside the zone/);
  });

  test("a zone of another location moves the order there when that location has the stock; when it has not, the order stays", async () => {
    await w.ok("PUT", `/locations/${second}/local-delivery`, { enabled: true, instructions: "Pick up at the counter" });
    await w.ok("POST", `/locations/${second}/local-delivery/zones`, { name: "Downtown", kind: "postcodes", country: "CA", postcodes: ["M5H*"], priceMinor: 300 }, 201);
    const moved = await placeLocal([{ variant: w.shop.B, quantity: 2 }], "M5H 2N2");
    assert.deepEqual((await fos(moved.number)).filter((f) => f.status === "open").map((f) => f.locationId), [second]);
    await w.t.pool.query("update base.cm__inventory_levels set on_hand = committed where org_id = $1 and location_id = $2", [w.shop.orgId, second]);
    await w.t.pool.query("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, reason) select org_id, gen_random_uuid(), variant_id, location_id, on_hand - (select coalesce(sum(on_hand_delta),0) from base.cm__inventory_adjustments a where a.org_id = l.org_id and a.variant_id = l.variant_id and a.location_id = l.location_id), 'correction' from base.cm__inventory_levels l where org_id = $1 and location_id = $2", [w.shop.orgId, second]);
    const stays = await placeLocal([{ variant: w.shop.B, quantity: 2 }], "M5H 2N2");
    assert.deepEqual((await fos(stays.number)).map((f) => [f.locationId, f.deliveryMethod]), [[first, "LOCAL"]]);
    assert.deepEqual(await w.violations(), []);
  });

  test("a radius zone covers what the geocoder places within it", async () => {
    await w.ok("PUT", `/locations/${first}/local-delivery`, { latitude: 43.6426, longitude: -79.3871 });
    await w.ok("POST", `/locations/${first}/local-delivery/zones`, { name: "Within 5 km", kind: "radius", country: "CA", radiusKm: 5, priceMinor: 400 }, 201);
    geo.set("CA", "M4W 1A1", { lat: 43.6726, lng: -79.3871 }).set("CA", "L4B 1B1", { lat: 43.85, lng: -79.4 });
    assert.ok((await offered([{ variant: w.shop.B, quantity: 1 }], "M4W 1A1")).names.some((n) => n.startsWith("Local delivery: Within 5 km")));
    assert.ok(!(await offered([{ variant: w.shop.B, quantity: 1 }], "L4B 1B1")).names.some((n) => n.startsWith("Local delivery: Within 5 km")));
    assert.ok(!(await offered([{ variant: w.shop.B, quantity: 1 }], "Z9Z 9Z9")).names.some((n) => n.startsWith("Local delivery: Within 5 km")), "an unknown postcode is not inside any radius");
  });

  test("a radius zone needs the location's point, and a deleted zone is no longer offered", async () => {
    const third = crypto.randomUUID();
    await w.t.pool.query("insert into base.cm__locations (org_id, id, name, is_default) values ($1, $2, 'Depot', false)", [w.shop.orgId, third]);
    await w.ok("PUT", `/locations/${third}/local-delivery`, { enabled: false });
    await w.ok("POST", `/locations/${third}/local-delivery/zones`, { name: "R", kind: "radius", country: "CA", radiusKm: 3, priceMinor: 1 }, 201);
    const refused = await w.admin("PUT", `/locations/${third}/local-delivery`, { enabled: true });
    assert.equal(refused.status, 409);
    const zones = (await w.admin("GET", `/locations/${first}/local-delivery`)).json.zones;
    for (const z of zones) await w.ok("DELETE", `/local-delivery/zones/${z.id}?expectedVersion=${z.version}`, undefined);
    assert.ok(!(await offered([{ variant: w.shop.B, quantity: 3 }], "M5V 1A1")).names.some((n) => n.startsWith("Local delivery")));
  });
});

describe("the storefront sees local delivery as LOCAL, and pickup stays PICK_UP", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let token = "";
  before(async () => { t = await testDatabase("lcs"); });
  after(async () => { await t.drop(); });

  test("delivery options carry their method type", async () => {
    shop = await seedShop(t.db, { stockA: 5 });
    token = "storefront-token-for-local-delivery-tests";
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(token).digest("hex") }).where(eq(shops.orgId, shop.orgId));
    const { rows: [loc] } = await t.pool.query("select id from base.cm__locations where org_id = $1 and is_default", [shop.orgId]);
    await t.pool.query("insert into base.cm__local_delivery_settings (org_id, location_id, enabled) values ($1, $2, true)", [shop.orgId, loc.id]);
    await t.pool.query("insert into base.cm__local_delivery_zones (org_id, id, location_id, name, kind, country, postcodes, price_minor) values ($1, gen_random_uuid(), $2, 'Core', 'postcodes', 'CA', '{M5V1A1}', 250)", [shop.orgId, loc.id]);
    await t.pool.query("insert into base.cm__shipping_rates (org_id, id, zone_id, name, kind, amount_minor) values ($1, gen_random_uuid(), null, 'Pick up in store', 'pickup', 0)", [shop.orgId]);
    const app = await createApp(t.db, fakeDeps(new FakeStripe()));
    const query = `mutation($input: CartInput!) { cartCreate(input: $input) { cart { deliveryGroups(first: 2) { nodes { deliveryOptions { title deliveryMethodType estimatedCost { amount } } } } } userErrors { message } } }`;
    const res = await app.request("/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": token },
      body: JSON.stringify({ query, variables: { input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }], buyerIdentity: { deliveryAddressPreferences: [{ deliveryAddress: { address1: "1 Main", city: "Toronto", province: "ON", country: "CA", zip: "M5V 1A1" } }] } } } }),
    });
    const json = await res.json() as any;
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    const options = json.data.cartCreate.cart.deliveryGroups.nodes[0].deliveryOptions as { title: string; deliveryMethodType: string }[];
    assert.deepEqual(options.map((o) => [o.title.split(":")[0], o.deliveryMethodType]).sort(), [["Local delivery", "LOCAL"], ["Pick up in store", "PICK_UP"], ["Standard shipping", "SHIPPING"]].sort());
  });
});
