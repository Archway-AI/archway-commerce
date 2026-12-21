import assert from "node:assert/strict";
import { test } from "node:test";
import { customerInput } from "./input.ts";

test("an imported customer's tags keep control characters; a comma, a NUL or a tag over 255 characters is refused", () => {
  assert.deepEqual(customerInput({ email: "tags@example.com", tags: ["Wholesale\tTier 1", "vip"] }).tags, ["Wholesale\tTier 1", "vip"]);
  assert.deepEqual(customerInput({ email: "tags@example.com", tags: ["x".repeat(255)] }).tags, ["x".repeat(255)]);
  for (const tag of ["a,b", "a\u0000b", "x".repeat(256)]) assert.throws(() => customerInput({ email: "tags@example.com", tags: [tag] }), /tag/, JSON.stringify(tag));
});
