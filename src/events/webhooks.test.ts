import assert from "node:assert/strict";
import { test } from "node:test";
import { mockShop } from "../content/test-support.ts";

test("an empty name clears a named webhook subscription", async (t) => {
  const shop = await mockShop("webhookname", {
    events: { key: "test-webhook-key", allowInsecure: false, shopDomain: "mock.example", inline: false },
  });
  t.after(() => shop.dropAll());
  const created = await shop.admin("POST", "/webhooks", {
    topic: "products/update", webhookSubscription: { callbackUrl: "https://app.example.com/hooks", name: "US East" },
  });
  assert.equal(created.status, 201);
  const path = `/webhooks/${created.json.webhookSubscription.uuid}`;
  const updated = await shop.admin("PATCH", path, { webhookSubscription: { name: "" } });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.webhookSubscription.name, null);
});
