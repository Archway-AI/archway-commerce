import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { getDiscount } from "../admin/pricing.ts";
import { createApp, installApp } from "../apps/store.ts";
import { writeCart } from "../cart/cart.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { collectionProducts, collections, discountCodeUseShards, govRequests, products } from "../db/schema.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, world, type World, type Json } from "../subscriptions/test-support.ts";
import { adminGid } from "./gids.ts";

const errors = "userErrors { code field message }";
const details = `title status startsAt endsAt asyncUsageCount discountClasses
  combinesWith { shippingDiscounts productDiscounts orderDiscounts }
  minimumRequirement { ... on DiscountMinimumQuantity { greaterThanOrEqualToQuantity }
    ... on DiscountMinimumSubtotal { greaterThanOrEqualToSubtotal { amount currencyCode } } }
  customerGets { value { ... on DiscountPercentage { percentage } ... on DiscountAmount { amount { amount currencyCode } } } }`;
const node = `automaticDiscountNode { id automaticDiscount { ... on DiscountAutomaticBasic { ${details} } } }`;
const create = `mutation($input: DiscountAutomaticBasicInput!) { result: discountAutomaticBasicCreate(automaticBasicDiscount:$input) { ${node} ${errors} } }`;
const update = `mutation($id: ID!, $input: DiscountAutomaticBasicInput!) { result: discountAutomaticBasicUpdate(id:$id, automaticBasicDiscount:$input) { ${node} ${errors} } }`;
const activate = `mutation($id: ID!) { result: discountAutomaticActivate(id:$id) { ${node} ${errors} } }`;
const deactivate = `mutation($id: ID!) { result: discountAutomaticDeactivate(id:$id) { ${node} ${errors} } }`;
const remove = `mutation($id: ID!) { result: discountAutomaticDelete(id:$id) { deletedAutomaticDiscountId ${errors} } }`;
const read = `query($id: ID!) { result: discountNode(id:$id) { id discount { __typename ... on DiscountAutomaticBasic { ${details} } } } }`;
const count = "query($q: String, $limit: Int) { result: discountNodesCount(query:$q, limit:$limit) { count precision } }";
const page = `query($q:String, $key:DiscountSortKeys, $after:String, $before:String, $first:Int, $last:Int, $reverse:Boolean) {
  result: discountNodes(query:$q, sortKey:$key, first:$first, after:$after, last:$last, before:$before, reverse:$reverse) {
    nodes { id discount { __typename ... on DiscountAutomaticBasic { ${details} } ... on DiscountCodeBasic { ${details} } } }
    pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
  }
}`;
const base = {
  title: "Sale", startsAt: "2026-01-01T00:00:00Z", context: { all: "ALL" },
  customerGets: { value: { percentage: 0.25 }, items: { all: true } },
};

