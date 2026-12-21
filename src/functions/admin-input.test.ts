// A function's configuration is what its discount.metafield returns. Shopify: "Metafields with values exceeding 10,000 bytes in size
// will not be returned." (https://shopify.dev/docs/api/functions/latest#input-query-limits), so an install stores at most 10,000 bytes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { WriteError } from "../admin/input.ts";
import { installFunctionInput } from "./admin-input.ts";

const wasmBase64 = readFileSync(new URL("../../tests/fixtures/discount-function/discount_function.wasm", import.meta.url)).toString("base64");
const install = (configuration: unknown) => installFunctionInput({ handle: "fn", title: "Fn", inputQuery: "query { cart { lines { id } } }", wasmBase64, configuration });
/** `{"v":"xxx..."}` serialized to exactly `bytes` bytes. */
const configOf = (bytes: number) => ({ v: "x".repeat(bytes - 8) });

test("an install stores a configuration of up to 10,000 bytes and refuses a larger one", () => {
  assert.equal(JSON.stringify(configOf(10_000)).length, 10_000);
  assert.deepEqual(install(configOf(10_000)).configuration, configOf(10_000));
  assert.throws(() => install(configOf(10_001)), (error: unknown) => {
    assert.ok(error instanceof WriteError);
    assert.equal(error.status, 400);
    assert.deepEqual(error.userErrors?.map((e) => [e.field, e.code]), [[["configuration"], "INVALID"]]);
    return true;
  });
});
