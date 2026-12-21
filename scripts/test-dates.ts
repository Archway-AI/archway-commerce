// Runs the test suite with the clock moved to other dates and lists the tests that fail only because of the date.
//
//   DATABASE_URL=postgres://postgres:dev@127.0.0.1:5432/commerce_dev node scripts/test-dates.ts [options] [files or globs]
//
//   --at <date>        a date to run at (anything Date.parse reads, or "now"); repeat it. Default: now 2027-02-01 2027-06-01 2028-03-01.
//   --jobs <n>         test files at once (default 2). Each file runs in a process of its own.
//   --timeout <s>      seconds a file may run before it is killed and counted as failed (default 600).
//   --out <file>       also write every run's failures as JSON.
//   --test-*           any node --test flag, passed through (for example --test-skip-pattern="committed engine.wasm").
//
// "now" is the control: the same machinery with no shift. A test is listed as failing because of the date when it fails at a shifted date and
// passes in the control. Each run's clock starts at its date and runs forward from there. scripts/lib/test-clock.ts says what is shifted and
// what is not. The test databases sit beside <DATABASE_URL's database>_clock, so their templates (which hold the shifted Postgres clock) are
// never shared with a plain `pnpm test`. A file that reaches for the live mock.shop catalogue (any test on the seeded template) is refused the
// network, and its results at every date are set aside and listed, never judged.
import { spawn } from "node:child_process";
import { existsSync, globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PATTERNS } from "./lib/test-run.ts";

const DEFAULT_DATES = ["now", "2027-02-01", "2027-06-01", "2028-03-01"];

const root = fileURLToPath(new URL("../", import.meta.url));
const preload = fileURLToPath(new URL("lib/test-clock.ts", import.meta.url));
const reporter = fileURLToPath(new URL("lib/test-failures-reporter.mjs", import.meta.url));

type Failure = { file: string; test: string; error: string };

function parseArgs(argv: string[]) {
  const dates: string[] = [], patterns: string[] = [], testFlags: string[] = [];
  let jobs = 2, timeout = 600, out: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${arg} needs a value`); return v; };
    if (arg === "--at") dates.push(value());
    else if (arg === "--jobs") jobs = Number(value());
    else if (arg === "--timeout") timeout = Number(value());
    else if (arg === "--out") out = value();
    else if (arg.startsWith("--test-")) testFlags.push(arg);
    else patterns.push(arg);
  }
  if (!Number.isInteger(jobs) || jobs < 1) throw new Error("--jobs must be a whole number of at least 1");
  if (!(timeout > 0)) throw new Error("--timeout must be a number of seconds");
  for (const d of dates) if (d !== "now" && Number.isNaN(Date.parse(d))) throw new Error(`--at cannot read the date "${d}"`);
  return { dates: dates.length ? dates : DEFAULT_DATES, patterns, testFlags, jobs, timeout, out };
}

type FileResult = { failures: Failure[]; liveMockshop: boolean };

function runFile(file: string, env: NodeJS.ProcessEnv, testFlags: string[], timeoutS: number, scratch: string): Promise<FileResult> {
  const log = join(scratch, `${file.replaceAll("/", "__")}.jsonl`);
  const mockshopLog = `${log}.mockshop`;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--test", `--test-reporter=${reporter}`, `--test-reporter-destination=${log}`, ...testFlags, file],
      { cwd: root, env: { ...env, TEST_CLOCK_FILE: file, TEST_CLOCK_MOCKSHOP_LOG: mockshopLog }, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutS * 1000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      let failures: Failure[] = [];
      try {
        failures = readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => ({ ...JSON.parse(line), file: relative(root, JSON.parse(line).file ?? file) || file }));
      } catch {}
      if (timedOut) failures.push({ file, test: "(file timed out)", error: `killed after ${timeoutS}s` });
      else if (code !== 0 && !failures.length) failures.push({ file, test: "(file failed outside a test)", error: stderr.trim().split("\n").slice(-3).join(" | ").slice(0, 300) });
      resolve({ failures, liveMockshop: existsSync(mockshopLog) });
    });
  });
}

async function runAt(date: string, files: string[], opts: ReturnType<typeof parseArgs>, clockUrl: string) {
  const offsetMs = date === "now" ? 0 : Date.parse(date) - Date.now();
  const env = {
    ...process.env,
    DATABASE_URL: clockUrl,
    TEST_CLOCK_OFFSET_MS: String(offsetMs),
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${preload}`.trim(),
    PGOPTIONS: `-c search_path=testclock,pg_catalog,"$user",public -c testclock.offset_ms=${offsetMs}`,
    NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE ?? join(root, "node_modules/.cache/node-compile"),
  };
  const scratch = mkdtempSync(join(tmpdir(), "test-dates-"));
  const failures: Failure[] = [];
  const liveMockshop: string[] = [];
  const queue = [...files];
  let done = 0;
  const started = Date.now();
  await Promise.all(Array.from({ length: Math.min(opts.jobs, files.length) }, async () => {
    for (let file = queue.shift(); file; file = queue.shift()) {
      const result = await runFile(file, env, opts.testFlags, opts.timeout, scratch);
      if (result.liveMockshop) liveMockshop.push(file);
      else failures.push(...result.failures);
      if (++done % 50 === 0) console.error(`test-dates: ${date}: ${done}/${files.length} files, ${failures.length} failures, ${Math.round((Date.now() - started) / 1000)}s`);
    }
  }));
  rmSync(scratch, { recursive: true, force: true });
  return { failures: failures.sort((a, b) => key(a).localeCompare(key(b))), liveMockshop };
}

