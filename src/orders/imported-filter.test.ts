import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { operatorManifest } from "../events/manifest.ts";
import { isImportedOrder, refuseImported } from "./common.ts";
import { orderListFilters, OrderQueryError } from "./queries.ts";

const queryOf = (params: Record<string, string>) => (name: string) => params[name];

describe("orders imported filter — pure checks", () => {
  test("an order with a source is imported and read-only", () => {
    assert.equal(isImportedOrder({ source: "shopify" }), true);
    assert.equal(isImportedOrder({ source: null }), false);
    assert.throws(() => refuseImported({ source: "shopify" }), /read-only/);
    assert.doesNotThrow(() => refuseImported({ source: null }));
  });

  test("orderListFilters parses imported=true|false, leaves omitted as null, and refuses unknown values with 400", () => {
    assert.equal(orderListFilters(queryOf({}), true).imported, null);
    assert.equal(orderListFilters(queryOf({ imported: "" }), true).imported, null);
    assert.equal(orderListFilters(queryOf({ imported: "false" }), true).imported, false);
    assert.equal(orderListFilters(queryOf({ imported: "true" }), true).imported, true);

    for (const bad of ["bogus", "yes", "no", "1", "0", "shopify", "TRUE"]) {
      assert.throws(
        () => orderListFilters(queryOf({ imported: bad }), true),
        (err: unknown) => err instanceof OrderQueryError && err.status === 400 && /imported must be one of true, false/.test(err.message),
        bad,
      );
    }
  });

  test("operator manifest documents the imported filter on orders_list", () => {
    const read = operatorManifest("/admin/v1/orgs/{orgId}").reads.find((r) => r.tool === "orders_list");
    assert.ok(read);
    assert.match(read.summary, /imported \(true, false\)/);
  });
});
