// Pure unit tests for Admin GraphQL schema, GIDs, pagination, search syntax, and cost throttling.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parse, validateSchema } from "graphql";
import { adminMutationResolvers, adminQueryResolvers, loadAdminGraphqlSchema } from "./schema.ts";
import { actualCostOf, CostThrottle, requestedCostOf } from "./cost.ts";
import { adminGid, derivedLegacyId, inventoryLevelGid, parseAdminGid, parseInventoryLevelGid, parseMoneyToMinor, parseTypedGid, slugifyHandle, weightToGrams } from "./gids.ts";
import { paginate } from "./paging.ts";
import { evalSearch, matchDate, matchNumber, matchTag, matchText, parseSearchQuery } from "./search.ts";

describe("generated Admin GraphQL schema", () => {
  const schema = loadAdminGraphqlSchema();

  test("passes full GraphQL schema validation with zero errors", () => {
    assert.deepEqual(validateSchema(schema), []);
  });

  test("exposes all required queries and mutations and excludes unsupported root fields", () => {
    const q = Object.keys(schema.getQueryType()!.getFields());
    for (const required of ["shop", "products", "product", "collections", "orders", "order", "customers", "customer", "inventoryItems", "locations", "node"]) {
      assert.ok(q.includes(required), `missing query ${required}`);
    }
    assert.ok(q.includes("draftOrders"), "draft orders are available to authorized callers");
    assert.equal(q.includes("themes"), false, "unsupported root query must be pruned");

    const m = Object.keys(schema.getMutationType()!.getFields());
    assert.deepEqual(Object.keys(adminQueryResolvers).sort(), [...q].sort());
    assert.deepEqual(Object.keys(adminMutationResolvers).sort(), [...m].sort());
    for (const required of [
      "productCreate", "productUpdate", "productVariantsBulkUpdate", "inventorySetQuantities",
      "tagsAdd", "tagsRemove", "orderUpdate", "refundCreate", "fulfillmentCreate",
    ]) {
      assert.ok(m.includes(required), `missing mutation ${required}`);
    }
  });
});

describe("GID and money helpers", () => {
  test("encodes and parses numeric, UUID, and InventoryLevel GIDs", () => {
    assert.equal(adminGid("Product", 100n), "gid://shopify/Product/100");
    assert.deepEqual(parseTypedGid("gid://shopify/Product/100", "Product"), { kind: "legacy", legacyId: 100n });
    const uuid = "0192f8b6-0000-7000-8000-0000000000aa";
    assert.deepEqual(parseTypedGid(`gid://shopify/Location/${uuid.toUpperCase()}`, "Location"), { kind: "uuid", id: uuid });
    assert.equal(parseTypedGid("gid://shopify/Order/100", "Product"), null);
    assert.equal(parseAdminGid("not-a-gid"), null);

    const lvl = inventoryLevelGid(uuid, 42n);
    assert.deepEqual(parseInventoryLevelGid(lvl), { locationId: uuid, itemLegacyId: 42n });
    assert.match(derivedLegacyId(uuid), /^\d+$/);
    assert.equal(derivedLegacyId(uuid), derivedLegacyId(uuid.toUpperCase()));
  });

  test("parses Shopify Money scalars into exact integer minor units", () => {
    assert.equal(parseMoneyToMinor("19.99", "USD"), 1999n);
    assert.equal(parseMoneyToMinor("40", "USD"), 4000n);
    assert.equal(parseMoneyToMinor("12.5", "USD"), 1250n);
    assert.equal(parseMoneyToMinor("500", "JPY"), 500n);
    assert.equal(parseMoneyToMinor("500.5", "JPY"), null);
    assert.equal(parseMoneyToMinor("-1.00", "USD"), -100n);
    assert.equal(parseMoneyToMinor("abc", "USD"), null);
  });

  test("slugifies handles and converts weights to grams", () => {
    assert.equal(slugifyHandle("Black Sunglasses (2026)!"), "black-sunglasses-2026");
    assert.equal(slugifyHandle("   "), "product");
    assert.equal(weightToGrams(1.5, "KILOGRAMS"), 1500);
    assert.equal(weightToGrams(1, "POUNDS"), 454);
  });
});

