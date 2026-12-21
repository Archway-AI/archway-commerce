import { spawn } from "node:child_process";
import { globSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { checkShards, concurrency, DEFAULT_PATTERNS, parseShard, planShards, shardFiles, splitArgs, testWeight } from "./lib/test-run.ts";
import weights from "./lib/test-weights.json" with { type: "json" };

const root = fileURLToPath(new URL("../", import.meta.url));
const listFiles = (patterns: string[]) => globSync(patterns, { cwd: root }).sort();
const weigh = (paths: string[]) => paths.map(path => ({
  path, weight: testWeight(path.replaceAll("\\", "/"), statSync(resolve(root, path)).size, weights),
}));
const args = process.argv.slice(2);
// Use the exact same inputs as --shard. The files move whenever test weights
// or the set of discovered paths changes. Only these suites read past commits.
if (args[0] === "--history-shards") {
  const { total } = parseShard("1/" + args[1]);
  const readers = new Set([
    "scripts/lib/migrate.test.ts",
    "scripts/lib/obsolete-lane-revisions.test.ts",
    "src/orders/historic-refund-order.test.ts",
  ]);
  const files = listFiles(DEFAULT_PATTERNS);
  for (const reader of readers) {
    if (!files.includes(reader)) throw new Error("Review renamed history reader " + reader);
  }
  const plan = planShards(weigh(files), total);
  const jobs = plan.flatMap((group, i) => group.some(path => readers.has(path)) ? ["test-shard-" + (i + 1)] : []);
  console.log(JSON.stringify(jobs));
  process.exit(0);
}

if (args[0] === "--check-shards") {
  const files = listFiles(DEFAULT_PATTERNS);
  const shards = args.slice(1).map(parseShard);
  const counts = checkShards(weigh(files), shards);
  console.log(`Shards cover all ${files.length} test files exactly once`);
  shards.forEach(({ index, total }, i) => console.log(`Shard ${index}/${total}: ${counts[i]} files`));
  process.exit(0);
}

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("Set DATABASE_URL to a Postgres the tests may create databases in, e.g. postgres://postgres:dev@127.0.0.1:5432/commerce_dev (docs/testing.md).");
  process.exit(2);
}

const { flags, patterns, shard } = splitArgs(args);
const selectedPatterns = patterns.length ? patterns : DEFAULT_PATTERNS;
const matchedFiles = listFiles(selectedPatterns);
const files = shard ? shardFiles(weigh(matchedFiles), shard) : matchedFiles;
const shardLabel = shard ? ` (shard ${shard.index}/${shard.total})` : "";
if (!files.length) {
  console.error(`No test files selected${shardLabel} for ${selectedPatterns.join(" ")}`);
  process.exit(2);
}
const parallel = concurrency(process.env);
const nodeFlags = [...(flags.some((f) => f === "--test-concurrency" || f.startsWith("--test-concurrency=")) ? [] : [`--test-concurrency=${parallel}`]), ...flags];

try {
  const { dropStaleTemplates } = await import("./lib/test-templates.ts");
  const dropped = await dropStaleTemplates(url);
  if (dropped.length) console.error(`test: dropped ${dropped.length} stale template database(s): ${dropped.join(", ")}`);
} catch (error) {
  console.error(`test: could not clean old template databases (${(error as Error).message}); carrying on`);
}

console.error(`test: ${files.length} files${shardLabel}, ${nodeFlags.join(" ")}, ${availableParallelism()} CPUs`);
const child = spawn(process.execPath, ["--test", ...nodeFlags, "--", ...files], {
  cwd: root, stdio: "inherit",
  env: { NODE_COMPILE_CACHE: fileURLToPath(new URL("node_modules/.cache/node-compile/", new URL("../", import.meta.url))), ...process.env },
});
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill(signal));
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
