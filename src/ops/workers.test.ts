// ARCHWAY_WORKERS (src/ops/workers.ts): the plan it reads from the environment, the supervisor's restarts and shutdown against a fake cluster, and
// one real run of two workers that drain a request in flight on SIGTERM.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { createServer } from "node:net";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { setLogSink } from "./log.ts";
import { supervise, workerPlan } from "./workers.ts";
import type { Forker, Timers, WorkerHandle } from "./workers.ts";

test("the plan: unset or 1 is one process with the pool it always had; N or auto forks workers whose pools fit the connection cap", () => {
  assert.deepEqual(workerPlan({}, 8), { workers: 1, poolMax: 10, connections: 10, shrunk: false, shutdownTimeoutMs: 10_000 });
  assert.equal(workerPlan({ ARCHWAY_WORKERS: "1", DATABASE_POOL_MAX: "50" }, 8).poolMax, 10, "one process keeps createDb's pool, as before");
  assert.deepEqual(workerPlan({ ARCHWAY_WORKERS: "4" }, 8), { workers: 4, poolMax: 10, connections: 40, shrunk: false, shutdownTimeoutMs: 10_000 });
  assert.equal(workerPlan({ ARCHWAY_WORKERS: "auto" }, 12).workers, 12);
  assert.equal(workerPlan({ ARCHWAY_WORKERS: " AUTO " }, 3).workers, 3);
  // 12 x 10 = 120 is over the default cap of 80: each pool shrinks to 6 (72 connections).
  assert.deepEqual(workerPlan({ ARCHWAY_WORKERS: "12" }, 8), { workers: 12, poolMax: 6, connections: 72, shrunk: true, shutdownTimeoutMs: 10_000 });
  assert.deepEqual(workerPlan({ ARCHWAY_WORKERS: "4", DATABASE_POOL_MAX: "3", ARCHWAY_DB_CONNECTIONS_MAX: "200", ARCHWAY_SHUTDOWN_TIMEOUT_MS: "2500" }, 8),
    { workers: 4, poolMax: 3, connections: 12, shrunk: false, shutdownTimeoutMs: 2500 });
  assert.throws(() => workerPlan({ ARCHWAY_WORKERS: "8", ARCHWAY_DB_CONNECTIONS_MAX: "5" }, 8), /8 workers need at least 8 database connections/);
  for (const bad of ["0", "-1", "two", "1.5", "300"]) assert.throws(() => workerPlan({ ARCHWAY_WORKERS: bad }, 8), /ARCHWAY_WORKERS/);
  assert.throws(() => workerPlan({ ARCHWAY_WORKERS: "2", DATABASE_POOL_MAX: "0" }, 8), /DATABASE_POOL_MAX/);
});

test("a shutdown timeout too long for a Node timer is refused, so SIGTERM never kills the workers at once", () => {
  // setTimeout fires after 1 ms for any delay over 2^31 - 1 ms; the hard kill waits the timeout plus 2 s.
  assert.equal(workerPlan({ ARCHWAY_WORKERS: "2", ARCHWAY_SHUTDOWN_TIMEOUT_MS: "600000" }, 8).shutdownTimeoutMs, 600_000);
  for (const long of ["600001", String(2 ** 31 - 2001), String(2 ** 31 - 2000), String(2 ** 31), "99999999999999999999"]) {
    assert.throws(() => workerPlan({ ARCHWAY_WORKERS: "2", ARCHWAY_SHUTDOWN_TIMEOUT_MS: long }, 8), /ARCHWAY_SHUTDOWN_TIMEOUT_MS .*at most 600000/, long);
  }
});

test("one process never reads the shutdown timeout, so no value of it can stop the default start", () => {
  for (const env of [{}, { ARCHWAY_WORKERS: "1" }, { ARCHWAY_WORKERS: " 1 " }]) {
    for (const value of ["", "0", "-5", "abc", "1.5", String(2 ** 31), "99999999999999999999"]) {
      assert.deepEqual(workerPlan({ ...env, ARCHWAY_SHUTDOWN_TIMEOUT_MS: value }, 8), { workers: 1, poolMax: 10, connections: 10, shrunk: false, shutdownTimeoutMs: 10_000 }, `${JSON.stringify(env)} ${value}`);
    }
  }
});

