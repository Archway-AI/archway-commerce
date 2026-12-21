import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { visibleLineAttributes } from "./line-attributes.ts";

describe("visibleLineAttributes", () => {
  test("keeps keys without a leading underscore whose value is not blank, in order, duplicates included", () => {
    assert.deepEqual(visibleLineAttributes([
      { key: "Character", value: "Conrad" },
      { key: "_mainCharacter", value: "cm9bld8ve" },
      { key: "Empty", value: "   " },
      { key: "Character", value: "Grandpa" },
      { key: "", value: "no key" },
      { key: "Wrapped for", value: " Conrad " },
    ]), [
      { key: "Character", value: "Conrad" },
      { key: "Character", value: "Grandpa" },
      { key: "Wrapped for", value: " Conrad " },
    ]);
  });

  test("a line with only underscore keys, no attributes or none at all shows nothing", () => {
    assert.deepEqual(visibleLineAttributes([{ key: "_a", value: "1" }, { key: "_", value: "2" }]), []);
    assert.deepEqual(visibleLineAttributes([]), []);
    assert.deepEqual(visibleLineAttributes(undefined), []);
    assert.deepEqual(visibleLineAttributes(null), []);
  });
});
