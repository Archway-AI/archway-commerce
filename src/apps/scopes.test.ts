// The scope registry: every handle of Shopify's list, how a scope string is read, what a scope implies and what a staff member's ceiling removes.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { actionNeeds, actionNeedsAll, expand, InvalidScope, parseScopes, satisfies, scopeDef, SCOPES, topicNeeds, userCeiling } from "./scopes.ts";

describe("scopes", () => {
  test("every handle is listed once, with a known support state, and a write scope implies its read scope", () => {
    assert.equal(new Set(SCOPES.map((s) => s.handle)).size, SCOPES.length);
    for (const s of SCOPES) {
      assert.ok(["api", "webhooks", "recorded"].includes(s.support), s.handle);
      assert.ok(s.note.length > 0, `${s.handle} has a note`);
      for (const i of s.implies) assert.ok(scopeDef(i), `${s.handle} implies ${i}, which is not a scope`);
    }
    for (const s of SCOPES.filter((x) => x.handle.startsWith("write_") && scopeDef(`read_${x.handle.slice(6)}`))) assert.ok(s.implies.includes(`read_${s.handle.slice(6)}`), s.handle);
  });

  test("parseScopes takes a comma string or a list, drops blanks and duplicates, and refuses an unknown or removed scope as Shopify does", () => {
    assert.deepEqual(parseScopes("read_products, write_orders,,read_products"), ["read_products", "write_orders"]);
    assert.deepEqual(parseScopes(["read_customers"]), ["read_customers"]);
    assert.throws(() => parseScopes("read_products,read_nothing"), (e) => e instanceof InvalidScope && e.handles[0] === "read_nothing" && /not valid/.test(e.message));
    assert.throws(() => parseScopes("read_price_rules"), InvalidScope);
    assert.throws(() => parseScopes(7), InvalidScope);
  });

  test("expand and satisfies: write_products opens read_products; one of several alternatives is enough; no need is open", () => {
    const granted = expand(["write_products"]);
    assert.ok(granted.has("read_products") && !granted.has("write_orders"));
    assert.ok(satisfies(granted, ["read_products", "read_product_listings"]));
    assert.ok(!satisfies(granted, ["read_orders"]));
    assert.ok(satisfies(new Set(), []));
  });

  test("metafieldsSet needs the scope of every owner type in its batch: write_products for the catalog, write_orders for an order, both for a mix", () => {
    const set = (...ownerTypes: unknown[]) => ({ body: { metafields: ownerTypes.map((ownerType) => ({ ownerType })) } });
    assert.deepEqual(actionNeedsAll("cm.metafield.set", set("PRODUCT", "PRODUCTVARIANT", "COLLECTION")), [["write_products"]]);
    assert.deepEqual(actionNeedsAll("cm.metafield.set", set("ORDER", "ORDER")), [["write_orders"]]);
    assert.deepEqual(actionNeedsAll("cm.metafield.set", set("ORDER", "PRODUCT")), [["write_orders"], ["write_products"]]);
    for (const p of [set("PAGE"), set("ORDER", "SHOP"), set("constructor"), set(), {}]) assert.equal(actionNeedsAll("cm.metafield.set", p), null, JSON.stringify(p));
    assert.deepEqual(actionNeeds("cm.metafield.set", set("ORDER")), ["write_orders"]);
    assert.equal(actionNeeds("cm.metafield.set", set("ORDER", "PRODUCT")), null, "a mix has no single scope that answers it");
    assert.deepEqual(actionNeedsAll("cm.product.bulk_edit"), [["write_products"]]);
    assert.deepEqual(actionNeedsAll("cm.product.create"), [["write_products"]]);
  });

  test("a staff member's ceiling drops owner-only write scopes and keeps the rest; an owner keeps all", () => {
    const granted = new Set(["write_products", "write_discounts", "read_orders", "write_locations"]);
    assert.deepEqual([...userCeiling("owner", granted)].sort(), [...granted].sort());
    assert.deepEqual([...userCeiling("staff", granted)].sort(), ["read_orders", "write_products"]);
  });

  test("webhook topics: an app's own topics are open, a resource needs its read scope, an unknown topic is refused", () => {
    assert.deepEqual(topicNeeds("app/uninstalled"), []);
    assert.deepEqual(topicNeeds("shop/update"), []);
    assert.equal(topicNeeds("shop/redact"), null);
    assert.ok(topicNeeds("products/update")!.includes("read_products"));
    assert.ok(topicNeeds("variants/in_stock")!.includes("read_products"));
    assert.ok(topicNeeds("orders/paid")!.includes("read_orders"));
    assert.equal(topicNeeds("nothing/happens"), null);
  });
});
