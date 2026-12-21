// A small in-memory limiter for failed sign-ins: a sliding window per key and a bounded table. It lives in one process, so on a
// serverless host each instance counts for itself. That slows online guessing of the admin token and does not replace a strong token.

import { logger } from "../ops/log.ts";

export const SIGN_IN_FAILURES_PER_CLIENT = 5;
export const SIGN_IN_WINDOW_MS = 10 * 60 * 1000;

export type FailureLimiterOptions = { max: number; windowMs: number; maxKeys?: number; now?: () => number };

export class FailureLimiter {
  readonly #max: number;
  readonly #windowMs: number;
  readonly #maxKeys: number;
  readonly #now: () => number;
  /** Failure times per key, oldest first. A Map iterates in insertion order, so the first key is the one touched longest ago. */
  readonly #failures = new Map<string, number[]>();

  constructor({ max, windowMs, maxKeys = 1000, now = Date.now }: FailureLimiterOptions) {
    this.#max = max;
    this.#windowMs = windowMs;
    this.#maxKeys = maxKeys;
    this.#now = now;
  }

  get size(): number {
    return this.#failures.size;
  }

  /** Seconds until `key` may try again: 0 when it may try now. */
  retryAfterSeconds(key: string): number {
    const recent = this.#recent(key);
    if (recent.length < this.#max) return 0;
    return Math.max(1, Math.ceil((recent[0] + this.#windowMs - this.#now()) / 1000));
  }

  consume(key: string): number {
    const wait = this.retryAfterSeconds(key);
    if (!wait) this.fail(key);
    return wait;
  }

  fail(key: string): void {
    const now = this.#now();
    this.#sweep(now);
    const recent = this.#recent(key);
    recent.push(now);
    this.#failures.delete(key); // re-insert, so this key becomes the newest
    this.#failures.set(key, recent);
    while (this.#failures.size > this.#maxKeys) this.#failures.delete(this.#failures.keys().next().value!);
  }

  clear(key: string): void {
    this.#failures.delete(key);
  }

  #recent(key: string): number[] {
    const since = this.#now() - this.#windowMs;
    return (this.#failures.get(key) ?? []).filter((t) => t > since);
  }

  #sweep(now: number): void {
    const since = now - this.#windowMs;
    for (const [key, times] of this.#failures) if (times[times.length - 1] <= since) this.#failures.delete(key);
  }
}

// ---- One interface, two stores ---------------------------------------------------------------------------------------------------------
// A limiter checks quotas and records attempts. FailureLimiter answers at once; a shared store answers later, so callers `await` every call.
// When UPSTASH_REDIS_REST_URL (and its token) are set, makeLimiter counts in Upstash Redis so every serverless instance shares one count; when
// Redis cannot be reached, that one call is counted in this process instead, so a Redis outage slows nothing down and opens nothing up.
export interface Limiter {
  /** Atomically count one attempt if there is room. Return 0 on admission or the seconds until a retry. */
  consume(key: string): number | Promise<number>;
  retryAfterSeconds(key: string): number | Promise<number>;
  fail(key: string): void | Promise<void>;
  clear(key: string): void | Promise<void>;
}

export type LimiterSpec = { name: string; max: number; windowMs: number; maxKeys?: number; now?: () => number };
type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;
type UpstashConfig = { url: string; token: string; fetch?: Fetch; timeoutMs?: number };

/** A fixed window per key held in Redis: INCR counts, PEXPIRE ... NX starts the clock at the first failure, GET and PTTL read both back. */
export class UpstashLimiter implements Limiter {
  readonly #spec: LimiterSpec;
  readonly #cfg: UpstashConfig;
  constructor(spec: LimiterSpec, cfg: UpstashConfig) {
    this.#spec = spec;
    this.#cfg = cfg;
  }

  async #run(commands: (string | number)[][]): Promise<unknown[]> {
    const doFetch = this.#cfg.fetch ?? (fetch as unknown as Fetch);
    const res = await doFetch(`${this.#cfg.url.replace(/\/+$/, "")}/pipeline`, {
      method: "POST", headers: { authorization: `Bearer ${this.#cfg.token}`, "content-type": "application/json" }, body: JSON.stringify(commands),
      signal: AbortSignal.timeout(this.#cfg.timeoutMs ?? 800),
    });
    const out = (await res.json()) as { result?: unknown; error?: string }[];
    if (!res.ok || !Array.isArray(out) || out.some((r) => r.error)) throw new Error("redis refused the command");
    return out.map((r) => r.result);
  }

  #redisKey = (key: string) => `rl:${this.#spec.name}:${key}`;

  async retryAfterSeconds(key: string): Promise<number> {
    const [count, ttl] = await this.#run([["GET", this.#redisKey(key)], ["PTTL", this.#redisKey(key)]]);
    if (Number(count ?? 0) < this.#spec.max) return 0;
    return Math.max(1, Math.ceil(Math.max(0, Number(ttl)) / 1000));
  }

  async consume(key: string): Promise<number> {
    const script = `
      if tonumber(redis.call('GET', KEYS[1]) or '0') >= tonumber(ARGV[1]) then
        return math.max(1, redis.call('PTTL', KEYS[1]))
      end
      if redis.call('INCR', KEYS[1]) == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[2]) end
      return 0
    `;
    const [waitMs] = await this.#run([["EVAL", script, 1, this.#redisKey(key), this.#spec.max, this.#spec.windowMs]]);
    return Math.ceil(Number(waitMs) / 1000);
  }

  async fail(key: string): Promise<void> {
    await this.#run([["INCR", this.#redisKey(key)], ["PEXPIRE", this.#redisKey(key), this.#spec.windowMs, "NX"]]);
  }

  async clear(key: string): Promise<void> {
    await this.#run([["DEL", this.#redisKey(key)]]);
  }
}

/** Tries the shared store first and, for any call it cannot answer, the local one. Both see every failure, so a later outage still knows it. */
export class FallbackLimiter implements Limiter {
  readonly #primary: Limiter;
  readonly #local: Limiter;
  readonly #pending = new Map<string, Promise<number>>();
  constructor(primary: Limiter, local: Limiter) {
    this.#primary = primary;
    this.#local = local;
  }

  async retryAfterSeconds(key: string): Promise<number> {
    const local = await this.#local.retryAfterSeconds(key);
    try { return Math.max(local, await this.#primary.retryAfterSeconds(key)); } catch (error) { logger.warn("limiter.redis_unavailable", { error: String(error) }); return local; }
  }

  async consume(key: string): Promise<number> {
    // After an outage either store can be ahead. Finish one admission per key before checking the next one.
    const previous = this.#pending.get(key) ?? Promise.resolve(0);
    const next = previous.then(async () => {
      const localWait = await this.#local.retryAfterSeconds(key);
      if (localWait) return localWait;
      try {
        const wait = await this.#primary.consume(key);
        if (wait) return wait;
      } catch (error) {
        logger.warn("limiter.redis_unavailable", { error: String(error) });
      }
      await this.#local.fail(key);
      return 0;
    });
    this.#pending.set(key, next);
    try { return await next; }
    finally { if (this.#pending.get(key) === next) this.#pending.delete(key); }
  }

  async fail(key: string): Promise<void> {
    await this.#local.fail(key);
    try { await this.#primary.fail(key); } catch (error) { logger.warn("limiter.redis_unavailable", { error: String(error) }); }
  }

  async clear(key: string): Promise<void> {
    await this.#local.clear(key);
    try { await this.#primary.clear(key); } catch (error) { logger.warn("limiter.redis_unavailable", { error: String(error) }); }
  }
}

export type LimiterFactory = (spec: LimiterSpec) => Limiter;

/** A settings refresh may rebuild a shop's routes, but the deployment's rate windows must survive it. */
export function deploymentLimiters(env: NodeJS.ProcessEnv): LimiterFactory {
  const limiters = new Map<string, Limiter>();
  return spec => {
    const key = JSON.stringify([spec.name, spec.max, spec.windowMs, spec.maxKeys]);
    let limiter = limiters.get(key);
    if (!limiter) {
      limiter = makeLimiter({ ...spec, now: Date.now }, env);
      limiters.set(key, limiter);
    }
    return limiter;
  };
}

/** The limiter for this deployment: Upstash with a local fallback when its URL and token are set, else local only. Config is deployment-wide. */
export function makeLimiter(spec: LimiterSpec, env: NodeJS.ProcessEnv = process.env, fetchImpl?: Fetch): Limiter {
  const local = new FailureLimiter(spec);
  const url = env.UPSTASH_REDIS_REST_URL?.trim();
  const token = env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (!url) return local;
  if (!token) { logger.warn("limiter.redis_token_missing", {}); return local; }
  return new FallbackLimiter(new UpstashLimiter(spec, { url, token, fetch: fetchImpl }), local);
}
