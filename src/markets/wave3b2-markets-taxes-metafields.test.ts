import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { govRequests, metafields, products } from "../db/schema.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";

describe("Wave UX-3b-2: market catalog/prices, US tax nexus & overrides, and customer metafields (db/0872)", () => {
  let w: OrderWorld;

  before(async () => {
    w = await orderWorld("wave3b2");
  });

  after(async () => {
    await w.done();
  });

  test("market catalog exclusions and fixed-price listing work end to end", async () => {
    const created = await w.ok("POST", "/markets", {
      name: "Canada",
      enabled: true,
      regions: [{ countryCode: "CA" }],
      currencySettings: { baseCurrency: "CAD" },
      exchangeRate: { rate: "1.35", source: "manual" },
    }, 201);
    const marketId = created.market.uuid;
    const [prod] = await w.db.select({ id: products.id }).from(products).where(eq(products.orgId, w.shop.orgId)).limit(1);
    assert.ok(prod);

    const catBefore = await w.ok("GET", `/markets/${marketId}/catalog`, undefined);
    assert.equal(catBefore.excludedCount, 0);
    assert.ok(catBefore.includedCount >= 1);

    const excluded = await w.ok("PUT", `/markets/${marketId}/catalog`, { excludeProductIds: [prod.id] });
    assert.equal(excluded.excludedCount, 1);
    assert.deepEqual(excluded.excludedProductIds, [prod.id]);

    const reIncluded = await w.ok("PUT", `/markets/${marketId}/catalog`, { includeProductIds: [prod.id] });
    assert.equal(reIncluded.excludedCount, 0);

    await w.ok("PUT", `/markets/${marketId}/prices`, {
      prices: [{ variantId: w.shop.A.gid, price: { amount: "29.99", currencyCode: "CAD" } }],
    });
    const pricesRes = await w.ok("GET", `/markets/${marketId}/prices`, undefined);
    assert.equal(pricesRes.currency, "CAD");
    assert.equal(pricesRes.prices.length, 1);
    assert.equal(pricesRes.prices[0].priceMinor, "2999");

    await w.ok("POST", `/markets/${marketId}/prices/delete`, {
      variantIds: [w.shop.A.gid],
    });
    const pricesAfterReset = await w.ok("GET", `/markets/${marketId}/prices`, undefined);
    assert.equal(pricesAfterReset.prices.length, 0);
  });

  test("US nexus summary and collection/shipping tax overrides persist cleanly", async () => {
    const nexus = await w.ok("GET", "/tax/nexus", undefined);
    assert.equal(nexus.windowDays, 365);
    assert.equal(nexus.summary.monitored, 51);
    assert.ok(nexus.states.some((s: { stateCode: string }) => s.stateCode === "CA"));

    const col = await w.ok("POST", "/collections", { title: "Digital Books", handle: "digital-books" }, 201);
    const createdShip = await w.ok("POST", "/tax/overrides", {
      kind: "shipping",
      countryCode: "US",
      regionCode: "NY",
      rateBp: 0,
      label: "NY shipping exempt",
    }, 201);
    assert.equal(createdShip.override.rateBp, 0);
    assert.equal(createdShip.override.regionCode, "NY");

    const createdCol = await w.ok("POST", "/tax/overrides", {
      kind: "collection",
      countryCode: "US",
      regionCode: "MA",
      collectionId: col.id,
      rateBp: 400,
      label: "MA clothing reduced rate",
    }, 201);
    assert.equal(createdCol.override.collectionTitle, "Digital Books");

    const list = await w.ok("GET", "/tax/overrides", undefined);
    assert.equal(list.overrides.length, 2);

    const updated = await w.ok("PATCH", `/tax/overrides/${createdCol.override.id}`, {
      expectedVersion: 1,
      rateBp: 250,
      active: false,
    });
    assert.equal(updated.override.version, 2);
    assert.equal(updated.override.rateBp, 250);
    assert.equal(updated.override.active, false);

    const deleted = await w.ok("DELETE", `/tax/overrides/${createdCol.override.id}?expectedVersion=2`, undefined);
    assert.equal(deleted.deleted, true);
  });

  test("CUSTOMER metafields keep values out of gov_requests and redact on customer erasure", async () => {
    const cust = await w.ok("POST", "/customers", {
      email: "vip-meta@example.com",
      firstName: "Ada",
      lastName: "Lovelace",
    }, 201);
    const customerId = cust.id ?? cust.customer?.id;

    const badPublicDef = await w.admin("POST", "/metafield-definitions", {
      ownerType: "CUSTOMER",
      namespace: "crm",
      key: "tier",
      name: "VIP tier",
      type: "single_line_text_field",
      storefrontAccess: true,
    });
    assert.equal(badPublicDef.status, 400);

    const def = await w.ok("POST", "/metafield-definitions", {
      ownerType: "CUSTOMER",
      namespace: "crm",
      key: "vip_note",
      name: "VIP preference",
      type: "single_line_text_field",
    }, 201);
    assert.ok(def.id);

    const secretText = "Prefers morning doorstep delivery for Ada";
    const written = await w.ok("PUT", "/metafields", {
      metafields: [
        { ownerType: "CUSTOMER", ownerId: customerId, namespace: "crm", key: "vip_note", value: secretText },
      ],
    });
    assert.equal(written.metafields.length, 1);
    assert.equal(written.metafields[0].value, secretText);

    // Ensure the raw customer metafield text never landed in gov_requests params or execution_result.
    const reqs = await w.db.select().from(govRequests).where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.action, "cm.metafield.set")));
    for (const r of reqs) {
      assert.ok(!JSON.stringify(r.params).includes(secretText));
      assert.ok(!JSON.stringify(r.executionResult).includes(secretText));
    }

    const listed = await w.ok("GET", `/metafields?ownerType=CUSTOMER&ownerId=${customerId}`, undefined);
    assert.equal(listed.metafields.length, 1);
    assert.equal(listed.metafields[0].value, secretText);

    // Redacting the customer redacts CUSTOMER metafields too.
    await w.ok("POST", `/customers/${customerId}/privacy/redact`, { by: "owner", reason: "GDPR request" });
    const [stored] = await w.db
      .select()
      .from(metafields)
      .where(and(eq(metafields.orgId, w.shop.orgId), eq(metafields.ownerType, "CUSTOMER"), eq(metafields.ownerId, customerId)));
    assert.equal(stored.value, "[redacted]");
  });
});
