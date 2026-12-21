// SCALE-SHOP-COUNTERS1 (db/0808): orders take their numbers from cm__shop_counters, so placing an order never locks or writes the shop row.
// A loadtest showed the old shop row lock (SELECT ... FROM cm__shops FOR UPDATE, held for the whole order transaction) blocking every cart
// insert (their foreign key takes KEY SHARE on the shop row) and changing the shop row's xmin, part of every storefront catalog cache key.
// SHOP_COUNTERS_STRESS_N sets the stress size (default 32). Each run prints its wall clock and latencies.
import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import pg from "pg";
import { writeCart } from "../cart/cart.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { carts, checkouts, customers, fulfillmentOrders, inventoryLevels, inventoryReservations, metafieldDefinitions, metafields, orders, shopCounters, shops } from "../db/schema.ts";
import { allocateLegacyIdsInTx, PREALLOCATED_LEGACY_IDS, preallocateCheckoutOrderCounters, withPreallocatedOrder } from "../db/shop-counters.ts";
import { recordConsentIn } from "../customer/consent.ts";
import { untilWaiting } from "../customer/erasure-test-support.ts";
import { lockFailure } from "../customer/holders.ts";
import { signInCustomer } from "../customer/store.ts";
import { completeDraft, createDraft } from "../orders/drafts.ts";
import type { CompletePayment } from "../orders/drafts.ts";
import { checkInvariants, formatViolations } from "./invariants.ts";
import { ensureOrder } from "./orders.ts";
import type { SessionLike } from "./orders.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, setTestOnHand, stripeEvent, testApp, testDatabase, waitForBarrier } from "./test-support.ts";
import type { Shop } from "./test-support.ts";

const N = Number(process.env.SHOP_COUNTERS_STRESS_N ?? 32);
const TOKEN = "shop-counters-storefront-token";

type Sent = { text: string; tx: number };

/**
 * Every statement `run` sends, each with the transaction it ran in (a number per BEGIN on a connection; a statement outside one gets a
 * number of its own), and the ones that name cm__shop_counters.
 */
async function counterStatements<T>(run: () => Promise<T>): Promise<{ value: T; sent: Sent[]; all: Sent[] }> {
  const send = pg.Client.prototype.query;
  const open = new WeakMap<pg.Client, number>();
  let next = 0;
  const all: Sent[] = [];
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const first = args[0] as string | { text?: string };
    const text = (typeof first === "string" ? first : first?.text ?? "").replace(/\s+/g, " ").trim();
    if (/^begin\b/i.test(text)) open.set(this, ++next);
    all.push({ text, tx: open.get(this) ?? ++next });
    if (/^(commit|rollback)\b/i.test(text)) open.delete(this);
    return (send as (...a: unknown[]) => unknown).apply(this, args);
  } as typeof pg.Client.prototype.query;
  try {
    const value = await run();
    return { value, all, sent: all.filter((s) => s.text.includes("cm__shop_counters")) };
  } finally {
    pg.Client.prototype.query = send;
  }
}

const touchesCounters = (s: Sent) => s.text.includes("cm__shop_counters");
const touchesStock = (s: Sent) => s.text.includes("cm__inventory_levels");
/**
 * The counter statements of transactions that first took the counter row after they touched an inventory level: the lock-order inversion H1
 * is about. A transaction that took the row before its stock (draft completion, an order topped up before its stock) holds it already, and
 * taking more from it waits for nothing.
 */
const counterAfterStock = (all: Sent[]) => {
  const stocked = new Set<number>(), held = new Set<number>();
  const bad: string[] = [];
  for (const s of all) {
    if (touchesStock(s)) stocked.add(s.tx);
    else if (touchesCounters(s)) {
      if (stocked.has(s.tx) && !held.has(s.tx)) bad.push(s.text);
      held.add(s.tx);
    }
  }
  return bad;
};
const PREALLOCATES = "not exists (select from base.cm__orders";

