import assert from "node:assert/strict";
import { test } from "node:test";
import { describeError } from "./log.ts";

test("Postgres errors keep constraint metadata without row details, including in causes", () => {
  const metadata = { code: "23514", table: "cm__shops", constraint: "valid_shop" };
  const cause = Object.assign(new Error("constraint violated"), metadata, {
    detail: "Failing row contains (key_sha256_secret, 123 Main St, +15551234567)",
  });
  const result = describeError(new Error("write failed", { cause }));
  const { code, table, constraint } = result.cause as typeof metadata;
  assert.deepEqual({ code, table, constraint }, metadata);
  assert.doesNotMatch(JSON.stringify(result), /"detail"|key_sha256_secret|123 Main St|15551234567/);
});
