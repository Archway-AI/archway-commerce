import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { updateRate } from "../admin/pricing.ts";
import { rateInput } from "../admin/pricing-input.ts";
import { createApp, installApp } from "../apps/store.ts";
import { prepareCheckout } from "../checkout/start.ts";
import { newCart, seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { govPolicy, govRequests, shippingRates } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { DELIVERY, shippingProfiles } from "../importer/shopify-shipping.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, world, type Json, type World } from "../subscriptions/test-support.ts";

const fields = `id name default version productVariantsCount { count precision } zoneCountryCount activeMethodDefinitionsCount
  profileItems(first: 10) { nodes { id product { handle } variants(first: 5) { nodes { id } } } }
  profileLocationGroups { locationGroup { id } locationGroupZones(first: 5) { nodes {
    zone { id name } methodDefinitions(first: 5) { nodes { id name } }
  } } }`;
const output = `profile { ${fields} } userErrors { field message }`;
const create = `mutation($profile:DeliveryProfileInput!){ result:deliveryProfileCreate(profile:$profile) { ${output} } }`;
const update = `mutation($id:ID!,$profile:DeliveryProfileInput!){ result:deliveryProfileUpdate(id:$id,profile:$profile) { ${output} } }`;
const read = `query($id:ID!) { result:deliveryProfile(id:$id) { ${fields} } }`;
const remove = "mutation($id:ID!) { result:deliveryProfileRemove(id:$id) { job { id done } userErrors { message code } } }";
const price = (amount: string) => ({ amount, currencyCode: "CAD" });
const east = {
  name: "New York", countries: [{ code: "US", provinces: [{ code: "NY" }] }],
  methodDefinitionsToCreate: [
    { name: "Ground", rateDefinition: { price: price("7.50") },
      priceConditionsToCreate: [{ operator: "GREATER_THAN_OR_EQUAL_TO", criteria: price("20") }] },
    { name: "Freight", rateDefinition: { price: price("30") },
      weightConditionsToCreate: [{ operator: "GREATER_THAN_OR_EQUAL_TO", criteria: { value: 2.5, unit: "KILOGRAMS" } }] },
  ],
};
const group = { zonesToCreate: [east] };

describe("Admin delivery profiles", () => {
  let w: World;
  let restore: () => void;
  before(async () => {
    restore = setLogSink(() => {});
    w = await world("agqldelivery", { adminBucketSize: 50000 });
  });
  after(async () => { restore(); await w.t.drop(); });

  async function post(query: string, variables: Json, key: string = randomUUID(), token = ADMIN_TOKEN) {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, "idempotency-key": key },
      body: JSON.stringify({ query, variables }),
    });
    const body = await response.json() as Json;
    assert.equal(response.status, 200, JSON.stringify(body));
    return { ...body, request: response.headers.get("x-governance-request") } as Json;
  }

  async function run(...args: Parameters<typeof post>) {
    const body = await post(...args);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data.result;
  }

  test("refuses partial product moves, malformed zones and rates in another currency atomically", async () => {
    for (const profile of [
      { name: "Partial", variantsToAssociate: [w.shop.A.gid] },
      { name: "Unknown", variantsToAssociate: ["gid://shopify/ProductVariant/765432"] },
      { name: "Regions", locationGroupsToCreate: [{ zonesToCreate: [{ ...east, countries: [...east.countries, { code: "CA" }] }] }] },
      { name: "Currency", locationGroupsToCreate: [{ zonesToCreate: [east, { ...east, name: "Other",
        methodDefinitionsToCreate: [{ name: "Wrong", rateDefinition: { price: { amount: "1", currencyCode: "USD" } } }] }] }] },
      { name: "Rollback", locationGroupsToCreate: [{ zonesToCreate: [east, { name: "Other", countries: [{ code: "US", provinces: [{ code: "bogus" }] }] }] }] },
    ]) {
      const failed = await run(create, { profile });
      assert.equal(failed.profile, null);
      assert.ok(failed.userErrors.length);
    }
    const list = await run("{ result: deliveryProfiles(first: 10) { nodes { id default productVariantsCount { count } } } }", {});
    assert.equal(list.nodes.length, 1);
    assert.equal(list.nodes[0].default, true);
    assert.equal(list.nodes[0].productVariantsCount.count, 2);
    assert.ok((await run(remove, { id: list.nodes[0].id })).userErrors.length);
  });

  test("the importer and checkout consume a governed profile, edits preserve identity, and removal has a replayable receipt", async () => {
    const pair = [w.shop.A.gid, w.shop.B.gid];
    const input = { profile: { name: "Fragile", variantsToAssociate: pair, locationGroupsToCreate: [group] } };
    const once = randomUUID();
    const saved = await run(create, input, once);
    assert.deepEqual(saved.userErrors, []);
    const { id, profileItems, profileLocationGroups } = saved.profile;
    assert.deepEqual((await run(create, input, once)).profile, saved.profile);
    assert.deepEqual(profileItems.nodes[0].variants.nodes.map((v: Json) => v.id), pair);
    assert.equal(saved.profile.activeMethodDefinitionsCount, 2);
    assert.equal(saved.profile.zoneCountryCount, 1);
    const first = await post(DELIVERY, {});
    assert.equal(first.errors, undefined, JSON.stringify(first.errors));
    const general = first.data.deliveryProfiles;
    assert.deepEqual(general.nodes[0].profileItems.nodes, []);
    assert.ok(general.pageInfo.hasNextPage);
    const next = await post(DELIVERY, { cursor: general.pageInfo.endCursor });
    assert.equal(next.errors, undefined, JSON.stringify(next.errors));
    const skipped = new Set<string>();
    const [mapped] = shippingProfiles(next.data.deliveryProfiles.nodes, "CAD", skipped);
    assert.deepEqual([...skipped], []);
    assert.deepEqual(mapped.productHandles, ["tee"]);
    assert.deepEqual(mapped.zones[0].regions, ["US-NY"]);
    assert.equal(mapped.zones[0].rates.find(r => r.name === "Ground")?.minSubtotalMinor, "2000");
    assert.equal(mapped.zones[0].rates.find(r => r.name === "Freight")?.minWeightGrams, 2500);
    const delivery = { address1: "1 Main St", city: "Buffalo", province: "NY", zip: "14201", country: "US", firstName: "Ada", lastName: "Lovelace" };
    const cart = await newCart(w.shop, [{ variant: w.shop.A, quantity: 1 }], [], "ada@example.com", delivery);
    const quote = await withOrg(w.shop.orgId, () => prepareCheckout(w.t.db, { paymentsShop: undefined }, cart.token, cart.key));
    assert.equal(quote.kind, "created");
    assert.deepEqual(quote.checkout.offer?.options.map(o => [o.title, o.amountMinor]), [["Ground", "750"]]);

    const location = profileLocationGroups[0].locationGroup.id;
    const zonesToCreate = [{ name: "Canada", countries: [{ code: "CA" }] }];
    const changed = await run(update, { id, profile: { name: "Glasses", variantsToDissociate: pair, locationGroupsToUpdate: [{ id: location, zonesToCreate }] } });
    assert.deepEqual(changed.userErrors, []);
    assert.equal(changed.profile.id, id);
    assert.equal(changed.profile.zoneCountryCount, 2);
    assert.equal(changed.profile.productVariantsCount.count, 0);
    assert.deepEqual(await run(read, { id }), changed.profile);
    const again = await run(update, { id, profile: { variantsToAssociate: pair } });
    assert.equal(again.profile.productVariantsCount.count, 2);
    const key = randomUUID();
    const removed = await run(remove, { id }, key);
    assert.deepEqual(removed.userErrors, []);
    assert.ok(removed.job.done);
    assert.deepEqual((await run(remove, { id }, key)).job, removed.job);
    assert.deepEqual(await run("query($id:ID!) { result:job(id:$id) { id done } }", { id: removed.job.id }), removed.job);
    assert.equal(await run(read, { id }), null);
    const all = await run("{ result:deliveryProfiles(first: 10) { nodes { default productVariantsCount { count } } } }", {});
    assert.deepEqual(all.nodes, [{ default: true, productVariantsCount: { count: 2 } }]);
  });

  test("shipping grants and tenant boundaries apply to profiles, node lookup and removal jobs", async () => {
    const { orgId } = w.shop;
    const owner = await createKey(w.t.db, { orgId, kind: "person", role: "owner", display: "Installer" });
    const grant = (scope: string) => withTx(w.t.db, async tx => {
      const app = await createApp(tx, orgId, { title: scope, kind: "custom", scopes: [scope] }, "test");
      return (await installApp(tx, orgId, app.id, [scope], { display: "Installer", keyId: owner.id }, { merge: false })).token!.token;
    });
    const reader = await grant("read_shipping");
    const writer = await grant("write_shipping");
    const createName = "mutation { result:deliveryProfileCreate(profile:{name:\"App\"}) { profile { id name } userErrors { message } } }";
    assert.equal((await post(createName, {}, undefined, reader)).errors[0].extensions.code, "ACCESS_DENIED");
    const approved = async (query: string, variables: Json) => {
      const key = randomUUID();
      const pending = await post(query, variables, key, writer);
      assert.match(pending.data.result.userErrors[0].message, /PENDING_APPROVAL/);
      const approval = await w.admin(`/approvals/${pending.request}/approve`, {});
      assert.equal(approval.status, 200);
      return run(query, variables, key, writer);
    };
    const made = await approved(createName, {});
    assert.deepEqual(made.userErrors, []);
    const { id } = made.profile;
    const node = "query($id:ID!) { result:node(id:$id) { ... on DeliveryProfile { id name } } }";
    assert.deepEqual(await run(node, { id }, undefined, reader), made.profile);
    const other = await seedShop(w.t.db);
    const outsider = await createKey(w.t.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Other" });
    assert.equal(await run(node, { id }, undefined, outsider.key), null);
    const general = await run("{ result:deliveryProfiles(first: 1) { nodes { profileItems(first: 5) { nodes { variants(first: 5) { nodes { id } } } } } } }", {}, undefined, outsider.key);
    const items = general.nodes[0].profileItems.nodes;
    assert.equal(items.length, 1);
    assert.equal(items[0].variants.nodes.length, 2);
    assert.equal(await run(read, { id }, undefined, outsider.key), null);
    assert.ok((await run(remove, { id }, undefined, outsider.key)).userErrors.length);
    const removed = await approved(remove, { id });
    assert.deepEqual(removed.userErrors, []);
    const job = "query($id:ID!) { result:job(id:$id) { id done } }";
    assert.deepEqual(await run(job, { id: removed.job.id }, undefined, writer), removed.job);
    assert.equal(await run(job, { id: removed.job.id }, undefined, reader), null);
  });

  test("a pending removal cannot erase a rate edited after submission", async () => {
    const { orgId } = w.shop;
    const saved = await run(create, { profile: { name: "Review", locationGroupsToCreate: [group] } });
    assert.deepEqual(saved.userErrors, []);
    const { id } = saved.profile;
    await w.t.db.insert(govPolicy).values({ orgId, rules: { "cm.shipping_profile.delete": { level: 1, twoPeople: true } } });
    const pending = await post(remove, { id });
    assert.equal(pending.data.result.userErrors[0].code, "PENDING_APPROVAL");
    const methods = saved.profile.profileLocationGroups[0].locationGroupZones.nodes[0].methodDefinitions.nodes;
    const ground = methods.find((method: Json) => method.name === "Ground");
    const where = and(eq(shippingRates.orgId, orgId), eq(shippingRates.id, ground.id.split("/").at(-1)));
    const [rate] = await w.t.db.select().from(shippingRates).where(where);
    await withTx(w.t.db, tx => updateRate(tx, orgId, rate.id, rate.version, rateInput({ amountMinor: 800 })));
    const approver = await createKey(w.t.db, { orgId, kind: "person", role: "staff", display: "Reviewer" });
    const approval = await w.admin(`/approvals/${pending.request}/approve`, {}, "POST", approver.key);
    assert.equal(approval.status, 200);
    const [request] = await w.t.db.select().from(govRequests).where(eq(govRequests.id, pending.request));
    assert.equal(request.status, "failed");
    assert.match(JSON.stringify(request.outcome), /refused_409/);
    assert.equal((await run(read, { id })).version, saved.profile.version);
    assert.equal((await w.t.db.select().from(shippingRates).where(where))[0].amountMinor, 800n);
  });
});
