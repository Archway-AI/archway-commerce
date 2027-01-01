// TypeScript boundary to the Rust Wasm function host (crates/function-host -> src/functions/host.wasm).
// Module validation runs in-process (bounded by the 256 KiB module cap and never executes guest code).
// Function execution runs inside a pooled Node worker_threads Worker with a hard wall-clock timeout
// so runaway execution is terminated cleanly via worker.terminate().
import { readFileSync } from "node:fs";
import { Worker } from "node:worker_threads";
import {
  DEFAULT_TIMEOUT_MS,
  MAX_MODULE_BYTES,
  MEMORY_LIMIT_BYTES,
  limitsForCart,
  type ExecutionLimits,
} from "./limits.ts";

export type HostErrorCode =
  | "INVALID_REQUEST"
  | "INVALID_MODULE"
  | "MODULE_TOO_LARGE"
  | "DISALLOWED_IMPORT"
  | "MISSING_EXPORT"
  | "INPUT_LIMIT_EXCEEDED"
  | "INSTRUCTION_LIMIT_EXCEEDED"
  | "MEMORY_LIMIT_EXCEEDED"
  | "STACK_OVERFLOW"
  | "OUTPUT_LIMIT_EXCEEDED"
  | "NON_ZERO_EXIT"
  | "RUNTIME_TRAP"
  | "TIMEOUT"
  | "HOST_BUSY";

export type HostExecutionResult =
  | {
      status: "success";
      output: string;
      stderr: string;
      instructions: number;
      fuelLimit: number;
      memoryBytes: number;
      durationMs: number;
    }
  | {
      status: "error";
      errorCode: HostErrorCode;
      message: string;
      stderr: string;
      instructions: number;
      fuelLimit: number;
      memoryBytes: number;
      durationMs: number;
    };

export type ValidateModuleResult =
  | { status: "valid"; exports: string[]; imports: string[] }
  | { status: "invalid"; errorCode: HostErrorCode; message: string };

type HostExports = {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): void;
  validate(wasmPtr: number, wasmLen: number, cfgPtr: number, cfgLen: number): number;
};

const HOST_WASM_URL = new URL("./host.wasm", import.meta.url);
const WORKER_URL = new URL("./worker.ts", import.meta.url);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

let compiledHost: WebAssembly.Module | undefined;

function getHostModule(): WebAssembly.Module {
  return (compiledHost ??= new WebAssembly.Module(readFileSync(HOST_WASM_URL)));
}