/** A cluster whose workers exit when the test says, and timers the test runs by hand. */
function fakes() {
  const forked: (WorkerHandle & { signals: string[]; dead: boolean; die(code: number | null, signal?: string | null): void; env?: Record<string, string> })[] = [];
  const cluster: Forker = {
    fork(env) {
      let onExit: (code: number | null, signal: string | null) => void = () => {};
      const worker = {
        process: { pid: 1000 + forked.length }, signals: [] as string[], env, dead: false,
        kill(signal = "SIGTERM") { worker.signals.push(signal); },
        on(_event: "exit", listener: typeof onExit) { onExit = listener; return worker; },
        die(code: number | null, signal: string | null = null) { worker.dead = true; onExit(code, signal); },
      };
      forked.push(worker);
      return worker;
    },
  };
  let clock = 0;
  const queue = new Map<number, { at: number; run: () => void }>();
  let id = 0;
  const timers: Timers = {
    setTimeout: (run, ms) => { queue.set(++id, { at: clock + ms, run }); return id; },
    clearTimeout: (t) => { queue.delete(t as number); },
    now: () => clock,
  };
  const advance = (ms: number) => {
    clock += ms;
    for (const [key, t] of [...queue].sort((a, b) => a[1].at - b[1].at)) if (t.at <= clock) { queue.delete(key); t.run(); }
  };
  const exits: number[] = [];
  return { cluster, forked, timers, advance, alive: () => forked.filter((w) => !w.dead), exits, exit: (code: number) => { exits.push(code); } };
}
const plan = { workers: 3, poolMax: 7, shutdownTimeoutMs: 1000 };

test("the supervisor forks the workers with their pool size, and forks a dead one again after a growing backoff", () => {
  const restore = setLogSink(() => {});
  try {
    const f = fakes();
    const s = supervise(f.cluster, { plan, exit: f.exit, timers: f.timers });
    assert.equal(f.forked.length, 3);
    assert.deepEqual(f.forked[0].env, { ARCHWAY_WORKER_POOL_MAX: "7" });
    f.forked[1].die(1);
    assert.equal(s.live(), 2);
    f.advance(499);
    assert.equal(f.forked.length, 3, "not before the backoff");
    f.advance(1);
    assert.equal(f.forked.length, 4);
    f.forked[3].die(null, "SIGSEGV");
    f.advance(999);
    assert.equal(f.forked.length, 4, "the second death in the window waits twice as long");
    f.advance(1);
    assert.equal(f.forked.length, 5);
    assert.equal(s.live(), 3);
    assert.deepEqual(f.exits, []);
  } finally {
    restore();
  }
});

test("more than 5 deaths in a minute stop every worker and exit 1 instead of looping", () => {
  const restore = setLogSink(() => {});
  try {
    const f = fakes();
    supervise(f.cluster, { plan, exit: f.exit, timers: f.timers });
    // Deaths further apart than the window never add up.
    for (let i = 0; i < 8; i++) {
      f.alive()[0].die(1);
      f.advance(40_000);
    }
    assert.deepEqual(f.exits, []);
    assert.equal(f.alive().length, 3);
    // Five deaths inside the minute are restarted (1 s, 2 s, 4 s apart here); the sixth stops the server.
    for (let i = 0; i < 3; i++) f.alive()[0].die(1);
    f.advance(5_000);
    assert.equal(f.alive().length, 3);
    f.alive()[0].die(1);
    assert.deepEqual(f.exits, []);
    f.alive()[0].die(1);
    assert.deepEqual(f.alive().map((w) => w.signals), [["SIGTERM"]], "the worker left is asked to drain");
    f.alive()[0].die(0);
    assert.deepEqual(f.exits, [1]);
    const forks = f.forked.length;
    f.advance(120_000);
    assert.equal(f.forked.length, forks, "nothing is forked after the stop");
  } finally {
    restore();
  }
});

