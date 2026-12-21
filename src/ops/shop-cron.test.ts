import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { beginCheckout, deliver, FakeStripe, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import { carts, checkouts } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { createShopApp, SEQUENTIAL_CRON_PATHS, SHOPS_IN_FLIGHT } from "../server.ts";
import { setLogSink } from "./log.ts";

const scheduled = JSON.parse(readFileSync(new URL("../../vercel.json", import.meta.url), "utf8")) as { crons: { path: string }[] };
const paths = scheduled.crons.map(({ path }) => path).filter(path =>
  path !== "/internal/cron/reconcile-stripe" && path !== "/internal/governance/deliver-outcomes",
);

test("webhook scheduling leaves the unstarted shop first when the remaining budget is too short", async (t) => {
  const { db, pool, drop } = await testDatabase("webhook_rotation");
  t.after(drop);
  t.after(setLogSink(() => {}));
  const shops = Array.from({ length: SHOPS_IN_FLIGHT + 1 }, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`);
  for (const orgId of shops) await seedShop(db, { orgId });
  const cronSecret = randomBytes(32).toString("hex");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let first = true;
  const app = await createShopApp(db, {
    env: { CRON_SECRET: cronSecret },
    forShop() {
      if (first) {
        first = false;
        t.mock.timers.tick(46_000);
      }
    },
  });
  const path = "/internal/webhooks/deliver";
  const run = () => app.request(path, { headers: { authorization: "Bearer " + cronSecret } });
  const firstRun = await run();
  assert.equal(firstRun.status, 200);
  assert.deepEqual(await firstRun.json(), { shops: [] }, "neither lane has a full response window after setup");
  const marks = await pool.query<{ org_id: string }>("select org_id from base.cm__shop_cron_schedule where job = $1", [path]);
  assert.deepEqual(marks.rows, [], "setup consumed the send window, so neither lane rotates");
  const next = await run();
  assert.equal(next.status, 200);
  assert.deepEqual((await next.json()).shops.map((shop: { orgId: string }) => shop.orgId), shops);
});

test("each deployment cron shares its budget and resumes with the shop it deferred", async t => {
  const { db, drop } = await testDatabase("fair_queues");
  t.after(drop);
  t.after(setLogSink(() => {}));
  // One shop more than a run serves at once, so a run whose budget ends leaves one shop it never reached.
  const shops = Array.from({ length: SHOPS_IN_FLIGHT + 1 }, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`);
  for (const orgId of shops) await seedShop(db, { orgId });
  const cronSecret = randomBytes(32).toString("hex");
  const headers = { authorization: "Bearer " + cronSecret };
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const started: string[] = [];
  let behavior: "slow" | "fail" | "ready";
  let failing: string;
  const app = () => createShopApp(db, {
    env: { CRON_SECRET: cronSecret },
    forShop(orgId, _checkout, ops) {
      started.push(orgId);
      if (behavior === "slow") t.mock.timers.tick(50_001);
      if (orgId === failing && behavior === "fail") throw new Error("Fixture shop unavailable");
      ops.outbox.config = { url: "https://outbox.example.test", secret: cronSecret, shopDomain: "shop.example.test",
        fetch: () => { throw new Error("Empty queue should not send"); } };
    },
  });
  const firstApp = await app();

  for (const path of paths) {
    await t.test(path, async () => {
      const sequential = SEQUENTIAL_CRON_PATHS.has(path);
      behavior = "slow";
      started.length = 0;
      const first = await firstApp.request(path, { headers });
      assert.equal(first.status, 200);
      // Setup uses up the budget. No further shop starts once the active slots are occupied.
      if (sequential) assert.deepEqual(started, [shops[0]]);
      else assert.ok(started.length >= 1 && !started.includes(shops.at(-1)!), started.join());
      assert.deepEqual(await first.json(), { shops: [] });

      // A webhook needs a full receiver window after setup. No dispatch started, so both shops keep their turns.
      const resumed = path === "/internal/webhooks/deliver" ? shops[0]! : sequential ? shops[1]! : shops.at(-1)!;
      behavior = "fail";
      failing = resumed;
      started.length = 0;
      const next = await app();
      const result = await next.request(path, { headers });
      assert.equal(result.status, 503);
      assert.deepEqual([...started].sort(), [...shops].sort());
      const body = await result.json();
      assert.equal(body.shops.length, shops.length);
      assert.deepEqual(body.shops[0], { orgId: resumed, status: 503, error: "Shop configuration unavailable" });
      for (const shop of body.shops.slice(1)) assert.equal(shop.status, path === "/internal/webhooks/deliver" ? 503 : 200);

      behavior = "ready";
      const run = async () => {
        const response = await next.request(path, { headers });
        assert.equal(response.status, 200);
        const data = await response.json();
        return data.shops.sort((x: { orgId: string }, y: { orgId: string }) => x.orgId.localeCompare(y.orgId));
      };
      const settled = await run();
      assert.equal(settled.length, shops.length);
      assert.deepEqual(await run(), settled);
    });
  }
});

test("running the reminder, email, checkout and tax jobs again does not repeat work in either shop", async t => {
  const { db, drop } = await testDatabase("queue_work");
  t.after(drop);
  t.after(setLogSink(() => {}));
  const shops = await Promise.all([seedShop(db), seedShop(db)]);
  const providers = new Map(shops.map(shop => [shop.orgId, new FakeStripe()]));
  const cronSecret = randomBytes(32).toString("hex");
  const sent: string[] = [];
  const app = await createShopApp(db, {
    env: { CRON_SECRET: cronSecret },
    forShop(orgId, checkout, ops) {
      Object.assign(checkout, fakeDeps(providers.get(orgId)!));
      ops.abandoned = { afterHours: 4 };
      Object.assign(ops.email, {
        from: "Orders <orders@scope.test>", allowedRecipients: null,
        transport: { name: "recording", async send() { sent.push(orgId); } },
      });
    },
  });
  const count = async (path: string, field: string, expected: number) => {
    const response = await app.request(path, { headers: { authorization: "Bearer " + cronSecret } });
    assert.equal(response.status, 200, path);
    const { shops: results } = await response.json() as { shops: { orgId: string; status: number; result: Record<string, number> }[] };
    assert.deepEqual(results.map(result => result.orgId).sort(), [...providers.keys()].sort());
    for (const result of results) {
      assert.equal(result.status, 200, result.orgId);
      assert.equal(result.result[field], expected, result.orgId + " " + field);
    }
  };

  const opened = [];
  const lastActivity = new Date(Date.now() - 6 * 3_600_000);
  for (const shop of shops) {
    const stripe = providers.get(shop.orgId)!;
    const abandoned = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }], [], "buyer@scope.test");
    await db.update(carts).set({ updatedAt: lastActivity }).where(and(eq(carts.orgId, shop.orgId), eq(carts.id, abandoned.cart.id)));
    await db.update(checkouts).set({ createdAt: lastActivity }).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.id, abandoned.checkout.id)));
    opened.push({ ...abandoned, orgId: shop.orgId, stripe });
  }

  await count("/internal/abandoned/queue", "queued", 1);
  await count("/internal/abandoned/queue", "queued", 0);
  await count("/internal/email/deliver", "sent", 1);
  await count("/internal/email/deliver", "sent", 0);
  assert.deepEqual(sent.sort(), [...providers.keys()].sort());

  for (const open of opened) {
    await open.stripe.expireSession(open.sessionId);
    await db.update(checkouts).set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(and(eq(checkouts.orgId, open.orgId), eq(checkouts.id, open.checkout.id)));
  }
  await count("/internal/cron/sweep-checkouts", "released", 1);
  await count("/internal/cron/sweep-checkouts", "released", 0);

  for (const shop of shops) {
    const stripe = providers.get(shop.orgId)!;
    const paid = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: paid.checkout.id, orgId: shop.orgId, sessionId: paid.sessionId, amountTotal: Number(paid.checkout.totalMinor),
    }));
    assert.equal((await deliver(app, shop.orgId, event)).status, 200);
    await db.update(checkouts).set({ taxCalculationId: "taxcalc_scope_fixture" })
      .where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.id, paid.checkout.id)));
  }
  await settleBackgroundEmails();
  await count("/internal/cron/sweep-tax", "sales", 1);
  await count("/internal/cron/sweep-tax", "sales", 0);
  for (const stripe of providers.values()) assert.equal(stripe.taxSales.size, 1);
});

test("a failed rotation write does not stop a shop's work", async () => {
  const { runShopSchedule } = await import("./shop-schedule.ts");
  const ran: string[] = [];
  const out = await runShopSchedule(
    { order: async () => ["a", "b"], mark: async () => { throw new Error("new row violates row-level security policy"); } },
    async orgId => { ran.push(orgId); return orgId; },
  );
  assert.deepEqual(ran, ["a", "b"]);
  assert.equal(out.attempts.length, 2);
  assert.ok(out.attempts.every(attempt => "value" in attempt));
});
