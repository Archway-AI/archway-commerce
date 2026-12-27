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