test("stop asks every worker to drain, forks nothing more, and exits 0 when all have, or kills them and exits 1 past the timeout", () => {
  const restore = setLogSink(() => {});
  try {
    const f = fakes();
    const s = supervise(f.cluster, { plan, exit: f.exit, timers: f.timers });
    f.forked[0].die(1); // a restart is waiting
    s.stop("SIGTERM");
    s.stop("SIGINT"); // a second signal changes nothing
    assert.deepEqual(f.forked.map((w) => w.signals), [[], ["SIGTERM"], ["SIGTERM"]]);
    f.advance(2_000); // past the restart's 0.5 s, short of the 3 s kill
    assert.equal(f.forked.length, 3, "the waiting restart was cancelled");
    f.forked[1].die(0);
    assert.deepEqual(f.exits, []);
    f.forked[2].die(0);
    assert.deepEqual(f.exits, [0]);

    const g = fakes();
    const t = supervise(g.cluster, { plan, exit: g.exit, timers: g.timers });
    t.stop("SIGTERM");
    g.forked[0].die(0);
    g.advance(2999);
    assert.deepEqual(g.forked.map((w) => w.signals), [["SIGTERM"], ["SIGTERM"], ["SIGTERM"]]);
    g.advance(1);
    assert.deepEqual(g.forked.map((w) => w.signals), [["SIGTERM"], ["SIGTERM", "SIGKILL"], ["SIGTERM", "SIGKILL"]]);
    g.forked[1].die(null, "SIGKILL");
    g.forked[2].die(null, "SIGKILL");
    assert.deepEqual(g.exits, [1]);
  } finally {
    restore();
  }
});

const freePort = () => new Promise<number>((resolve, reject) => {
  const probe = createServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => resolve(port));
  });
});
/** One GET on a connection of its own, so the cluster hands each to the next worker. */
const get = (port: number, path: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
  const req = request({ host: "127.0.0.1", port, path, agent: false, headers: { connection: "close" } }, (res) => {
    let body = "";
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => { body += chunk; });
    res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
  });
  req.on("error", reject);
  req.end();
});
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("two real workers share the port, and SIGTERM lets a request in flight finish before every process exits 0", { timeout: 60_000 }, async () => {
  const port = await freePort();
  const app = fileURLToPath(new URL("./workers-test-support.ts", import.meta.url));
  const child = spawn(process.execPath, [app], {
    env: { ...process.env, ARCHWAY_WORKERS: "2", DATABASE_POOL_MAX: "4", PORT: String(port), ARCHWAY_SHUTDOWN_TIMEOUT_MS: "10000" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { out += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { out += chunk; });
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  const workerPids = new Set<number>();
  try {
    for (let i = 0; i < 200 && (out.match(/listening/g) ?? []).length < 2; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal((out.match(/listening \d+ pool 4/g) ?? []).length, 2, out);
    for (let i = 0; i < 12; i++) workerPids.add(Number((await get(port, "/pid")).body));
    assert.equal(workerPids.size, 2, `answered by ${[...workerPids].join(", ")}`);
    assert.ok(!workerPids.has(child.pid!), "the primary serves nothing");

    const slow = get(port, "/slow");
    for (let i = 0; i < 100 && !out.includes("pending "); i++) await new Promise((r) => setTimeout(r, 50));
    assert.match(out, /pending \d+/, out);
    child.kill("SIGTERM");
    const answer = await slow;
    assert.equal(answer.status, 200);
    assert.match(answer.body, /^slow \d+$/);
    const { code, signal } = await exited;
    assert.deepEqual({ code, signal }, { code: 0, signal: null }, out);
    assert.equal((out.match(/drained \d+/g) ?? []).length, 2, out);
    for (const pid of workerPids) assert.equal(alive(pid), false, `worker ${pid} still running`);
  } finally {
    for (const pid of [child.pid!, ...workerPids]) if (alive(pid)) process.kill(pid, "SIGKILL");
  }
});