describe("cursor pagination", () => {
  const items = ["a", "b", "c", "d", "e"];

  test("pages forward and backward with opaque cursors", () => {
    const p1 = paginate("Item", items, (x) => x, { first: 2 });
    assert.deepEqual(p1.nodes, ["a", "b"]);
    assert.equal(p1.pageInfo.hasNextPage, true);
    assert.equal(p1.pageInfo.hasPreviousPage, false);

    const p2 = paginate("Item", items, (x) => x, { first: 2, after: p1.pageInfo.endCursor });
    assert.deepEqual(p2.nodes, ["c", "d"]);
    assert.equal(p2.pageInfo.hasNextPage, true);
    assert.equal(p2.pageInfo.hasPreviousPage, true);

    const prev = paginate("Item", items, (x) => x, { last: 2, before: p2.pageInfo.endCursor });
    assert.deepEqual(prev.nodes, ["b", "c"]);
    assert.equal(prev.pageInfo.hasNextPage, true);
    assert.equal(prev.pageInfo.hasPreviousPage, true);

    const rev = paginate("Item", items, (x) => x, { first: 2, reverse: true });
    assert.deepEqual(rev.nodes, ["e", "d"]);
  });

  test("rejects negative sizes, sizes above 250, and mismatched cursors", () => {
    assert.throws(() => paginate("Item", items, (x) => x, { first: -1 }), /between 0 and 250/);
    assert.throws(() => paginate("Item", items, (x) => x, { first: 251 }), /between 0 and 250/);
    const other = paginate("Other", items, (x) => x, { first: 1 });
    assert.throws(() => paginate("Item", items, (x) => x, { after: other.pageInfo.endCursor }), /Invalid cursor/);
  });
});

describe("Shopify search query parser", () => {
  type Row = { title: string; status: string; tags: string[]; count: number; createdAt: Date };
  const rows: Row[] = [
    { title: "Warm Winter Hoodie", status: "active", tags: ["winter", "featured"], count: 15, createdAt: new Date("2026-06-01T12:00:00Z") },
    { title: "Summer Linen Tee", status: "draft", tags: ["summer"], count: 3, createdAt: new Date("2026-09-15T12:00:00Z") },
    { title: "Winter Cap", status: "archived", tags: ["winter", "clearance"], count: 0, createdAt: new Date("2026-10-01T12:00:00Z") },
  ];
  const filter = (q: string) => {
    const ast = parseSearchQuery(q);
    return rows.filter((r) => evalSearch(
      ast,
      r,
      (item, field, op, value, prefix) => {
        if (field === "status") return matchText(item.status, value, prefix, true);
        if (field === "tag") return matchTag(item.tags, value, prefix);
        if (field === "title") return matchText(item.title, value, prefix);
        if (field === "inventory_total") return matchNumber(item.count, op, value);
        if (field === "created_at") return matchDate(item.createdAt, op, value);
        return false;
      },
      (item, value, prefix) => matchText(item.title, value, prefix) || matchTag(item.tags, value, prefix),
    )).map((r) => r.title);
  };

  test("handles field filters, negation, AND/OR, parentheses, wildcards, quotes, numbers and dates", () => {
    assert.deepEqual(filter("status:active"), ["Warm Winter Hoodie"]);
    assert.deepEqual(filter("tag:winter -status:archived"), ["Warm Winter Hoodie"]);
    assert.deepEqual(filter("status:active OR status:draft"), ["Warm Winter Hoodie", "Summer Linen Tee"]);
    assert.deepEqual(filter("(status:active OR status:archived) AND tag:winter"), ["Warm Winter Hoodie", "Winter Cap"]);
    assert.deepEqual(filter('title:"Winter Hoodie"'), ["Warm Winter Hoodie"]);
    assert.deepEqual(filter("win*"), ["Warm Winter Hoodie", "Winter Cap"]);
    assert.deepEqual(filter("inventory_total:>=3"), ["Warm Winter Hoodie", "Summer Linen Tee"]);
    assert.deepEqual(filter("created_at:>=2026-09-01"), ["Summer Linen Tee", "Winter Cap"]);
    assert.deepEqual(filter("NOT tag:winter"), ["Summer Linen Tee"]);
  });
});

