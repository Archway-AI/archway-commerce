// The environment tag: how a server names itself, which Stripe objects it treats as foreign, and which ones the reconcile script compares.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkoutDepsFromEnv } from "./config.ts";
import { environmentName, environmentTag, foreignTag, hostOf, tagMetadata, taggedFor } from "./environment.ts";

describe("environment tag", () => {
  test("ARCHWAY_ENV wins, then Vercel's environment, then local", () => {
    assert.equal(environmentName({ ARCHWAY_ENV: "staging", VERCEL_ENV: "production" }), "staging");
    assert.equal(environmentName({ ARCHWAY_ENV: "  ", VERCEL_ENV: "production" }), "production");
    assert.equal(environmentName({ VERCEL_ENV: "production" }), "production");
    assert.equal(environmentName({ VERCEL_ENV: "preview" }), "preview");
    assert.equal(environmentName({ VERCEL_ENV: "development" }), "local");
    assert.equal(environmentName({}), "local");
  });

  test("the host is the public URL's host with its port, in lower case", () => {
    assert.equal(hostOf("http://127.0.0.1:4618"), "127.0.0.1:4618");
    assert.equal(hostOf("https://Commerce-Preview.Vercel.app"), "commerce-preview.vercel.app");
    assert.equal(hostOf("https://commerce.example.com:443/"), "commerce.example.com");
  });

  test("the settings carry the tag, and the metadata has exactly the two archway keys", () => {
    const deps = checkoutDepsFromEnv({ VERCEL_ENV: "preview", ARCHWAY_PUBLIC_URL: "https://preview.example.com/" });
    assert.deepEqual(deps.tag, { env: "preview", host: "preview.example.com" });
    assert.deepEqual(tagMetadata(deps.tag), { archway_env: "preview", archway_host: "preview.example.com" });
    assert.deepEqual(checkoutDepsFromEnv({}).tag, { env: "local", host: "127.0.0.1:4318" });
    assert.deepEqual(environmentTag({ ARCHWAY_ENV: "qa" }, "http://127.0.0.1:4618"), { env: "qa", host: "127.0.0.1:4618" });
  });

  const here = { env: "preview", host: "preview.example.com" };
  test("an object is foreign when it names another environment or another host", () => {
    assert.match(foreignTag({ archway_env: "local", archway_host: "preview.example.com" }, here) ?? "", /environment local/);
    assert.match(foreignTag({ archway_env: "preview", archway_host: "127.0.0.1:4318" }, here) ?? "", /host 127\.0\.0\.1:4318/);
    assert.match(foreignTag({ archway_env: "production" }, here) ?? "", /environment production/);
  });

  test("an object is ours when the tag matches, or when it has no tag at all", () => {
    assert.equal(foreignTag({ archway_env: "preview", archway_host: "Preview.Example.com" }, here), null);
    assert.equal(foreignTag({ org_id: "x" }, here), null);
    assert.equal(foreignTag({}, here), null);
    assert.equal(foreignTag(null, here), null);
    assert.equal(foreignTag(undefined, here), null);
  });

  test("the reconcile filter keeps tagged objects of one environment, optionally of one host, and drops untagged ones", () => {
    const tagged = { archway_env: "preview", archway_host: "preview.example.com" };
    assert.equal(taggedFor(tagged, "preview"), true);
    assert.equal(taggedFor(tagged, "local"), false);
    assert.equal(taggedFor(tagged, "preview", "preview.example.com"), true);
    assert.equal(taggedFor(tagged, "preview", "other.example.com"), false);
    assert.equal(taggedFor({ org_id: "x" }, "preview"), false);
    assert.equal(taggedFor(undefined, "preview"), false);
  });

  test("a live Stripe key is refused unless ARCHWAY_ALLOW_LIVE_STRIPE=1 says it is meant", () => {
    for (const key of ["sk_live_abc123", "rk_live_abc123"]) {
      assert.throws(() => checkoutDepsFromEnv({ STRIPE_SECRET_KEY: key }), /live Stripe key.*ARCHWAY_ALLOW_LIVE_STRIPE=1/s);
      assert.throws(() => checkoutDepsFromEnv({ STRIPE_SECRET_KEY: key, ARCHWAY_ALLOW_LIVE_STRIPE: "true" }), /ARCHWAY_ALLOW_LIVE_STRIPE=1/, "only the exact value 1");
      assert.ok(checkoutDepsFromEnv({ STRIPE_SECRET_KEY: key, ARCHWAY_ALLOW_LIVE_STRIPE: "1", STOREFRONT_ORIGIN: "https://www.shop.example", ARCHWAY_STOREFRONT_URL: "https://www.shop.example", ARCHWAY_PUBLIC_URL: "https://api.shop.example" }).stripe); // a live deployment also needs the storefront's addresses (src/ops/deployment.ts)
    }
    assert.ok(checkoutDepsFromEnv({ STRIPE_SECRET_KEY: "sk_test_abc123" }).stripe);
    assert.equal(checkoutDepsFromEnv({}).stripe, undefined);
  });

  test("the message never repeats the key", () => {
    assert.throws(() => checkoutDepsFromEnv({ STRIPE_SECRET_KEY: "sk_live_SECRETVALUE" }), (error: Error) => !error.message.includes("SECRETVALUE"));
  });
});
