// The sweeper under a slow or failing Stripe (review fix round 2, R6): every Stripe call is bounded by the time the run has left, a row
// whose state cannot be established is put back for later so it cannot starve the rows behind it, and a checkout that a payment marked for
// closure has a pass of its own. Each test gets a database of its own, because the sweeper looks at every org of its database.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, beforeEach, describe, test } from "node:test";
import { createDb } from "../db/client.ts";
import { setLogSink } from "../ops/log.ts";
import { sweepExpiredCheckouts } from "./sweep.ts";
import { stripePort } from "./stripe.ts";
import type { CallOptions } from "./stripe.ts";
import { fakeDeps, FakeStripe, newCart, seedShop, testApp, testDatabase } from "./test-support.ts";
import type { Shop } from "./test-support.ts";

const NEVER = new Promise<never>(() => {});

describe("the sweeper under a slow Stripe", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let n = 0;
  const unmute = setLogSink(() => {}); // expected failures are logged as errors
  after(async () => { await t?.drop(); unmute(); });
  beforeEach(async () => {
    await t?.drop();
    t = await testDatabase(`swp_${++n}`);
    shop = await seedShop(t.db, { stockA: 5 });
    stripe = new FakeStripe();
  });

  /** A checkout through the real route. `due` makes its hold run out already. */
  const begin = async (due = true, quantity = 1) => {
    const cart = await newCart(shop, [{ variant: shop.B, quantity }]);
    await testApp(t.db, fakeDeps(stripe)).request(`/checkout/${cart.token}?key=${cart.key}`);
    const { rows: [row] } = await t.pool.query("select id, stripe_session_id from base.cm__checkouts where cart_id = $1", [cart.id]);
    if (due) await t.pool.query("update base.cm__checkouts set expires_at = now() - interval '1 minute' where id = $1", [row.id]);
    return { cart, id: row.id as string, sessionId: row.stripe_session_id as string };
  };
  const statusOf = async (id: string) => (await t.pool.query("select status from base.cm__checkouts where id = $1", [id])).rows[0].status as string;
  const reserved = async () => (await t.pool.query("select reserved from base.cm__inventory_levels where variant_id = $1", [shop.B.id])).rows[0].reserved as number;
  const mark = (id: string) => t.pool.query("update base.cm__checkouts set close_requested_at = now() where id = $1", [id]);
  /** Makes the Stripe calls named here never answer, and records every retrieve. */
  const hang = (sessions: string[], only: "retrieve" | "expire" = "retrieve") => {
    const retrieved: string[] = [];
    const retrieve = stripe.retrieveSession.bind(stripe);
    const expire = stripe.expireSession.bind(stripe);
    stripe.retrieveSession = async (id: string, _o?: CallOptions) => { retrieved.push(id); return only === "retrieve" && sessions.includes(id) ? NEVER : retrieve(id); };
    stripe.expireSession = async (id: string, _o?: CallOptions) => (only === "expire" && sessions.includes(id) ? NEVER : expire(id));
    return retrieved;
  };

  test("the no-Stripe sweep returns inside its budget when the pool is occupied", async () => {
    const small = createDb(t.url, 1);
    const connection = await small.pool.connect();
    const sweep = sweepExpiredCheckouts(small.db, { budgetMs: 400 });
    try {
      const timed = AbortSignal.timeout(750);
      const result = await Promise.race([sweep, new Promise<null>((resolve) => timed.addEventListener("abort", () => resolve(null), { once: true }))]);
      assert.deepEqual(result, { released: 0, paid: [], unresolved: [], closed: 0 });
    } finally {
      connection.release();
      await sweep;
      await small.pool.end();
    }
  });

  test("a locked checkout table does not leave a page read holding the sweep pool", async () => {
    const small = createDb(t.url, 1);
    const lock = await t.pool.connect();
    try {
      await lock.query("begin");
      await lock.query("lock table base.cm__checkouts in access exclusive mode");
      const result = await sweepExpiredCheckouts(small.db, { budgetMs: 400 });
      assert.deepEqual(result, { released: 0, paid: [], unresolved: [], closed: 0 });
      const timed = AbortSignal.timeout(750);
      const reusable = await Promise.race([
        small.pool.query("select 1").then(() => true),
        new Promise<false>((resolve) => timed.addEventListener("abort", () => resolve(false), { once: true })),
      ]);
      assert.equal(reusable, true);
    } finally {
      await lock.query("rollback");
      lock.release();
      await small.pool.end();
    }
  });

  test("R6: three rows whose Stripe call never answers do not starve the rows behind them, and the run ends inside its budget", { timeout: 8_000 }, async () => {
    const slow = [await begin(), await begin(), await begin()];
    await t.pool.query("update base.cm__checkouts set expires_at = now() - interval '1 hour' where id = any($1)", [slow.map((r) => r.id)]);
    const good = [await begin(), await begin()];
    hang(slow.map((r) => r.sessionId));
    const started = Date.now();
    const result = await sweepExpiredCheckouts(t.db, { stripe, budgetMs: 2_500, callTimeoutMs: 300 });
    assert.ok(Date.now() - started < 2_000, `took ${Date.now() - started} ms`);
    assert.equal(result.released, 2, "both rows behind the slow ones are released in the same run");
    assert.deepEqual([...result.unresolved].sort(), slow.map((r) => r.sessionId).sort());
    assert.deepEqual(await Promise.all(good.map((r) => statusOf(r.id))), ["expired", "expired"]);
    assert.deepEqual(await Promise.all(slow.map((r) => statusOf(r.id))), ["open", "open", "open"], "their holds stay");
    assert.equal(await reserved(), 3);
  });

  test("R6: a call is bounded by the time left in the run, not only by its own timeout", { timeout: 8_000 }, async () => {
    const slow = await begin();
    hang([slow.sessionId]);
    const started = Date.now();
    const result = await sweepExpiredCheckouts(t.db, { stripe, budgetMs: 600, callTimeoutMs: 5_000 });
    assert.ok(Date.now() - started < 1_500, `took ${Date.now() - started} ms`);
    assert.deepEqual(result.unresolved, [slow.sessionId]);
  });

  test("R6: the Stripe call gets the remaining time as its own timeout", async () => {
    await begin();
    const seen: (number | undefined)[] = [];
    const retrieve = stripe.retrieveSession.bind(stripe);
    stripe.retrieveSession = async (id: string, o?: CallOptions) => { seen.push(o?.timeoutMs); return retrieve(id); };
    await sweepExpiredCheckouts(t.db, { stripe, budgetMs: 4_000, callTimeoutMs: 2_500 });
    assert.equal(seen.length, 1);
    assert.ok(seen[0]! > 0 && seen[0]! <= 2_500, `timeoutMs ${seen[0]}`);
  });

  test("R6: a row whose state could not be established is put back: the next run skips it until its time comes", { timeout: 8_000 }, async () => {
    const slow = await begin();
    const retrieved = hang([slow.sessionId]);
    const now = new Date();
    const first = await sweepExpiredCheckouts(t.db, { stripe, now, budgetMs: 2_000, callTimeoutMs: 200 });
    assert.deepEqual(first.unresolved, [slow.sessionId]);
    const second = await sweepExpiredCheckouts(t.db, { stripe, now, budgetMs: 2_000, callTimeoutMs: 200 });
    assert.deepEqual(second.unresolved, []);
    assert.deepEqual(retrieved, [slow.sessionId], "not asked again");
    const later = await sweepExpiredCheckouts(t.db, { stripe, now: new Date(now.getTime() + 10 * 60_000), budgetMs: 2_000, callTimeoutMs: 200 });
    assert.deepEqual(later.unresolved, [slow.sessionId], "asked again when its time has come");
    assert.deepEqual(retrieved, [slow.sessionId, slow.sessionId]);
  });

  /** Another transaction holds `query`'s row lock until `done()` (or, as a backstop, `afterMs`), as a request in the middle of a payment would. */
  const hold = async (query: string, params: unknown[], afterMs = 4_000) => {
    const client = await t.pool.connect();
    await client.query("begin");
    await client.query(query, params);
    let open = true;
    const done = async () => { if (!open) return; open = false; clearTimeout(timer); await client.query("rollback").catch(() => {}); client.release(); };
    const timer = setTimeout(() => { void done(); }, afterMs);
    return { done };
  };
  const older = (ids: string[]) => t.pool.query("update base.cm__checkouts set expires_at = now() - interval '1 hour' where id = any($1)", [ids]);
  /** Makes the retrieve of these sessions succeed, but only after `ms`. Records every retrieve. */
  const slowRead = (sessions: string[], ms: number) => {
    const retrieved: string[] = [];
    const retrieve = stripe.retrieveSession.bind(stripe);
    stripe.retrieveSession = async (id: string, _o?: CallOptions) => {
      retrieved.push(id);
      if (sessions.includes(id)) await new Promise((r) => setTimeout(r, ms));
      return retrieve(id);
    };
    return retrieved;
  };

  test("N6: noting the retry time on a row another transaction holds locked cannot outlast the run's budget, and the rows behind it still run", { timeout: 10_000 }, async () => {
    const locked = await begin();
    await older([locked.id]);
    const good = await begin();
    hang([locked.sessionId]);
    const holder = await hold("select id from base.cm__checkouts where id = $1 for update", [locked.id]);
    try {
      const started = Date.now();
      const result = await sweepExpiredCheckouts(t.db, { stripe, budgetMs: 2_000, callTimeoutMs: 300 });
      assert.ok(Date.now() - started < 2_300, `took ${Date.now() - started} ms`);
      assert.deepEqual(result.unresolved, [locked.sessionId]);
      assert.equal(result.released, 1, "the row behind it is released in the same run");
      assert.equal(await statusOf(good.id), "expired");
      assert.equal(await statusOf(locked.id), "open");
    } finally { await holder.done(); }
  });

  test("N6: a release that waits on a lock is cut off by the run's budget, not by the 5 s lock timeout, and the hold stays", { timeout: 10_000 }, async () => {
    const blocked = await begin();
    stripe.sessions.get(blocked.sessionId)!.status = "expired"; // no Stripe call needed: the release is the slow part
    await older([blocked.id]);
    const good = await begin();
    const holder = await hold("select id from base.cm__carts where id = $1 for update", [blocked.cart.id]); // release locks the cart first
    try {
      const started = Date.now();
      const result = await sweepExpiredCheckouts(t.db, { stripe, budgetMs: 2_000, callTimeoutMs: 2_500 });
      assert.ok(Date.now() - started < 2_300, `took ${Date.now() - started} ms`);
      assert.deepEqual(result.unresolved, [blocked.sessionId]);
      assert.equal(await statusOf(good.id), "expired", "the row behind it is released in the same run");
      assert.equal(await statusOf(blocked.id), "open");
    } finally { await holder.done(); }
    const later = await sweepExpiredCheckouts(t.db, { stripe, now: new Date(Date.now() + 10 * 60_000) });
    assert.equal(later.released, 1, "released by a later run, once the lock is gone");
    assert.equal(await statusOf(blocked.id), "expired");
  });

  test("N6: a completed session still waiting for its order is put back too: the next run does not read it again", async () => {
    const row = await begin();
    stripe.complete(row.sessionId);
    const retrieved = slowRead([], 0);
    const now = new Date();
    assert.deepEqual((await sweepExpiredCheckouts(t.db, { stripe, now })).paid, [row.sessionId]);
    assert.deepEqual((await sweepExpiredCheckouts(t.db, { stripe, now })).paid, []);
    assert.deepEqual(retrieved, [row.sessionId], "not asked again");
    assert.equal(await statusOf(row.id), "open", "its hold stays");
    assert.deepEqual((await sweepExpiredCheckouts(t.db, { stripe, now: new Date(now.getTime() + 10 * 60_000) })).paid, [row.sessionId], "asked again when its time has come");
  });

  test("N6: a prefix of slow successful reads cannot starve the rows behind it: every row visited is put back, so later runs get further", { timeout: 10_000 }, async () => {
    const head = [await begin(), await begin(), await begin(), await begin()];
    for (const r of head) stripe.complete(r.sessionId);
    await older(head.map((r) => r.id));
    const good = await begin();
    const retrieved = slowRead(head.map((r) => r.sessionId), 300);
    const now = new Date();
    for (let run = 0; run < 4 && (await statusOf(good.id)) === "open"; run++) await sweepExpiredCheckouts(t.db, { stripe, now, budgetMs: 1_000 });
    assert.equal(await statusOf(good.id), "expired", "reached within a few runs");
    assert.equal(new Set(retrieved).size, retrieved.length, `no session read twice: ${retrieved.join(", ")}`);
  });

  for (const pass of ["due", "closure"] as const) {
    test(`the 30-minute preview cadence gives the next ${pass} checkout a turn`, async () => {
      const closure = pass === "closure";
      const slow = await begin(!closure);
      const next = await begin(!closure);
      if (closure) {
        await mark(slow.id);
        await mark(next.id);
        await t.pool.query("update base.cm__checkouts set expires_at = now() + interval '2 hours'");
      }
      const visited = hang([slow.sessionId]);
      const start = Date.now();
      const run = (now: number) => sweepExpiredCheckouts(t.db, {
        stripe, now: new Date(now), budgetMs: 800, closeBudgetMs: 400, pageSize: 1, closeBatch: 1,
      });
      await run(start);
      assert.deepEqual(visited, [slow.sessionId]);
      assert.equal(await statusOf(next.id), "open");
      await run(start + 30 * 60_000);
      assert.equal(visited[1], next.sessionId);
      assert.equal(await statusOf(next.id), "expired");
      assert.equal(await statusOf(slow.id), "open");
    });
  }

  test("a slow open-session read that leaves no time to expire it still goes to the back of the queue", async (test) => {
    const slow = await begin();
    const next = await begin();
    const start = Date.now();
    let clock = start;
    test.mock.method(Date, "now", () => clock);
    const retrieve = stripe.retrieveSession.bind(stripe);
    stripe.retrieveSession = async (id: string) => {
      if (id === slow.sessionId) clock += 550; // 50 ms of the 600 ms work budget remains
      return retrieve(id);
    };
    await sweepExpiredCheckouts(t.db, { stripe, budgetMs: 800 });
    assert.equal(await statusOf(next.id), "open");
    clock = start + 30 * 60_000;
    await sweepExpiredCheckouts(t.db, { stripe, now: new Date(clock), budgetMs: 800 });
    assert.equal(await statusOf(next.id), "expired");
  });

  test("R6: a session Stripe reports with no status is not released: only an explicit expired result, or a successful expire, releases", async () => {
    const odd = await begin();
    const retrieve = stripe.retrieveSession.bind(stripe);
    stripe.retrieveSession = async (id: string) => ({ ...(await retrieve(id)), status: null as never }); // the port's type allows null, the fake's does not
    const result = await sweepExpiredCheckouts(t.db, { stripe });
    assert.deepEqual([result.released, result.unresolved], [0, [odd.sessionId]]);
    assert.equal(await statusOf(odd.id), "open");
    assert.equal(await reserved(), 1);
  });

  test("R6: an expire call that never answers leaves the hold in place", { timeout: 8_000 }, async () => {
    const row = await begin();
    hang([row.sessionId], "expire");
    const result = await sweepExpiredCheckouts(t.db, { stripe, budgetMs: 2_000, callTimeoutMs: 200 });
    assert.deepEqual([result.released, result.unresolved], [0, [row.sessionId]]);
    assert.equal(await statusOf(row.id), "open");
  });

  test("R6: a session Stripe already reports expired is released without another expire call", async () => {
    const row = await begin();
    stripe.sessions.get(row.sessionId)!.status = "expired";
    let expires = 0;
    const expire = stripe.expireSession.bind(stripe);
    stripe.expireSession = async (id: string) => { expires++; return expire(id); };
    const result = await sweepExpiredCheckouts(t.db, { stripe });
    assert.deepEqual([result.released, expires, await statusOf(row.id)], [1, 0, "expired"]);
  });

  describe("checkouts marked for closure (close_requested_at, set when another checkout of the cart was paid)", () => {
    test("R6: a marked open checkout has its session ended at Stripe and its hold given back, before it is due", async () => {
      const row = await begin(false);
      await mark(row.id);
      const result = await sweepExpiredCheckouts(t.db, { stripe });
      assert.deepEqual([result.closed, result.released], [1, 0]);
      assert.equal(stripe.sessions.get(row.sessionId)!.status, "expired");
      assert.equal(await statusOf(row.id), "expired");
      assert.equal(await reserved(), 0);
    });

    test("R6: an unmarked open checkout on a completed cart is left alone (its order may still be processing)", async () => {
      const row = await begin(false);
      await t.pool.query("update base.cm__carts set status = 'completed' where id = $1", [row.cart.id]);
      const result = await sweepExpiredCheckouts(t.db, { stripe });
      assert.equal(result.closed, 0);
      assert.equal(stripe.sessions.get(row.sessionId)!.status, "open");
      assert.equal(await statusOf(row.id), "open");
    });

    test("R6: a marked checkout whose session was paid first keeps its hold and its mark, and is reported", async () => {
      const row = await begin(false);
      await mark(row.id);
      stripe.complete(row.sessionId);
      const result = await sweepExpiredCheckouts(t.db, { stripe });
      assert.deepEqual([result.closed, result.released, result.paid], [0, 0, [row.sessionId]]);
      assert.equal(await statusOf(row.id), "open");
      assert.equal((await t.pool.query("select close_requested_at is not null as marked from base.cm__checkouts where id = $1", [row.id])).rows[0].marked, true);
    });

    test("R6: a marked checkout whose session is already expired at Stripe is released without an expire call", async () => {
      const row = await begin(false);
      await mark(row.id);
      stripe.sessions.get(row.sessionId)!.status = "expired";
      const result = await sweepExpiredCheckouts(t.db, { stripe });
      assert.deepEqual([result.closed, await statusOf(row.id)], [1, "expired"]);
    });

    test("R6: a marked checkout that has no session yet is left alone", async () => {
      const row = await begin(false);
      await t.pool.query("update base.cm__checkouts set stripe_session_id = null where id = $1", [row.id]);
      await mark(row.id);
      const result = await sweepExpiredCheckouts(t.db, { stripe });
      assert.deepEqual([result.closed, result.unresolved, await statusOf(row.id)], [0, [], "open"]);
    });

    test("R6: rows that cannot be resolved cannot fill the queue: the batch is taken after filtering, so the rows behind them are still closed", async () => {
      const paid = [await begin(false), await begin(false), await begin(false)];
      for (const r of paid) { await mark(r.id); stripe.complete(r.sessionId); }
      await t.pool.query("update base.cm__checkouts set close_requested_at = now() - interval '1 hour' where id = any($1)", [paid.map((r) => r.id)]);
      const good = [await begin(false), await begin(false)];
      for (const r of good) await mark(r.id);
      const result = await sweepExpiredCheckouts(t.db, { stripe, closeBatch: 2 });
      assert.equal(result.closed, 2);
      assert.equal(result.paid.length, 3);
      assert.deepEqual(await Promise.all(good.map((r) => statusOf(r.id))), ["expired", "expired"]);
    });

    test("R6: closure has priority and a budget of its own: slow due rows do not keep a marked checkout open", { timeout: 8_000 }, async () => {
      const slow = [await begin(), await begin()];
      const marked = await begin(false);
      await mark(marked.id);
      hang(slow.map((r) => r.sessionId));
      const result = await sweepExpiredCheckouts(t.db, { stripe, budgetMs: 1_500, callTimeoutMs: 400 });
      assert.equal(result.closed, 1);
      assert.equal(await statusOf(marked.id), "expired");
    });

    test("R6: a marked checkout whose Stripe call fails is reported unresolved, keeps its hold, and is put back", async () => {
      const row = await begin(false);
      await mark(row.id);
      stripe.failRetrieve = true;
      const now = new Date();
      const first = await sweepExpiredCheckouts(t.db, { stripe, now });
      assert.deepEqual([first.closed, first.unresolved], [0, [row.sessionId]]);
      assert.equal(await statusOf(row.id), "open");
      stripe.failRetrieve = false;
      assert.equal((await sweepExpiredCheckouts(t.db, { stripe, now })).closed, 0, "not looked at again before its time");
      assert.equal((await sweepExpiredCheckouts(t.db, { stripe, now: new Date(now.getTime() + 10 * 60_000) })).closed, 1);
    });
  });
});

