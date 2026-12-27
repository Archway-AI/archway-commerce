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

test("Function UI settings normalize partial paths without changing execution configuration", () => {
  const defaults = install(null);
  assert.equal(defaults.description, null);
  assert.deepEqual(defaults.ui, { enableCreate: true, paths: { create: "/", details: "/" } });
  const custom = installFunctionInput({
    handle: "fn", title: "Fn", inputQuery: "query { cart { lines { id } } }", wasmBase64,
    description: "Member pricing",
    configuration: { percentOff: 10 },
    ui: { enableCreate: false, paths: { details: "/vip%20pricing/:id?tab=edit" } },
  });
  assert.equal(custom.description, "Member pricing");
  assert.deepEqual(custom.ui, { enableCreate: false, paths: { create: "/", details: "/vip%20pricing/:id?tab=edit" } });
  assert.deepEqual(custom.configuration, { percentOff: 10 });
});

test("Function UI errors identify invalid metadata, unsupported options, and unsafe nested paths", () => {
  const reject = (metadata: Record<string, unknown>, path: string) => {
    assert.throws(() => installFunctionInput({
      handle: "fn", title: "Fn", inputQuery: "query { cart { lines { id } } }", wasmBase64, ...metadata,
    }), (error: unknown) => {
      assert.ok(error instanceof WriteError);
      assert.equal(error.status, 400);
      assert.deepEqual(error.userErrors?.map(e => [e.field, e.code]), [[path.split("."), "INVALID"]]);
      return true;
    }, JSON.stringify(metadata));
  };
  reject({ description: "bad\0description" }, "description");
  reject({ ui: null }, "ui");
  reject({ ui: { handle: "unsupported" } }, "ui.handle");
  reject({ ui: { enableCreate: "false" } }, "ui.enableCreate");
  reject({ ui: { paths: [] } }, "ui.paths");
  reject({ ui: { paths: { createPath: "/create" } } }, "ui.paths.createPath");
  reject({ ui: { paths: { create: "/create/:id" } } }, "ui.paths.create");
  for (const details of [
    null, 2, "", "relative", "https://app.example", "//app.example", "/\\app.example",
    "/foo/..", "/./a", "/a/.%2e?b", "/a/%2Fetc", "/%5Cevil", "/%252f", "/%00",
    "/%0d%0a", "/line\nbreak", "/stray%", "/#anchor", "/%3Aid",
  ]) {
    reject({ ui: { paths: { details } } }, "ui.paths.details");
  }
});
