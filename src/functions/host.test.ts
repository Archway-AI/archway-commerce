// Direct behavioral tests for the Rust Wasm function host (crates/function-host -> src/functions/host.wasm)
// through its Node worker boundary: WASI stdio, fuel limits, memory caps, disallowed imports, and hard timeouts.
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { Worker } from "node:worker_threads";
import { executeFunction, functionHostStats, MAX_ACTIVE_WORKERS, MAX_QUEUED_CALLS, shutdownFunctionHost, validateFunctionModule } from "./host.ts";
import { BASE_INSTRUCTION_LIMIT, MEMORY_LIMIT_BYTES, limitsForCart } from "./limits.ts";

// Minimal Wasm binary encoders so each host security property has an exact, self-contained test module.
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

/** Infinite loop module `(func (export "_start") (loop (br 0)))` with 1 page of exported memory. */
const infiniteLoopWasm = (): Uint8Array => wasmModule([
  sec(1, [1, 0x60, 0, 0]),
  sec(3, [1, 0]),
  sec(5, [1, 0x00, 1]),
  sec(7, [2, ...str("memory"), 0x02, 0, ...str("_start"), 0x00, 0]),
  sec(10, [1, 7, 0, 0x03, 0x40, 0x0c, 0x00, 0x0b, 0x0b]),
]);

/** Module that attempts `memory.grow(200)` (~12.8 MiB > Shopify's 10 MiB cap). */
const memoryHogWasm = (): Uint8Array => {
  const body = [0, 0x41, ...sleb(200), 0x40, 0x00, 0x1a, 0x0b];
  return wasmModule([
    sec(1, [1, 0x60, 0, 0]),
    sec(3, [1, 0]),
    sec(5, [1, 0x00, 1]),
    sec(7, [2, ...str("memory"), 0x02, 0, ...str("_start"), 0x00, 0]),
    sec(10, [1, ...uleb(body.length), ...body]),
  ]);
};

/** Module that imports `wasi_snapshot_preview1.path_open` (disallowed filesystem access). */
const fsImportWasm = (): Uint8Array => wasmModule([
  sec(1, [2, 0x60, 0, 0, 0x60, 0, 0]),
  sec(2, [1, ...str("wasi_snapshot_preview1"), ...str("path_open"), 0x00, 1]),
  sec(3, [1, 0]),
  sec(5, [1, 0x00, 1]),
  sec(7, [2, ...str("memory"), 0x02, 0, ...str("_start"), 0x00, 1]),
  sec(10, [1, 2, 0, 0x0b]),
]);

/** Module that writes fixed JSON bytes to WASI stdout (fd=1) and a message to stderr (fd=2). */
const staticOutputWasm = (stdoutText: string, stderrText = ""): Uint8Array => {
  const outBytes = [...Buffer.from(stdoutText, "utf8")];
  const errBytes = [...Buffer.from(stderrText, "utf8")];
  const outPtr = 256;
  const errPtr = outPtr + outBytes.length + 16;
  const body = [
    0,
    // iov at 0 = { ptr: outPtr, len: outBytes.length }
    0x41, ...sleb(0), 0x41, ...sleb(outPtr), 0x36, 0x02, 0x00,
    0x41, ...sleb(4), 0x41, ...sleb(outBytes.length), 0x36, 0x02, 0x00,
    // fd_write(1, 0, 1, 16)
    0x41, ...sleb(1), 0x41, ...sleb(0), 0x41, ...sleb(1), 0x41, ...sleb(16), 0x10, 0x00, 0x1a,
    ...(errBytes.length
      ? [
          0x41, ...sleb(0), 0x41, ...sleb(errPtr), 0x36, 0x02, 0x00,
          0x41, ...sleb(4), 0x41, ...sleb(errBytes.length), 0x36, 0x02, 0x00,
          0x41, ...sleb(2), 0x41, ...sleb(0), 0x41, ...sleb(1), 0x41, ...sleb(16), 0x10, 0x00, 0x1a,
        ]
      : []),
    0x0b,
  ];
  const dataSegments = [
    [0x00, 0x41, ...sleb(outPtr), 0x0b, ...uleb(outBytes.length), ...outBytes],
    ...(errBytes.length ? [[0x00, 0x41, ...sleb(errPtr), 0x0b, ...uleb(errBytes.length), ...errBytes]] : []),
  ];
  return wasmModule([
    // type 0: (i32, i32, i32, i32) -> i32; type 1: () -> ()
    sec(1, [2, 0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f, 0x60, 0, 0]),
    sec(2, [1, ...str("wasi_snapshot_preview1"), ...str("fd_write"), 0x00, 0]),
    sec(3, [1, 1]),
    sec(5, [1, 0x00, 1]),
    sec(7, [2, ...str("memory"), 0x02, 0, ...str("_start"), 0x00, 1]),
    sec(10, [1, ...uleb(body.length), ...body]),
    sec(11, [dataSegments.length, ...dataSegments.flat()]),
  ]);
};

