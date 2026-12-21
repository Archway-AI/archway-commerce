// Opt-in multi-process serving for the standalone server (`node src/server.ts`). The Vercel entrypoint never comes here.
//
// ARCHWAY_WORKERS unset or 1 serves in this one process exactly as before: no cluster, the same pool and graceful shutdown. ARCHWAY_WORKERS=N, or
// `auto` (one per CPU), forks N workers with node:cluster that share the port; the primary serves nothing. On SIGTERM or SIGINT each worker
// stops taking connections, finishes the requests in flight, waits for the outbox deliveries they started and closes its pool, within
// ARCHWAY_SHUTDOWN_TIMEOUT_MS (default 10 s, at most 10 min); the primary exits once every worker has. A worker that dies is forked again after a backoff
// (0.5 s doubling to 30 s), and more than 5 deaths in a minute stop the server (exit 1) rather than loop.
//
// Connections: each worker has its own pool of DATABASE_POOL_MAX (default 10, createDb's default), so the server holds up to workers x that.
// ARCHWAY_DB_CONNECTIONS_MAX (default 80: Postgres's default max_connections is 100, 3 kept for superusers, and room left for migrations,
// psql and the cron callers) caps the total; a pool that would pass it is shrunk to fit, with a log line, and a cap below one connection per
// worker refuses to start.
//
// What each worker keeps for itself, so N workers have N of: the sign-in failure limiters and route limiters (src/orders/rate-limit.ts; in
// memory unless UPSTASH_REDIS_REST_URL is set, so a client spread over workers gets up to N times the attempts, as across serverless
// instances), the Admin GraphQL cost buckets (CostThrottle: up to N times the budget), the Discount Function thread pool (4 threads each),
// and the parsed-document cache. The standalone Stripe replay timer shares its per-shop claim with the cron route.
import { availableParallelism } from "node:os";
import type { Server } from "node:http";
import { logger } from "./log.ts";

/** createDb's default pool size: what `node src/server.ts` has always used. */
const POOL_MAX = 10;
const CONNECTIONS_MAX = 80;
const SHUTDOWN_TIMEOUT_MS = 10_000;
/** Ten minutes. Node fires a timer after 1 ms when its delay is over 2^31 - 1 ms, and the hard kill waits the timeout plus 2 s: far under that. */
const MAX_SHUTDOWN_TIMEOUT_MS = 600_000;
const MAX_WORKERS = 256;
export type WorkerPlan = { workers: number; poolMax: number; connections: number; shrunk: boolean; shutdownTimeoutMs: number };

// Each variable is read by its literal name (env.NAME), so src/shop/settings.test.ts sees the read and holds it to its classification.
const count = (name: string, value: string | undefined, fallback: number): number => {
  const raw = value?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) throw new Error(`${name} must be a whole number of at least 1, not "${raw}"`);
  return Number(raw);
};

/** How to serve, from the environment: how many workers and the pool of each. Throws, with the reason, for a setting it cannot honour. */
export function workerPlan(env: NodeJS.ProcessEnv, cpus = availableParallelism()): WorkerPlan {
  const raw = env.ARCHWAY_WORKERS?.trim().toLowerCase();
  const workers = raw === "auto" ? cpus : count("ARCHWAY_WORKERS", env.ARCHWAY_WORKERS, 1);
  if (workers > MAX_WORKERS) throw new Error(`ARCHWAY_WORKERS is ${workers}; at most ${MAX_WORKERS}`);
  // One process is today's start: it reads none of the variables below, so none of them can stop it.
  if (workers === 1) return { workers, poolMax: POOL_MAX, connections: POOL_MAX, shrunk: false, shutdownTimeoutMs: SHUTDOWN_TIMEOUT_MS };
  const shutdownTimeoutMs = count("ARCHWAY_SHUTDOWN_TIMEOUT_MS", env.ARCHWAY_SHUTDOWN_TIMEOUT_MS, SHUTDOWN_TIMEOUT_MS);
  if (shutdownTimeoutMs > MAX_SHUTDOWN_TIMEOUT_MS) throw new Error(`ARCHWAY_SHUTDOWN_TIMEOUT_MS is ${shutdownTimeoutMs}; at most ${MAX_SHUTDOWN_TIMEOUT_MS}`);
  const wanted = count("DATABASE_POOL_MAX", env.DATABASE_POOL_MAX, POOL_MAX);
  const cap = count("ARCHWAY_DB_CONNECTIONS_MAX", env.ARCHWAY_DB_CONNECTIONS_MAX, CONNECTIONS_MAX);
  const poolMax = Math.min(wanted, Math.floor(cap / workers));
  if (poolMax < 1) throw new Error(`${workers} workers need at least ${workers} database connections; ARCHWAY_DB_CONNECTIONS_MAX is ${cap}`);
  return { workers, poolMax, connections: workers * poolMax, shrunk: poolMax < wanted, shutdownTimeoutMs };
}

