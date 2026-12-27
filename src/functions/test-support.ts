// Minimal Wasm binary encoders for security, limit-breach, and bad-output fixtures.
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

/** Unrolled infinite-loop module that exhausts Shopify's 11M instruction fuel well within the 500ms timeout. */
export const infiniteLoopWasm = (): Uint8Array => {
  const step = [0x20, 0x00, 0x41, 0x01, 0x6a, 0x21, 0x00]; // local.get 0; i32.const 1; i32.add; local.set 0
  const unrolled = Array.from({ length: 64 }, () => step).flat();
  const body = [1, 1, 0x7f, 0x03, 0x40, ...unrolled, 0x0c, 0x00, 0x0b, 0x0b];
  return wasmModule([
    sec(1, [1, 0x60, 0, 0]),
    sec(3, [1, 0]),
    sec(5, [1, 0x00, 1]),
    sec(7, [2, ...str("memory"), 0x02, 0, ...str("_start"), 0x00, 0]),
    sec(10, [1, ...uleb(body.length), ...body]),
  ]);
};

/** Module that attempts `memory.grow(200)` (~12.8 MiB > Shopify's 10 MiB linear memory cap). */
export const memoryHogWasm = (): Uint8Array => {
  const body = [0, 0x41, ...sleb(200), 0x40, 0x00, 0x1a, 0x0b];
  return wasmModule([
    sec(1, [1, 0x60, 0, 0]),
    sec(3, [1, 0]),
    sec(5, [1, 0x00, 1]),
    sec(7, [2, ...str("memory"), 0x02, 0, ...str("_start"), 0x00, 0]),
    sec(10, [1, ...uleb(body.length), ...body]),
  ]);
};

/** Module importing `wasi_snapshot_preview1.path_open` (disallowed filesystem import). */
export const fsImportWasm = (): Uint8Array =>
  wasmModule([
    sec(1, [2, 0x60, 0, 0, 0x60, 0, 0]),
    sec(2, [1, ...str("wasi_snapshot_preview1"), ...str("path_open"), 0x00, 1]),
    sec(3, [1, 0]),
    sec(5, [1, 0x00, 1]),
    sec(7, [2, ...str("memory"), 0x02, 0, ...str("_start"), 0x00, 1]),
    sec(10, [1, 2, 0, 0x0b]),
  ]);

/** Module that writes fixed stdout bytes (fd=1) and optional stderr bytes (fd=2) via WASI `fd_write`. */
export const staticOutputWasm = (stdoutText: string, stderrText = ""): Uint8Array => {
  const outBytes = [...Buffer.from(stdoutText, "utf8")];
  const errBytes = [...Buffer.from(stderrText, "utf8")];
  const outPtr = 256;
  const errPtr = outPtr + outBytes.length + 16;
  const body = [
    0,
    0x41, ...sleb(0), 0x41, ...sleb(outPtr), 0x36, 0x02, 0x00,
    0x41, ...sleb(4), 0x41, ...sleb(outBytes.length), 0x36, 0x02, 0x00,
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
    sec(1, [2, 0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f, 0x60, 0, 0]),
    sec(2, [1, ...str("wasi_snapshot_preview1"), ...str("fd_write"), 0x00, 0]),
    sec(3, [1, 1]),
    sec(5, [1, 0x00, 1]),
    sec(7, [2, ...str("memory"), 0x02, 0, ...str("_start"), 0x00, 1]),
    sec(10, [1, ...uleb(body.length), ...body]),
    sec(11, [dataSegments.length, ...dataSegments.flat()]),
  ]);
};

// Opcodes.
const I32 = (n: number) => [0x41, ...sleb(n)];
const GET = (i: number) => [0x20, i];
const SET = (i: number) => [0x21, i];
const TEE = (i: number) => [0x22, i];
const STORE = [0x36, 0x02, 0x00];
const LOAD = [0x28, 0x02, 0x00];
const LOAD8 = [0x2d, 0x00, 0x00];
const ADD = [0x6a], SUB = [0x6b], MUL = [0x6c], EQ = [0x46], NE = [0x47], GT_U = [0x4b], GE_U = [0x4f], LT_U = [0x49];
const BLOCK = [0x02, 0x40], LOOP = [0x03, 0x40], IF = [0x04, 0x40], IF_I32 = [0x04, 0x7f], ELSE = [0x05], END = [0x0b];
const BR = (d: number) => [0x0c, d], BR_IF = (d: number) => [0x0d, d];
const CALL = (f: number) => [0x10, f], DROP = [0x1a];

const IN = 65_536;
const IN_CAP = 131_072;
const NEEDLE = 1_024;
const OUT = 4_096;

