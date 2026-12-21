import assert from "node:assert/strict";
import { test } from "node:test";
import { assertDistinctEnums, EVENT_CATALOGUE, topicFrom } from "./catalogue.ts";

test("a topic whose GraphQL enum spelling is already taken is refused", () => {
  // `inventory/levels_update` and Shopify's `inventory_levels/update` are both INVENTORY_LEVELS_UPDATE.
  assert.throws(() => assertDistinctEnums([...Object.keys(EVENT_CATALOGUE), "inventory/levels_update"]), /INVENTORY_LEVELS_UPDATE/);
  assert.doesNotThrow(() => assertDistinctEnums(Object.keys(EVENT_CATALOGUE)));
  assert.equal(topicFrom("INVENTORY_LEVELS_UPDATE"), "inventory_levels/update");
});
