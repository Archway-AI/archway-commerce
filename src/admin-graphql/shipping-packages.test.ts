import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { ADMIN_TOKEN, mockShop, type MockShop } from "../content/test-support.ts";
import { withTx } from "../db/client.ts";
import { govPolicy } from "../db/schema.ts";
import { liveCheckoutShipping } from "../fulfillment/live-rates.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import type { Json } from "../orders/test-support.ts";
import { expandSettings } from "../shop/settings.ts";
import { adminGid } from "./gids.ts";

const change = `mutation($id:ID!, $input:CustomShippingPackageInput!) {
  result: shippingPackageUpdate(id:$id,shippingPackage:$input){userErrors{field message}}
}`;
const makeDefault = "mutation($id:ID!){result:shippingPackageMakeDefault(id:$id){userErrors{field message}}}";
const remove = "mutation($id:ID!){result:shippingPackageDelete(id:$id){deletedId userErrors{field message}}}";

describe("Admin shipping packages", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("agql_packages"); });
  after(async () => { await s.dropAll(); });

  async function create(name: string, isDefault = false) {
    const { package: row } = await s.ok("POST", "/packages", { name, lengthMm: 60, widthMm: 40, heightMm: 20, isDefault }, 201);
    return { id: adminGid("ShippingPackageV2", row.id), read: async () => (await s.ok("GET", `/packages/${row.id}`)).package };
  }

  async function call(query: string, variables: Json, token = ADMIN_TOKEN, key: string = randomUUID()) {
    const response = await s.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, "idempotency-key": key },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(response.status, 200);
    const { data, errors } = await response.json() as Json;
    return { result: data?.result, errors, request: response.headers.get("x-governance-request") };
  }

  test("the new default determines checkout dimensions and contributes its weight, once per retry", async t => {
    const old = await create("Old", true);
    const { id, read } = await create("Box");
    const args = { id, input: { type: "SOFT_PACK", weight: { value: 0.125, unit: "KILOGRAMS" },
      dimensions: { length: 10, width: 5, height: 2, unit: "INCHES" } } };
    const key = randomUUID();
    const mark = randomUUID();
    for (const [query, variables, retry] of [[change, args, key], [makeDefault, { id }, mark]] as const) {
      const first = await call(query, variables, ADMIN_TOKEN, retry);
      assert.deepEqual(first.result.userErrors, []);
      assert.deepEqual(await call(query, variables, ADMIN_TOKEN, retry), first);
    }
    assert.equal((await old.read()).isDefault, false);
    const box = await read();
    assert.deepEqual([box.kind, box.name, box.emptyWeightGrams, box.isDefault, box.version], ["soft_package", "Box", 125, true, 3]);
    assert.deepEqual([box.lengthMm, box.widthMm, box.heightMm], [254, 127, 51]);
    assert.ok((await call(change, { id, input: { name: "Different" } }, ADMIN_TOKEN, key)).result.userErrors.length);

    const address = { address1: "1 Main", city: "Buffalo", provinceCode: "NY", zip: "14201", countryCode: "US" };
    await s.pool.query("update base.cm__locations set address = $1 where org_id = $2", [address, s.orgId]);
    const parcels: Json[] = [];
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      parcels.push(JSON.parse(String(init.body)).shipment.parcel);
      return Response.json({ id: "shp_local", rates: [] });
    });
    const settings = expandSettings({ "shipping.rateProvider": "easypost", "shipping.easypostApiKey": "local-test" });
    const variantId = randomUUID();
    const variant = { id: variantId, title: "Blue", product: { title: "Shirt" }, requiresShipping: true, weightGrams: 250, priceMinor: "500" };
    await liveCheckoutShipping(s.db, s.orgId, settings, { baseUrls: { easypost: "http://127.0.0.1:1" } },
      { deliveryAddress: address }, [{ variantId, quantity: 2 }], new Map([[variantId, variant]]), "USD");
    assert.deepEqual(parcels, [{ length: 10, width: 5, height: 2.0079, weight: 22.0463 }]);
  });

  test("invalid units of measure and unsupported package types leave the package unchanged", async () => {
    const { id, read } = await create("Unchanged");
    for (const [input, path] of [
      [{ dimensions: { length: 0, width: 4, height: 1, unit: "METERS" } }, ["dimensions", "length"]],
      [{ weight: { value: -0.01, unit: "GRAMS" } }, ["weight", "value"]],
      [{ type: "FLAT_RATE" }, ["type"]], [{ default: null }, []],
    ] as const) {
      const receipt = await call(change, { id, input });
      assert.deepEqual(receipt.result.userErrors[0].field, ["shippingPackage", ...path]);
    }
    assert.equal((await read()).version, 1);
  });

  test("only a writer in the same shop can request deletion, and stale approval cannot erase a later edit", async () => {
    const { id, read } = await create("Protected");
    const other = await seedShop(s.db);
    const token = testKey("other-package");
    await seedKey(s.db, other.orgId, token);
    assert.deepEqual((await call(remove, { id }, token)).result.userErrors[0].field, ["id"]);
    const grant = (scope: string) => withTx(s.db, async tx => {
      const app = await createApp(tx, s.orgId, { title: scope, kind: "custom", scopes: [scope] }, "test");
      return (await installApp(tx, s.orgId, app.id, [scope], { display: "test", keyId: null }, { merge: false })).token!.token;
    });
    const reader = await grant("read_shipping");
    assert.ok((await call(remove, { id }, reader)).errors?.length);
    const writer = await grant("write_shipping");
    await s.db.insert(govPolicy).values({ orgId: s.orgId, rules: { "cm.package.delete": { level: 1 } } });
    const pending = await call(remove, { id }, writer);
    assert.ok(pending.request);
    assert.ok(pending.result.userErrors.length);
    assert.deepEqual((await call(change, { id, input: { name: "Keep" } })).result.userErrors, []);
    const approval = await s.admin("POST", `/approvals/${pending.request}/approve`, {});
    assert.equal(approval.status, 200, JSON.stringify(approval));
    assert.equal((await s.one("select status from base.cm__gov_requests where org_id = $1 and id = $2", [s.orgId, pending.request])).status, "failed");
    assert.equal((await read()).name, "Keep");
    const key = randomUUID();
    const receipt = await call(remove, { id }, ADMIN_TOKEN, key);
    assert.deepEqual(receipt.result, { deletedId: id, userErrors: [] });
    assert.deepEqual(await call(remove, { id }, ADMIN_TOKEN, key), receipt);
    assert.deepEqual((await call(remove, { id })).result.userErrors[0].field, ["id"]);
  });
});