describe("Admin GraphQL cost model and leaky bucket", () => {
  test("a page size left to the variable's default is charged as that size", () => {
    const schema = loadAdminGraphqlSchema();
    const cost = (query: string, variables: Record<string, unknown>) => requestedCostOf(schema, parse(query), null, variables);
    const literal = cost("{ products(first: 250) { nodes { id } } }", {});
    const byDefault = "query($n: Int = 250) { products(first: $n) { nodes { id } } }";
    assert.equal(cost(byDefault, {}), literal);
    // A value given wins over the default, and an explicit null asks for no size, as it does with none declared.
    assert.equal(cost(byDefault, { n: 3 }), cost("{ products(first: 3) { nodes { id } } }", {}));
    assert.equal(cost(byDefault, { n: null }), cost("{ products { nodes { id } } }", {}));
    assert.equal(cost("query($n: Int = 7) { products(last: $n) { nodes { id } } }", {}), cost("{ products(last: 7) { nodes { id } } }", {}));
  });

  const schema = loadAdminGraphqlSchema();

  test("estimates requested cost, computes actual cost, refunds unused points, and throttles when exhausted", () => {
    const doc = parse("{ products(first: 20) { edges { node { id title } } } }");
    const requested = requestedCostOf(schema, doc, null, {});
    assert.equal(requested, 22); // 2 + 20 * 1

    const actual = actualCostOf(schema, doc, null, { products: { edges: [{ node: { id: "1", title: "A" } }, { node: { id: "2", title: "B" } }] } }, requested);
    assert.equal(actual, 4); // 2 + 2 * 1

    let now = 1000;
    const throttle = new CostThrottle({ maximumAvailable: 30, restoreRate: 10, maxSingleQueryCost: 25, now: () => now });
    assert.equal(throttle.tryConsume("k", requested).ok, true);
    const ext = throttle.finish("k", requested, actual);
    assert.deepEqual(ext, {
      requestedQueryCost: 22,
      actualQueryCost: 4,
      throttleStatus: { maximumAvailable: 30, currentlyAvailable: 26, restoreRate: 10 },
    });

    // Next call asking 25 succeeds (26 -> 1), then another asking 10 is throttled until clock advances.
    assert.equal(throttle.tryConsume("k", 25).ok, true);
    throttle.finish("k", 25, 25);
    const blocked = throttle.tryConsume("k", 10);
    assert.equal(blocked.ok, false);
    if (!blocked.ok) {
      assert.equal(blocked.code, "THROTTLED");
      assert.equal(blocked.cost.actualQueryCost, null);
      assert.equal(blocked.cost.throttleStatus.currentlyAvailable, 1);
    }

    // Advance 1 second (+10 restored -> 11 available), now 10 succeeds.
    now += 1000;
    assert.equal(throttle.tryConsume("k", 10).ok, true);

    // Over single-query cap is rejected with MAX_COST_EXCEEDED without draining bucket.
    const tooBig = throttle.tryConsume("k", 26);
    assert.equal(tooBig.ok, false);
    if (!tooBig.ok) assert.equal(tooBig.code, "MAX_COST_EXCEEDED");
  });

  test("mutations cost 10 plus selection cost, fragments inside connections are charged, and unknown operationName stays bounded", () => {
    const doc = parse('mutation { tagsAdd(id: "gid://shopify/Product/1", tags: ["a"]) { node { id } userErrors { field message } } }');
    const cost = requestedCostOf(schema, doc, null, {});
    assert.equal(cost, 12); // 10 (mutation) + 1 (node) + 1 (userErrors)

    const fragDoc = parse(`
      fragment EdgeFields on ProductEdge { node { id title } }
      fragment ConnFields on ProductConnection { edges { ...EdgeFields } }
      query { products(first: 10) { ...ConnFields } }
    `);
    const reqFrag = requestedCostOf(schema, fragDoc, null, {});
    assert.equal(reqFrag, 12); // 2 + 10 * 1
    const actFrag = actualCostOf(schema, fragDoc, null, {
      products: { edges: [{ node: { id: "1", title: "A" } }, { node: { id: "2", title: "B" } }, { node: { id: "3", title: "C" } }] },
    }, reqFrag);
    assert.equal(actFrag, 5); // 2 + 3 * 1 (not bypassed down to 2)

    const unknownOp = requestedCostOf(schema, doc, "DoesNotExist", {});
    assert.equal(unknownOp, 0);
    assert.equal(actualCostOf(schema, doc, "DoesNotExist", {}, unknownOp), 0);
  });
});