describe("stripePort bounds a call by the time it is given", () => {
  test("R6: retrieveSession with timeoutMs fails soon after, against a server that never answers, and does not retry", { timeout: 6_000 }, async () => {
    const sockets = new Set<import("node:net").Socket>();
    let requests = 0;
    const server = createServer(() => { requests++; }); // accepts the request and never answers
    server.on("connection", (s) => sockets.add(s));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = stripePort("sk_test_unused", { host: "127.0.0.1", port: (server.address() as AddressInfo).port, protocol: "http" });
      const started = Date.now();
      await assert.rejects(port.retrieveSession("cs_test_1", { timeoutMs: 300, retries: 0 }));
      assert.ok(Date.now() - started < 1_500, `took ${Date.now() - started} ms`);
      assert.equal(requests, 1, "no retry inside a bounded call");
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test("retries: 1 repeats a 500, and retries: 0 stops after it", { timeout: 10_000 }, async () => {
    let attempts = 0;
    const server = createServer((_req, res) => {
      attempts++;
      const body = attempts === 1
        ? { error: { type: "api_error", message: "unavailable" } }
        : { id: "cs_test_1", object: "checkout.session", status: "open", payment_status: "unpaid" };
      res.writeHead(attempts === 1 ? 500 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = stripePort("sk_test_unused", { host: "127.0.0.1", port: (server.address() as AddressInfo).port, protocol: "http" });
      const session = await port.retrieveSession("cs_test_1", { timeoutMs: 2_000, retries: 1 });
      assert.equal(session.status, "open");
      assert.equal(attempts, 2, "the 500 is tried again");
      attempts = 0;
      await assert.rejects(port.retrieveSession("cs_test_1", { timeoutMs: 2_000, retries: 0 }));
      assert.equal(attempts, 1, "retries: 0 gives up after the 500");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
