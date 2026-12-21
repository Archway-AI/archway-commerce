// The cart's checkoutUrl names the shop's public URL (ARCHWAY_PUBLIC_URL, or the shop's own setting). Only a developer's machine may fall back to
// 127.0.0.1:4318. A deployed environment with no public URL answers an error: a loopback checkout link opened by a shopper goes nowhere.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { shops } from "../db/schema.ts";
import { createApp } from "../server.ts";
import { fakeDeps, FakeStripe, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { settingsFromEnv, useSettingsSource } from "../shop/settings.ts";

const KINDS = ["VERCEL_ENV", "ARCHWAY_ENV", "NODE_ENV", "STRIPE_SECRET_KEY"];

describe("the cart's checkout link", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let app: Awaited<ReturnType<typeof createApp>>;
  let token = "";
  let counter = 0;
  const saved = KINDS.map((name) => [name, process.env[name]] as const);
  let restoreSource = () => {};

  /** Makes the process a deployment of `kind` whose settings come from `env`, for one cartCreate. */
  async function createCart(kind: NodeJS.ProcessEnv, env: NodeJS.ProcessEnv, fields = "id checkoutUrl") {
    for (const name of KINDS) delete process.env[name];
    for (const [name, value] of Object.entries(kind)) if (value !== undefined) process.env[name] = value;
    restoreSource = useSettingsSource(() => settingsFromEnv(env));
    const res = await app.request("/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": token },
      body: JSON.stringify({ query: `mutation($input: CartInput!) { cartCreate(input: $input) { cart { ${fields} } userErrors { message } } }`, variables: { input: { lines: [{ merchandiseId: shop.A.gid, quantity: 1 }] } } }),
    });
    return { text: await res.text() };
  }

  before(async () => { t = await testDatabase("purl"); });
  after(async () => { await t.drop(); });
  beforeEach(async () => {
    shop = await seedShop(t.db, { stockA: 5 });
    token = `storefront-token-for-public-url-tests-${++counter}`;
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(token).digest("hex") }).where(eq(shops.orgId, shop.orgId));
    app = await createApp(t.db, fakeDeps(new FakeStripe()));
  });
  const restore = () => {
    restoreSource();
    for (const [name, value] of saved) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  };

  test("a configured public URL is the link's origin, in any environment", async () => {
    try {
      const { text } = await createCart({ VERCEL_ENV: "production" }, { ARCHWAY_PUBLIC_URL: "https://commerce.shop.example/" });
      const url = JSON.parse(text).data.cartCreate.cart.checkoutUrl as string;
      assert.match(url, /^https:\/\/commerce\.shop\.example\/checkouts\/cn\//);
    } finally { restore(); }
  });

  test("a developer's machine with no public URL still gets the local one", async () => {
    try {
      const { text } = await createCart({}, {});
      assert.match(JSON.parse(text).data.cartCreate.cart.checkoutUrl, /^http:\/\/127\.0\.0\.1:4318\/checkouts\/cn\//);
    } finally { restore(); }
  });

  test("a deployed environment with no public URL answers an error and never a loopback link", async () => {
    const logged: string[] = [];
    const stopLog = setLogSink((line) => { logged.push(line); });
    try {
      for (const kind of [{ VERCEL_ENV: "preview" }, { VERCEL_ENV: "production" }, { ARCHWAY_ENV: "staging" }]) {
        logged.length = 0;
        const { text } = await createCart(kind, {});
        const body = JSON.parse(text);
        // The shopper reads the generic message (src/ops/http.ts keeps config text out of the API); the log line names the setting.
        assert.equal(body.errors?.[0]?.path?.join("."), "cartCreate.cart.checkoutUrl", `${JSON.stringify(kind)}: ${text.slice(0, 300)}`);
        assert.ok(!/127\.0\.0\.1|localhost/.test(text), `${JSON.stringify(kind)} handed out a loopback address: ${text.slice(0, 300)}`);
        assert.ok(logged.some((line) => /ARCHWAY_PUBLIC_URL is not set/.test(line)), `${JSON.stringify(kind)}: the cause is logged`);
      }
    } finally { stopLog(); restore(); }
  });

  test("a deployed environment refuses a loopback public URL as it refuses a missing one", async () => {
    const stopLog = setLogSink(() => {});
    try {
      for (const kind of [{ VERCEL_ENV: "preview" }, { VERCEL_ENV: "production" }, { ARCHWAY_ENV: "staging" }, { ARCHWAY_ENV: "production" }]) {
        for (const url of ["http://localhost:4318", "http://127.0.0.1:4318", "http://[::1]:4318", "https://LOCALHOST"]) {
          const { text } = await createCart(kind, { ARCHWAY_PUBLIC_URL: url });
          const body = JSON.parse(text);
          assert.equal(body.errors?.[0]?.path?.join("."), "cartCreate.cart.checkoutUrl", `${JSON.stringify(kind)} ${url}: ${text.slice(0, 300)}`);
          assert.ok(!/127\.0\.0\.1|localhost|::1/i.test(text), `${JSON.stringify(kind)} ${url} handed out a loopback link: ${text.slice(0, 300)}`);
        }
      }
    } finally { stopLog(); restore(); }
  });

  // #75: a trailing dot, IPv4-mapped IPv6, 0.0.0.0 and the rest of 127/8 all reach this machine; a Vercel deployment is deployed whatever ARCHWAY_ENV says.
  const LOOPBACK_FORMS = ["http://localhost.:4318", "https://shop.localhost.", "http://[::ffff:127.0.0.1]:4318", "http://[::ffff:7f00:1]", "http://0.0.0.0:4318", "http://127.0.0.2", "http://127.255.0.1:4318", "http://127.1", "http://[::]"];

  test("a deployed environment refuses every other loopback form, with no link", async () => {
    const stopLog = setLogSink(() => {});
    try {
      for (const kind of [{ VERCEL_ENV: "production" }, { VERCEL_ENV: "preview" }, { ARCHWAY_ENV: "staging" }]) {
        for (const url of LOOPBACK_FORMS) {
          const { text } = await createCart(kind, { ARCHWAY_PUBLIC_URL: url });
          const body = JSON.parse(text);
          assert.equal(body.errors?.[0]?.path?.join("."), "cartCreate.cart.checkoutUrl", `${JSON.stringify(kind)} ${url}: ${text.slice(0, 300)}`);
          assert.ok(!text.includes("/checkouts/"), `${JSON.stringify(kind)} ${url} handed out a link: ${text.slice(0, 300)}`);
        }
      }
    } finally { stopLog(); restore(); }
  });

  test("a Vercel preview or production is deployed whatever ARCHWAY_ENV says: no fallback and no loopback link", async () => {
    const stopLog = setLogSink(() => {});
    try {
      for (const vercel of ["preview", "production"]) {
        for (const named of ["local", "test", "development"]) {
          const kind = { VERCEL_ENV: vercel, ARCHWAY_ENV: named };
          for (const env of [{}, { ARCHWAY_PUBLIC_URL: "http://localhost:4318" }, { ARCHWAY_PUBLIC_URL: "http://127.0.0.1:4318" }]) {
            const { text } = await createCart(kind, env);
            assert.equal(JSON.parse(text).errors?.[0]?.path?.join("."), "cartCreate.cart.checkoutUrl", `${JSON.stringify(kind)} ${JSON.stringify(env)}: ${text.slice(0, 300)}`);
            assert.ok(!text.includes("/checkouts/"), `${JSON.stringify(kind)} ${JSON.stringify(env)} handed out a link`);
          }
          const { text } = await createCart(kind, { ARCHWAY_PUBLIC_URL: "https://commerce.shop.example" });
          assert.match(JSON.parse(text).data.cartCreate.cart.checkoutUrl, /^https:\/\/commerce\.shop\.example\/checkouts\/cn\//, JSON.stringify(kind));
        }
      }
    } finally { stopLog(); restore(); }
  });

  test("a workstation keeps every loopback form", async () => {
    try {
      for (const kind of [{}, { ARCHWAY_ENV: "test" }, { ARCHWAY_ENV: "development" }]) {
        for (const url of LOOPBACK_FORMS) {
          const { text } = await createCart(kind, { ARCHWAY_PUBLIC_URL: url });
          assert.match(JSON.parse(text).data?.cartCreate?.cart?.checkoutUrl ?? "", /\/checkouts\/cn\//, `${JSON.stringify(kind)} ${url}: ${text.slice(0, 300)}`);
        }
      }
    } finally { restore(); }
  });

  test("local development and tests keep the loopback link, with or without a configured URL", async () => {
    try {
      for (const kind of [{}, { ARCHWAY_ENV: "test" }, { ARCHWAY_ENV: "development" }, { ARCHWAY_ENV: "local" }]) {
        const bare = await createCart(kind, {});
        assert.match(JSON.parse(bare.text).data.cartCreate.cart.checkoutUrl, /^http:\/\/127\.0\.0\.1:4318\/checkouts\/cn\//, `${JSON.stringify(kind)} with no URL`);
        const named = await createCart(kind, { ARCHWAY_PUBLIC_URL: "http://localhost:4318" });
        assert.match(JSON.parse(named.text).data.cartCreate.cart.checkoutUrl, /^http:\/\/localhost:4318\/checkouts\/cn\//, `${JSON.stringify(kind)} with localhost`);
      }
    } finally { restore(); }
  });

  test("a blank public URL is not a URL, and a cart that does not ask for the link still works in a deployed environment", async () => {
    try {
      const blank = JSON.parse((await createCart({ VERCEL_ENV: "preview" }, { ARCHWAY_PUBLIC_URL: "   " })).text);
      assert.equal(blank.errors?.[0]?.path?.join("."), "cartCreate.cart.checkoutUrl");
      assert.ok(!/127\.0\.0\.1|localhost/.test(JSON.stringify(blank)));
      const { text } = await createCart({ VERCEL_ENV: "preview" }, {}, "id totalQuantity");
      const body = JSON.parse(text);
      assert.equal(body.errors, undefined, text.slice(0, 300));
      assert.equal(body.data.cartCreate.cart.totalQuantity, 1);
    } finally { restore(); }
  });
});
