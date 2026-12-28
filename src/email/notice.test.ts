import { test } from "node:test";
import assert from "node:assert/strict";
import { renderNotice } from "./templates.ts";

test("a delivery notice keeps its message, escaped store name and original links", () => {
  const message = renderNotice("Field & Co", "Delivery failed", ["Fix the address.", "Check <events> again."]);
  assert.equal(message.subject, "Delivery failed");
  assert.equal(message.text, "Field & Co\n\nDelivery failed\n\nFix the address.\n\nCheck <events> again.");
  assert.match(message.html, /<footer[^>]*>Field &amp; Co<\/footer>/);
  assert.match(message.html, /Check &lt;events&gt; again/);
  assert.doesNotMatch(message.html, /<a href/);
});
