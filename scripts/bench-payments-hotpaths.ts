// Run with node scripts/bench-payments-hotpaths.ts against a disposable local test cluster.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import pg from "pg";
import { restrictedTestDatabase } from "../src/db/rls-test-support.ts";
import { withOrg } from "../src/db/org-scope.ts";
import { orders, shops } from "../src/db/schema.ts";
import { beginCheckout, fakeDeps, FakeStripe, newCart, seedShop, sessionObject, stripeEvent, testApp } from "../src/checkout/test-support.ts";
import { prepareCheckout } from "../src/checkout/start.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../src/payments/accounts.ts";
import { receiveEvent } from "../src/webhooks/stripe.ts";
import { benchFinance } from "./bench-finance.ts";
import { benchMit } from "./bench-mit.ts";
import { benchReplay } from "./bench-replay.ts";

test("payments hot paths under forced tenant RLS", async t => {
  assert.ok(["127.0.0.1", "localhost"].includes(new URL(process.env.DATABASE_URL!).hostname));
  process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
  const { admin, app: { db, pool } } = await restrictedTestDatabase(t, "hotpaths", { max: 10 });
  const forced = await pool.query("select count(*)::int n from pg_class where relrowsecurity and relforcerowsecurity");
  assert.ok(forced.rows[0].n >= 178, `expected at least 178 RLS-forced tables, got ${forced.rows[0].n}`);
  let queries = 0, bare = 0;
  // Pool calls alone miss checked-out transactions and the tenant binding around a bare query.
  const send = pg.Client.prototype.query;
  const query = pool.query;
  t.after(() => { pg.Client.prototype.query = send; pool.query = query; });
  pg.Client.prototype.query = function(this: pg.Client, ...args: unknown[]) {
    queries++;
    return Reflect.apply(send, this, args);
  } as typeof send;
  pool.query = function(...args: unknown[]) {
    bare++;
    return Reflect.apply(query, pool, args);
  } as typeof query;
  const measure = async (name: string, n: number, run: () => Promise<void>) => {
    queries = bare = 0;
    const start = performance.now();
    await run();
    const ms = performance.now() - start;
    console.log("BENCH", JSON.stringify({ name, n, queries, bare, ms, ops: n * 1000 / ms }));
  };
  await benchFinance(db, measure, admin.db);
  await benchMit(db, measure, admin.db);
  const shop = await seedShop(admin.db, { stockA: 120 });
  const { orgId } = shop;
  await withOrg(orgId, async () => {
    const a = await registerPaymentAccount(db, orgId, { paymentProvider: "stripe", merchantRef: "acct_bench", accepting: true, live: false });
    await registerMerchantAccount(db, orgId, { providerAccountId: a.id, externalRef: a.merchantRef });
    await db.update(shops).set({ defaultPaymentProvider: "stripe", defaultPaymentAccountId: a.id }).where(eq(shops.orgId, orgId));
    const stripe = new FakeStripe();
    const deps = fakeDeps(stripe);
    const app = testApp(db, deps);
    const lines = [{ variant: shop.A, quantity: 1 }];
    const events: ReturnType<typeof stripeEvent>[] = [];
    const carts: Awaited<ReturnType<typeof newCart>>[] = [];
    for (let i = 0; i < 50; i++) {
      const { checkout, sessionId } = await beginCheckout(app, shop, stripe, lines);
      events.push(stripeEvent("checkout.session.completed", sessionObject({
        checkoutId: checkout.id, sessionId, orgId, amountTotal: Number(checkout.totalMinor), paymentIntent: "pi_bench_" + i,
      })));
      carts.push(await newCart(shop, lines));
    }
    await measure("webhooks", events.length, async () => {
      for (const event of events) assert.equal(await receiveEvent(db, orgId, event), "processed");
    });
    assert.equal((await db.select().from(orders).where(eq(orders.orgId, orgId))).length, 50);
    await measure("checkout", carts.length, async () => {
      for (const cart of carts) assert.equal((await prepareCheckout(db, deps, cart.token, cart.key)).kind, "created");
    });
  });
  await benchReplay(db, measure, admin.db);
});
