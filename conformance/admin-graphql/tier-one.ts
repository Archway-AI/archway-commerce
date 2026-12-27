import assert from "node:assert/strict";
import type { createAdminApiClient } from "@shopify/admin-api-client";

const operations = {
  customerCreate: `mutation($input: CustomerInput!) {
    customerCreate(input: $input) { customer { id firstName } userErrors { field code message } }
  }`,
  customerUpdate: `mutation($input: CustomerInput!) {
    customerUpdate(input: $input) { customer { id firstName } userErrors { field code message } }
  }`,
  collectionCreate: `mutation($collection: CollectionCreateInput) {
    collectionCreate(collection: $collection) { collection { id handle title } userErrors { field code message } }
  }`,
  collectionUpdate: `mutation($collection: CollectionUpdateInput) {
    collectionUpdate(collection: $collection) { collection { id handle title } userErrors { field code message } }
  }`,
  discountCodeBasicCreate: `mutation($basicCodeDiscount: DiscountCodeBasicInput!) {
    discountCodeBasicCreate(basicCodeDiscount: $basicCodeDiscount) {
      codeDiscountNode { id codeDiscount { ... on DiscountCodeBasic { title } } }
      userErrors { field code message }
    }
  }`,
  metafieldsSet: `mutation($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) { metafields { id namespace key value compareDigest } userErrors { field code message } }
  }`,
  fulfillmentOrderHold: `mutation($id: ID!, $hold: FulfillmentOrderHoldInput!) {
    fulfillmentOrderHold(id: $id, fulfillmentHold: $hold) {
      fulfillmentOrder { id status }
      fulfillmentHold { id handle }
      userErrors { field code message }
    }
  }`,
  fulfillmentOrderReleaseHold: `mutation($id: ID!, $holdIds: [ID!]) {
    fulfillmentOrderReleaseHold(id: $id, holdIds: $holdIds) { fulfillmentOrder { id status } userErrors { field code message } }
  }`,
};

type Client = ReturnType<typeof createAdminApiClient>;
type Check = (name: string, fn: () => Promise<void>) => Promise<void>;
type Operation = keyof typeof operations;

const resultFields = {
  customerCreate: "customer",
  customerUpdate: "customer",
  collectionCreate: "collection",
  collectionUpdate: "collection",
  discountCodeBasicCreate: "codeDiscountNode",
  metafieldsSet: "metafields",
  fulfillmentOrderHold: "fulfillmentOrder",
  fulfillmentOrderReleaseHold: "fulfillmentOrder",
} satisfies Record<Operation, string>;

type Variables = Record<string, unknown>;
type Write = {
  variables: Variables;
  invalid: { variables: Variables; field: string[] };
  foreign: { variables: Variables; field: string[] };
  topic: string;
};

type ResourceIds = { customer: string; collection: string; product: string; fulfillmentOrder: string };

