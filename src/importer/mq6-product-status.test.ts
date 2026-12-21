// An unlisted product comes back unlisted from a product CSV or a bulk export, and a
// status the engine does not know is imported as a draft, never as active (the most visible state).
import assert from "node:assert/strict";
import { test } from "node:test";
import { readBulkJsonl } from "./bulk.ts";
import { emptyDrafts } from "./model.ts";
import { readProductsCsv } from "./shopify-csv.ts";

test("product CSV: Status unlisted stays unlisted, an unknown Status is a draft, and the older Published column still decides when Status is blank", () => {
  const csv = ["Handle,Title,Status,Published,Variant Price",
    "hidden,Hidden,unlisted,TRUE,10.00", "odd,Odd,some-new-status,TRUE,10.00", "live,Live,active,TRUE,10.00", "old-off,Old off,,FALSE,10.00", "old-on,Old on,,TRUE,10.00"].join("\n");
  const into = emptyDrafts();
  readProductsCsv(csv, "USD", into);
  assert.deepEqual(into.products.map((p) => [p.handle, p.status]), [["hidden", "unlisted"], ["odd", "draft"], ["live", "active"], ["old-off", "draft"], ["old-on", "active"]]);
});

test("bulk export: UNLISTED stays unlisted, an unknown status is a draft, and a missing one is active", () => {
  const line = (id: number, handle: string, status?: string) => JSON.stringify({ __typename: "Product", id: `gid://shopify/Product/${id}`, handle, title: handle, ...(status ? { status } : {}) });
  const into = emptyDrafts();
  readBulkJsonl([line(1, "hidden", "UNLISTED"), line(2, "odd", "SOMETHING_NEW"), line(3, "plain")].join("\n"), "USD", into);
  assert.deepEqual(into.products.map((p) => [p.handle, p.status]), [["hidden", "unlisted"], ["odd", "draft"], ["plain", "active"]]);
});
