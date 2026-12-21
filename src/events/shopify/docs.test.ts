// docs/webhooks.md is generated; it must be what the code says today.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { renderWebhookDoc } from "./docs.ts";

test("docs/webhooks.md is up to date (run node scripts/shopify-webhooks/generate-docs.ts)", () => {
  assert.equal(readFileSync(new URL("../../../docs/webhooks.md", import.meta.url), "utf8"), renderWebhookDoc());
});
