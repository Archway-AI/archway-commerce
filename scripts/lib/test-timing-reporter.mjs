// A node:test reporter that says where a run's time went. Use it beside the usual one:
//   node --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter=./scripts/lib/test-timing-reporter.mjs --test-reporter-destination=stdout ...
// It prints the slowest files (Node's per-file summaries include suite setup) at the end and, with TEST_TIMING_OUT=<file>, writes every file's time as JSON.
import { writeFileSync } from "node:fs";
import { relative, sep } from "node:path";

export default async function* (source) {
  const files = new Map();
  const started = Date.now();
  for await (const { type, data } of source) {
    if (type === "test:summary" && data.file) {
      const file = relative(process.cwd(), data.file).split(sep).join("/");
      if (file.startsWith("../") || !file.endsWith(".test.ts")) continue;
      files.set(file, data.duration_ms);
    }
  }
  const slowest = [...files].sort((a, b) => b[1] - a[1]);
  if (process.env.TEST_TIMING_OUT) writeFileSync(process.env.TEST_TIMING_OUT, JSON.stringify({ wallMs: Date.now() - started, files: Object.fromEntries(slowest) }, null, 1));
  yield `slowest files (ms):\n${slowest.slice(0, 15).map(([file, ms]) => `${String(Math.round(ms)).padStart(8)}  ${file}`).join("\n")}\n`;
}