const key = (f: Failure) => `${f.file} > ${f.test}`;

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Set DATABASE_URL to a Postgres the tests may create databases in (docs/testing.md)");
  const clockUrl = new URL(url);
  clockUrl.pathname = `${clockUrl.pathname}_clock`;
  const files = globSync(opts.patterns.length ? opts.patterns : DEFAULT_PATTERNS, { cwd: root }).sort();
  if (!files.length) throw new Error("No test files selected");
  console.error(`test-dates: ${files.length} files at ${opts.dates.join(", ")}`);

  const runs: Record<string, Failure[]> = {};
  const setAside = new Set<string>();
  for (const date of opts.dates) {
    const run = await runAt(date, files, opts, clockUrl.toString());
    runs[date] = run.failures;
    for (const f of run.liveMockshop) setAside.add(f);
  }
  for (const date of opts.dates) runs[date] = runs[date].filter((f) => !setAside.has(f.file));

  const control = new Set((runs.now ?? []).map(key));
  const lines: string[] = [];
  for (const date of opts.dates) {
    const failures = runs[date];
    lines.push(`## ${date}: ${failures.length} failures${date === "now" ? " (control, no shift)" : ""}`);
    for (const f of failures) lines.push(`- ${date !== "now" && !control.has(key(f)) ? "[date] " : ""}${key(f)}: ${f.error}`);
  }
  if (runs.now) {
    const byDate = opts.dates.filter((d) => d !== "now").map((d) => [d, runs[d].filter((f) => !control.has(key(f)))] as const);
    lines.push(`## Fail only because of the date (fail at the date, pass in the control)`);
    for (const [d, list] of byDate) lines.push(`- ${d}: ${list.length}${list.length ? `\n${list.map((f) => `  - ${key(f)}`).join("\n")}` : ""}`);
  }
  lines.push(`## Set aside: ${setAside.size} files reach for the live mock.shop catalogue (not judged at any date)`, ...[...setAside].sort().map((f) => `- ${f}`));
  console.log(lines.join("\n"));
  if (opts.out) writeFileSync(opts.out, JSON.stringify({ files: files.length, liveMockshop: [...setAside].sort(), runs }, null, 1));
  const dateOnly = runs.now ? opts.dates.some((d) => d !== "now" && runs[d].some((f) => !control.has(key(f)))) : Object.values(runs).some((f) => f.length);
  process.exit(dateOnly ? 1 : 0);
}

await main();