export async function tierOneChecks(check: Check, { owner, writer, reader, foreignOwner, ids, foreign, countTopic }: {
  owner: Client;
  writer: Client;
  reader: Client;
  foreignOwner: Client;
  ids: ResourceIds & { order: string; fulfillmentOrderLine: string };
  foreign: ResourceIds;
  countTopic: (topic: string) => Promise<number>;
}) {
  const query = async (document: string, variables: Variables) => {
    const r = await writer.request(document, { variables });
    assert.equal(r.errors, undefined);
    return r.data;
  };

  const failed = async (name: Operation, variables: Variables, field: string[], actor: Client = writer) => {
    const r = await actor.request(operations[name], { variables });
    assert.equal(r.errors, undefined);
    const payload = r.data[name];
    assert.equal(payload[resultFields[name]], null);
    const match = payload.userErrors.find((error: { field: string[] }) =>
      JSON.stringify(error.field) === JSON.stringify(field));
    assert.ok(match, JSON.stringify(payload.userErrors));
  };

  const run = async (name: Operation, write: Write, actor: Client = writer) => {
    const before = await countTopic(write.topic);
    const denied = await reader.request(operations[name], { variables: write.variables });
    const [error] = denied.errors?.graphQLErrors ?? [];
    assert.equal(error?.extensions?.code, "ACCESS_DENIED");
    assert.deepEqual(error.path, [name]);
    assert.equal(denied.data?.[name] ?? null, null);
    await failed(name, write.invalid.variables, write.invalid.field);
    await failed(name, write.foreign.variables, write.foreign.field);
    assert.equal(await countTopic(write.topic), before);

    const request = { variables: write.variables, headers: { "Idempotency-Key": `contract-${name}` } };
    const first = await actor.request(operations[name], request);
    assert.equal(first.errors, undefined);
    const payload = first.data[name];
    assert.deepEqual(payload.userErrors, []);
    assert.ok(payload[resultFields[name]]);
    const replay = await actor.request(operations[name], request);
    assert.equal(replay.errors, undefined);
    assert.deepEqual(replay.data[name], payload);
    assert.equal(await countTopic(write.topic), before + 1);
    return payload;
  };

  const readCustomer = async (id: string) => (await query(
    "query($id: ID!) { customer(id: $id) { id firstName } }", { id },
  )).customer;
  await check("mutation customerCreate", async () => {
    const input = { email: "tier-one@example.com", firstName: "Jean" };
    const payload = await run("customerCreate", {
      variables: { input },
      invalid: { variables: { input: { ...input, email: "invalid" } }, field: ["input", "email"] },
      foreign: { variables: { input: { ...input, id: foreign.customer } }, field: ["input", "id"] },
      topic: "customers/create",
    });
    assert.deepEqual(await readCustomer(payload.customer.id), { id: payload.customer.id, firstName: "Jean" });
    await failed("customerCreate", { input }, ["input", "email"]);
  });

  await check("mutation customerUpdate", async () => {
    const input = { id: ids.customer, firstName: "Katherine" };
    await run("customerUpdate", {
      variables: { input },
      invalid: { variables: { input: { ...input, firstName: "x".repeat(256) } }, field: ["input", "firstName"] },
      foreign: { variables: { input: { ...input, id: foreign.customer } }, field: ["input", "id"] },
      topic: "customers/update",
    });
    assert.deepEqual(await readCustomer(ids.customer), { id: ids.customer, firstName: "Katherine" });
  });

  const readCollection = async (id: string) => (await query(
    "query($id: ID!) { collection(id: $id) { id handle title } }", { id },
  )).collection;
  await check("mutation collectionCreate", async () => {
    const collection = { title: "Tier One", handle: "tier-one" };
    const payload = await run("collectionCreate", {
      variables: { collection },
      invalid: { variables: { collection: { ...collection, templateSuffix: "unsupported" } }, field: ["collection", "templateSuffix"] },
      foreign: {
        variables: { collection: {
          ...collection, sources: [{ subCollections: { title: "Other Shop", collectionIds: [foreign.collection] } }],
        } },
        field: ["collection", "sources"],
      },
      topic: "collections/create",
    });
    assert.deepEqual(await readCollection(payload.collection.id), { id: payload.collection.id, ...collection });
    await failed("collectionCreate", { collection }, ["collection"]);
  });

  await check("mutation collectionUpdate", async () => {
    const collection = { id: ids.collection, title: "Updated Tier One" };
    await run("collectionUpdate", {
      variables: { collection },
      invalid: { variables: { collection: { ...collection, templateSuffix: "unsupported" } }, field: ["collection", "templateSuffix"] },
      foreign: { variables: { collection: { ...collection, id: foreign.collection } }, field: ["collection", "id"] },
      topic: "collections/update",
    });
    assert.deepEqual(await readCollection(ids.collection), { ...collection, handle: "contract-col" });
  });

  await check("mutation discountCodeBasicCreate", async () => {
    const basicCodeDiscount = {
      title: "Tier One discount", code: "TIERONE", tags: ["Launch"], startsAt: "2026-01-01T00:00:00Z",
      customerGets: { value: { percentage: 0.2 }, items: { all: true } },
    };
    const variables = { basicCodeDiscount };
    const pending = await writer.request(operations.discountCodeBasicCreate, { variables });
    assert.equal(pending.errors, undefined);
    assert.equal(pending.data.discountCodeBasicCreate.codeDiscountNode, null);
    assert.equal(pending.data.discountCodeBasicCreate.userErrors[0].code, "PENDING_APPROVAL");
    const payload = await run("discountCodeBasicCreate", {
      variables,
      invalid: { variables: { basicCodeDiscount: { ...basicCodeDiscount, tags: ["invalid,tag"] } }, field: ["basicCodeDiscount", "tags"] },
      foreign: {
        variables: { basicCodeDiscount: {
          ...basicCodeDiscount, customerGets: {
            ...basicCodeDiscount.customerGets, items: { products: { productsToAdd: [foreign.product] } },
          },
        } },
        field: ["basicCodeDiscount", "customerGets", "items", "products", "productsToAdd", "0"],
      },
      topic: "discounts/create",
    }, owner);
    const id = payload.codeDiscountNode.id;
    const found = await query(`query($id: ID!) {
      codeDiscountNode(id: $id) {
        id
        codeDiscount {
          ... on DiscountCodeBasic {
            title
            tags
            codes(first: 1) { nodes { code } }
            customerGets { value { ... on DiscountPercentage { percentage } } }
          }
        }
      }
    }`, { id });
    assert.deepEqual(found.codeDiscountNode, {
      id,
      codeDiscount: {
        title: basicCodeDiscount.title,
        tags: basicCodeDiscount.tags,
        codes: { nodes: [{ code: "TIERONE" }] },
        customerGets: { value: { percentage: 0.2 } },
      },
    });
    await failed("discountCodeBasicCreate", variables, ["basicCodeDiscount", "code"], owner);
  });

  await check("mutation metafieldsSet", async () => {
    const field = { ownerId: ids.product, namespace: "custom", key: "material", type: "single_line_text_field", value: "linen" };
    const read = async (key: string) => (await query(`query($id: ID!, $key: String!) {
      product(id: $id) { metafield(namespace: "custom", key: $key) { id namespace key value compareDigest } }
    }`, { id: ids.product, key })).product.metafield;
    const payload = await run("metafieldsSet", {
      variables: { metafields: [{ ...field, compareDigest: null }] },
      invalid: { variables: { metafields: [{ ...field, compareDigest: "invalid" }] }, field: ["metafields", "0", "compareDigest"] },
      foreign: { variables: { metafields: [{ ...field, ownerId: foreign.product }] }, field: ["metafields", "0", "ownerId"] },
      topic: "products/update",
    });
    const { id, compareDigest } = payload.metafields[0];
    assert.match(compareDigest, /^[0-9a-f]{64}$/);
    assert.deepEqual(await read(field.key), { id, namespace: "custom", key: "material", value: "linen", compareDigest });
    const changed = await writer.request(operations.metafieldsSet, {
      variables: { metafields: [{ ...field, value: "cotton", compareDigest }] },
    });
    assert.equal(changed.errors, undefined);
    assert.deepEqual(changed.data.metafieldsSet.userErrors, []);
    const updated = await read(field.key);
    assert.equal(updated.id, id);
    assert.equal(updated.value, "cotton");
    assert.notEqual(updated.compareDigest, compareDigest);
    assert.deepEqual(updated, changed.data.metafieldsSet.metafields[0]);
    const before = await countTopic("products/update");
    for (const stale of [null, compareDigest]) {
      await failed("metafieldsSet", { metafields: [{ ...field, compareDigest: stale }] }, ["metafields", "0", "compareDigest"]);
    }
    assert.deepEqual(await read(field.key), updated);
    const tentative = { ...field, key: "tentative" };
    await failed("metafieldsSet", { metafields: [tentative, tentative] }, ["metafields", "1"]);
    const invalidNumber = { ownerId: ids.product, namespace: "custom", key: "units", value: "ten" };
    await failed("metafieldsSet", { metafields: [tentative, invalidNumber] }, ["metafields", "1", "value"]);
    assert.equal(await read(tentative.key), null);
    assert.equal(await read(invalidNumber.key), null);
    assert.equal(await countTopic("products/update"), before);
  });

  const readFulfillment = async () => {
    const r = await query(`query($id: ID!) {
      order(id: $id) { fulfillmentOrders(first: 5) { nodes { id status fulfillmentHolds { id } } } }
    }`, { id: ids.order });
    return r.order.fulfillmentOrders.nodes.find((order: { id: string }) => order.id === ids.fulfillmentOrder);
  };
  let holdId = "";
  await check("mutation fulfillmentOrderHold", async () => {
    const hold = {
      reason: "OTHER", handle: "contract",
      fulfillmentOrderLineItems: [{ id: ids.fulfillmentOrderLine, quantity: 3 }],
    };
    const variables = { id: ids.fulfillmentOrder, hold };
    await failed("fulfillmentOrderHold", {
      ...variables,
      hold: { ...hold, fulfillmentOrderLineItems: [{ id: ids.fulfillmentOrderLine, quantity: 1 }] },
    }, ["fulfillmentHold", "fulfillmentOrderLineItems"]);
    assert.equal((await readFulfillment()).status, "OPEN");
    const payload = await run("fulfillmentOrderHold", {
      variables,
      invalid: { variables: { ...variables, hold: { ...hold, notifyMerchant: true } }, field: ["fulfillmentHold", "notifyMerchant"] },
      foreign: { variables: { ...variables, id: foreign.fulfillmentOrder }, field: ["id"] },
      topic: "fulfillment_orders/placed_on_hold",
    });
    assert.equal(payload.fulfillmentHold.handle, hold.handle);
    holdId = payload.fulfillmentHold.id;
    assert.deepEqual(await readFulfillment(), { id: ids.fulfillmentOrder, status: "ON_HOLD", fulfillmentHolds: [{ id: holdId }] });
    await failed("fulfillmentOrderHold", variables, ["fulfillmentHold", "handle"]);
  });

  await check("mutation fulfillmentOrderReleaseHold", async () => {
    const other = await foreignOwner.request(operations.fulfillmentOrderHold, {
      variables: { id: foreign.fulfillmentOrder, hold: { reason: "OTHER", handle: "other-contract" } },
    });
    assert.equal(other.errors, undefined);
    assert.deepEqual(other.data.fulfillmentOrderHold.userErrors, []);
    const foreignHoldId = other.data.fulfillmentOrderHold.fulfillmentHold.id;
    assert.notEqual(foreignHoldId, holdId);

    const before = await countTopic("fulfillment_orders/hold_released");
    await failed("fulfillmentOrderReleaseHold", { id: ids.fulfillmentOrder, holdIds: [holdId, foreignHoldId] }, ["holdIds", "1"]);
    assert.deepEqual(await readFulfillment(), { id: ids.fulfillmentOrder, status: "ON_HOLD", fulfillmentHolds: [{ id: holdId }] });
    assert.equal(await countTopic("fulfillment_orders/hold_released"), before);

    const variables = { id: ids.fulfillmentOrder, holdIds: [holdId] };
    await run("fulfillmentOrderReleaseHold", {
      variables,
      invalid: { variables: { id: ids.fulfillmentOrder, holdIds: [ids.product] }, field: ["holdIds", "0"] },
      foreign: { variables: { id: foreign.fulfillmentOrder }, field: ["id"] },
      topic: "fulfillment_orders/hold_released",
    });
    assert.deepEqual(await readFulfillment(), { id: ids.fulfillmentOrder, status: "OPEN", fulfillmentHolds: [] });
    await failed("fulfillmentOrderReleaseHold", variables, ["id"]);
  });
}
