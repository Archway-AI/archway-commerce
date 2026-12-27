import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { seedShop } from "../checkout/test-support.ts";
import { customers, variants } from "../db/schema.ts";
import { gid } from "../format.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, world, type Json, type World } from "../subscriptions/test-support.ts";

describe("Admin identifiers", () => {
  let w: World;
  let restore: () => void;
  before(async () => {
    restore = setLogSink(() => {});
    w = await world("agqlidentifier", { adminBucketSize: 10000 });
  });
  after(async () => {
    restore();
    await w.t.drop();
  });

  async function post(query: string, variables: Json = {}, token = ADMIN_TOKEN, key?: string) {
    const result = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, ...(key && { "idempotency-key": key }) },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(result.status, 200);
    return await result.json() as Json;
  }

  test("only a unique merchant key resolves, and a deleted collection stays gone on replay", async () => {
    const created = await post('mutation { collectionCreate(collection:{title:"Workshop",handle:"workshop"}) { collection { id } userErrors { message } } }');
    assert.deepEqual(created.data?.collectionCreate.userErrors, [], JSON.stringify(created));
    const id = created.data.collectionCreate.collection.id;
    const customId = { namespace: "workshop", key: "ref", value: "catalog-11" };
    const lookup = `query($customId: UniqueMetafieldValueInput!) {
      byKey: collectionByIdentifier(identifier: { customId: $customId }) { id }
      byHandle: collectionByIdentifier(identifier: { handle: "workshop" }) { id }
    }`;
    const set = await post(`mutation($item: MetafieldsSetInput!) {
      metafieldsSet(metafields: [$item]) { userErrors { message } }
    }`, { item: { ...customId, ownerId: id, type: "single_line_text_field" } });
    assert.deepEqual(set.data?.metafieldsSet.userErrors, [], JSON.stringify(set));
    assert.deepEqual((await post(lookup, { customId })).data, { byKey: null, byHandle: { id } });
    const defined = await post(`mutation {
      metafieldDefinitionCreate(definition: {
        name: "Ref", namespace: "workshop", key: "ref", type: "single_line_text_field", ownerType: COLLECTION,
        capabilities: { uniqueValues: { enabled: true } }
      }) { userErrors { message } }
    }`);
    assert.deepEqual(defined.data?.metafieldDefinitionCreate.userErrors, [], JSON.stringify(defined));
    assert.deepEqual((await post(lookup, { customId })).data, { byKey: { id }, byHandle: { id } });
    const other = await seedShop(w.t.db);
    const outsider = await createKey(w.t.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Other shop" });
    assert.deepEqual((await post(lookup, { customId }, outsider.key)).data, { byKey: null, byHandle: null });
    const remove = "mutation($id:ID!) { collectionDelete(input:{id:$id}) { deletedCollectionId shop { id } userErrors { message } } }";
    const result = (await post(remove, { id }, ADMIN_TOKEN, "delete-catalog")).data.collectionDelete;
    assert.deepEqual(result.userErrors, []);
    assert.equal(result.deletedCollectionId, id);
    assert.deepEqual((await post(remove, { id }, ADMIN_TOKEN, "delete-catalog")).data.collectionDelete, result);
    assert.deepEqual((await post(lookup, { customId })).data, { byKey: null, byHandle: null });
  });

  test("customer contact lookup requires personal data access and excludes erased customers", async () => {
    const orgId = w.shop.orgId;
    const email = "shopper@example.com", phone = "+14165550116";
    const id = randomUUID();
    await w.t.db.insert(customers).values({ orgId, id, legacyId: 1819n, email, phone });
    const owner = await createKey(w.t.db, { orgId, kind: "person", role: "owner", display: "Owner" });
    const agent = await createKey(w.t.db, { orgId, kind: "agent", display: "Assistant", onBehalfOf: owner.id });
    const query = "query($identifier:CustomerIdentifierInput!){ customerByIdentifier(identifier:$identifier){ id } }";
    for (const identifier of [{ emailAddress: email.toUpperCase() }, { phoneNumber: phone }]) {
      assert.equal((await post(query, { identifier })).data.customerByIdentifier.id, gid("Customer", 1819));
      assert.equal((await post(query, { identifier }, agent.key)).errors[0].extensions.code, "ACCESS_DENIED");
    }
    const ambiguous = await post(query, { identifier: { emailAddress: email, phoneNumber: phone } });
    assert.equal(ambiguous.errors[0].extensions.code, "BAD_USER_INPUT");
    await w.t.db.update(customers).set({ redactedAt: new Date() }).where(eq(customers.id, id));
    assert.equal((await post(query, { identifier: { emailAddress: email } })).data.customerByIdentifier, null);
  });

  test("variant and order identifiers retain type boundaries", async () => {
    const [variant] = await w.t.db.select().from(variants).where(eq(variants.orgId, w.shop.orgId));
    const id = gid("ProductVariant", variant.legacyId);
    const result = await post(`query($id:ID!) {
      productVariantByIdentifier(identifier:{id:$id}) { id }
      orderByIdentifier(identifier:{id:$id}) { id }
    }`, { id });
    assert.deepEqual(result.data, { productVariantByIdentifier: { id }, orderByIdentifier: null });
  });
});
