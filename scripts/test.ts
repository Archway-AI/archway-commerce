import { spawn, type ChildProcess } from "node:child_process";
import { globSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkShards, concurrency, DEFAULT_PATTERNS, orderByWeight, parseRunnerFlags, parseShard,
  planShards, shardFiles, shouldUsePool, splitArgs, testWeight,
} from "./lib/test-run.ts";
import weights from "./lib/test-weights.json" with { type: "json" };

const root = fileURLToPath(new URL("../", import.meta.url));
const listFiles = (patterns: string[]) => globSync(patterns, { cwd: root }).map(path => path.replaceAll("\\", "/")).sort();
const weigh = (paths: string[]) => paths.map(path => ({
  path, weight: testWeight(path, statSync(resolve(root, path)).size, weights),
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
const weightedFiles = weigh(matchedFiles);
const files = shard ? shardFiles(weightedFiles, shard) : orderByWeight(weightedFiles);
const shardLabel = shard ? ` (shard ${shard.index}/${shard.total})` : "";
if (!files.length) {
  console.error(`No test files selected${shardLabel} for ${selectedPatterns.join(" ")}`);
  process.exit(2);
}
const defaultParallel = concurrency(process.env);
const parsed = parseRunnerFlags(flags, defaultParallel);
const nodeFlags = [...(flags.some((f) => f === "--test-concurrency" || f.startsWith("--test-concurrency=")) ? [] : [`--test-concurrency=${parsed.concurrency}`]), ...flags];
const baseEnv: NodeJS.ProcessEnv = {
  NODE_COMPILE_CACHE: fileURLToPath(new URL("node_modules/.cache/node-compile/", new URL("../", import.meta.url))),
  ...process.env,
};

try {
  const { dropStaleTemplates } = await import("./lib/test-templates.ts");
  const dropped = await dropStaleTemplates(url);
  if (dropped.length) console.error(`test: dropped ${dropped.length} stale template database(s): ${dropped.join(", ")}`);
} catch (error) {
  console.error(`test: could not clean old template databases (${(error as Error).message}); carrying on`);
}

if (!shouldUsePool(files.length, parsed)) {
  console.error(`test: ${files.length} files${shardLabel}, ${nodeFlags.join(" ")}, ${availableParallelism()} CPUs`);
  const child = spawn(process.execPath, ["--test", ...nodeFlags, "--", ...files], {
    cwd: root, stdio: "inherit", env: baseEnv,
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill(signal));
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
} else {
  const timingOut = process.env.TEST_TIMING_OUT;
  const childEnv: NodeJS.ProcessEnv = { ...baseEnv };
  delete childEnv.TEST_TIMING_OUT;
  const poolLabel = [`--test-concurrency=${parsed.concurrency}`, "lpt", ...parsed.childFlags].join(" ");
  console.error(`test: ${files.length} files${shardLabel}, ${poolLabel}, ${availableParallelism()} CPUs`);

  const started = Date.now();
  const durations = new Map<string, number>();
  const active = new Set<ChildProcess>();
  const failures: { file: string; code: number | null; signal: NodeJS.Signals | null }[] = [];
  let nextIndex = 0;
  let aborted = false;
  let exitCode = 0;

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      aborted = true;
      exitCode = 1;
      for (const child of active) child.kill(signal);
    });
  }

  const runFile = (file: string) => new Promise<void>((resolveDone) => {
    const fileStarted = performance.now();
    const child = spawn(process.execPath, ["--test", "--test-isolation=none", ...parsed.childFlags, "--", file], {
      cwd: root, stdio: ["ignore", "pipe", "pipe"], env: childEnv,
    });
    active.add(child);
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null, err?: Error) => {
      if (settled) return;
      settled = true;
      active.delete(child);
      durations.set(file, performance.now() - fileStarted);
      if (outChunks.length) process.stdout.write(Buffer.concat(outChunks));
      if (errChunks.length) process.stderr.write(Buffer.concat(errChunks));
      if (err) process.stderr.write(`test: failed to spawn ${file}: ${err.message}\n`);
      if (err || code !== 0 || signal) {
        failures.push({ file, code, signal });
        if (exitCode === 0) exitCode = code ?? 1;
      }
      resolveDone();
    };
    child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
    child.on("error", (err) => finish(1, null, err));
    child.on("close", (code, signal) => finish(code, signal));
  });

  const workerCount = Math.min(parsed.concurrency, files.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (!aborted) {
      const index = nextIndex++;
      if (index >= files.length) return;
      await runFile(files[index]!);
    }
  }));

  if (parsed.timingReporter || timingOut) {
    const slowest = [...durations].sort((a, b) => b[1] - a[1]);
    if (timingOut) {
      writeFileSync(timingOut, JSON.stringify({ wallMs: Date.now() - started, files: Object.fromEntries(slowest) }, null, 1));
    }
    if (parsed.timingReporter) {
      const report = `slowest files (ms):\n${slowest.slice(0, 15).map(([file, ms]) => `${String(Math.round(ms)).padStart(8)}  ${file}`).join("\n")}\n`;
      if (parsed.timingDestination === "stdout") process.stdout.write(report);
      else if (parsed.timingDestination === "stderr") process.stderr.write(report);
      else writeFileSync(parsed.timingDestination, report);
    }
  }

  if (failures.length) {
    console.error(`test: ${failures.length} of ${files.length} file(s) failed:`);
    for (const failure of failures) {
      const detail = failure.signal ? `signal ${failure.signal}` : `exit ${failure.code}`;
      console.error(`  - ${failure.file} (${detail})`);
    }
  }
  process.exit(exitCode);
}
