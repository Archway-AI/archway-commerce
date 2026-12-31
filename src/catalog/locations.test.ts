import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { seedShop } from "../checkout/test-support.ts";
import { mockShop, type MockShop } from "../content/test-support.ts";
import { bundleComponents, inventoryLevels, metafieldDefinitions, metafields, products, variants } from "../db/schema.ts";
import { gid } from "../format.ts";

describe("Storefront pickup", () => {
  let s: MockShop;
  let ottawa: string, toronto: string, privateId: string, foreignId: string;
  const field = { namespace: "storefront", key: "pickup_time", type: "single_line_text_field" };
  const definition = { ...field, ownerType: "LOCATION" as const, name: "Pickup time", storefrontAccess: true };
  const time = "Usually ready in 2 hours";
  async function place(name: string, city: string, latitude: number, publish = true, pickup = true) {
    const { location } = await s.ok("POST", "/locations", {
      name, address: { address1: "1 Main St", city, countryCode: "CA", provinceCode: "ON", phone: "+16135550100" },
      fulfillsOnlineOrders: false,
      metafields: [
        { namespace: "ucp", key: "public", type: "boolean", value: String(publish) },
        { namespace: "ucp", key: "geo", type: "json", value: JSON.stringify({ latitude, longitude: -76 }) },
        ...(pickup ? [{ ...field, value: time }] : []),
      ],
    }, 201);
    return location.id as string;
  }
  before(async () => {
    s = await mockShop("sf_pickup");
    await s.ok("POST", "/metafield-definitions", definition, 201);
    ottawa = await place("West", "Ottawa", 45);
    toronto = await place("East", "Toronto", 43);
    privateId = await place("Home", "Ottawa", 45, false);
    await place("Showroom", "Ottawa", 45, true, false);
    const closed = await place("Closed", "Ottawa", 45);
    await s.ok("POST", `/locations/${closed}/deactivate`, {});
    const other = await seedShop(s.db);
    foreignId = other.locationId;
    await s.db.insert(metafieldDefinitions).values({ ...definition, orgId: other.orgId, id: randomUUIDv7(), legacyId: 1n });
    const owner = { ownerType: "LOCATION" as const, orgId: other.orgId, ownerId: foreignId };
    await s.db.insert(metafields).values([
      { ...owner, id: randomUUIDv7(), legacyId: 1n, namespace: "ucp", key: "public", type: "boolean", value: "true" },
      { ...owner, ...field, id: randomUUIDv7(), legacyId: 2n, value: time },
    ]);
  });
  after(async () => { await s?.dropAll(); });

  test("only active, public pickup stores appear through locations and node, with definition-gated metadata", async () => {
    const { data, errors } = await s.gql(`query($ids: [ID!]!) {
      publicApiVersions { handle supported }
      locations(first: 10, sortKey: CITY) { nodes {
        id name address { city address1 country countryCode provinceCode formatted latitude longitude phone }
        metafields(identifiers: [{namespace: "ucp", key: "public"}, {namespace: "storefront", key: "pickup_time"}]) {
          value parentResource { ... on Location { name } }
        }
      } }
      nodes(ids: $ids) { ... on Location { id } }
    }`, { ids: [`gid://archway/Location/${ottawa}`, gid("Location", privateId), gid("Location", foreignId), gid("Location", 42)] });
    assert.equal(errors, undefined, JSON.stringify(errors));
    assert.deepEqual(data.publicApiVersions, [
      { handle: "2026-01", supported: true },
      { handle: "2026-04", supported: true },
      { handle: "2026-07", supported: true },
      { handle: "2026-10", supported: true },
    ]);
    assert.deepEqual(data.nodes, [{ id: gid("Location", ottawa) }, null, null, null]);
    assert.deepEqual(data.locations.nodes.map((l: { name: string }) => l.name), ["West", "East"]);
    assert.deepEqual(data.locations.nodes[0].metafields, [null, { value: time, parentResource: { name: "West" } }]);
    assert.deepEqual(data.locations.nodes[0].address, {
      city: "Ottawa", address1: "1 Main St", country: "Canada", countryCode: "CA", provinceCode: "ON",
      formatted: ["1 Main St", "Ottawa, ON", "Canada"], latitude: 45, longitude: -76, phone: null,
    });
  });

  test("near sorts by distance and cursors survive reversing and paging in both directions", async () => {
    const { data, errors } = await s.gql(`{
      locations(first: 1, near: {latitude: 43, longitude: -76}, sortKey: DISTANCE) {
        edges { cursor node { name } } pageInfo { hasNextPage endCursor }
      }
      byName: locations(first: 2, sortKey: NAME, reverse: true) { nodes { name } }
    }`);
    assert.equal(errors, undefined, JSON.stringify(errors));
    assert.deepEqual(data.byName.nodes, [{ name: "West" }, { name: "East" }]);
    const { edges, pageInfo } = data.locations;
    assert.equal(edges[0].node.name, "East");
    assert.equal(pageInfo.hasNextPage, true);
    assert.equal(pageInfo.endCursor, edges[0].cursor);
    const second = await s.gql(`query($after: String!) {
      locations(first: 1, near: {latitude: 43, longitude: -76}, sortKey: DISTANCE, after: $after) { nodes { name } pageInfo { hasPreviousPage endCursor } }
    }`, { after: pageInfo.endCursor });
    assert.deepEqual(second.data.locations.nodes, [{ name: "West" }]);
    assert.equal(second.data.locations.pageInfo.hasPreviousPage, true);
    const first = await s.gql(`query($before: String!) {
      locations(last: 1, near: {latitude: 43, longitude: -76}, sortKey: DISTANCE, before: $before) { nodes { name } }
    }`, { before: second.data.locations.pageInfo.endCursor });
    assert.deepEqual(first.data.locations.nodes, [{ name: "East" }]);
    for (const args of ["sortKey: DISTANCE", "sortKey: DISTANCE, near: {latitude: 91, longitude: 0}"]) {
      assert.ok((await s.gql(`{ locations(first: 2, ${args}) { nodes { id } } }`)).errors?.length);
    }
  });

  test("retail stock is local, excludes holds, respects overselling and batches across variants", async () => {
    const { orgId } = s;
    const productId = randomUUIDv7();
    const handle = "pickup-tee";
    await s.db.insert(products).values({ orgId, id: productId, legacyId: 76543101n, title: "Pickup tee", handle });
    const [tracked, oversell, untracked, bundle] = ["Stocked", "Backorder", "Untracked", "Two tees"].map((title, i) => ({
      orgId, id: randomUUIDv7(), productId, title, legacyId: 76543201n + BigInt(i), position: i + 1, priceMinor: 1000n, currency: "CAD",
    }));
    await s.db.insert(variants).values([tracked, { ...oversell, inventoryPolicy: "continue" }, { ...untracked, inventoryTracked: false }, bundle]);
    await s.db.insert(bundleComponents).values({ orgId, componentVariantId: tracked.id, bundleVariantId: bundle.id, quantity: 2 });
    await s.db.insert(inventoryLevels).values([
      { orgId: s.orgId, locationId: ottawa, variantId: tracked.id, onHand: 10, committed: 3, reserved: 2 },
      { orgId: s.orgId, locationId: privateId, variantId: tracked.id, onHand: 50 },
    ]);
    const { data, errors, sql } = await s.gql(`query($handle: String!) {
      product(handle: $handle) { variants(first: 4) { nodes {
        storeAvailability(first: 3) { nodes { available quantityAvailable pickUpTime location { name } } }
        nearest: storeAvailability(first: 1, near: {latitude: 43, longitude: -76}) { nodes { location { name } } }
      } } }
    }`, { handle });
    assert.equal(errors, undefined, JSON.stringify(errors));
    const [a, b, c, kit] = data.product.variants.nodes;
    assert.deepEqual(a.storeAvailability.nodes, [
      { available: true, quantityAvailable: 5, pickUpTime: time, location: { name: "West" } },
      { available: false, quantityAvailable: 0, pickUpTime: time, location: { name: "East" } },
    ]);
    assert.deepEqual(a.nearest.nodes, [{ location: { name: "East" } }]);
    for (const variant of [b, c]) {
      assert.equal(variant.storeAvailability.nodes[0].available, true);
      assert.equal(variant.storeAvailability.nodes[0].quantityAvailable, 0);
    }
    assert.equal(kit.storeAvailability.nodes[0].quantityAvailable, 2);
    assert.equal(kit.storeAvailability.nodes[1].available, false);
    assert.equal(sql.filter(q => q.includes('"cm__inventory_levels"')).length, 1);
    await s.pool.query("update base.cm__products set status = 'draft' where org_id = $1 and id = $2", [orgId, productId]);
    const hidden = await s.gql(`query($id: ID!) { node(id: $id) { ... on ProductVariant { storeAvailability(first: 1) { nodes { quantityAvailable } } } } }`,
      { id: gid("ProductVariant", tracked.legacyId) });
    assert.deepEqual(hidden.data, { node: null });
  });

  test("revoking storefront access hides pickup data on the next request", async () => {
    const { definitions } = await s.ok("GET", "/metafield-definitions?ownerType=LOCATION");
    const def = definitions.find((d: { key: string }) => d.key === field.key);
    await s.ok("PATCH", `/metafield-definitions/${def.id}`, { expectedVersion: def.version, access: { storefront: "NONE" } });
    const { data, errors } = await s.gql(`query($id: ID!) { locations(first: 2) { nodes { name } } node(id: $id) { id } }`,
      { id: gid("Location", toronto) });
    assert.equal(errors, undefined, JSON.stringify(errors));
    assert.deepEqual(data, { locations: { nodes: [] }, node: null });
  });
});
