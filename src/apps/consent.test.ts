import assert from "node:assert/strict";
import test from "node:test";
import { scopeRow } from "./oauth-routes.ts";

test("owner consent distinguishes read and write access and retains unrecognized scope text", () => {
  assert.match(String(scopeRow("read_orders")), /Orders<.*>View</);
  assert.match(String(scopeRow("write_products")), /Products<.*>View and edit</);
  assert.match(String(scopeRow("custom_<scope>")), /Custom &lt;scope&gt;/);
});
