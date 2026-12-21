// Runs the test suite with app code connected as a NOSUPERUSER NOBYPASSRLS role (TEST_APP_ROLE=restricted, src/db/test-app-role.ts) and
// prints the failures grouped by directory. Setup and assertions in the tests stay on the admin role.
//
//   DATABASE_URL=postgres://postgres:dev@127.0.0.1:5432/commerce_dev node scripts/test-restricted-role.ts            # whole suite
//   DATABASE_URL=... node scripts/test-restricted-role.ts src/admin/*.test.ts                                          # some files
//   ... --out results.jsonl        keep every result (one JSON line per test); default a new file in the OS temp directory
//   RESTRICTED_FILE_TIMEOUT_MS     a file running longer is killed (process group, SIGTERM then SIGKILL) and counted as failed; default 600000
//   RESTRICTED_TEST_TIMEOUT_MS     node's --test-timeout for each test; default 300000
//
// Unlike scripts/test.ts it never drops stale template databases. Exit code 0 when no test failed, 1 otherwise.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, globSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { concurrency, DEFAULT_PATTERNS } from "./lib/test-run.ts";

type Row = { file: string | null; name: string; nesting: number; ok: boolean; skip: boolean; parent?: boolean; error?: string };

const root = fileURLToPath(new URL("../", import.meta.url));
if (!process.env.DATABASE_URL) {
  console.error("Set DATABASE_URL to a Postgres the tests may create databases and roles in (docs/testing.md).");
  process.exit(2);
}

const args = process.argv.slice(2);
const outAt = args.indexOf("--out");
const out = outAt >= 0 ? args.splice(outAt, 2)[1] : join(tmpdir(), `restricted-role-${process.pid}-${Date.now()}.jsonl`);
const files = globSync(args.length ? args : DEFAULT_PATTERNS, { cwd: root }).sort();
if (!files.length) {
  console.error("No test files selected");
  process.exit(2);
}
if (existsSync(out)) {
  console.error(`${out} exists: name a new file`);
  process.exit(2);
}
writeFileSync(out, "");

// Each file runs in its own process group, killed whole when it runs past the limit: node's --test-timeout cancels a test but leaves its
// database and HTTP handles open, which can keep the process alive for ever. SIGTERM first, then SIGKILL after a grace period. A file killed
// this way is recorded as a failure that names it, with the results it had already written.
const limitMs = Number(process.env.RESTRICTED_FILE_TIMEOUT_MS) || 600_000;
const testLimitMs = Number(process.env.RESTRICTED_TEST_TIMEOUT_MS) || 300_000;
const graceMs = 10_000;
const parallel = concurrency(process.env);
const env = { NODE_COMPILE_CACHE: fileURLToPath(new URL("node_modules/.cache/node-compile/", new URL("../", import.meta.url))), ...process.env, TEST_APP_ROLE: "restricted" };
const timedOut: string[] = [];
let anyExitFailed = false;

function runFile(file: string, n: number): Promise<void> {
  const part = `${out}.part-${process.pid}-${n}`;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [
      "--import", "./src/db/test-app-role.ts", "--test", "--test-concurrency=1", `--test-timeout=${testLimitMs}`,
      "--test-reporter=dot", "--test-reporter-destination=stderr",
      "--test-reporter=./scripts/lib/test-failure-reporter.mjs", `--test-reporter-destination=${part}`,
      "--", file,
    ], { cwd: root, stdio: ["ignore", "inherit", "inherit"], env, detached: true });
    const group = (signal: NodeJS.Signals) => { try { process.kill(-child.pid!, signal); } catch { /* already gone */ } };
    let killed = false;
    const term = setTimeout(() => { killed = true; group("SIGTERM"); }, limitMs);
    const kill = setTimeout(() => group("SIGKILL"), limitMs + graceMs);
    live.add(group);
    child.on("exit", (code) => {
      clearTimeout(term);
      clearTimeout(kill);
      group("SIGKILL"); // a grandchild left behind by the file goes with it
      live.delete(group);
      if (existsSync(part)) {
        appendFileSync(out, readFileSync(part, "utf8"));
        rmSync(part);
      }
      if (killed) {
        timedOut.push(file);
        appendFileSync(out, `${JSON.stringify({ file: join(root, file), name: `(file timed out after ${limitMs / 1000}s and was killed)`, nesting: -1, ok: false, skip: false, error: "TIMEOUT the whole file was killed" })}\n`);
        console.error(`\ntest-restricted-role: ${file} timed out after ${limitMs / 1000}s and was killed`);
      } else if (code !== 0) anyExitFailed = true;
      resolve();
    });
  });
}

const live = new Set<(signal: NodeJS.Signals) => void>();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { for (const g of live) g("SIGKILL"); process.exit(1); });

console.error(`test-restricted-role: ${files.length} files, ${parallel} at a time, ${limitMs / 1000}s a file, results in ${out}`);
let next = 0;
await Promise.all(Array.from({ length: parallel }, async () => {
  while (next < files.length) {
    const n = next++;
    await runFile(files[n], n);
  }
}));
const code = anyExitFailed || timedOut.length ? 1 : 0;

const rows: Row[] = readFileSync(out, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const relative = (file: string | null) => (file ? file.replace(root, "") : "(no file)");
const tests = rows.filter((r) => !r.parent);
const failed = tests.filter((r) => !r.ok);
const byDir = new Map<string, Map<string, Row[]>>();
for (const r of failed) {
  const file = relative(r.file);
  const dir = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : ".";
  const files = byDir.get(dir) ?? new Map<string, Row[]>();
  files.set(file, [...(files.get(file) ?? []), r]);
  byDir.set(dir, files);
}

if (timedOut.length) console.log(`\ntimed out and killed (${timedOut.length}): ${timedOut.join(", ")}`);
console.log(`\nrestricted role: ${tests.length} tests, ${failed.length} failed, in ${new Set(failed.map((r) => r.file)).size} of ${files.length} files`);
for (const [dir, dirFiles] of [...byDir].sort((a, b) => a[0].localeCompare(b[0]))) {
  console.log(`\n${dir}  (${[...dirFiles.values()].reduce((n, f) => n + f.length, 0)} failed)`);
  for (const [file, fails] of [...dirFiles].sort((a, b) => a[0].localeCompare(b[0]))) {
    console.log(`  ${file}  ${fails.length}`);
    for (const f of fails) console.log(`    - ${f.name}${f.error ? `: ${f.error}` : ""}`);
  }
}
process.exit(code === 0 && failed.length === 0 ? 0 : 1);
