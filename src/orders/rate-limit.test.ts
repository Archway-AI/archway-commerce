// The sign-in failure limiter on its own: a sliding window per key, a bounded table, and a clock the test moves.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { FailureLimiter, FallbackLimiter, makeLimiter } from "./rate-limit.ts";

describe("FailureLimiter", () => {
  test("blocks a key after `max` failures inside the window, and says how long to wait", () => {
    let now = 1_000_000;
    const limiter = new FailureLimiter({ max: 3, windowMs: 60_000, now: () => now });
    for (let i = 0; i < 3; i++) {
      assert.equal(limiter.retryAfterSeconds("a"), 0);
      limiter.fail("a");
      now += 1_000;
    }
    assert.equal(limiter.retryAfterSeconds("a"), 57, "the first failure leaves the window 60 s after it, 3 s ago");
    assert.equal(limiter.retryAfterSeconds("b"), 0, "another key is not affected");
    now += 57_000;
    assert.equal(limiter.retryAfterSeconds("a"), 0, "the window has moved past the first failure");
  });

  test("clear() forgets one key's failures", () => {
    const limiter = new FailureLimiter({ max: 2, windowMs: 60_000 });
    limiter.fail("a"); limiter.fail("a");
    assert.ok(limiter.retryAfterSeconds("a") > 0);
    limiter.clear("a");
    assert.equal(limiter.retryAfterSeconds("a"), 0);
  });

  test("keeps at most maxKeys keys, dropping the oldest, so a flood of new keys cannot grow it without bound", () => {
    const limiter = new FailureLimiter({ max: 1, windowMs: 60_000, maxKeys: 3 });
    for (const key of ["k1", "k2", "k3", "k4"]) limiter.fail(key);
    assert.equal(limiter.size, 3);
    assert.equal(limiter.retryAfterSeconds("k1"), 0, "the oldest key was dropped");
    assert.ok(limiter.retryAfterSeconds("k4") > 0);
  });

  test("expired keys are swept, so an idle table empties", () => {
    let now = 0;
    const limiter = new FailureLimiter({ max: 1, windowMs: 1_000, now: () => now });
    limiter.fail("a"); limiter.fail("b");
    now = 5_000;
    limiter.fail("c");
    assert.equal(limiter.size, 1);
  });
});

