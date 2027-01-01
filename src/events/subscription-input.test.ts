import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { refuseDestinationChange, subscriptionInput, subscriptionPatch, SubscriptionInvalid } from "./webhooks.ts";

test("subscription input accepts Shopify uri and retains the callbackUrl alias", () => {
  const uri = "https://hooks.example.com/orders";
  for (const destination of [{ uri }, { callbackUrl: uri }]) {
    const input = subscriptionInput({ topic: "ORDERS_CREATE", webhookSubscription: destination }, { allowInsecure: false });
    assert.equal(input.callbackUrl, uri);
  }
});

test("subscriptionPatch accepts Shopify uri with callbackUrl fallback and reports field errors accurately", () => {
  const uri = "https://hooks.example.com/orders-v2";
  const current = { includeFields: [], filter: null };
  assert.equal(subscriptionPatch("orders/create", { uri }, { allowInsecure: false }, current).callbackUrl, uri);
  assert.equal(subscriptionPatch("orders/create", { callbackUrl: uri }, { allowInsecure: false }, current).callbackUrl, uri);
  assert.equal(
    subscriptionPatch("orders/create", { uri, callbackUrl: "https://ignored.example.com/old" }, { allowInsecure: false }, current).callbackUrl,
    uri,
  );
  assert.throws(
    () => subscriptionPatch("orders/create", { uri: "http://insecure.example.com" }, { allowInsecure: false }, current),
    (err: unknown) => err instanceof SubscriptionInvalid && err.userErrors?.[0]?.field?.join(".") === "webhookSubscription.uri" && /\buri\b/.test(err.message),
  );
  assert.throws(
    () => subscriptionPatch("orders/create", { callbackUrl: "http://insecure.example.com" }, { allowInsecure: false }, current),
    (err: unknown) => err instanceof SubscriptionInvalid && err.userErrors?.[0]?.field?.join(".") === "webhookSubscription.callbackUrl",
  );
});

test("refuseDestinationChange blocks uri changes identically to callbackUrl for non-PII callers", () => {
  const row = { personalData: true, filter: null, installationId: null };
  assert.throws(
    () => refuseDestinationChange(row, { uri: "https://attacker.example/hook" }, false),
    (err: unknown) => err instanceof SubscriptionInvalid && err.status === 403 && err.userErrors?.[0]?.code === "ACCESS_DENIED",
  );
  assert.throws(
    () => refuseDestinationChange(row, { callbackUrl: "https://attacker.example/hook" }, false),
    (err: unknown) => err instanceof SubscriptionInvalid && err.status === 403 && err.userErrors?.[0]?.code === "ACCESS_DENIED",
  );
  assert.doesNotThrow(() => refuseDestinationChange(row, { uri: "https://owner.example/hook" }, true));
});

test("webhooks and shopify renderers defer @vercel/functions and Intl.DisplayNames at import time", () => {
  const script = `
    const displayNamesStacks = [];
    const Orig = Intl.DisplayNames;
    Intl.DisplayNames = class extends Orig {
      constructor(...args) {
        displayNamesStacks.push(new Error("Intl.DisplayNames").stack ?? "");
        super(...args);
      }
    };
    const loaded = [];
    const { registerHooks } = await import("node:module");
    registerHooks({
      resolve(specifier, context, nextResolve) {
        loaded.push(specifier);
        return nextResolve(specifier, context);
      },
    });
    await import("./src/events/shopify/catalog.ts");
    await import("./src/events/shopify/accounts.ts");
    await import("./src/events/webhooks.ts");
    const eventStacks = displayNamesStacks.filter((s) => s.includes("src/events/"));
    if (eventStacks.length !== 0) {
      throw new Error("eager Intl.DisplayNames in src/events/: " + eventStacks.join("\\n---\\n"));
    }
    if (loaded.some((s) => s.includes("@vercel/functions"))) {
      throw new Error("eager @vercel/functions loaded when VERCEL is unset");
    }
  `;
  const env = { ...process.env };
  delete env.VERCEL;
  execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: process.cwd(),
    env,
    stdio: "pipe",
  });
});