describe("SCALE-SHOP-COUNTERS1: orders lock and write no shop row", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;

  before(async () => { t = await testDatabase("shopctr"); });
  after(async () => { await t.drop(); });

  async function world(stock = 10) {
    const shop = await seedShop(t.db, { stockA: stock, stockB: stock });
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(`${TOKEN}:${shop.orgId}`).digest("hex") }).where(eq(shops.orgId, shop.orgId));
    const stripe = new FakeStripe();
    return { shop, stripe, app: testApp(t.db, fakeDeps(stripe)) };
  }
  const completed = (shop: Shop, c: Awaited<ReturnType<typeof beginCheckout>>, email: string) =>
    stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), email, paymentIntent: `pi_${c.sessionId}` }));
  const xminOf = async (orgId: string) => (await t.pool.query<{ xmin: string }>("select xmin::text from base.cm__shops where org_id = $1", [orgId])).rows[0].xmin;
  const countersOf = async (orgId: string) => (await t.db.select().from(shopCounters).where(eq(shopCounters.orgId, orgId)))[0];
  /** The slots of the storefront catalog version a catalog-domain query's cache key reads (src/http/catalog-cache.ts scopedVersion): the shop row's xmin and the catalog domain. */
  const catalogSlots = async (orgId: string) => {
    const hash = createHash("sha256").update(`${TOKEN}:${orgId}`).digest("hex");
    const { rows: [row] } = await t.pool.query<{ catalog_version: string }>("select catalog_version from base.cm_preorg_storefront_token_catalog($1, null)", [hash]);
    const parts = row.catalog_version.split("/");
    assert.equal(parts[0], "d1");
    return { xmin: parts[1], catalog: parts.slice(5, 8).join("/") };
  };
  const deadlocks = async () => Number((await t.pool.query("select deadlocks from pg_stat_database where datname = current_database()")).rows[0].deadlocks);

  test("a new shop gets its counters from its shop row, and old-code writes to the shop row carry them forward", async () => {
    const { shop } = await world();
    assert.deepEqual(await countersOf(shop.orgId), { orgId: shop.orgId, nextOrderNumber: 1001, nextLegacyId: 1_000_000_000_000_000n });
    await t.pool.query("update base.cm__shops set next_order_number = 1500, next_legacy_id = next_legacy_id + 7 where org_id = $1", [shop.orgId]);
    assert.deepEqual(await countersOf(shop.orgId), { orgId: shop.orgId, nextOrderNumber: 1500, nextLegacyId: 1_000_000_000_000_007n });
    // Forward only: a stale old-code write never moves a counter back.
    await t.pool.query("update base.cm__shops set next_order_number = 1200 where org_id = $1", [shop.orgId]);
    assert.equal((await countersOf(shop.orgId)).nextOrderNumber, 1500);
  });

  test("an order, by webhook or by a direct call, leaves the shop row and the catalog cache key of catalog queries as they were", async () => {
    const { shop, stripe, app } = await world();
    const webhook = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], "cache@example.com");
    const direct = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 2 }], [], "direct@example.com");
    const xmin = await xminOf(shop.orgId);
    const slots = await catalogSlots(shop.orgId);
    const counters = await countersOf(shop.orgId);

    // The webhook takes its numbers in one statement, in a short transaction of its own before the order's, and none in the order's.
    const { value: res, sent, all } = await counterStatements(() => deliver(app, shop.orgId, completed(shop, webhook, "cache@example.com")));
    assert.equal(res.status, 200);
    assert.equal(sent.length, 1);
    assert.ok(sent[0].text.includes(PREALLOCATES));
    const own = all.filter((s) => s.tx === sent[0].tx && !/^(begin|commit|rollback)\b/i.test(s.text) && !/^select set_config\([^;]+$/i.test(s.text));
    assert.deepEqual(own.map((s) => s.text), [sent[0].text], "the preallocation shares its transaction with nothing else");
    const session = sessionObject({ checkoutId: direct.checkout.id, orgId: shop.orgId, sessionId: direct.sessionId, amountTotal: Number(direct.checkout.totalMinor), email: "direct@example.com", paymentIntent: `pi_${direct.sessionId}` }) as unknown as SessionLike;
    const made = await withTx(t.db, (tx) => ensureOrder(tx, { orgId: shop.orgId, eventId: "evt_direct", now: new Date() }, session, { livemode: false }), { orgId: shop.orgId });
    assert.equal(made?.created, true);

    const placed = await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId));
    assert.deepEqual(placed.map((o) => o.number).sort(), [counters.nextOrderNumber, counters.nextOrderNumber + 1]);
    assert.equal(await xminOf(shop.orgId), xmin, "placing orders wrote the shop row");
    assert.deepEqual(await catalogSlots(shop.orgId), slots, "placing orders changed the catalog cache key of catalog-domain queries");
    const now = await countersOf(shop.orgId);
    assert.equal(now.nextOrderNumber, counters.nextOrderNumber + 2);
    // The webhook took its block before its transaction; the direct call took three in it (a new customer, the order, its fulfillment order).
    assert.equal(now.nextLegacyId, counters.nextLegacyId + BigInt(PREALLOCATED_LEGACY_IDS) + 3n);

    // A redelivery takes no number.
    assert.equal((await deliver(app, shop.orgId, completed(shop, webhook, "cache@example.com"))).status, 200);
    assert.deepEqual(await countersOf(shop.orgId), now);
  });

  test("a cart is inserted beside an open order transaction without waiting; under the old shop row lock it waited", async () => {
    const { shop, stripe, app } = await world();
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], "held@example.com");
    const session = sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), email: "held@example.com", paymentIntent: `pi_${c.sessionId}` }) as unknown as SessionLike;
    /** One cart row inserted with a 50 ms lock timeout: it fails with 55P03 if anything holds the shop row against its foreign key. */
    const insertCart = () => withTx(t.db, async (tx) => {
      await tx.execute(sql`select set_config('lock_timeout', '50ms', true)`);
      const started = performance.now();
      await tx.insert(carts).values({ orgId: shop.orgId, id: randomUUIDv7(), token: `held-${randomUUIDv7()}`, keySha256: "held", currency: "CAD", createdAt: new Date(), updatedAt: new Date() });
      return performance.now() - started;
    }, { orgId: shop.orgId });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    // The direct call takes its numbers in its transaction (the counter row stays locked to the commit): the most an order holds.
    const held = withTx(t.db, async (tx) => {
      const made = await ensureOrder(tx, { orgId: shop.orgId, eventId: "evt_held", now: new Date() }, session, { livemode: false });
      entered();
      await gate;
      return made;
    }, { orgId: shop.orgId });
    try {
      await waitForBarrier(inside, held, "ensureOrder holding the counter lock");
      const ms = await insertCart();
      const viaCartCode = performance.now();
      const made = await withOrg(shop.orgId, () => writeCart(shop.ctx, { kind: "create", input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }] } }));
      assert.deepEqual(made.userErrors, []);
      console.log(`cart insert beside an open order: ${ms.toFixed(2)} ms raw insert, ${(performance.now() - viaCartCode).toFixed(2)} ms writeCart`);
      assert.ok(ms < 50, `the cart insert took ${ms} ms`);
    } finally {
      release();
    }
    assert.equal((await held)?.created, true);

    // The same insert beside the old lock (the shop row FOR UPDATE, as ensureOrder took it before 0808) waits, and runs out.
    const old = await t.pool.connect();
    try {
      await old.query("begin");
      await old.query("select next_order_number from base.cm__shops where org_id = $1 for update", [shop.orgId]);
      await assert.rejects(insertCart(), (error: { cause?: { code?: string }; code?: string }) => (error.cause?.code ?? error.code) === "55P03");
    } finally {
      await old.query("rollback");
      old.release();
    }
  });

  test(`${N} paid sessions delivered at once beside ${N} new carts on one shop: no deadlock, every number and legacy id once, stock exact`, async () => {
    const { shop, stripe, app } = await world(4 * N);
    const { orgId } = shop;
    // Some buyers pay for two carts: both orders name one customer, whichever made it.
    const emailOf = (i: number) => `buyer${i % Math.max(1, Math.floor(N * 3 / 4))}@example.com`;
    const ready = [];
    for (let i = 0; i < N; i++) ready.push(await beginCheckout(app, shop, stripe, i % 2 ? [{ variant: shop.B, quantity: 1 }, { variant: shop.A, quantity: 2 }] : [{ variant: shop.A, quantity: 2 }, { variant: shop.B, quantity: 1 }], [], emailOf(i)));
    const level = async (variantId: string) => (await t.db.select().from(inventoryLevels).where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, variantId))))[0];
    const [a, b] = [await level(shop.A.id), await level(shop.B.id)];
    const counters = await countersOf(orgId);
    const xmin = await xminOf(orgId);
    const deadlocksBefore = await deadlocks();

    const timed = async <T>(run: () => Promise<T>) => { const started = performance.now(); const value = await run(); return { value, ms: performance.now() - started }; };
    const started = performance.now();
    const results = await Promise.allSettled([
      ...ready.map((c, i) => timed(() => deliver(app, orgId, completed(shop, c, emailOf(i))))),
      ...Array.from({ length: N }, () => timed(() => withOrg(orgId, () => writeCart(shop.ctx, { kind: "create", input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }] } })))),
    ]);
    const wall = performance.now() - started;
    assert.deepEqual(results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason)), []);
    const settled = results.map((r) => (r as PromiseFulfilledResult<{ value: unknown; ms: number }>).value);
    const statuses = await Promise.all(settled.slice(0, N).map(async (s) => { const res = s.value as Response; return res.status === 200 ? 200 : `${res.status} ${await res.text()}`; }));
    assert.deepEqual(statuses, Array(N).fill(200));
    assert.deepEqual(settled.slice(N).map((s) => (s.value as Awaited<ReturnType<typeof writeCart>>).userErrors).flat(), []);

    const pct = (xs: number[], p: number) => { const s = [...xs].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]; };
    const orderMs = settled.slice(0, N).map((s) => s.ms), cartMs = settled.slice(N).map((s) => s.ms);
    console.log(`stress N=${N}: wall ${wall.toFixed(1)} ms; webhook p50 ${pct(orderMs, 0.5).toFixed(1)} p95 ${pct(orderMs, 0.95).toFixed(1)} max ${Math.max(...orderMs).toFixed(1)} ms; cart p50 ${pct(cartMs, 0.5).toFixed(1)} p95 ${pct(cartMs, 0.95).toFixed(1)} max ${Math.max(...cartMs).toFixed(1)} ms`);

    assert.equal(await deadlocks(), deadlocksBefore, "deadlocks");
    const placed = await t.db.select().from(orders).where(and(eq(orders.orgId, orgId), inArray(orders.checkoutId, ready.map((c) => c.checkout.id))));
    assert.equal(placed.length, N);
    assert.equal(new Set(placed.map((o) => o.number)).size, N, "duplicate order numbers");
    const buyers = await t.db.select().from(customers).where(eq(customers.orgId, orgId));
    assert.equal(buyers.length, new Set(ready.map((_, i) => emailOf(i))).size);
    const fos = await t.db.select({ legacyId: fulfillmentOrders.legacyId }).from(fulfillmentOrders).where(and(eq(fulfillmentOrders.orgId, orgId), inArray(fulfillmentOrders.orderId, placed.map((o) => o.id))));
    assert.equal(fos.length, N);
    const legacyIds = [...placed.map((o) => o.legacyId), ...buyers.map((c) => c.legacyId), ...fos.map((f) => f.legacyId)];
    assert.equal(new Set(legacyIds).size, legacyIds.length, "duplicate legacy ids");
    const after = await countersOf(orgId);
    assert.ok(Math.max(...placed.map((o) => o.number)) < after.nextOrderNumber);
    assert.ok(legacyIds.every((id) => id < after.nextLegacyId));
    assert.equal(after.nextOrderNumber, counters.nextOrderNumber + N, "an order number was taken and not used");
    assert.equal(await xminOf(orgId), xmin, "the shop row was written");

    const holds = await t.db.select({ status: inventoryReservations.status }).from(inventoryReservations).where(and(eq(inventoryReservations.orgId, orgId), inArray(inventoryReservations.checkoutId, ready.map((c) => c.checkout.id))));
    assert.deepEqual([...new Set(holds.map((h) => h.status))], ["consumed"]);
    const [a2, b2] = [await level(shop.A.id), await level(shop.B.id)];
    assert.deepEqual([a2.committed - a.committed, a2.reserved - a.reserved, a2.onHand], [2 * N, -2 * N, a.onHand]);
    assert.deepEqual([b2.committed - b.committed, b2.reserved - b.reserved, b2.onHand], [N, -N, b.onHand]);
    const completedCheckouts = await t.db.select({ id: checkouts.id }).from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.status, "completed")));
    assert.equal(completedCheckouts.length, N);
    const violations = (await checkInvariants(t.pool)).filter((v) => v.ref.includes(orgId) || v.invariant === "order_number_below_counter");
    assert.equal(formatViolations(violations), "");
  });

  /** `n` copyable ORDER metafield definitions, and the cart of `c` carrying a value for each. */
  async function cartFields(shop: Shop, cartId: string, n: number) {
    await withTx(t.db, async (tx) => {
      const have = await tx.select({ key: metafieldDefinitions.key }).from(metafieldDefinitions).where(eq(metafieldDefinitions.orgId, shop.orgId));
      const missing = Array.from({ length: n }, (_, i) => `field${i}`).filter((k) => !have.some((h) => h.key === k));
      if (missing.length) {
        const legacy = (await allocateLegacyIdsInTx(tx, shop.orgId, missing.length))!;
        await tx.insert(metafieldDefinitions).values(missing.map((key, i) => ({
          orgId: shop.orgId, id: randomUUIDv7(), legacyId: legacy[i], ownerType: "ORDER" as const, namespace: "gift", key, name: key, type: "single_line_text_field", storefrontAccess: false, cartToOrderCopyable: true,
        })));
      }
      await tx.update(carts).set({ cartMetafields: Array.from({ length: n }, (_, i) => ({ namespace: "gift", key: `field${i}`, type: "single_line_text_field", value: `v${i}` })) })
        .where(and(eq(carts.orgId, shop.orgId), eq(carts.id, cartId)));
    }, { orgId: shop.orgId });
  }
  const cartIdOf = async (shop: Shop, checkoutId: string) => (await t.db.select({ cartId: checkouts.cartId }).from(checkouts).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.id, checkoutId))))[0].cartId;
  const draftFor = (shop: Shop, email: string, variantId: string, quantity: number) =>
    withTx(t.db, (tx) => createDraft(tx, shop.orgId, { email, lines: [{ kind: "variant", variantId, quantity }] }, new Date()), { orgId: shop.orgId });
  const complete = (shop: Shop, d: { id: string; version: number }) =>
    withOrg(shop.orgId, () => completeDraft(t.db, undefined, {} as CompletePayment, shop.orgId, randomUUIDv7(), d.id, d.version, true));

  test("H1: carts with 22 copied metafields (and large ones past the block) paid beside draft completions of the same variant: no deadlock, no counter lock after stock", async () => {
    const rounds = 6;
    const { shop, stripe, app } = await world(400);
    const { orgId } = shop;
    const ready: Awaited<ReturnType<typeof beginCheckout>>[] = [];
    for (let i = 0; i < rounds; i++) {
      // Odd rounds buy 12 units: the order's bound (src/checkout/orders.ts legacyIdsAfterStock) passes its preallocated block, which is topped up before stock.
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: i % 2 ? 12 : 1 }], [], `fields${i}@example.com`);
      await cartFields(shop, await cartIdOf(shop, c.checkout.id), 22);
      ready.push(c);
    }
    const drafts: Awaited<ReturnType<typeof draftFor>>[] = [];
    for (let i = 0; i < rounds; i++) drafts.push(await draftFor(shop, `draft${i}@example.com`, shop.A.id, 2));
    const deadlocksBefore = await deadlocks();
    const errors: string[] = [];
    const { value: results, all } = await counterStatements(() => Promise.allSettled(ready.flatMap((c, i) => [
      deliver(app, orgId, completed(shop, c, `fields${i}@example.com`)).then(async (res) => { if (res.status !== 200) errors.push(`${res.status} ${await res.text()}`); }),
      complete(shop, drafts[i]),
    ])));
    assert.deepEqual(results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason)), []);
    assert.deepEqual(errors, []);
    assert.equal(await deadlocks(), deadlocksBefore, "deadlocks");
    assert.deepEqual(counterAfterStock(all), [], "a transaction took the counter row after an inventory level");

    const placed = await t.db.select().from(orders).where(and(eq(orders.orgId, orgId), inArray(orders.checkoutId, ready.map((c) => c.checkout.id))));
    assert.equal(placed.length, rounds);
    const copied = await t.db.select({ ownerId: metafields.ownerId }).from(metafields).where(and(eq(metafields.orgId, orgId), inArray(metafields.ownerId, placed.map((o) => o.id))));
    assert.equal(copied.length, 22 * rounds, "every order copied its 22 cart metafields");
    // A small order took no counter statement in its own transaction; a large one took exactly one, its top-up, before its stock.
    const orderTxs = new Set(all.filter((s) => s.text.includes("cm__orders") && /^insert/i.test(s.text)).map((s) => s.tx));
    const inOrders = all.filter((s) => orderTxs.has(s.tx) && touchesCounters(s));
    const draftTxs = new Set(all.filter((s) => s.text.includes("cm__draft_orders") && /^update/i.test(s.text)).map((s) => s.tx));
    const topUps = inOrders.filter((s) => !draftTxs.has(s.tx));
    assert.equal(topUps.length, rounds / 2, "one top-up per large order, none for a small one");
    const violations = (await checkInvariants(t.pool)).filter((v) => v.ref.includes(orgId) || v.invariant === "order_number_below_counter");
    assert.equal(formatViolations(violations), "");
  });

  test("M1: a preallocation behind a held counter row fails with a bounded lock timeout instead of hanging", async () => {
    const { shop, stripe, app } = await world();
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], "timeout@example.com");
    const holder = await t.pool.connect();
    const previous = process.env.DATABASE_LOCK_TIMEOUT_MS;
    process.env.DATABASE_LOCK_TIMEOUT_MS = "300";
    try {
      await holder.query("begin");
      await holder.query("select 1 from base.cm__shop_counters where org_id = $1 for update", [shop.orgId]);
      const started = performance.now();
      const failure = await preallocateCheckoutOrderCounters(t.db, shop.orgId, c.checkout.id).then(() => null, (error: unknown) => error);
      const ms = performance.now() - started;
      assert.ok(failure, "the preallocation went through a held counter row");
      assert.ok(lockFailure(failure), `not a lock failure: ${String(failure)}`);
      assert.ok(ms < 3000, `it waited ${ms} ms`);
    } finally {
      if (previous === undefined) delete process.env.DATABASE_LOCK_TIMEOUT_MS; else process.env.DATABASE_LOCK_TIMEOUT_MS = previous;
      await holder.query("rollback");
      holder.release();
    }
    // With the row free again it goes through.
    assert.ok(await preallocateCheckoutOrderCounters(t.db, shop.orgId, c.checkout.id));
  });

  test("a delayed checkout client releases the counter before consuming the allocation", async () => {
    const { shop: { orgId } } = await world();
    const received = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const send = pg.Client.prototype.query;
    // Hold the database reply at the application boundary. PostgreSQL has already completed the update.
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      const first = args[0] as string | { text?: string };
      const text = typeof first === "string" ? first : first?.text ?? "";
      const result = (send as (...a: unknown[]) => unknown).apply(this, args);
      if (!text.includes(PREALLOCATES)) return result;
      return Promise.resolve(result).then(async (answer) => {
        received.resolve();
        await resume.promise;
        return answer;
      });
    } as typeof pg.Client.prototype.query;
    const held = withOrg(orgId, () => preallocateCheckoutOrderCounters(t.db, orgId, randomUUIDv7()));
    try {
      await waitForBarrier(received.promise, held, "the checkout allocation reply");
      const next = await t.pool.query("select next_order_number from base.cm__shop_counters where org_id = $1 for update nowait", [orgId]);
      assert.equal(next.rows[0].next_order_number, 1002);
    } finally {
      pg.Client.prototype.query = send;
      resume.resolve();
      await held;
    }
    assert.equal((await held)?.orderNumber, 1001);
  });

  test("a checkout stalled on its receipt leaves shared stock available to other buyers", async () => {
    const { shop, stripe, app } = await world();
    const email = "receipt@example.com";
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], email);
    const event = completed(shop, c, email);
    await t.pool.query(`create function base.cm_delay_receipt() returns trigger language plpgsql as $$
      begin perform pg_advisory_xact_lock(83, 17); return new; end $$;
      create trigger cm_delay_receipt before update of processed_at on base.cm__provider_events
      for each row when (new.processed_at is not null) execute function base.cm_delay_receipt()`);
    const gate = await t.pool.connect();
    try {
      await gate.query("begin");
      await gate.query("select pg_advisory_xact_lock(83, 17)");
      const order = deliver(app, shop.orgId, event);
      try {
        await untilWaiting({ t }, 1);
        // A separate writer must be able to change the same level before the receipt is released.
        const levels = await t.pool.query<{ reserved: number }>(
          "select reserved from base.cm__inventory_levels where org_id = $1 and variant_id = $2 for no key update nowait", [shop.orgId, shop.A.id]);
        assert.ok(levels.rows.some((row) => row.reserved === 1));
      } finally {
        await gate.query("rollback");
        assert.equal((await order).status, 200);
      }
    } finally {
      gate.release();
      await t.pool.query("drop trigger cm_delay_receipt on base.cm__provider_events; drop function base.cm_delay_receipt()");
    }
  });

  test("sign-in after a lost insert and checkout consent both proceed under a draft's customer KEY SHARE", async () => {
    const { shop: { orgId } } = await world();
    const email = "parked@example.com", id = randomUUIDv7();
    const signIn = () => withTx(t.db, (tx) => signInCustomer(tx, orgId, email, new Date()), { orgId });
    const gate = await t.pool.connect();
    try {
      // Park sign-in at allocation after its first lookup missed. A paid order can insert from preallocated ids.
      await gate.query("begin");
      await gate.query("select 1 from base.cm__shop_counters where org_id = $1 for update", [orgId]);
      const signingIn = signIn();
      await untilWaiting({ t }, 1);
      await t.db.insert(customers).values({ orgId, id, legacyId: 501n, email });
      await withTx(t.db, async (holder) => {
        const held = await holder.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, id))).for("key share");
        assert.equal(held.length, 1);
        await gate.query("rollback");
        const result = await signingIn;
        assert.equal(result.created, false);
        assert.equal(result.customer.id, id);
        assert.ok(result.customer.emailVerifiedAt);
        assert.equal((await signIn()).customer.id, id);
        const consent = await withTx(t.db, (tx) => recordConsentIn(tx, orgId, id, "subscribed", "checkout", new Date()), { orgId });
        assert.equal(consent?.acceptsMarketing, true);
        await holder.execute(sql`set local lock_timeout = '100ms'`);
        assert.ok(await allocateLegacyIdsInTx(holder, orgId, 1));
      }, { orgId });
    } finally {
      gate.release(true);
    }
  });

  test("M3: a paid order racing a first sign-in and a draft completion for the same new address makes one customer, with no unique violation", async () => {
    const rounds = 6;
    const { shop, stripe, app } = await world(100);
    const { orgId } = shop;
    const ready: Awaited<ReturnType<typeof beginCheckout>>[] = [];
    for (let i = 0; i < rounds; i++) ready.push(await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }], [], `race${i}@example.com`));
    const drafts: Awaited<ReturnType<typeof draftFor>>[] = [];
    for (let i = 0; i < rounds; i++) drafts.push(await draftFor(shop, `race${i}@example.com`, shop.A.id, 1));
    const deadlocksBefore = await deadlocks();
    const errors: string[] = [];
    const results = await Promise.allSettled(ready.flatMap((c, i) => [
      deliver(app, orgId, completed(shop, c, `race${i}@example.com`)).then(async (res) => { if (res.status !== 200) errors.push(`${res.status} ${await res.text()}`); }),
      withTx(t.db, (tx) => signInCustomer(tx, orgId, `race${i}@example.com`, new Date()), { orgId }),
      complete(shop, drafts[i]),
    ]));
    assert.deepEqual(results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason)), []);
    assert.deepEqual(errors, []);
    assert.equal(await deadlocks(), deadlocksBefore, "deadlocks");
    for (let i = 0; i < rounds; i++) {
      const rows = await t.db.select({ id: customers.id }).from(customers).where(and(eq(customers.orgId, orgId), eq(customers.email, `race${i}@example.com`)));
      assert.equal(rows.length, 1);
      const named = await t.db.select({ customerId: orders.customerId }).from(orders).where(and(eq(orders.orgId, orgId), eq(orders.email, `race${i}@example.com`)));
      assert.equal(named.length, 2);
      assert.deepEqual(named.map((o) => o.customerId), [rows[0].id, rows[0].id], "both orders name the one customer");
    }
  });

  test("M-A: a large paid order (topped up past its block) racing a first sign-in and a draft completion for the same new address: no deadlock; uncontested, top-up before the customer insert", async () => {
    const rounds = 6;
    const { shop, stripe, app } = await world(400);
    const { orgId } = shop;
    const email = (i: number) => `large${i}@example.com`;
    const ready: Awaited<ReturnType<typeof beginCheckout>>[] = [];
    // 12 units: the order's bound (legacyIdsAfterStock) passes its preallocated block, so it tops up from the counter row.
    for (let i = 0; i < rounds; i++) ready.push(await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 12 }], [], email(i)));
    const drafts: Awaited<ReturnType<typeof draftFor>>[] = [];
    for (let i = 0; i < rounds; i++) drafts.push(await draftFor(shop, email(i), shop.A.id, 1));
    const solo = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 12 }], [], "large-solo@example.com");
    const deadlocksBefore = await deadlocks();
    const errors: string[] = [];
    const { value: results, all } = await counterStatements(() => Promise.allSettled(ready.flatMap((c, i) => [
      deliver(app, orgId, completed(shop, c, email(i))).then(async (res) => { if (res.status !== 200) errors.push(`${res.status} ${await res.text()}`); }),
      withTx(t.db, (tx) => signInCustomer(tx, orgId, email(i), new Date()), { orgId }),
      complete(shop, drafts[i]),
    ])));
    assert.deepEqual(results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason)), []);
    assert.deepEqual(errors, []);
    assert.equal(await deadlocks(), deadlocksBefore, "deadlocks");
    assert.deepEqual(counterAfterStock(all), [], "a transaction took the counter row after an inventory level");
    for (let i = 0; i < rounds; i++) {
      const rows = await t.db.select({ id: customers.id }).from(customers).where(and(eq(customers.orgId, orgId), eq(customers.email, email(i))));
      assert.equal(rows.length, 1);
    }
    // Each paid order's transaction took its top-up from the counter row before it sent any customer insert, the order a sign-in and a draft keep.
    // Which racer creates the customer is up to the scheduler (under CI load the sign-in or the draft often wins every round), so the race checks
    // the order only where the paid order did insert; the uncontested order below inserts every time.
    const draftTxs = new Set(all.filter((s) => s.text.includes("cm__draft_orders") && /^update/i.test(s.text)).map((s) => s.tx));
    const orderTxs = [...new Set(all.filter((s) => s.text.includes("cm__orders") && /^insert/i.test(s.text) && !draftTxs.has(s.tx)).map((s) => s.tx))];
    assert.equal(orderTxs.length, rounds);
    for (const tx of orderTxs) {
      const own = all.filter((s) => s.tx === tx);
      const topUp = own.findIndex(touchesCounters);
      assert.ok(topUp >= 0, "the large order topped up its block");
      const insert = own.findIndex((s) => /^insert/i.test(s.text) && s.text.includes("cm__customers"));
      if (insert >= 0) assert.ok(topUp < insert, "the top-up came before the customer insert");
    }

    // The same large order for a new address with nothing racing it inserts its customer, and takes its top-up first.
    const { value: soloRes, all: soloAll } = await counterStatements(() => deliver(app, orgId, completed(shop, solo, "large-solo@example.com")));
    assert.equal(soloRes.status, 200, await soloRes.clone().text());
    const soloTxs = [...new Set(soloAll.filter((s) => s.text.includes("cm__orders") && /^insert/i.test(s.text)).map((s) => s.tx))];
    assert.equal(soloTxs.length, 1);
    const own = soloAll.filter((s) => s.tx === soloTxs[0]);
    const topUp = own.findIndex(touchesCounters);
    const insert = own.findIndex((s) => /^insert/i.test(s.text) && s.text.includes("cm__customers"));
    assert.ok(topUp >= 0, "the uncontested large order topped up its block");
    assert.ok(insert >= 0, "the uncontested large order inserted its customer");
    assert.ok(topUp < insert, "the top-up came before the customer insert");
    assert.deepEqual(counterAfterStock(soloAll), [], "the uncontested order took the counter row after an inventory level");
    const soloRows = await t.db.select({ id: customers.id }).from(customers).where(and(eq(customers.orgId, orgId), eq(customers.email, "large-solo@example.com")));
    assert.equal(soloRows.length, 1);
  });

  test("L2: a task the order transaction leaves behind takes no ids from the block once the transaction settled", async () => {
    const { shop, stripe, app } = await world();
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], "block@example.com");
    const counters = (await preallocateCheckoutOrderCounters(t.db, shop.orgId, c.checkout.id))!;
    const inBlock = (id: bigint) => id >= BigInt(counters.firstLegacyId) && id < BigInt(counters.firstLegacyId + counters.legacyCount);
    let later!: Promise<bigint[] | null>;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const inside = await withPreallocatedOrder(counters, async () => {
      later = gate.then(() => withTx(t.db, (tx) => allocateLegacyIdsInTx(tx, shop.orgId, 1), { orgId: shop.orgId }));
      return withTx(t.db, (tx) => allocateLegacyIdsInTx(tx, shop.orgId, 1), { orgId: shop.orgId });
    });
    release();
    assert.ok(inside && inBlock(inside[0]), "inside the order transaction the id comes from the block");
    const [afterwards] = (await later)!;
    assert.ok(!inBlock(afterwards), "after it, from the counter row");
  });
});
