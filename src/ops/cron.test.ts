// The cron routes: closed without the secret, and the sweep runs with it.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Hono } from "hono";
import { fakeDeps, FakeStripe, seedShop, testDatabase } from "../checkout/test-support.ts";
import { cronRoutes } from "./cron.ts";
import { shopCronDeadline } from "./shop-schedule.ts";

describe("cron routes", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("cron"); });
  after(async () => { await t.drop(); });

  const call = (secret: string | undefined, header?: string) => {
    const app = new Hono().route("/", cronRoutes(t.db, fakeDeps(new FakeStripe()), secret));
    return app.request("/internal/cron/sweep-checkouts", { headers: header ? { authorization: header } : {} });
  };

  test("answers 503 when CRON_SECRET is not configured, even for a caller that sends a header", async () => {
    assert.equal((await call(undefined, "Bearer ")).status, 503);
  });

  test("answers 401 without the secret or with a wrong one", async () => {
    assert.equal((await call("s3cret")).status, 401);
    assert.equal((await call("s3cret", "Bearer nope")).status, 401);
    assert.equal((await call("s3cret", "s3cret")).status, 401);
  });

  test("runs the sweep for the right secret", async () => {
    const res = await call("s3cret", "Bearer s3cret");
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { released: 0, closed: 0, paid: [], unresolved: 0, agentPayments: { settled: 0, released: 0, waiting: 0, purged: 0 } });
  });

  test("skips downstream sweep steps cleanly when shopCronDeadline is already exhausted", async () => {
    const shop = await seedShop(t.db);
    const stripe = new FakeStripe();
    const deps = fakeDeps(stripe);
    deps.paymentsShop = shop.orgId;
    const app = new Hono().route("/", cronRoutes(t.db, deps, "s3cret"));
    const res = await app.request(
      "/internal/cron/sweep-checkouts",
      { headers: { authorization: "Bearer s3cret" } },
      { [shopCronDeadline]: Date.now() - 1 },
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { released: 0, closed: 0, paid: [], unresolved: 0, agentPayments: { settled: 0, released: 0, waiting: 0, purged: 0 } });
  });
});