// ---- primary ------------------------------------------------------------------------------------------------------------------------------

/** The part of a node:cluster worker the supervisor uses. */
export type WorkerHandle = { process: { pid?: number }; kill(signal?: string): void; on(event: "exit", listener: (code: number | null, signal: string | null) => void): unknown };
export type Forker = { fork(env?: Record<string, string>): WorkerHandle };
export type Timers = { setTimeout(run: () => void, ms: number): unknown; clearTimeout(timer: unknown): void; now(): number };
export type SupervisorOptions = {
  plan: Pick<WorkerPlan, "workers" | "poolMax" | "shutdownTimeoutMs">;
  exit: (code: number) => void;
  timers?: Timers;
  restart?: { baseMs: number; maxMs: number; limit: number; windowMs: number };
};
const realTimers: Timers = { setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: (t) => clearTimeout(t as NodeJS.Timeout), now: Date.now };
const RESTART = { baseMs: 500, maxMs: 30_000, limit: 5, windowMs: 60_000 };

/**
 * Keeps `plan.workers` workers running until `stop` (SIGTERM or SIGINT). A worker that exits while running is forked again after a backoff; more
 * than `restart.limit` exits within `restart.windowMs` stop every worker and exit 1. `stop` asks each worker to drain (SIGTERM), kills what is
 * left 2 s past the drain timeout, and exits once none is left: 0, or 1 when a worker had to be killed.
 */
export function supervise(cluster: Forker, options: SupervisorOptions) {
  const { plan, exit } = options;
  const timers = options.timers ?? realTimers;
  const restart = options.restart ?? RESTART;
  const live = new Set<WorkerHandle>();
  const pending = new Set<unknown>();
  const deaths: number[] = [];
  let stopping = false;
  let failed = false;
  let hardStop: unknown;

  const fork = () => {
    // The pool size the primary decided, handed to the worker.
    const worker = cluster.fork({ ARCHWAY_WORKER_POOL_MAX: String(plan.poolMax) });
    live.add(worker);
    worker.on("exit", (code, signal) => exited(worker, code, signal));
  };
  const exited = (worker: WorkerHandle, code: number | null, signal: string | null) => {
    live.delete(worker);
    if (stopping) {
      if (code !== 0) failed = true;
      if (!live.size) {
        if (hardStop !== undefined) timers.clearTimeout(hardStop);
        exit(failed ? 1 : 0);
      }
      return;
    }
    const now = timers.now();
    deaths.push(now);
    while (deaths.length && deaths[0] <= now - restart.windowMs) deaths.shift();
    if (deaths.length > restart.limit) {
      logger.error("server.workers.crash_loop", new Error(`${deaths.length} workers exited within ${restart.windowMs} ms`));
      failed = true;
      stop("crash loop");
      return;
    }
    const delay = Math.min(restart.maxMs, restart.baseMs * 2 ** (deaths.length - 1));
    logger.warn("server.worker.exited", { pid: worker.process.pid, code, signal, restartInMs: delay });
    const timer = timers.setTimeout(() => {
      pending.delete(timer);
      if (!stopping) fork();
    }, delay);
    pending.add(timer);
  };
  const stop = (reason: string) => {
    if (stopping) return;
    stopping = true;
    for (const timer of pending) timers.clearTimeout(timer);
    pending.clear();
    logger.info("server.workers.stopping", { reason, workers: live.size });
    if (!live.size) return exit(failed ? 1 : 0);
    for (const worker of live) worker.kill("SIGTERM");
    hardStop = timers.setTimeout(() => {
      failed = true;
      for (const worker of live) worker.kill("SIGKILL");
    }, plan.shutdownTimeoutMs + 2000);
  };

  for (let i = 0; i < plan.workers; i++) fork();
  return { stop, live: () => live.size };
}