/**
 * A WASI guest that reads all of stdin, then writes `then` to stdout when stdin holds `needle` (and, with `atLeast`, the whole number
 * written right after the needle is at least `atLeast`), else `otherwise`. Locals: 0 total, 1 n, 2 i, 3 j, 4 found, 5 value.
 */
export function branchWasm(opts: { needle: string; atLeast?: number; then: unknown; otherwise: unknown }): Buffer {
  const needle = [...Buffer.from(opts.needle)];
  const a = [...Buffer.from(JSON.stringify(opts.then))];
  const b = [...Buffer.from(JSON.stringify(opts.otherwise))];
  const bAt = OUT + a.length + 16;
  const L = needle.length;
  const read = [
    ...LOOP,
    ...I32(8), ...I32(0), ...STORE, // nread = 0
    ...I32(0), ...I32(IN), ...GET(0), ...ADD, ...STORE, // iov.buf
    ...I32(4), ...I32(IN_CAP), ...GET(0), ...SUB, ...STORE, // iov.len
    ...I32(0), ...I32(0), ...I32(1), ...I32(8), ...CALL(0), ...DROP, // fd_read(0, iov, 1, &nread)
    ...I32(8), ...LOAD, ...TEE(1), ...GET(0), ...ADD, ...SET(0),
    ...GET(1), ...BR_IF(0),
    ...END,
  ];
  const search = [
    ...BLOCK, // done
    ...LOOP, // outer
    ...GET(2), ...I32(L), ...ADD, ...GET(0), ...GT_U, ...BR_IF(1),
    ...I32(0), ...SET(3),
    ...BLOCK, // mismatch
    ...LOOP, // inner
    ...GET(3), ...I32(L), ...EQ, ...IF, ...I32(1), ...SET(4), ...BR(4), ...END,
    ...I32(IN), ...GET(2), ...ADD, ...GET(3), ...ADD, ...LOAD8,
    ...I32(NEEDLE), ...GET(3), ...ADD, ...LOAD8,
    ...NE, ...BR_IF(1),
    ...GET(3), ...I32(1), ...ADD, ...SET(3),
    ...BR(0),
    ...END, ...END,
    ...GET(2), ...I32(1), ...ADD, ...SET(2),
    ...BR(0),
    ...END, ...END,
  ];
  // value = the digits after the needle, read as a whole number; found = value >= atLeast.
  const threshold = opts.atLeast === undefined ? [] : [
    ...GET(4), ...IF,
    ...GET(2), ...I32(L), ...ADD, ...SET(2),
    ...BLOCK, ...LOOP,
    ...GET(2), ...GET(0), ...GE_U, ...BR_IF(1),
    ...I32(IN), ...GET(2), ...ADD, ...LOAD8, ...I32(48), ...SUB, ...TEE(3),
    ...I32(10), ...LT_U, ...I32(0), ...EQ, ...BR_IF(1),
    ...GET(5), ...I32(10), ...MUL, ...GET(3), ...ADD, ...SET(5),
    ...GET(2), ...I32(1), ...ADD, ...SET(2),
    ...BR(0),
    ...END, ...END,
    ...GET(5), ...I32(opts.atLeast), ...GE_U, ...SET(4),
    ...END,
  ];
  const write = [
    ...I32(0), ...GET(4), ...IF_I32, ...I32(OUT), ...ELSE, ...I32(bAt), ...END, ...STORE,
    ...I32(4), ...GET(4), ...IF_I32, ...I32(a.length), ...ELSE, ...I32(b.length), ...END, ...STORE,
    ...I32(1), ...I32(0), ...I32(1), ...I32(8), ...CALL(1), ...DROP,
  ];
  const body = [1, 6, 0x7f, ...read, ...search, ...threshold, ...write, ...END];
  const data = [
    [0x00, ...I32(NEEDLE), ...END, ...uleb(needle.length), ...needle],
    [0x00, ...I32(OUT), ...END, ...uleb(a.length), ...a],
    [0x00, ...I32(bAt), ...END, ...uleb(b.length), ...b],
  ];
  return Buffer.from(wasmModule([
    sec(1, [2, 0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f, 0x60, 0, 0]),
    sec(2, [2, ...str("wasi_snapshot_preview1"), ...str("fd_read"), 0x00, 0, ...str("wasi_snapshot_preview1"), ...str("fd_write"), 0x00, 0]),
    sec(3, [1, 1]),
    sec(5, [1, 0x00, 4]),
    sec(7, [2, ...str("memory"), 0x02, 0, ...str("_start"), 0x00, 2]),
    sec(10, [1, ...uleb(body.length), ...body]),
    sec(11, [data.length, ...data.flat()]),
  ]));
}
