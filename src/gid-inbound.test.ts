// GID-DUAL-INBOUND1 (Estate ADR 2026-12-17, GID and compat wire boundary): an inbound GID may be `gid://shopify/<Type>/<id>` or
// `gid://archway/<Type>/<id>`, and both name the same resource. Every other namespace, a malformed segment or a GID of the wrong type is refused as
// before. What Commerce writes back stays `gid://shopify/...`, so a Shopify-compatible client sees no change.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { adminGid, inventoryLevelGid, parseAdminGid, parseInventoryLevelGid, parseTypedGid } from "./admin-graphql/gids.ts";
import { matchId } from "./admin-graphql/search.ts";
import { cartGid, lineGid, lineUuid, parseCartId, variantLegacyId } from "./cart/cart.ts";
import { gid, inboundGid, parseGid } from "./format.ts";

const UUID = "0190a8f2-7c3e-7b1a-9d2e-4f5a6b7c8d9e";
const both = (rest: string) => [`gid://shopify/${rest}`, `gid://archway/${rest}`] as const;

describe("inbound GIDs parse the same in the shopify and archway namespaces", () => {
  test("parseGid", () => {
    for (const rest of ["Product/42", "ProductVariant/9223372036854775807", "Collection/7?from=menu"]) {
      const [shopify, archway] = both(rest);
      assert.ok(parseGid(shopify));
      assert.deepEqual(parseGid(archway), parseGid(shopify));
    }
  });

  test("parseAdminGid, parseTypedGid and parseInventoryLevelGid", () => {
    for (const rest of ["Order/1001", `Location/${UUID}`, `Location/${UUID.toUpperCase()}`, "Product/42?x=1"]) {
      const [shopify, archway] = both(rest);
      assert.ok(parseAdminGid(shopify));
      assert.deepEqual(parseAdminGid(archway), parseAdminGid(shopify));
      assert.deepEqual(parseAdminGid(`  ${archway} `), parseAdminGid(shopify));
    }
    for (const [rest, type] of [["Order/1001", "Order"], [`Location/${UUID}`, "Location"]] as const) {
      const [shopify, archway] = both(rest);
      assert.ok(parseTypedGid(shopify, type));
      assert.deepEqual(parseTypedGid(archway, type), parseTypedGid(shopify, type));
    }
    const [shopify, archway] = both(`InventoryLevel/${UUID}?inventory_item_id=77`);
    assert.deepEqual(parseInventoryLevelGid(archway), parseInventoryLevelGid(shopify));
    assert.deepEqual(parseInventoryLevelGid(archway), { locationId: UUID, itemLegacyId: 77n });
  });

  test("cart, cart line and variant ids", () => {
    const [cartS, cartA] = both("Cart/tok_1?key=k-2");
    assert.deepEqual(parseCartId(cartA), { token: "tok_1", key: "k-2" });
    assert.deepEqual(parseCartId(cartA), parseCartId(cartS));
    const [lineS, lineA] = both(`CartLine/${UUID}?cart=tok_1`);
    assert.equal(lineUuid(lineA, "tok_1"), UUID);
    assert.equal(lineUuid(lineA, "tok_1"), lineUuid(lineS, "tok_1"));
    assert.equal(lineUuid(lineA, "other-cart"), undefined, "a line of another cart is still refused");
    const [variantS, variantA] = both("ProductVariant/12");
    assert.equal(variantLegacyId(variantA), "12");
    assert.equal(variantLegacyId(variantA), variantLegacyId(variantS));
  });
});

describe("inbound GIDs still fail closed", () => {
  const refused = [
    "gid://evil/Product/42", "gid://Archway/Product/42", "gid://ARCHWAY/Product/42", "gid://archwayx/Product/42", "gid://archway-shopify/Product/42",
    "gid://archway/Product/", "gid://archway//42", "gid://archway/Product", "gid://archway/Pro-duct/42", "gid://archway/Product/42/43",
    "gid://archway/Product/../42", "gid://archway/Product/abc", "gid:/archway/Product/42", "archway/Product/42", " gid://evil/Product/42", "",
  ];

  test("unknown namespaces and malformed segments", () => {
    for (const value of refused) {
      assert.equal(parseGid(value), null, value);
      assert.equal(parseAdminGid(value), null, value);
      assert.equal(parseTypedGid(value, "Product"), null, value);
    }
    assert.equal(parseCartId("gid://evil/Cart/tok?key=k"), null);
    assert.equal(parseCartId("gid://archway/Cart/tok"), null);
    assert.equal(lineUuid(`gid://Shopify/CartLine/${UUID}?cart=tok`, "tok"), undefined);
    assert.equal(lineUuid(`gid://evil/CartLine/${UUID}?cart=tok`, "tok"), undefined);
    assert.equal(variantLegacyId("gid://evil/ProductVariant/12"), null);
    assert.equal(variantLegacyId("gid://archway/ProductVariant/0"), null);
    assert.equal(variantLegacyId("gid://archway/ProductVariant/9223372036854775808"), null);
  });

  test("a GID of the wrong type", () => {
    assert.equal(parseTypedGid("gid://archway/Product/42", "Order"), null);
    assert.equal(parseInventoryLevelGid(`gid://archway/Location/${UUID}?inventory_item_id=77`), null);
    assert.equal(variantLegacyId("gid://archway/Product/12"), null);
    assert.equal(parseCartId("gid://archway/CartLine/tok?key=k"), null);
  });

  test("only the exact archway prefix is respelled", () => {
    assert.equal(inboundGid("gid://archway/Product/1"), "gid://shopify/Product/1");
    for (const value of ["gid://shopify/Product/1", "gid://evil/Product/1", "gid://Archway/Product/1", "x gid://archway/Product/1"]) assert.equal(inboundGid(value), value);
  });
});

describe("outbound GIDs stay in the shopify namespace", () => {
  test("serializers write gid://shopify/ whatever namespace came in", () => {
    const parsed = parseGid("gid://archway/Product/42")!;
    const out = [
      gid(parsed.type, parsed.id), adminGid("Order", 1001), adminGid("Location", UUID), inventoryLevelGid(UUID, 77),
      cartGid({ token: "tok_1", key: "k-2" }), lineGid("tok_1", UUID),
    ];
    assert.deepEqual(out.map((value) => value.slice(0, 14)), Array(out.length).fill("gid://shopify/"));
    assert.ok(out.every((value) => !value.includes("archway")));
    assert.equal(gid(parsed.type, parsed.id), "gid://shopify/Product/42");
  });
});

test("Admin search checks the namespace and resource type before matching the ID", () => {
  for (const id of ["42", ...both("Order/42"), ...both(`Order/${UUID}`)]) assert.ok(matchId(42n, UUID, id, "Order"));
  for (const id of ["gid://evil/Order/42", "gid://archway/Product/42", "gid://shopify/Order/../42", "gid://archway/gid://shopify/Order/42"]) {
    assert.equal(matchId(42n, UUID, id, "Order"), false);
  }
});
