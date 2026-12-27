import assert from "node:assert/strict";
import { test } from "node:test";
import { EVENT_CATALOGUE } from "../events/catalogue.ts";

test("functions/update is declared Archway-specific: Shopify has no such topic", () => {
  const def = EVENT_CATALOGUE["functions/update"];
  assert.match(def.description, /^Archway-specific \(no Shopify topic\)/);
  assert.deepEqual(def.emittedBy, [
    "cm.function.install",
    "cm.function.enable",
    "cm.function.disable",
    "cm.cart_transform.create",
    "cm.cart_transform.delete",
    "cm.app.install",
    "cm.app.install_source",
    "cm.app.upgrade_source",
    "cm.app.uninstall",
  ]);
});
