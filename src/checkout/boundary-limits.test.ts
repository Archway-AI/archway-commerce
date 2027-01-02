import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { after, before, describe, test } from "node:test";
import { checkoutRoutes } from "./routes.ts";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "./test-support.ts";
import { makeLimiter, type LimiterFactory } from "../orders/rate-limit.ts";

describe("checkout boundary rate limits and lazy startup", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Awaited<ReturnType<typeof seedShop>>;

  before(async () => {
    t = await testDatabase("chklimits");
    shop = await seedShop(t.db);
  });
  after(async () => {
    await t.drop();
  });

  function cappedApp(cap: number) {
    const stripe = new FakeStripe();
    const deps = fakeDeps(stripe, { paymentsShop: shop.orgId });
    const limiter: LimiterFactory = (spec) => makeLimiter({ ...spec, max: cap });
    return checkoutRoutes(t.db, deps, undefined, { limiter });
  }

  const send = (app: ReturnType<typeof checkoutRoutes>, method: "GET" | "POST", path: string, ip: string, body?: unknown) =>
    app.request(`http://localhost${path}`, {
      method,
      headers: {
        ...(method === "POST" ? { "content-type": "application/json", origin: "http://localhost" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }, { incoming: { socket: { remoteAddress: ip } } });

  for (const [label, method, path, body] of [
    ["POST /checkouts/cn/:token", "POST", "/checkouts/cn/tok", { sessionId: "cs_test_missing", acceptsMarketing: true }],
    ["POST /checkouts/cn/:token/grant", "POST", "/checkouts/cn/tok/grant", { key: "k", sessionId: "cs_test_missing" }],
    ["POST /checkouts/cn/:token/confirm", "POST", "/checkouts/cn/tok/confirm", { key: "k", sessionId: "cs_test_missing" }],
    ["POST /checkouts/cn/:token/3ds-start", "POST", "/checkouts/cn/tok/3ds-start", { key: "k", sessionId: "cs_test_missing" }],
    ["POST /checkouts/cn/:token/adyen-confirm", "POST", "/checkouts/cn/tok/adyen-confirm", { key: "k", sessionId: "s", redirectResult: "abc" }],
    ["POST /checkouts/cn/:token/tip", "POST", "/checkouts/cn/tok/tip?key=k", { tip: { bps: 500 } }],
    ["GET /orders/thanks", "GET", "/orders/thanks?session_id=cs_test_missing", undefined],
    ["GET /orders/status", "GET", "/orders/status?session_id=cs_test_missing", undefined],
  ] as const) {
    test(`${label} throttles abusive client bursts with 429 + Retry-After while isolating other clients`, async () => {
      const app = cappedApp(3);
      for (let i = 0; i < 3; i++) {
        const res = await send(app, method, path, "192.0.2.10", body);
        assert.notEqual(res.status, 429, `${label} request ${i + 1} should pass within quota`);
      }
      const blocked = await send(app, method, path, "192.0.2.10", body);
      assert.equal(blocked.status, 429, `${label} should return 429 once quota is exhausted`);
      assert.ok(Number(blocked.headers.get("retry-after")) >= 1);
      assert.equal(blocked.headers.get("cache-control"), "no-store");

      const otherClient = await send(app, method, path, "192.0.2.11", body);
      assert.notEqual(otherClient.status, 429, `${label} must isolate separate client IPs`);
    });
  }

  test("default checkout limiters allow legitimate bursts while still throttling excessive floods", async () => {
    const app = checkoutRoutes(t.db, fakeDeps(new FakeStripe(), { paymentsShop: shop.orgId }));
    for (let i = 0; i < 25; i++) {
      assert.notEqual((await send(app, "GET", "/orders/status?session_id=cs_test_missing", "192.0.2.50")).status, 429);
    }
    for (let i = 25; i < 120; i++) {
      assert.notEqual((await send(app, "GET", "/orders/status?session_id=cs_test_missing", "192.0.2.50")).status, 429);
    }
    assert.equal((await send(app, "GET", "/orders/status?session_id=cs_test_missing", "192.0.2.50")).status, 429);
  });

  test("address-format defers Intl.DisplayNames allocation until countryName() is called", () => {
    const script = `
      let created = 0;
      const Orig = Intl.DisplayNames;
      Intl.DisplayNames = class extends Orig {
        constructor(...args) { created++; super(...args); }
      };
      const mod = await import("./src/checkout/address-format.ts");
      if (created !== 0) throw new Error("eager Intl.DisplayNames on import: " + created);
      const ca = mod.countryName("CA");
      const us = mod.countryName("US");
      if (ca !== "Canada" || us !== "United States") throw new Error("unexpected names: " + ca + ", " + us);
      if (created !== 1) throw new Error("expected memoized single instance, got " + created);
    `;
    execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: process.cwd(),
      stdio: "pipe",
    });
  });
});
