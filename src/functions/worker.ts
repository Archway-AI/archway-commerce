// Dedicated worker thread that runs crates/function-host (host.wasm) so a runaway Wasm guest
// can be killed on a hard wall-clock timeout via worker.terminate() without blocking the main thread.
// Each call gets a fresh host instance (about 1 ms), so one shop's input and output never stay in memory for the next call.
import { readFileSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";

type HostExports = {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): void;
  execute(wasmPtr: number, wasmLen: number, cfgPtr: number, cfgLen: number): number;
};

export type WorkerRequest = {
  id: number;
  kind: "execute";
  wasm: Uint8Array;
  configJson: string;
};

const data = workerData as { hostModule?: WebAssembly.Module } | null;
const compiled = data?.hostModule ?? new WebAssembly.Module(readFileSync(new URL("./host.wasm", import.meta.url)));
const encoder = new TextEncoder();
const decoder = new TextDecoder();
let instance: HostExports | undefined;

/** Bytes of host memory this thread keeps between calls. */
export const heldHostMemoryBytes = (): number => instance?.memory.buffer.byteLength ?? 0;

/** Runs one call on its own host instance, dropped when the call ends: no call's memory reaches the next. */
export function invokeHost(wasm: Uint8Array, configJson: string): unknown {
  const host = (instance = new WebAssembly.Instance(compiled, {}).exports as unknown as HostExports);
  try {
    const cfgBytes = encoder.encode(configJson);
    const wasmPtr = host.alloc(wasm.byteLength);
    // Re-read memory.buffer after each alloc in case linear memory grew.
    if (wasm.byteLength > 0) new Uint8Array(host.memory.buffer, wasmPtr, wasm.byteLength).set(wasm);
    const cfgPtr = host.alloc(cfgBytes.byteLength);
    if (cfgBytes.byteLength > 0) new Uint8Array(host.memory.buffer, cfgPtr, cfgBytes.byteLength).set(cfgBytes);
    const outPtr = host.execute(wasmPtr, wasm.byteLength, cfgPtr, cfgBytes.byteLength);
    const length = new DataView(host.memory.buffer).getUint32(outPtr, true);
    const json = decoder.decode(new Uint8Array(host.memory.buffer, outPtr + 4, length));
    host.dealloc(outPtr, 4 + length);
    return JSON.parse(json);
  } finally {
    instance = undefined;
  }
}

if (parentPort) {
  parentPort.on("message", (msg: WorkerRequest) => {
    parentPort!.postMessage({ id: msg.id, started: true });
    try {
      const result = invokeHost(msg.wasm, msg.configJson);
      parentPort!.postMessage({ id: msg.id, ok: true, result });
    } catch (error) {
      parentPort!.postMessage({
        id: msg.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}