/** Validates a Wasm function binary before storing it: size, syntax, allowed WASI imports, memory cap, and target export. */
export function validateFunctionModule(
  wasm: Uint8Array,
  opts: { exportName?: string; memoryLimitBytes?: number; maxModuleBytes?: number } = {},
): ValidateModuleResult {
  // A fresh host per validation: no module's bytes stay in memory for the next one.
  const host = new WebAssembly.Instance(getHostModule(), {}).exports as unknown as HostExports;
  const cfgBytes = encoder.encode(JSON.stringify({
    exportName: opts.exportName ?? "_start",
    memoryLimitBytes: opts.memoryLimitBytes ?? MEMORY_LIMIT_BYTES,
    maxModuleBytes: opts.maxModuleBytes ?? MAX_MODULE_BYTES,
  }));
  try {
    const wasmPtr = host.alloc(wasm.byteLength);
    if (wasm.byteLength > 0) new Uint8Array(host.memory.buffer, wasmPtr, wasm.byteLength).set(wasm);
    const cfgPtr = host.alloc(cfgBytes.byteLength);
    if (cfgBytes.byteLength > 0) new Uint8Array(host.memory.buffer, cfgPtr, cfgBytes.byteLength).set(cfgBytes);
    const outPtr = host.validate(wasmPtr, wasm.byteLength, cfgPtr, cfgBytes.byteLength);
    const length = new DataView(host.memory.buffer).getUint32(outPtr, true);
    const parsed = JSON.parse(decoder.decode(new Uint8Array(host.memory.buffer, outPtr + 4, length))) as ValidateModuleResult;
    host.dealloc(outPtr, 4 + length);
    return parsed;
  } catch (error) {
    return {
      status: "invalid",
      errorCode: "INVALID_MODULE",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

// Idle worker pool: each worker runs one guest call at a time, so terminating a timed-out worker
// never disrupts any concurrent request. All idle workers are unref()'d so processes exit cleanly.
const MAX_IDLE_WORKERS = 4;
/** Threads that may run guest code at once. A call past it waits in the queue until a worker comes free; past the queue's room, HOST_BUSY. */
export const MAX_ACTIVE_WORKERS = 4;
/** Calls one shop may have queued: the whole queue before shops had shares, so one shop alone runs exactly as it did then. */
export const MAX_QUEUED_CALLS = 32;
/** Queue room past one shop's share that only other shops can take, so a shop that fills its share cannot make theirs HOST_BUSY. */
export const QUEUE_ROOM_FOR_OTHER_SHOPS = MAX_QUEUED_CALLS;
export const DEFAULT_QUEUE_WAIT_TIMEOUT_MS = 10_000;
const idleWorkers: Worker[] = [];
type Waiter = { shop: string | undefined; timer: ReturnType<typeof setTimeout>; take: (worker: Worker) => void };
/** Queued calls in arrival order, whatever their shop: no queued call has more than MAX_QUEUED_CALLS + QUEUE_ROOM_FOR_OTHER_SHOPS - 1 ahead. */
const waiting: Waiter[] = [];
const queuedPerShop = new Map<string | undefined, number>();
let activeWorkers = 0;
let peakActiveWorkers = 0;
let nextCallId = 1;

export const functionHostStats = () => ({ active: activeWorkers, queued: waiting.length, peakActive: peakActiveWorkers });

function decrementShopQueue(shop: string | undefined): void {
  const left = (queuedPerShop.get(shop) ?? 0) - 1;
  if (left <= 0) queuedPerShop.delete(shop);
  else queuedPerShop.set(shop, left);
}

function startWorker(): Worker {
  activeWorkers++;
  peakActiveWorkers = Math.max(peakActiveWorkers, activeWorkers);
  const reused = idleWorkers.pop();
  if (reused) {
    reused.ref();
    return reused;
  }
  return new Worker(WORKER_URL, { workerData: { hostModule: getHostModule() } });
}

type AcquireResult =
  | { kind: "worker"; worker: Worker }
  | { kind: "busy" }
  | { kind: "queued"; wait: Promise<Worker | null> };

function acquireWorker(shop: string | undefined, queueWaitTimeoutMs: number): AcquireResult {
  if (activeWorkers < MAX_ACTIVE_WORKERS) return { kind: "worker", worker: startWorker() };
  const queued = queuedPerShop.get(shop) ?? 0;
  if (queued >= MAX_QUEUED_CALLS || waiting.length >= MAX_QUEUED_CALLS + QUEUE_ROOM_FOR_OTHER_SHOPS) return { kind: "busy" };
  queuedPerShop.set(shop, queued + 1);
  const wait = new Promise<Worker | null>((resolve) => {
    const entry: Waiter = {
      shop,
      timer: setTimeout(() => {
        const idx = waiting.indexOf(entry);
        if (idx === -1) return;
        waiting.splice(idx, 1);
        decrementShopQueue(shop);
        resolve(null);
      }, queueWaitTimeoutMs),
      take: (worker: Worker) => {
        clearTimeout(entry.timer);
        resolve(worker);
      },
    };
    waiting.push(entry);
  });
  return { kind: "queued", wait };
}

/** The oldest queued call, whatever its shop. */
function nextWaiter(): ((worker: Worker) => void) | undefined {
  const next = waiting.shift();
  if (!next) return undefined;
  clearTimeout(next.timer);
  decrementShopQueue(next.shop);
  return next.take;
}

/** Frees the slot a call held. The next queued call takes it; a worker that is still usable is handed over, else a fresh one starts. */
function freeSlot(worker: Worker | null): void {
  activeWorkers--;
  const next = nextWaiter();
  if (next) {
    if (worker) {
      activeWorkers++;
      peakActiveWorkers = Math.max(peakActiveWorkers, activeWorkers);
      next(worker);
    } else {
      next(startWorker());
    }
    return;
  }
  if (!worker) return;
  if (idleWorkers.length < MAX_IDLE_WORKERS) {
    worker.unref();
    idleWorkers.push(worker);
  } else {
    void worker.terminate();
  }
}

/** Terminates any idle workers held in the pool. */
export async function shutdownFunctionHost(): Promise<void> {
  const workers = idleWorkers.splice(0);
  await Promise.all(workers.map((w) => w.terminate()));
}

export type ExecuteOptions = Partial<ExecutionLimits> & {
  exportName?: string;
  lineCount?: number;
  /** The shop the call runs for: it may have at most MAX_QUEUED_CALLS queued. */
  shopId?: string;
  /** Maximum milliseconds to wait in the worker queue before returning TIMEOUT. Default DEFAULT_QUEUE_WAIT_TIMEOUT_MS. */
  queueWaitTimeoutMs?: number;
};

/** Executes a Shopify Function Wasm module with fuel, memory, stack, I/O, and hard wall-clock limits. */
export async function executeFunction(
  wasm: Uint8Array,
  inputJson: string,
  opts: ExecuteOptions = {},
): Promise<HostExecutionResult> {
  const limits = limitsForCart(opts.lineCount ?? 1, opts);
  const timeoutMs = Math.max(1, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const queueWaitTimeoutMs = opts.queueWaitTimeoutMs !== undefined && Number.isFinite(opts.queueWaitTimeoutMs)
    ? Math.max(1, Math.trunc(opts.queueWaitTimeoutMs))
    : DEFAULT_QUEUE_WAIT_TIMEOUT_MS;
  const startedAt = performance.now();

  if (Buffer.byteLength(inputJson, "utf8") > limits.maxInputBytes) {
    return {
      status: "error",
      errorCode: "INPUT_LIMIT_EXCEEDED",
      message: `Input JSON size exceeds limit of ${limits.maxInputBytes} bytes`,
      stderr: "",
      instructions: 0,
      fuelLimit: limits.instructionLimit,
      memoryBytes: 0,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }

  const configJson = JSON.stringify({
    input: inputJson,
    exportName: opts.exportName ?? "_start",
    instructionLimit: limits.instructionLimit,
    memoryLimitBytes: limits.memoryLimitBytes,
    stackLimitBytes: limits.stackLimitBytes,
    maxInputBytes: limits.maxInputBytes,
    maxOutputBytes: limits.maxOutputBytes,
    maxStderrBytes: limits.maxStderrBytes,
    maxModuleBytes: limits.maxModuleBytes,
  });

  const acquired = acquireWorker(opts.shopId, queueWaitTimeoutMs);
  if (acquired.kind === "busy") {
    return {
      status: "error",
      errorCode: "HOST_BUSY",
      message: `Function host is at capacity (${MAX_ACTIVE_WORKERS} running, ${MAX_QUEUED_CALLS} queued for this shop or ${MAX_QUEUED_CALLS + QUEUE_ROOM_FOR_OTHER_SHOPS} in all)`,
      stderr: "",
      instructions: 0,
      fuelLimit: limits.instructionLimit,
      memoryBytes: 0,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }
  const worker = acquired.kind === "worker" ? acquired.worker : await acquired.wait;
  if (worker === null) {
    return {
      status: "error",
      errorCode: "TIMEOUT",
      message: `Function exceeded queue wait timeout of ${queueWaitTimeoutMs} ms`,
      stderr: "",
      instructions: 0,
      fuelLimit: limits.instructionLimit,
      memoryBytes: 0,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }
  return runOnWorker(worker, wasm, configJson, limits, timeoutMs, startedAt);
}

/** Runs one call on `worker` under the hard timeout; every way it ends frees the worker's slot once. */
function runOnWorker(
  worker: Worker,
  wasm: Uint8Array,
  configJson: string,
  limits: ExecutionLimits,
  timeoutMs: number,
  startedAt: number,
): Promise<HostExecutionResult> {
  const id = nextCallId++;

  return new Promise<HostExecutionResult>((resolve) => {
    let settled = false;
    let execStartedAt = startedAt;
    const elapsed = () => Math.max(0, Math.round(performance.now() - execStartedAt));

    const detach = () => {
      worker.off("message", onMessage);
      worker.off("error", onError);
      worker.off("exit", onExit);
    };

    const onTimeout = () => {
      if (settled) return;
      settled = true;
      detach();
      void worker.terminate();
      freeSlot(null);
      resolve({
        status: "error",
        errorCode: "TIMEOUT",
        message: `Function exceeded hard timeout of ${timeoutMs} ms`,
        stderr: "",
        instructions: 0,
        fuelLimit: limits.instructionLimit,
        memoryBytes: 0,
        durationMs: elapsed(),
      });
    };

    // Wait for the worker thread to acknowledge execution start before arming the strict guest
    // timeout, with a bounded safety timer so a stuck worker boot still terminates cleanly.
    let timer = setTimeout(onTimeout, Math.max(timeoutMs + 3000, 5000));

    const onMessage = (msg: { id: number; started?: boolean; ok?: boolean; result?: Omit<HostExecutionResult, "durationMs">; error?: string }) => {
      if (settled || msg.id !== id) return;
      if (msg.started) {
        execStartedAt = performance.now();
        clearTimeout(timer);
        timer = setTimeout(onTimeout, timeoutMs);
        return;
      }
      settled = true;
      clearTimeout(timer);
      detach();
      freeSlot(worker);
      if (msg.ok && msg.result) {
        resolve({ ...msg.result, durationMs: elapsed() } as HostExecutionResult);
      } else {
        resolve({
          status: "error",
          errorCode: "RUNTIME_TRAP",
          message: msg.error ?? "Function host worker failed",
          stderr: "",
          instructions: 0,
          fuelLimit: limits.instructionLimit,
          memoryBytes: 0,
          durationMs: elapsed(),
        });
      }
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      detach();
      void worker.terminate();
      freeSlot(null);
      resolve({
        status: "error",
        errorCode: "RUNTIME_TRAP",
        message: `Function host error: ${err.message}`,
        stderr: "",
        instructions: 0,
        fuelLimit: limits.instructionLimit,
        memoryBytes: 0,
        durationMs: elapsed(),
      });
    };

    const onExit = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      detach();
      freeSlot(null);
      resolve({
        status: "error",
        errorCode: "RUNTIME_TRAP",
        message: `Function host worker exited unexpectedly with code ${code}`,
        stderr: "",
        instructions: 0,
        fuelLimit: limits.instructionLimit,
        memoryBytes: 0,
        durationMs: elapsed(),
      });
    };

    worker.on("message", onMessage);
    worker.on("error", onError);
    worker.on("exit", onExit);
    worker.postMessage({ id, kind: "execute", wasm, configJson });
  });
}
