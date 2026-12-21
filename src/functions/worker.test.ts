// The worker thread's host (host.wasm) between calls: a call must not leave its memory to the next one, which may be another shop's.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { heldHostMemoryBytes, invokeHost } from "./worker.ts";

const sleb = (n: number): number[] => {
  const out: number[] = [];
  let v = n | 0;
  for (;;) {
    const b = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) return [...out, b];
    out.push(b | 0x80);
  }
};
const name = (s: string) => [s.length, ...Buffer.from(s)];

/** `_start` grows its exported memory by `pages` pages (within the 10 MiB cap) and returns. */
const growingWasm = (pages: number): Uint8Array => {
  const body = [0, 0x41, ...sleb(pages), 0x40, 0x00, 0x1a, 0x0b];
  const sections = [
    [1, 4, 1, 0x60, 0, 0],
    [3, 2, 1, 0],
    [5, 3, 1, 0x00, 1],
    [7, 19, 2, ...name("memory"), 0x02, 0, ...name("_start"), 0x00, 0],
    [10, body.length + 2, 1, body.length, ...body],
  ];
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...sections.flat()]);
};

test("a call leaves no more host memory behind than a fresh host has", () => {
  const fresh = (new WebAssembly.Instance(new WebAssembly.Module(readFileSync(new URL("./host.wasm", import.meta.url))), {}).exports.memory as WebAssembly.Memory).buffer.byteLength;
  const result = invokeHost(growingWasm(100), JSON.stringify({ input: "{}" })) as { status: string; memoryBytes: number };
  assert.equal(result.status, "success");
  assert.equal(result.memoryBytes, 101 * 65_536);
  assert.ok(heldHostMemoryBytes() <= fresh, `held ${heldHostMemoryBytes()} bytes after the call; a fresh host has ${fresh}`);
});