describe("Wasm function host", () => {
  after(async () => { await shutdownFunctionHost(); });

  test("scales published Shopify limits for carts over 200 lines", () => {
    const base = limitsForCart(1);
    const twoHundred = limitsForCart(200);
    const large = limitsForCart(201);
    assert.equal(base.instructionLimit, BASE_INSTRUCTION_LIMIT);
    assert.equal(twoHundred.instructionLimit, BASE_INSTRUCTION_LIMIT);
    assert.equal(large.instructionLimit, BASE_INSTRUCTION_LIMIT * 2);
    assert.equal(large.maxInputBytes, base.maxInputBytes * 2);
    assert.equal(large.maxOutputBytes, base.maxOutputBytes * 2);
  });

  test("cart scaling stops at 80 blocks (16,000 lines), where the input budget fills the 10 MiB linear memory", () => {
    const ceiling = limitsForCart(16_000);
    assert.equal(ceiling.instructionLimit, BASE_INSTRUCTION_LIMIT * 80);
    assert.equal(ceiling.maxInputBytes, MEMORY_LIMIT_BYTES);
    assert.deepEqual(limitsForCart(16_001), ceiling);
    assert.deepEqual(limitsForCart(1_000_000), ceiling);
  });

  test("executes a WASI module and captures stdout, stderr, fuel, and memory", async () => {
    const wasm = staticOutputWasm('{"operations":[]}', "trace-msg");
    assert.equal(validateFunctionModule(wasm).status, "valid");
    const res = await executeFunction(wasm, "{}");
    assert.equal(res.status, "success");
    if (res.status !== "success") return;
    assert.equal(res.output, '{"operations":[]}');
    assert.equal(res.stderr, "trace-msg");
    assert.ok(res.instructions > 0);
    assert.equal(res.memoryBytes, 65_536);
  });

  test("rejects filesystem imports at validation and execution time", async () => {
    const wasm = fsImportWasm();
    const v = validateFunctionModule(wasm);
    assert.equal(v.status, "invalid");
    if (v.status === "invalid") assert.equal(v.errorCode, "DISALLOWED_IMPORT");

    const run = await executeFunction(wasm, "{}");
    assert.equal(run.status, "error");
    if (run.status === "error") assert.equal(run.errorCode, "DISALLOWED_IMPORT");
  });

  test("terminates an infinite loop on instruction fuel breach", async () => {
    const run = await executeFunction(infiniteLoopWasm(), "{}", { instructionLimit: 50_000 });
    assert.equal(run.status, "error");
    if (run.status === "error") {
      assert.equal(run.errorCode, "INSTRUCTION_LIMIT_EXCEEDED");
      assert.ok(run.instructions >= 49_000);
    }
  });

  test("terminates a memory hog on 10 MiB linear memory breach", async () => {
    const run = await executeFunction(memoryHogWasm(), "{}");
    assert.equal(run.status, "error");
    if (run.status === "error") assert.equal(run.errorCode, "MEMORY_LIMIT_EXCEEDED");
  });

  test("kills a slow runaway function on hard wall-clock timeout and keeps the host usable afterwards", async () => {
    const run = await executeFunction(infiniteLoopWasm(), "{}", {
      instructionLimit: 10_000_000_000,
      timeoutMs: 25,
    });
    assert.equal(run.status, "error");
    if (run.status === "error") assert.equal(run.errorCode, "TIMEOUT");

    // Verify a subsequent healthy call still succeeds on a clean worker.
    const next = await executeFunction(staticOutputWasm('{"operations":[]}'), "{}");
    assert.equal(next.status, "success");
  });

  test("enforces input size cap before entering Wasm", async () => {
    const bigInput = "x".repeat(200_000);
    const run = await executeFunction(staticOutputWasm('{"operations":[]}'), bigInput);
    assert.equal(run.status, "error");
    if (run.status === "error") assert.equal(run.errorCode, "INPUT_LIMIT_EXCEEDED");
  });

  test("output cap is Shopify's 40,000 bytes up to 200 lines and scales per 200-line block", () => {
    assert.equal(limitsForCart(1).maxOutputBytes, 40_000);
    assert.equal(limitsForCart(200).maxOutputBytes, 40_000);
    assert.equal(limitsForCart(201).maxOutputBytes, 80_000);
    assert.equal(limitsForCart(400).maxOutputBytes, 80_000);
    assert.equal(limitsForCart(401).maxOutputBytes, 120_000);
  });

  test("one shop alone runs as before the per-shop limits: every worker busy and a full queue all run, and only the call past them is HOST_BUSY", async () => {
    const spin = infiniteLoopWasm();
    const calls = Array.from({ length: MAX_ACTIVE_WORKERS + MAX_QUEUED_CALLS + 1 }, () => executeFunction(spin, "{}", { instructionLimit: 200_000, shopId: "shop-a" }));
    const admitted = functionHostStats();
    assert.equal(admitted.active, MAX_ACTIVE_WORKERS);
    assert.equal(admitted.queued, MAX_QUEUED_CALLS);
    const busy = (await Promise.all(calls)).map((r, i) => (r.status === "error" && r.errorCode === "HOST_BUSY" ? i : -1)).filter((i) => i >= 0);
    assert.deepEqual(busy, [MAX_ACTIVE_WORKERS + MAX_QUEUED_CALLS]);
    assert.equal(functionHostStats().queued, 0);
  });

  test("queued calls are dispatched in arrival order whatever their shop; one shop queues at most 32 and all shops together at most 64", async () => {
    // Each call's input names it; the order in which the host posts inputs to workers is the dispatch order, however long each call runs.
    const dispatched: string[] = [];
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (this: Worker, message: { configJson?: string }, ...rest: never[]) {
      if (message?.configJson) dispatched.push((JSON.parse(JSON.parse(message.configJson).input) as { label: string }).label);
      return post.call(this, message, ...rest);
    };
    try {
      const spin = infiniteLoopWasm();
      const arrivals = [
        ...Array.from({ length: MAX_ACTIVE_WORKERS }, (_, i) => [`run${i}`, `running-${i}`]),
        ["o0", "other-0"],
        ...Array.from({ length: MAX_QUEUED_CALLS + 1 }, (_, i) => [`a${i}`, "shop-a"]),
        ...Array.from({ length: MAX_QUEUED_CALLS }, (_, i) => [`o${i + 1}`, `other-${i + 1}`]),
      ];
      const calls = arrivals.map(([label, shopId]) => executeFunction(spin, JSON.stringify({ label }), { instructionLimit: 200_000, shopId }));
      const admitted = functionHostStats();
      assert.equal(admitted.active, MAX_ACTIVE_WORKERS);
      assert.equal(admitted.queued, 2 * MAX_QUEUED_CALLS);
      const codes = (await Promise.all(calls)).map((r) => (r.status === "error" ? r.errorCode : r.status));
      // Shop A past its 32 queued calls, and the 65th queued call of all, are refused; every other shop's call is admitted.
      const busy = arrivals.filter((_, i) => codes[i] === "HOST_BUSY").map(([label]) => label);
      assert.deepEqual(busy, [`a${MAX_QUEUED_CALLS}`, `o${MAX_QUEUED_CALLS}`]);
      // Arrival order: no queued call has more than 63 queued calls ahead of it.
      assert.deepEqual(dispatched, arrivals.map(([label]) => label).filter((label) => !busy.includes(label)));
      assert.equal(functionHostStats().queued, 0);
    } finally {
      Worker.prototype.postMessage = post;
    }
  });

  test("a queued call waits as long as the calls ahead of it take, and then runs", async () => {
    const spin = infiniteLoopWasm();
    const busy = Array.from({ length: MAX_ACTIVE_WORKERS }, (_, i) =>
      executeFunction(spin, "{}", { instructionLimit: 10_000_000_000, timeoutMs: 4_500, shopId: `busy-${i}` }));
    const waited = await executeFunction(staticOutputWasm('{"operations":[]}'), "{}", { shopId: "late" });
    assert.equal(waited.status, "success", waited.status === "error" ? waited.message : "");
    assert.deepEqual((await Promise.all(busy)).map((r) => (r.status === "error" ? r.errorCode : r.status)), Array(MAX_ACTIVE_WORKERS).fill("TIMEOUT"));
    assert.equal(functionHostStats().queued, 0);
  });

  test("concurrent calls never run on more than MAX_ACTIVE_WORKERS threads; the queue is bounded and an overflow fails fast", async () => {
    const total = MAX_ACTIVE_WORKERS + MAX_QUEUED_CALLS + 5;
    const wasm = infiniteLoopWasm();
    const calls = Array.from({ length: total }, () => executeFunction(wasm, "{}", { instructionLimit: 200_000 }));
    const afterSubmit = functionHostStats();
    assert.equal(afterSubmit.active, MAX_ACTIVE_WORKERS);
    assert.equal(afterSubmit.queued, MAX_QUEUED_CALLS);
    const results = await Promise.all(calls);
    const busy = results.filter((r) => r.status === "error" && r.errorCode === "HOST_BUSY");
    assert.equal(busy.length, 5, "calls past the queue limit fail without starting a thread");
    const ran = results.filter((r) => r.status === "error" && r.errorCode === "INSTRUCTION_LIMIT_EXCEEDED");
    assert.equal(ran.length, total - 5, "every admitted call still ran to its own limit");
    const stats = functionHostStats();
    assert.ok(stats.peakActive <= MAX_ACTIVE_WORKERS, `peak ${stats.peakActive}`);
    assert.equal(stats.active, 0);
    assert.equal(stats.queued, 0);
  });
});
