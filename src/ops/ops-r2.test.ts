// Second ops hardening round: the live-mode guard on every path that can touch live money, and the health count of cancelled orders
// that still hold money. Needs DATABASE_URL (a Postgres the tests may create databases in).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { sealSecret } from "../shop/secrets.ts";
import { spawnSync } from "node:child_process";
import { after, before, beforeEach, describe, test } from "node:test";
import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { beginCheckout, deliver, fakeDeps, FakeStripe, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { setLogSink } from "./log.ts";
import { opsHealth } from "./health.ts";
import { orders, providerEvents, shopSecrets } from "../db/schema.ts";
import { webhookRoutes } from "../webhooks/stripe.ts";

const ROOT = new URL("../../", import.meta.url).pathname;
// Blocks every outgoing HTTP(S) request of a child process, so a script that does not refuse a live key cannot reach Stripe with it.
const NO_NETWORK = `data:text/javascript,${encodeURIComponent(`import http from "node:http"; import https from "node:https";
for (const m of [http, https]) { m.request = () => { throw new Error("NETWORK_ATTEMPT"); }; m.get = m.request; }`)}`;

describe("ops hardening, round 2", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  before(async () => { t = await testDatabase("r2"); });
  after(async () => { await t.drop(); });
  beforeEach(async () => {
    shop = await seedShop(t.db, { stockA: 3 });
    stripe = new FakeStripe();
  });

  // ---- the webhook refuses an event of the other mode ---------------------------------------------------------------------------------

  describe("the Stripe webhook enforces the configured key's mode", () => {
    const appFor = (livemode?: boolean) => {
      const app = new Hono();
      app.onError((err, c) => c.text(String(err), 500));
      app.route("/", webhookRoutes(t.db, fakeDeps(stripe), undefined, livemode === undefined ? {} : { livemode }));
      return app;
    };
    const completedEvent = async (extra: Record<string, unknown>) => {
      const c = await beginCheckout(testApp(t.db, fakeDeps(stripe)), shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: `pi_${c.sessionId}` }));
      return { c, event: { ...event, ...extra } as typeof event };
    };
    const stored = () => t.db.select().from(providerEvents).where(eq(providerEvents.orgId, shop.orgId));

    for (const [name, keyMode, eventMode] of [["a live event at a test-mode server", false, true], ["a test event at a live-mode server", true, false]] as const) {
      test(`${name}: 400, logged, not stored, and no order`, async () => {
        const { event } = await completedEvent({ livemode: eventMode });
        const lines: string[] = [];
        const restore = setLogSink((line) => lines.push(line));
        let res: Response;
        try { res = await deliver(appFor(keyMode), shop.orgId, event); } finally { restore(); }
        assert.equal(res.status, 400);
        assert.deepEqual(await stored(), [], "an event of the wrong mode is not kept as processed or as failed");
        assert.deepEqual(await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId)), []);
        const warn = lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.event === "webhook.stripe.livemode_mismatch");
        assert.ok(warn, `a log line names the mismatch: ${lines.join("\n")}`);
      });
    }

    // Draft orders (lane O) and subscriptions (lane S) have their own handlers; the mode check comes before any of them.
    const otherEvents = () => [
      stripeEvent("checkout.session.completed", { ...sessionObject({ checkoutId: shop.orgId, orgId: shop.orgId, sessionId: "cs_draft_live", amountTotal: 500, paymentIntent: "pi_draft_live" }), metadata: { org_id: shop.orgId, draft_order_id: crypto.randomUUID() } }),
      stripeEvent("customer.subscription.updated", { id: "sub_live", object: "subscription", status: "active", metadata: { org_id: shop.orgId } }),
      stripeEvent("invoice.paid", { id: "in_live", object: "invoice", amount_paid: 500, currency: "usd" }),
      stripeEvent("invoice.payment_failed", { id: "in_live_failed", object: "invoice", amount_due: 500, currency: "usd" }),
    ];
    test("a live draft-order payment or subscription event at a test-mode server: 400 and not stored", async () => {
      for (const event of otherEvents()) {
        const res = await deliver(appFor(false), shop.orgId, { ...event, livemode: true });
        assert.equal(res.status, 400, event.type);
      }
      assert.deepEqual(await stored(), []);
    });

    test("an event of the matching mode is processed, in either mode", async () => {
      const testMode = await completedEvent({ livemode: false });
      assert.equal((await deliver(appFor(false), shop.orgId, testMode.event)).status, 200);
      const live = await completedEvent({ livemode: true });
      assert.equal((await deliver(appFor(true), shop.orgId, live.event)).status, 200);
      assert.equal((await stored()).length, 2);
    });

    test("an event that does not say which mode it is in is refused (fails closed)", async () => {
      const { event } = await completedEvent({});
      delete (event as unknown as Record<string, unknown>).livemode;
      assert.equal((await deliver(appFor(false), shop.orgId, event)).status, 400);
      assert.deepEqual(await stored(), []);
    });

    test("without an explicit mode, the key in the environment decides: no key or a test key means test mode", async () => {
      const { event } = await completedEvent({ livemode: true });
      assert.equal((await deliver(appFor(), shop.orgId, event)).status, 400);
    });
  });

  // ---- the operator scripts refuse a live key -----------------------------------------------------------------------------------------

  describe("operator scripts refuse a live Stripe key", () => {
    const keyring = randomBytes(32).toString("base64");
    async function setStripeKey(value: string) {
      const old = process.env.ARCHWAY_SECRETS_KEY;
      process.env.ARCHWAY_SECRETS_KEY = keyring;
      try {
        const { name, keyId, ciphertext } = sealSecret(shop.orgId, "stripe.secretKey", value, "setup");
        await t.db.insert(shopSecrets).values({ orgId: shop.orgId, name, keyId, ciphertext });
      } finally {
        if (old === undefined) delete process.env.ARCHWAY_SECRETS_KEY; else process.env.ARCHWAY_SECRETS_KEY = old;
      }
    }

    const run = (script: string, args: string[], env?: Record<string, string>) => spawnSync(process.execPath, ["--import", NO_NETWORK, `${ROOT}scripts/${script}`, "--org", shop.orgId, ...args], {
      env: { PATH: process.env.PATH, DATABASE_URL: t.url, ARCHWAY_SECRETS_KEY: keyring, ...env }, encoding: "utf8", timeout: 30_000,
    });

    for (const [script, args] of [["sweep-checkouts.ts", []], ["reconcile-stripe.ts", ["--since", "2026-01-01"]]] as const) {
      for (const kind of ["sk", "rk"]) {
        test(`${script} refuses a shop's live ${kind} key before using Stripe`, async () => {
          const value = kind + "_live_" + randomBytes(16).toString("hex");
          await setStripeKey(value);
          const r = run(script, [...args]);
          assert.notEqual(r.status, 0);
          assert.match(r.stderr, /live Stripe key/);
          assert.ok(!(r.stdout + r.stderr).includes(value));
          assert.ok(!(r.stdout + r.stderr).includes("NETWORK_ATTEMPT"));
        });
      }
    }

    test("an explicitly enabled live account can sweep its empty queue", async () => {
      await setStripeKey("sk_live_" + randomBytes(16).toString("hex"));
      assert.equal(run("sweep-checkouts.ts", [], { ARCHWAY_ALLOW_LIVE_STRIPE: "1" }).status, 0);
    });

    test("a shop with no key can sweep even if the process has a live key", () => {
      assert.equal(run("sweep-checkouts.ts", [], { STRIPE_SECRET_KEY: "sk_live_unused" }).status, 0);
    });
  });

  // ---- health: cancelled orders that still hold money ---------------------------------------------------------------------------------

  describe("health counts cancelled orders with a refund balance not yet returned", () => {
    /** A paid order, then set to the given state by SQL (the refund paths that lead there are tested elsewhere). */
    async function orderWith(state: { status: "open" | "cancelled"; captured: bigint; refunded: bigint }) {
      const app = appFor();
      const c = await beginCheckout(testApp(t.db, fakeDeps(stripe)), shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: `pi_${c.sessionId}` }), `evt_r2_${c.sessionId}`);
      assert.equal((await deliver(app, shop.orgId, { ...event, livemode: false } as typeof event)).status, 200);
      const [order] = await t.db.select().from(orders).where(eq(orders.checkoutId, c.checkout.id));
      await t.db.update(orders).set({ status: state.status, capturedMinor: state.captured, refundedMinor: state.refunded }).where(eq(orders.id, order.id));
    }
    const appFor = () => { const a = new Hono(); a.route("/", webhookRoutes(t.db, fakeDeps(stripe), undefined, { livemode: false })); return a; };

    test("counts only a cancelled order whose captured amount is more than the refunds that went through", async () => {
      assert.equal((await opsHealth(t.db, { orgId: shop.orgId })).counts.cancelledOrdersWithRefundOwed, 0);
      await orderWith({ status: "cancelled", captured: 1500n, refunded: 0n }); // owed in full
      await orderWith({ status: "cancelled", captured: 1500n, refunded: 500n }); // owed in part
      await orderWith({ status: "cancelled", captured: 1500n, refunded: 1500n }); // returned
      await orderWith({ status: "cancelled", captured: 0n, refunded: 0n }); // never paid
      await orderWith({ status: "open", captured: 1500n, refunded: 0n }); // a live sale
      const health = await opsHealth(t.db, { orgId: shop.orgId });
      assert.equal(health.counts.cancelledOrdersWithRefundOwed, 2);
    });
  });
});