describe("limiter stores", () => {
  /** Just enough of Upstash's REST pipeline for INCR, PEXPIRE NX, GET, PTTL and DEL, on a clock the test moves. */
  const fakeRedis = (clock: { now: number }, opts: { down?: () => boolean } = {}) => {
    const data = new Map<string, { n: number; exp: number | null }>();
    const calls: (string | number)[][][] = [];
    const fetch = async (url: string, init: { headers: Record<string, string>; body: string }) => {
      if (opts.down?.()) throw new Error("connect ECONNREFUSED");
      assert.equal(url, "https://redis.example/pipeline");
      assert.equal(init.headers.authorization, "Bearer tok");
      const commands = JSON.parse(init.body) as (string | number)[][];
      calls.push(commands);
      const live = (k: string) => { const e = data.get(k); if (e && e.exp !== null && e.exp <= clock.now) data.delete(k); return data.get(k); };
      const result = commands.map(([cmd, key, arg, flag]) => {
        const k = String(key);
        if (cmd === "INCR") { const e = live(k) ?? { n: 0, exp: null }; e.n += 1; data.set(k, e); return { result: e.n }; }
        if (cmd === "PEXPIRE") { const e = live(k)!; if (flag === "NX" && e.exp !== null) return { result: 0 }; e.exp = clock.now + Number(arg); return { result: 1 }; }
        if (cmd === "GET") return { result: live(k)?.n === undefined ? null : String(live(k)!.n) };
        if (cmd === "PTTL") { const e = live(k); return { result: !e ? -2 : e.exp === null ? -1 : e.exp - clock.now }; }
        if (cmd === "DEL") return { result: data.delete(k) ? 1 : 0 };
        return { error: `unknown command ${String(cmd)}` };
      });
      return { ok: true, json: async () => result };
    };
    return { fetch, calls, data };
  };
  const env = { UPSTASH_REDIS_REST_URL: "https://redis.example", UPSTASH_REDIS_REST_TOKEN: "tok" } as NodeJS.ProcessEnv;

  test("without UPSTASH_REDIS_REST_URL the limiter is the in-memory one", () => {
    assert.ok(makeLimiter({ name: "t", max: 1, windowMs: 1000 }, {} as NodeJS.ProcessEnv) instanceof FailureLimiter);
    assert.ok(makeLimiter({ name: "t", max: 1, windowMs: 1000 }, { UPSTASH_REDIS_REST_URL: "https://redis.example" } as NodeJS.ProcessEnv) instanceof FailureLimiter, "no token: not used");
  });

  test("with it set, the count lives in Redis, is shared by two limiters, expires with its window and clears", async () => {
    const clock = { now: 10_000 };
    const redis = fakeRedis(clock);
    const spec = { name: "ucp", max: 2, windowMs: 60_000 };
    const a = makeLimiter(spec, env, redis.fetch);
    const b = makeLimiter(spec, env, redis.fetch); // another serverless instance
    assert.ok(a instanceof FallbackLimiter);
    assert.equal(await a.retryAfterSeconds("1.2.3.4"), 0);
    await a.fail("1.2.3.4");
    await b.fail("1.2.3.4");
    assert.equal(await a.retryAfterSeconds("1.2.3.4"), 60, "b's failure counted for a too");
    assert.equal(await a.retryAfterSeconds("5.6.7.8"), 0);
    clock.now += 45_000;
    assert.equal(await b.retryAfterSeconds("1.2.3.4"), 15);
    clock.now += 15_000;
    assert.equal(await a.retryAfterSeconds("1.2.3.4"), 0, "the window passed");
    await a.fail("x"); await a.fail("x");
    assert.ok(await a.retryAfterSeconds("x") > 0);
    await a.clear("x");
    assert.equal(await b.retryAfterSeconds("x"), 0);
    assert.ok([...redis.data.keys()].every((k) => k.startsWith("rl:ucp:")));
  });

  test("a shared refusal leaves the local allowance available during an outage, and recovery keeps that limit", async () => {
    let now = 0;
    let down = false;
    const spec = { max: 2, windowMs: 60_000, now: () => now };
    class Shared extends FailureLimiter {
      override consume(key: string) {
        if (down) throw new Error("offline");
        return super.consume(key);
      }
    }
    const shared = new Shared(spec);
    const store = new FallbackLimiter(shared, new FailureLimiter(spec));
    shared.consume("k");
    now = 1000;
    assert.equal(await store.consume("k"), 0);
    assert.equal(await store.consume("k"), 59);
    down = true;
    now = 30_000;
    assert.equal(await store.consume("k"), 0);
    assert.equal(await store.consume("k"), 31);
    down = false;
    now = 60_000;
    assert.equal(await store.consume("k"), 1);
    now = 61_000;
    const answers = await Promise.all([store.consume("k"), store.consume("k")]);
    assert.deepEqual(answers, [0, 29]);
    assert.equal(shared.consume("k"), 0, "the local refusal did not use another shared allowance");
  });

  test("when Redis is down the local count answers, so the limit still holds", async () => {
    const clock = { now: 0 };
    let down = false;
    const redis = fakeRedis(clock, { down: () => down });
    const l = makeLimiter({ name: "t", max: 2, windowMs: 60_000, now: () => clock.now }, env, redis.fetch);
    await l.fail("k");
    down = true;
    await l.fail("k");
    assert.ok(await l.retryAfterSeconds("k") > 0, "two failures were counted even though Redis was unreachable for one");
    assert.equal(await l.retryAfterSeconds("other"), 0);
  });
});