describe("Automatic discounts and shared discount queries", () => {
  let w: World;
  let restore: () => void;
  before(async () => {
    restore = setLogSink(() => {});
    w = await world("automatic_discounts", { adminBucketSize: 10_000 });
  });
  after(async () => { restore(); await w.t.drop(); });

  async function call(query: string, variables: Json, token = ADMIN_TOKEN, key: string = crypto.randomUUID()) {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, "idempotency-key": key },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as Json;
    return { result: body.data?.result, errors: body.errors, request: res.headers.get("x-governance-request") };
  }

  async function ok(query: string, variables: Json, key?: string) {
    const answer = await call(query, variables, ADMIN_TOKEN, key);
    assert.equal(answer.errors, undefined, JSON.stringify(answer.errors));
    assert.deepEqual(answer.result?.userErrors ?? [], []);
    return answer;
  }

  const tokenWith = (scopes: string[]) => withTx(w.t.db, async (tx) => {
    const app = await createApp(tx, w.shop.orgId, { title: `Automatic ${scopes.join(" ")}`, kind: "custom", scopes }, "test");
    return (await installApp(tx, w.shop.orgId, app.id, scopes, { display: "test", keyId: null }, { merge: false })).token!.token;
  });

  test("automatic receipts and generic nodes agree on creation and revision dates", async () => {
    const fields = "createdAt updatedAt customerGets { appliesOnOneTimePurchase appliesOnSubscription }";
    const created = (await ok(`mutation($input:DiscountAutomaticBasicInput!) {
      result:discountAutomaticBasicCreate(automaticBasicDiscount:$input) {
        automaticDiscountNode { id createdAt automaticDiscount { ... on DiscountAutomaticBasic { ${fields} } } }
        ${errors}
      }
    }`, { input: { ...base, title: "Dates", startsAt: "2090-01-01T00:00:00Z" } })).result.automaticDiscountNode;
    assert.equal(created.createdAt, created.automaticDiscount.createdAt);
    assert.equal(created.createdAt, created.automaticDiscount.updatedAt);
    const generic = (await ok(`query($id:ID!) { result:discountNode(id:$id) {
      id createdAt discount { ... on DiscountAutomaticBasic { ${fields} } }
    } }`, { id: created.id })).result;
    assert.deepEqual(generic, { id: created.id, createdAt: created.createdAt, discount: created.automaticDiscount });
    await ok(remove, { id: created.id });
  });

  const make = async (changes: Json) => (await ok(create, { input: { ...base, ...changes } })).result.automaticDiscountNode.id as string;
  const native = (id: string) => getDiscount(w.t.db, w.shop.orgId, id.split("/").at(-1)!);
  const savings = async () => {
    const { cart, userErrors } = await writeCart(w.shop.ctx, {
      kind: "create", input: { lines: [{ merchandiseId: w.shop.B.gid, quantity: 2 }] },
    });
    assert.ok(cart, JSON.stringify(userErrors));
    return cart.pricing.discountMinor;
  };

  test("governed edits change the cart without a code and replay the original receipt even after deletion", async () => {
    const key = crypto.randomUUID();
    const input = { ...base, minimumRequirement: { quantity: { greaterThanOrEqualToQuantity: "3" } } };
    const made = await ok(create, { input }, key);
    assert.ok(made.request);
    const { id, automaticDiscount } = made.result.automaticDiscountNode;
    assert.match(id, /DiscountAutomaticNode/);
    assert.equal(automaticDiscount.status, "ACTIVE");
    assert.equal(automaticDiscount.minimumRequirement.greaterThanOrEqualToQuantity, "3");
    assert.deepEqual(automaticDiscount.discountClasses, ["ORDER"]);
    assert.equal(await savings(), 0n);

    const change = { id, input: {
      minimumRequirement: { subtotal: { greaterThanOrEqualToSubtotal: "20" } },
      combinesWith: { shippingDiscounts: true },
      customerGets: { value: { percentage: 0.125 }, items: { products: { productsToAdd: [adminGid("Product", w.product.id)] } } },
    } };
    const editKey = crypto.randomUUID();
    const edited = await ok(update, change, editKey);
    const discount = edited.result.automaticDiscountNode.automaticDiscount;
    assert.deepEqual(discount.discountClasses, ["PRODUCT"]);
    assert.deepEqual(discount.minimumRequirement.greaterThanOrEqualToSubtotal, { amount: "20.0", currencyCode: "CAD" });
    assert.equal(discount.combinesWith.shippingDiscounts, true);
    assert.equal(await savings(), 250n);

    const pauseKey = crypto.randomUUID();
    const paused = await ok(deactivate, { id }, pauseKey);
    assert.equal(paused.result.automaticDiscountNode.automaticDiscount.status, "EXPIRED");
    assert.equal(await savings(), 0n);
    assert.ok((await call(activate, { id }, ADMIN_TOKEN, pauseKey)).result.userErrors.length);
    assert.deepEqual(await ok(update, change, editKey), edited);
    assert.equal((await native(id)).active, false);
    const resumed = await ok(activate, { id });
    assert.equal(resumed.result.automaticDiscountNode.automaticDiscount.endsAt, null);
    assert.equal(await savings(), 250n);
    const removeKey = crypto.randomUUID();
    const removed = await ok(remove, { id }, removeKey);
    assert.equal(removed.result.deletedAutomaticDiscountId, id);
    assert.deepEqual(await ok(remove, { id }, removeKey), removed);
    assert.deepEqual(await ok(create, { input }, key), made);
    assert.deepEqual(await ok(update, change, editKey), edited);
    assert.equal((await ok(read, { id })).result, null);
    assert.equal(await savings(), 0n);
  });

  test("activation brings forward a scheduled fixed amount and preserves its end date", async () => {
    const id = await make({
      startsAt: "2090-01-01T00:00:00Z", endsAt: "2091-01-01T00:00:00Z",
      customerGets: { items: { all: true }, value: { discountAmount: { amount: "3.25", appliesOnEachItem: false } } },
    });
    assert.equal((await ok(read, { id })).result.discount.status, "SCHEDULED");
    assert.equal(await savings(), 0n);
    const active = (await ok(activate, { id })).result.automaticDiscountNode.automaticDiscount;
    assert.equal(active.status, "ACTIVE");
    assert.equal(Date.parse(active.endsAt), Date.UTC(2091, 0, 1));
    assert.equal(await savings(), 325n);
    await ok(remove, { id });
  });

  test("invalid inputs, wrong methods, foreign IDs and other discount types fail before mutation", async () => {
    const id = await make({});
    const before = await native(id);
    for (const input of [
      {}, { title: null }, { startsAt: null }, { context: {} }, { context: { customers: { add: [id] } } },
      { customerGets: { appliesOnSubscription: true } },
      { customerGets: { items: { products: { productVariantsToAdd: [w.shop.B.gid] } } } },
      { customerGets: { value: { percentage: 0 } } }, { minimumRequirement: {} },
      { customerGets: { value: { discountAmount: { amount: "5", appliesOnEachItem: true } } } },
    ]) {
      const denied = await call(update, { id, input });
      assert.equal(denied.result.automaticDiscountNode, null);
      assert.equal(denied.result.userErrors[0].field[0], "automaticBasicDiscount");
      assert.equal(denied.request, null);
    }
    for (const input of [
      { ...base, title: "  " }, { ...base, startsAt: null }, { ...base, customerGets: { value: { percentage: 0.5 } } },
      { ...base, context: { markets: { add: [id] } } },
    ]) {
      const denied = await call(create, { input });
      assert.equal(denied.result.userErrors[0].field[0], "automaticBasicDiscount");
      assert.equal(denied.request, null);
    }
    const mixed = await call(update, { id, input: { title: "Rejected", customerGets: { items: {
      products: { productsToAdd: [adminGid("Product", 100), adminGid("Product", crypto.randomUUID())] },
    } } } });
    assert.deepEqual(mixed.result.userErrors[0].field, ["automaticBasicDiscount", "customerGets", "items", "products", "productsToAdd", "1"]);
    assert.equal(mixed.request, null);
    const unsupported = await call(create, { input: { ...base, tags: [null] } });
    assert.ok(unsupported.errors?.length);
    assert.equal(unsupported.request, null);
    const other = await seedShop(w.t.db);
    const otherToken = testKey("automatic-other");
    await seedKey(w.t.db, other.orgId, otherToken);
    const shipping = await w.admin("/discounts", { method: "automatic", title: "Shipping", kind: "free_shipping", active: false });
    assert.equal(shipping.status, 201);
    const free = adminGid("DiscountAutomaticNode", (await shipping.json() as Json).id);
    assert.equal((await ok(read, { id: free })).result.discount.__typename, "DiscountAutomaticFreeShipping");
    const wrongKind = await call(update, { id: free, input: { title: "Change" } });
    assert.deepEqual(wrongKind.result.userErrors[0].field, ["id"]);
    assert.equal(wrongKind.request, null);
    await ok(remove, { id: free });
    for (const [target, token] of [[id, otherToken], [adminGid("DiscountCodeNode", before.id), ADMIN_TOKEN]]) {
      assert.equal((await call(read, { id: target }, token)).result, null);
      for (const op of [activate, deactivate, update, remove]) {
        const denied = await call(op, { id: target, input: { title: "Change" } }, token);
        assert.deepEqual(denied.result.userErrors[0].field, ["id"]);
        assert.equal(denied.request, null);
      }
    }
    assert.deepEqual(await native(id), before);
    assert.equal((await call(count, { q: "method:automatic" }, otherToken)).result.count, 0);
    assert.equal((await ok(count, { q: "method:automatic" })).result.count, 1);
    await ok(remove, { id });
  });

  test("product and collection targets page actual catalog rows and require product access", async () => {
    const items = `query($id: ID!, $after: String) { result: discountNode(id: $id) { discount { ... on DiscountAutomaticBasic {
      customerGets { items {
        ... on AllDiscountItems { allItems }
        ... on DiscountProducts { products(first:1, after:$after) { nodes { id title } pageInfo { endCursor } } }
        ... on DiscountCollections { collections(first:1, after:$after) { nodes { id title } } }
      } }
    } } } }`;
    const orgId = w.shop.orgId;
    const hat = crypto.randomUUID();
    await w.t.db.insert(products).values({ orgId, id: hat, legacyId: 202n, handle: "hat", title: "Hat" });
    const collectionId = crypto.randomUUID();
    await w.t.db.insert(collections).values({ orgId, id: collectionId, legacyId: 303n, handle: "summer", title: "Summer" });
    await w.t.db.insert(collectionProducts).values({ orgId, collectionId, productId: w.product.id, position: 0 });
    const id = await make({ title: "Catalog", customerGets: {
      value: { percentage: 0.25 }, items: { products: { productsToAdd: [adminGid("Product", hat), adminGid("Product", 100)] } },
    } });
    const readTargets = async (token: string, after?: string) => {
      const res = await call(items, { id, after }, token);
      assert.equal(res.errors, undefined, JSON.stringify(res.errors));
      return res.result.discount.customerGets.items;
    };
    const reader = await tokenWith(["read_discounts"]);
    const catalog = await tokenWith(["read_discounts", "read_products"]);
    assert.equal((await call(items, { id }, reader)).errors?.[0].extensions.code, "ACCESS_DENIED");
    const first = (await readTargets(catalog)).products;
    assert.deepEqual(first.nodes, [{ id: adminGid("Product", 100), title: "Tee" }]);
    assert.deepEqual((await readTargets(catalog, first.pageInfo.endCursor)).products.nodes, [{ id: adminGid("Product", 202), title: "Hat" }]);
    const change = (items: Json) => ok(update, { id, input: { customerGets: { items } } });
    await change({ products: { productsToRemove: [adminGid("Product", w.product.id)] } });
    assert.equal(await savings(), 0n);
    await change({ all: true });
    assert.deepEqual(await readTargets(reader), { allItems: true });
    await change({ collections: { add: [adminGid("Collection", 303)] } });
    assert.equal((await call(items, { id }, reader)).errors?.[0].extensions.code, "ACCESS_DENIED");
    assert.deepEqual((await readTargets(catalog)).collections.nodes, [{ id: adminGid("Collection", 303), title: "Summer" }]);
    assert.equal(await savings(), 500n);
    await ok(remove, { id });
  });

  test("generic search pages both methods, returns typed GIDs and shares SQL filters with the count", async () => {
    const id = await make({ title: "Weekend" });
    await w.t.db.insert(discountCodeUseShards).values({ orgId: w.shop.orgId, discountId: (await native(id)).id, shard: 2, usedCount: 4 });
    const made = await w.admin("/discounts", { method: "code", kind: "percentage", title: "Weekend", code: "SAVE", percentOff: "10" });
    assert.equal(made.status, 201);
    const codeId = adminGid("DiscountCodeNode", (await made.json() as Json).id);
    const q = "title:week* method:code,automatic status:active discount_type:percentage";
    const first = (await ok(page, { q, key: "TITLE", first: 1 })).result;
    assert.equal(first.pageInfo.hasNextPage, true);
    assert.equal(first.nodes[0].id, id);
    assert.equal(first.nodes[0].discount.asyncUsageCount, 4);
    const second = (await ok(page, { q, key: "TITLE", first: 1, after: first.pageInfo.endCursor })).result;
    assert.equal(second.nodes[0].id, codeId);
    assert.equal(second.nodes[0].discount.__typename, "DiscountCodeBasic");
    assert.equal(second.pageInfo.hasNextPage, false);
    assert.equal((await ok(page, { q, key: "TITLE", last: 1, before: second.pageInfo.startCursor })).result.nodes[0].id, id);
    assert.equal((await ok(page, { q, key: "ENDS_AT", first: 1, reverse: true })).result.nodes[0].id, codeId);
    assert.deepEqual((await ok(count, { q, limit: 1 })).result, { count: 1, precision: "AT_LEAST" });
    assert.deepEqual((await ok(count, { q })).result, { count: 2, precision: "EXACT" });
    assert.equal((await ok(count, { q: "code:SAVE" })).result.count, 1);
    assert.equal((await ok(read, { id: codeId })).result.discount.__typename, "DiscountCodeBasic");
    assert.equal((await ok(read, { id })).result.discount.asyncUsageCount, 4);
    const nodes = await ok("query($ids:[ID!]!) { result:nodes(ids:$ids) { id __typename } }", { ids: [id, codeId] });
    assert.deepEqual(nodes.result, [{ id, __typename: "DiscountAutomaticNode" }, { id: codeId, __typename: "DiscountCodeNode" }]);
    assert.deepEqual((await ok(page, { q: "tag:VIP" })).result.nodes, []);
    assert.equal((await ok(count, { q: "tag_not:VIP" })).result.count, (await ok(count, {})).result.count);
    const chronological = (await ok(page, { q, key: "CREATED_AT", first: 1 })).result;
    assert.equal(chronological.nodes[0].id, id);
    assert.equal((await ok(page, { q, key: "CREATED_AT", after: chronological.pageInfo.endCursor })).result.nodes[0].id, codeId);
    assert.equal((await ok(count, { q: "title:week* created_at:>2000-01-01 updated_at:<2100-01-01" })).result.count, 2);
    for (const args of [{ key: "RELEVANCE" }, { q: "unsupported:VIP" }, { q: "starts_at:nope" }, { key: "ID", after: first.pageInfo.endCursor }]) {
      assert.equal((await call(page, args)).errors?.[0].extensions.code, "BAD_USER_INPUT");
    }
  });

  test("apps require discount scopes and stale approvals cannot delete a newer revision", async () => {
    const id = await make({ title: "Private" });
    const outsider = await tokenWith(["read_products"]);
    for (const query of [read, page, count]) {
      assert.equal((await call(query, { id }, outsider)).errors?.[0].extensions.code, "ACCESS_DENIED");
    }
    const reader = await tokenWith(["read_discounts"]);
    assert.equal((await call(read, { id }, reader)).result.id, id);
    for (const op of [create, update, activate, deactivate, remove]) {
      assert.equal((await call(op, { id, input: base }, reader)).errors?.[0].extensions.code, "ACCESS_DENIED");
    }
    const writer = await tokenWith(["write_discounts"]);
    const pending = await call(remove, { id }, writer);
    assert.equal(pending.result.userErrors[0].code, "PENDING_APPROVAL");
    assert.ok(pending.request);
    await ok(update, { id, input: { title: "Keep" } });
    const approval = await w.admin(`/approvals/${pending.request}/approve`);
    assert.equal(approval.status, 200);
    const [ledger] = await w.t.db.select().from(govRequests).where(eq(govRequests.id, pending.request));
    assert.equal(ledger.status, "failed");
    assert.equal((await native(id)).title, "Keep");
  });

  test("native combined minimums remain intact through generic reads, edits and deactivation", async () => {
    for (const method of ["automatic", "code"]) {
      const created = await w.admin("/discounts", {
        method, ...(method === "code" && { code: "COMBINED" }), title: "Combined", kind: "percentage",
        percentOff: "10", minQuantity: 2, minSubtotalMinor: "3500", currency: "CAD",
      });
      assert.equal(created.status, 201);
      const auto = method === "automatic";
      const id = adminGid(auto ? "DiscountAutomaticNode" : "DiscountCodeNode", (await created.json() as Json).id);
      const basic = auto ? "DiscountAutomaticBasic" : "DiscountCodeBasic";
      const query = `query($id: ID!) { result: discountNode(id:$id) { discount { ... on ${basic} {
        title minimumRequirement { __typename }
      } } } }`;
      const readback = await call(query, { id });
      assert.deepEqual(readback.result.discount, { title: "Combined", minimumRequirement: null });
      assert.equal(readback.errors[0].extensions.code, "UNSUPPORTED_DISCOUNT_MINIMUM_REQUIREMENT");
      assert.deepEqual(readback.errors[0].path, ["result", "discount", "minimumRequirement"]);

      const argument = auto ? "automaticBasicDiscount" : "basicCodeDiscount";
      const op = auto ? "discountAutomaticBasicUpdate" : "discountCodeBasicUpdate";
      const patch = `mutation($id:ID!, $input:${basic}Input!) { result: ${op}(id:$id, ${argument}:$input) { ${errors} } }`;
      const before = await native(id);
      for (const minimumRequirement of [null, { quantity: { greaterThanOrEqualToQuantity: "2" } }, { subtotal: { greaterThanOrEqualToSubtotal: "35" } }]) {
        const denied = await call(patch, { id, input: { title: "Rejected", minimumRequirement } });
        assert.deepEqual(denied.result.userErrors[0].field, [argument, "minimumRequirement"]);
        assert.equal(denied.request, null);
      }
      assert.deepEqual(await native(id), before);
      await ok(patch, { id, input: { title: "Renamed" } });
      const pause = auto ? "discountAutomaticDeactivate" : "discountCodeDeactivate";
      await ok(`mutation($id:ID!) { result: ${pause}(id:$id) { ${errors} } }`, { id });
      const saved = await native(id);
      assert.equal(saved.active, false);
      assert.equal(saved.title, "Renamed");
      assert.equal(saved.minSubtotalMinor, "3500");
      assert.equal(saved.minQuantity, 2);
    }
  });
});
