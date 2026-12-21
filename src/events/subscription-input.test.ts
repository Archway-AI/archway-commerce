import assert from "node:assert/strict";
import { test } from "node:test";
import { subscriptionInput } from "./webhooks.ts";

test("subscription input accepts Shopify uri and retains the callbackUrl alias", () => {
  const uri = "https://hooks.example.com/orders";
  for (const destination of [{ uri }, { callbackUrl: uri }]) {
    const input = subscriptionInput({ topic: "ORDERS_CREATE", webhookSubscription: destination }, { allowInsecure: false });
    assert.equal(input.callbackUrl, uri);
  }
});
