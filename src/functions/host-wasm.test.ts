import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { executeFunction, functionHostStats, MAX_ACTIVE_WORKERS, MAX_QUEUED_CALLS, shutdownFunctionHost } from "./host.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const hasCargo = Boolean(process.env.CI) || spawnSync("cargo", ["--version"], { cwd: join(root, "crates/function-host") }).status === 0;

const uleb = (n: number): number[] => {
  const out: number[] = [];
  let v = n >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
};
const sleb = (n: number): number[] => {
  const out: number[] = [];
  let v = n | 0;
  for (;;) {
    const b = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) {
      out.push(b);
      return out;
    }
    out.push(b | 0x80);
  }
};
const str = (s: string): number[] => {
  const bytes = [...Buffer.from(s, "utf8")];
  return [...uleb(bytes.length), ...bytes];
};
const sec = (id: number, body: number[]): number[] => [id, ...uleb(body.length), ...body];
const wasmModule = (sections: number[][]): Uint8Array =>
  new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...sections.flat()]);

const infiniteLoopWasm = (): Uint8Array => wasmModule([
  sec(1, [1, 0x60, 0, 0]),
  sec(3, [1, 0]),
  sec(5, [1, 0x00, 1]),
  sec(7, [2, ...str("memory"), 0x02, 0, ...str("_start"), 0x00, 0]),
  sec(10, [1, 7, 0, 0x03, 0x40, 0x0c, 0x00, 0x0b, 0x0b]),
]);

const staticOutputWasm = (stdoutText: string): Uint8Array => {
  const outBytes = [...Buffer.from(stdoutText, "utf8")];
  const outPtr = 256;
  const body = [
    0,
    0x41, ...sleb(0), 0x41, ...sleb(outPtr), 0x36, 0x02, 0x00,
    0x41, ...sleb(4), 0x41, ...sleb(outBytes.length), 0x36, 0x02, 0x00,
    0x41, ...sleb(1), 0x41, ...sleb(0), 0x41, ...sleb(1), 0x41, ...sleb(16), 0x10, 0x00, 0x1a,
    0x0b,
  ];
  return wasmModule([
    sec(1, [2, 0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f, 0x60, 0, 0]),
    sec(2, [1, ...str("wasi_snapshot_preview1"), ...str("fd_write"), 0x00, 0]),
    sec(3, [1, 1]),
    sec(5, [1, 0x00, 1]),
    sec(7, [2, ...str("memory"), 0x02, 0, ...str("_start"), 0x00, 1]),
    sec(10, [1, ...uleb(body.length), ...body]),
    sec(11, [1, 0x00, 0x41, ...sleb(outPtr), 0x0b, ...uleb(outBytes.length), ...outBytes]),
  ]);
};

after(async () => {
  await shutdownFunctionHost();
});

test("the committed host.wasm is what the crate builds to", { skip: hasCargo || process.env.CI ? false : "cargo is not installed here; CI runs this check", timeout: 600_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "function-host-wasm-"));
  try {
    execFileSync("sh", [join(root, "scripts/build-function-host-wasm.sh"), join(dir, "host.wasm")], {
      cwd: root, env: { ...process.env, FUNCTION_HOST_TARGET_DIR: join(dir, "target") }, stdio: ["ignore", "inherit", "inherit"],
    });
    const fresh = readFileSync(join(dir, "host.wasm"));
    const committed = readFileSync(new URL("./host.wasm", import.meta.url));
    assert.ok(fresh.equals(committed), "src/functions/host.wasm is stale: run `sh scripts/build-function-host-wasm.sh` and commit the result");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a queued call times out after queueWaitTimeoutMs without leaking queue slots or corrupting activeWorkers", async () => {
  const spin = infiniteLoopWasm();
  const healthy = staticOutputWasm('{"operations":[]}');
  // Warm up workers first so worker-boot latency does not race with the short queue wait timeout.
  assert.equal((await executeFunction(healthy, "{}")).status, "success");

  const busy = Array.from({ length: MAX_ACTIVE_WORKERS }, (_, i) =>
    executeFunction(spin, "{}", { instructionLimit: 10_000_000_000, timeoutMs: 400, shopId: `busy-${i}` }),
  );
  const queuedCall = executeFunction(healthy, "{}", { shopId: "wait-shop", queueWaitTimeoutMs: 50 });

  const during = functionHostStats();
  assert.equal(during.active, MAX_ACTIVE_WORKERS);
  assert.equal(during.queued, 1);

  const timedOut = await queuedCall;
  assert.equal(timedOut.status, "error");
  if (timedOut.status === "error") assert.equal(timedOut.errorCode, "TIMEOUT");

  const afterQueueTimeout = functionHostStats();
  assert.equal(afterQueueTimeout.queued, 0, "timed-out waiter must be removed from waiting");
  assert.equal(afterQueueTimeout.active, MAX_ACTIVE_WORKERS, "activeWorkers must remain untouched");

  // Confirm per-shop queue slot was decremented: the same shop can still enqueue MAX_QUEUED_CALLS without HOST_BUSY.
  const refill = Array.from({ length: MAX_QUEUED_CALLS }, () =>
    executeFunction(healthy, "{}", { shopId: "wait-shop", queueWaitTimeoutMs: 40 }),
  );
  const refillResults = await Promise.all(refill);
  assert.ok(
    refillResults.every((r) => r.status === "error" && r.errorCode === "TIMEOUT"),
    `expected all ${MAX_QUEUED_CALLS} calls to time out in queue (no leaked slot -> no HOST_BUSY): ${JSON.stringify(refillResults.map((r) => (r.status === "error" ? r.errorCode : r.status)))}`,
  );

  const busyResults = await Promise.all(busy);
  assert.deepEqual(
    busyResults.map((r) => (r.status === "error" ? r.errorCode : r.status)),
    Array(MAX_ACTIVE_WORKERS).fill("TIMEOUT"),
  );
  assert.deepEqual({ active: functionHostStats().active, queued: functionHostStats().queued }, { active: 0, queued: 0 });

  const recovered = await executeFunction(healthy, "{}", { shopId: "wait-shop" });
  assert.equal(recovered.status, "success");
});