// ---- worker -------------------------------------------------------------------------------------------------------------------------------

/** What `start` serves with: the HTTP server, and what to finish before the process ends (the outbox deliveries in flight, then the pool). */
export type Serving = {
  server: Pick<Server, "close" | "closeIdleConnections" | "closeAllConnections">;
  beginStop?(): void;
  drain(): Promise<void>;
};

/** Signals background work to stop immediately, then drains after HTTP finishes; past `timeoutMs` it cuts the connections left. True when it finished in time. */
export async function closeServing(serving: Serving, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
  const done = (async () => {
    serving.beginStop?.();
    await new Promise<void>((resolve) => {
      serving.server.close(() => resolve());
      serving.server.closeIdleConnections();
    });
    await serving.drain();
    return true as const;
  })();
  try {
    const finished = await Promise.race([done, late]);
    if (!finished) serving.server.closeAllConnections();
    return finished;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `node src/server.ts`: serves `start` in this process when ARCHWAY_WORKERS is unset or 1, exactly as before; otherwise supervises workers
 * (primary) or is one (worker: `start` with its pool size, drained on SIGTERM, SIGINT, or the primary going away).
 */
export async function serveStandalone(env: NodeJS.ProcessEnv, start: (poolMax?: number) => Promise<Serving>): Promise<void> {
  const plan = workerPlan(env);
  if (plan.workers === 1) {
    return installShutdown(await start(), plan.shutdownTimeoutMs);
  }
  const { default: cluster } = await import("node:cluster");
  if (cluster.isPrimary) {
    logger.info("server.workers", { workers: plan.workers, poolMax: plan.poolMax, connections: plan.connections, shutdownTimeoutMs: plan.shutdownTimeoutMs });
    if (plan.shrunk) logger.warn("server.workers.pool_shrunk", { poolMax: plan.poolMax, reason: "workers x DATABASE_POOL_MAX is over ARCHWAY_DB_CONNECTIONS_MAX" });
    if (!env.UPSTASH_REDIS_REST_URL) logger.warn("server.workers.local_limits", { workers: plan.workers, reason: "sign-in and route limits count per worker without UPSTASH_REDIS_REST_URL" });
    const supervisor = supervise(cluster, { plan, exit: (code) => process.exit(code) });
    for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => supervisor.stop(signal));
    return;
  }
  const serving = await start(Number(env.ARCHWAY_WORKER_POOL_MAX) || plan.poolMax);
  installShutdown(serving, plan.shutdownTimeoutMs, true);
}

function installShutdown(serving: Serving, timeoutMs: number, clustered = false) {
  let closing = false;
  const close = async (reason: string) => {
    if (closing) return;
    closing = true;
    const inTime = await closeServing(serving, timeoutMs).catch((error) => {
      logger.error("server.worker.drain_failed", error, { reason });
      return false;
    });
    process.exit(inTime ? 0 : 1);
  };
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => void close(signal));
  if (clustered) process.on("disconnect", () => void close("primary gone"));
}
