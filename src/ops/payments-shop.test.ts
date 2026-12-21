// H1, M5, M11, M15 interim: one payments shop per process (docs/multi-shop.md). Two shops share a database; only the configured one is served.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { checkouts, outbox, providerEvents } from "../db/schema.ts";
import { WriteError } from "../admin/input.ts";
import { sweepExpiredCheckouts } from "../checkout/sweep.ts";
import { deliver, fakeDeps, FakeStripe, newCart, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { buildExecutors } from "../governance/executors.ts";
import { setLogSink } from "./log.ts";
import { PAYMENTS_SHOP_CODE, servesShop } from "./payments-shop.ts";
import { deliverOutbox } from "../webhooks/outbox.ts";

let t: Awaited<ReturnType<typeof testDatabase>>;
let a: Shop;
let b: Shop;
let stripe: FakeStripe;
let restoreLog: () => void;
before(async () => {
  restoreLog = setLogSink(() => {});
  t = await testDatabase("payshop");
  a = await seedShop(t.db, { stockA: 5 });
  b = await seedShop(t.db, { stockA: 5 });
  stripe = new FakeStripe();
});
after(async () => { restoreLog(); await t.drop(); });

  test("servesShop: unrestricted without a payments shop, exact with one", () => {
    assert.equal(servesShop(undefined, b.orgId), true);
    assert.equal(servesShop(a.orgId, a.orgId.toUpperCase()), true);
    assert.equal(servesShop(a.orgId, b.orgId), false);
  });

describe("a process that serves shop A only", () => {
  test("H1: shop B's checkout is refused before anything is held or sent to Stripe, shop A's starts", async () => {
    const guarded = testApp(t.db, { ...fakeDeps(stripe), paymentsShop: a.orgId });
    const forB = await newCart(b, [{ variant: b.B, quantity: 1 }]);
    const res = await guarded.request(`/checkout/${forB.token}?key=${forB.key}`);
    assert.equal(res.status, 503);
    assert.match(await res.text(), /Payments are not available for this shop yet/);
    assert.deepEqual(await t.db.select().from(checkouts).where(eq(checkouts.orgId, b.orgId)), [], "no checkout row, so no stock held");
    assert.equal(stripe.sessions.size, 0, "Stripe was not called");
    const forA = await newCart(a, [{ variant: a.B, quantity: 1 }]);
    assert.equal((await guarded.request(`/checkout/${forA.token}?key=${forA.key}`)).status, 200);
    assert.equal(stripe.sessions.size, 1);
  });

  test("H1/M5: shop B's Stripe webhook is answered 503 with a code, and nothing is stored", async () => {
    const guarded = testApp(t.db, { ...fakeDeps(stripe), paymentsShop: a.orgId });
    const res = await deliver(guarded, b.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: "00000000-0000-4000-8000-0000000000b1", orgId: b.orgId, sessionId: "cs_b", amountTotal: 100, email: "b@example.com" })));
    assert.equal(res.status, 503);
    const body = await res.json() as { code: string; error: string };
    assert.equal(body.code, PAYMENTS_SHOP_CODE);
    assert.match(body.error, /one shop only/);
    assert.deepEqual(await t.db.select().from(providerEvents).where(eq(providerEvents.orgId, b.orgId)), []);
    assert.equal((await deliver(guarded, a.orgId, stripeEvent("customer.created", { id: "cus_1" }))).status, 200, "shop A is served");
  });

  test("H1: the refund executor refuses shop B and recovery refuses it too", async () => {
    const executors = buildExecutors({ stripe, paymentsShop: a.orgId });
    await assert.rejects(executors["cm.payment.refund"]!({ db: t.db, orgId: b.orgId, requestId: randomUUIDv7() } as never, { idOrNumber: "1001", amountMinor: 100, reason: "x" }),
      (e: unknown) => e instanceof WriteError && e.status === 409 && e.userErrors?.[0].code === PAYMENTS_SHOP_CODE);
    await assert.rejects(executors["cm.checkout.recover"]!({ db: t.db, orgId: b.orgId, requestId: randomUUIDv7() } as never, { ref: "cs_x" }), /one shop only/);
  });

  test("M11: the storefront outbox delivers shop A's rows and leaves shop B's untouched", async () => {
    await t.db.delete(outbox);
    await t.db.insert(outbox).values([{ orgId: a.orgId, id: randomUUIDv7(), topic: "products/update", payload: { id: 1 } }, { orgId: b.orgId, id: randomUUIDv7(), topic: "products/update", payload: { id: 2 } }]);
    const seen: string[] = [];
    const fetcher = (async (_url: string, init: RequestInit) => { seen.push(String(init.body)); return new Response("", { status: 200 }); }) as unknown as typeof fetch;
    const config = { url: "https://storefront.example/hook", secret: "s", shopDomain: "a.example", onlyOrgId: a.orgId };
    const result = await deliverOutbox(t.db, config, { fetch: fetcher });
    assert.deepEqual([result.claimed, result.delivered], [1, 1]);
    assert.deepEqual(seen, ['{"id":1}']);
    const rows = await t.db.select().from(outbox);
    assert.deepEqual(rows.map((r) => [r.orgId === a.orgId, r.deliveredAt !== null]).sort(), [[false, false], [true, true]]);
    await deliverOutbox(t.db, { ...config, onlyOrgId: undefined }, { fetch: fetcher });
    assert.equal(seen.length, 2, "without a payments shop (a single-shop deployment) every row is delivered");
  });

  test("H1: the sweeper looks at shop A's checkouts only", async () => {
    const unguarded = testApp(t.db, fakeDeps(stripe));
    const begin = async (shop: Shop) => {
      const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }]);
      await unguarded.request(`/checkout/${cart.token}?key=${cart.key}`);
      const [row] = await t.db.select().from(checkouts).where(eq(checkouts.cartId, cart.id));
      await t.pool.query("update base.cm__checkouts set expires_at = now() - interval '1 minute' where id = $1", [row.id]);
      stripe.sessions.get(row.stripeSessionId!)!.status = "expired";
      return row.id;
    };
    const idA = await begin(a);
    const idB = await begin(b);
    const result = await sweepExpiredCheckouts(t.db, { stripe, paymentsShop: a.orgId });
    assert.equal(result.released, 1);
    const status = async (id: string) => (await t.db.select().from(checkouts).where(eq(checkouts.id, id)))[0].status;
    assert.equal(await status(idA), "expired");
    assert.equal(await status(idB), "open", "shop B's checkout is not touched");
  });
});
