import assert from "node:assert/strict";
import { test } from "node:test";
import { releaseInput } from "./holds.ts";

test("releaseInput accepts only correctly typed hold IDs in either namespace or a bare UUID", () => {
  const uuid = "0190a8f2-7c3e-7b1a-9d2e-4f5a6b7c8d9e";
  const holdIds = ["gid://archway/FulfillmentHold/42", "gid://shopify/FulfillmentHold/43", uuid];
  assert.deepEqual(releaseInput({ holdIds }).holdIds, ["42", "43", uuid]);
  for (const id of [
    "gid://evil/FulfillmentHold/42", "gid://Archway/FulfillmentHold/42", "gid://archway/FulfillmentOrder/42",
    "gid://archway/FulfillmentHold/../42", "gid://archway/gid://shopify/FulfillmentHold/42",
  ]) assert.throws(() => releaseInput({ holdIds: [id] }), /UUID/i);
});
