// pnpm verify <suite>: one deterministic entry point for verifying Archway Commerce. Each suite is a short, explicit list of the repository's own
// commands (scripts/verify/suites/); every suite that needs Postgres runs on throwaway databases (scripts/verify/db-lifecycle.ts) that are dropped
// at the end, also on failure and on Ctrl-C. Every run writes VERDICT.json and REPORT.md to its output directory.
//
//   pnpm verify --list
//   pnpm verify <fast|money|contract|ui|db|stripe-sandbox|release> [--out <dir>] [--dry-run] [--keep-db] [--only "<step name>"] [--verbose]
//                [--base-ref <git ref>] [--chromium <path>]
//   pnpm verify anonymize --in <raw-dir> --out <anon-dir> [--salt-file f] [--renumber]          (scripts/verify/oracle/anonymize.ts)
//   pnpm verify oracle --money|--analytics|--catalog|--customers|--self-test [--fixtures <dir>]   (scripts/verify/oracle/cli.ts)
//   pnpm verify chaos [--scenario <id>]   (docs/verification-chaos.md)
//
// Exit codes: 0 overall pass; 1 fail or incomplete; 2 usage error or refusal (a live Stripe key in the environment).
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { checkTarget, databaseName, dropDatabases, leftoverPrefixes, serverVersion } from "./db-lifecycle.ts";
import { commandLine, freePort, Runner, tail, type Context, type Need, type Step, type Suite } from "./run.ts";
import { envFileLiveKeys, liveKeyVariables, redact, stripeTestKeyProblem, type Env } from "./safety.ts";
import { scenarioIds } from "./chaos/scenarios.ts";
import { RELEASE, SUITES, SUITE_NAMES } from "./suites/index.ts";
import { resolveDefaultBase, tryResolveDefaultBase } from "./suites/steps.ts";
import { TOXIPROXY_BIN } from "./suites/chaos.ts";
import {
  attachComparisons,
  attachNestedTests,
  exitCodeOf,
  overallOf,
  renderReport,
  summarizeComparisons,
  summarizeNestedTests,
  type StepResult,
  type Verdict,
} from "./verdict.ts";

export { resolveDefaultBase, tryResolveDefaultBase };

const REPO = fileURLToPath(new URL("../../", import.meta.url));

export type Options = { suite: string; out?: string; dryRun: boolean; keepDb: boolean; only?: string; verbose: boolean; baseRef: string; chromium: string; strictOracle: boolean };
export type Command = { kind: "help" } | { kind: "list" } | ({ kind: "run" } & Options);

export class UsageError extends Error {}

export const USAGE = `Usage: pnpm verify --list
       pnpm verify <${SUITE_NAMES.join("|")}> [--out <dir>] [--dry-run] [--keep-db] [--only "<step name>"] [--verbose] [--base <ref>|--base-ref <ref>] [--chromium <path>] [--strict-oracle]
       pnpm verify anonymize --in <raw-dir> --out <anon-dir> [--salt-file <file>] [--renumber]
       pnpm verify oracle --money|--analytics|--catalog|--customers [--fixtures <anon-dir>] [--shop-tz <iana>] [--out <dir>] [--keep-db]
       pnpm verify oracle --self-test [--out <dir>]
       pnpm verify chaos [--scenario <id>]`;

/** Parses the arguments after `pnpm verify`. Throws UsageError on anything it does not know. */
export function parseCli(argv: string[], env: Env = {}, repo = REPO): Command {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true, strict: true,
      options: {
        list: { type: "boolean" }, help: { type: "boolean", short: "h" }, out: { type: "string" }, "dry-run": { type: "boolean" }, "keep-db": { type: "boolean" },
        only: { type: "string" }, scenario: { type: "string" }, verbose: { type: "boolean" }, base: { type: "string" }, "base-ref": { type: "string" }, chromium: { type: "string" },
        "strict-oracle": { type: "boolean" },
      },
    });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const { values, positionals } = parsed;
  if (values.help) return { kind: "help" };
  if (values.list) {
    if (positionals.length) throw new UsageError("--list takes no suite");
    return { kind: "list" };
  }
  if (positionals.length !== 1) throw new UsageError(positionals.length ? `one suite at a time, got ${positionals.join(" ")}` : "name a suite, or pass --list");
  const suite = positionals[0];
  if (!SUITE_NAMES.includes(suite)) throw new UsageError(`unknown suite ${suite}; suites: ${SUITE_NAMES.join(", ")}`);
  if (values.only !== undefined && !values.only.trim()) throw new UsageError("--only needs a step name");
  if (values.base !== undefined && !values.base.trim()) throw new UsageError("--base needs a git ref");
  if (values["base-ref"] !== undefined && !values["base-ref"].trim()) throw new UsageError("--base-ref needs a git ref");
  if (values.base !== undefined && values["base-ref"] !== undefined && values.base.trim() !== values["base-ref"].trim()) {
    throw new UsageError("pass either --base or --base-ref, not both with different values");
  }
  if (values.scenario !== undefined) {
    if (suite !== "chaos") throw new UsageError("--scenario is for the chaos suite");
    if (!scenarioIds().includes(values.scenario)) throw new UsageError(`unknown scenario ${values.scenario}; scenarios: ${scenarioIds().join(", ")}`);
    if (values.only !== undefined) throw new UsageError("--scenario and --only name one step each: pass one");
    values.only = `scenario ${values.scenario}`;
  }
  const explicitBase = values.base?.trim() || values["base-ref"]?.trim() || env.VERIFY_BASE?.trim() || undefined;
  const baseRef = explicitBase ?? (() => {
    const resolved = tryResolveDefaultBase(repo);
    return resolved.ok ? resolved.ref : "";
  })();
  return {
    kind: "run", suite, out: values.out, dryRun: !!values["dry-run"], keepDb: !!values["keep-db"], only: values.only, verbose: !!values.verbose,
    baseRef, chromium: values.chromium ?? env.CHROMIUM_PATH ?? "/usr/bin/chromium", strictOracle: !!values["strict-oracle"],
  };
}

/** The refusal message when the environment holds a live Stripe key (names only), else undefined. */
export function liveKeyRefusal(env: Env, root = REPO): string | undefined {
  const names = liveKeyVariables(env);
  const inFiles = envFileLiveKeys(root).map(({ file, name }) => `${file}: ${name}`);
  if (!names.length && !inFiles.length) return undefined;
  const where = [...(names.length ? [`environment: ${names.join(", ")}`] : []), ...inFiles];
  return `Refusing to run: these variables hold a live Stripe key (sk_live_ or rk_live_): ${where.join("; ")}. Remove them; pnpm verify never uses live keys (src/server.ts would load a .env one).`;
}

/** A run id: 8 random characters of [a-z0-9] (36^8 values), so database names stay under Postgres's 63 and two runs never share one. */
export function makeRunId(): string {
  return [...randomBytes(8)].map((b) => (b % 36).toString(36)).join("");
}

const suiteParts = (name: string): Suite[] => (name === RELEASE.name ? RELEASE.parts : [name]).map((n) => SUITES.find((s) => s.name === n)!);

const NEED_TEXT: Record<Need, string> = { database: "a local Postgres (DATABASE_URL on a loopback host)", browser: "Chromium", "stripe-test-key": "a Stripe TEST secret key in STRIPE_SECRET_KEY", network: "the network (mock.shop or Stripe)", toxiproxy: `the pinned Toxiproxy server (${TOXIPROXY_BIN}, fetched by scripts/verify/chaos/fetch-toxiproxy.sh) and openssl` };

/** Why the suite cannot run here, one reason per missing need (network is declared, not probed). */
async function missingNeeds(suite: Suite, runid: string, opts: Options, env: Env): Promise<string[]> {
  const problems: string[] = [];
  for (const need of suite.needs) {
    if (need === "database") {
      const target = checkTarget(env.DATABASE_URL, databaseName(suite.name, runid));
      if (!target.ok) problems.push(target.reason);
      else if (!(await serverVersion(env.DATABASE_URL))) problems.push("the Postgres server in DATABASE_URL cannot be reached");
      else {
        try { execFileSync("psql", ["--version"], { stdio: "ignore" }); } catch { problems.push("psql is not installed (scripts/db-reset.sh needs it)"); }
      }
    }
    if (need === "browser" && !existsSync(opts.chromium)) problems.push(`no Chromium at ${opts.chromium} (set CHROMIUM_PATH or --chromium)`);
    if (need === "stripe-test-key") { const p = stripeTestKeyProblem(env); if (p) problems.push(p); }
    if (need === "toxiproxy") { const p = toxiproxyProblem(opts.dryRun); if (p) problems.push(p); }
  }
  return problems;
}

/** Runs a command to completion; throws (with `stderr` when there is one) when it fails. Injected by the tests of toxiproxyProblem. */
export type CommandRunner = (command: string, args: string[]) => void;
const runQuietly: CommandRunner = (command, args) => { execFileSync(command, args, { stdio: ["ignore", "ignore", "pipe"] }); };

/**
 * Why Toxiproxy cannot run here, or undefined. EVERY run calls scripts/verify/chaos/fetch-toxiproxy.sh, also when a binary is already cached: the
 * script hashes it again and removes one that does not match (a real run then downloads the pinned one; a dry run only checks, --offline).
 * A host other than linux-amd64 cannot run it.
 */
export function toxiproxyProblem(dryRun: boolean, run: CommandRunner = runQuietly, repo = REPO): string | undefined {
  try { run("openssl", ["version"]); } catch { return "openssl is not installed (the Stripe stand-in makes its certificate with it)"; }
  try {
    run("sh", [join(repo, "scripts/verify/chaos/fetch-toxiproxy.sh"), ...(dryRun ? ["--offline"] : [])]);
  } catch (error) {
    return `Toxiproxy cannot run here: ${String((error as { stderr?: Buffer }).stderr ?? (error as Error).message).trim().slice(0, 300)}`;
  }
  try { run(join(repo, TOXIPROXY_BIN), ["--version"]); } catch { return `${TOXIPROXY_BIN} does not run on this host`; }
  return undefined;
}

function gitState(): { sha: string; dirty: boolean } {
  try {
    const quiet = { cwd: REPO, encoding: "utf8" as const, stdio: ["ignore", "pipe", "ignore"] as ["ignore", "pipe", "ignore"] };
    const sha = execFileSync("git", ["rev-parse", "HEAD"], quiet).trim();
    const dirty = execFileSync("git", ["status", "--porcelain"], quiet).trim().length > 0;
    return { sha, dirty };
  } catch {
    return { sha: "unknown", dirty: true };
  }
}

/** The steps --only keeps: setup (gates and services) and the named step. */
const selected = (steps: Step[], only?: string) => (only ? steps.filter((s) => s.gate || s.kind === "service" || s.name === only) : steps);

function contextFor(suite: Suite, runid: string, out: string, opts: Options, env: Env, created: Set<string>): Context {
  return {
    repo: REPO, out, runid, suite: suite.name, env, options: { baseRef: opts.baseRef, chromium: opts.chromium, strictOracle: opts.strictOracle }, port: freePort,
    db: (part) => {
      const name = databaseName(suite.name, runid, part);
      const target = checkTarget(env.DATABASE_URL, name);
      if (!target.ok) {
        // A dry run on a machine without Postgres still prints the plan; the name it shows is the one a real run would check.
        if (opts.dryRun) return { name, url: `postgres://database-url-host/${name}` };
        throw new Error(`database ${name}: ${target.reason}`);
      }
      created.add(name);
      return { name, url: target.url };
    },
  };
}

async function printPlan(opts: Options, runid: string, env: Env) {
  console.log(`pnpm verify ${opts.suite} --dry-run (run id ${runid}; nothing is created, run or written)`);
  for (const suite of suiteParts(opts.suite)) {
    const problems = await missingNeeds(suite, runid, opts, env);
    console.log(`\n== ${suite.name}: ${suite.summary}`);
    console.log(`   needs: ${suite.needs.length ? suite.needs.map((n) => NEED_TEXT[n]).join("; ") : "nothing"}; estimate ${suite.estimate}`);
    console.log(problems.length ? `   a real run here would SKIP this suite: ${problems.join("; ")}` : "   a real run here can run this suite");
    const steps = selected(await suite.plan(contextFor(suite, runid, "<out>", opts, env, new Set())), opts.only);
    steps.forEach((s, i) => console.log(`   ${String(i + 1).padStart(2)}. ${s.kind === "service" ? "[service] " : ""}${s.name}${s.skip ? `  (skipped: ${s.skip})` : ""}${s.fail ? `  (would fail: ${s.fail})` : ""}\n       ${commandLine(s)}`));
  }
}

function readJsonFile(path: string): unknown | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

/** An interrupted run records the exit code the process ends with, 130. */
export function buildVerdict(
  input: Omit<Verdict, "schema" | "overall" | "exitCode" | "nestedTests" | "comparisons">,
  interrupted = false,
): Verdict {
  const overall = overallOf(input.steps);
  const nestedTests = summarizeNestedTests(input.steps);
  const comparisons = summarizeComparisons(input.steps);
  return {
    schema: 1,
    ...input,
    ...(nestedTests ? { nestedTests } : {}),
    ...(comparisons ? { comparisons } : {}),
    overall,
    exitCode: interrupted ? 130 : exitCodeOf(overall),
  };
}

async function run(opts: Options, env: Env): Promise<number> {
  const runid = makeRunId();
  if (opts.dryRun) { await printPlan(opts, runid, env); return 0; }
  const out = resolve(opts.out ?? join(homedir(), "verify-out", runid));
  mkdirSync(out, { recursive: true });
  const startedAt = new Date().toISOString();
  const results: StepResult[] = [];
  const created = new Set<string>();
  const dropped: string[] = [];
  let active: { runner: Runner; suite: Suite } | undefined;
  let interrupted: NodeJS.Signals | undefined;

  const finish = async (): Promise<number> => {
    const steps = attachComparisons(
      attachNestedTests(results, (log) => tail(join(out, log), 2000)),
      (file) => readJsonFile(join(out, file)),
    );
    const verdict = buildVerdict({
      suite: opts.suite, runid, startedAt, finishedAt: new Date().toISOString(), git: gitState(), node: process.versions.node,
      postgres: (await serverVersion(env.DATABASE_URL)) ?? null, databases: { created: [...created], dropped, kept: opts.keepDb }, steps,
    }, interrupted !== undefined);
    const tails = new Map(steps.filter((s) => s.status === "fail" && s.log).map((s) => [s.log!, tail(join(out, s.log!), 60)]));
    writeFileSync(join(out, "VERDICT.json"), redact(JSON.stringify(verdict, null, 2)) + "\n");
    writeFileSync(join(out, "REPORT.md"), renderReport(verdict, tails));
    console.log(`\n[verify] ${opts.suite}: ${verdict.overall.toUpperCase()} (exit ${verdict.exitCode}). ${join(out, "VERDICT.json")} and REPORT.md`);
    return verdict.exitCode;
  };
  const cleanup = async (suite: Suite) => {
    if (opts.keepDb || !env.DATABASE_URL) return;
    const own = databaseName(suite.name, runid);
    if (!checkTarget(env.DATABASE_URL, own).ok) return;
    try {
      // Twice: the second pass catches a database whose CREATE was still in flight when the first pass listed (it then reports what it found).
      const prefixes = leftoverPrefixes(env.DATABASE_URL, own);
      dropped.push(...(await dropDatabases(env.DATABASE_URL, prefixes)));
      const late = await dropDatabases(env.DATABASE_URL, prefixes);
      if (late.length) console.error(`[verify] dropped ${late.length} database(s) on the second pass: ${late.join(", ")}`);
      dropped.push(...late);
    } catch (error) {
      console.error(`[verify] could not drop the databases of ${suite.name}: ${redact((error as Error).message)}`);
    }
  };
  // Ctrl-C or SIGTERM stops the running command and services at once; the loop below then records the interruption, drops the databases
  // (in its finally) and writes the verdict, and the CLI exits 130.
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      if (interrupted) return;
      interrupted = signal;
      console.error(`\n[verify] ${signal}: stopping the running command and services, then dropping this run's databases`);
      void active?.runner.stopAll();
    });
  }

  let matchedOnly = !opts.only;
  for (const suite of suiteParts(opts.suite)) {
    if (interrupted) break;
    const problems = await missingNeeds(suite, runid, opts, env);
    if (problems.length) {
      results.push({ suite: suite.name, name: `${suite.name} suite`, command: `pnpm verify ${suite.name}`, exitCode: null, durationMs: 0, status: "skipped", reason: `cannot run here: ${problems.join("; ")}`, required: true });
      console.log(`[verify] ${suite.name}: skipped: ${problems.join("; ")}`);
      continue;
    }
    const ctx = contextFor(suite, runid, out, opts, env, created);
    const runner = new Runner(ctx, opts.verbose);
    active = { runner, suite };
    try {
      const steps = selected(await suite.plan(ctx), opts.only);
      if (opts.only && steps.some((s) => s.name === opts.only)) matchedOnly = true;
      console.log(`[verify] ${suite.name}: ${steps.length} steps, run id ${runid}, output ${out}`);
      for (const step of steps) {
        if (interrupted) break;
        await runner.run(step);
      }
    } catch (error) {
      results.push({ suite: suite.name, name: "plan", command: "", exitCode: null, durationMs: 0, status: "fail", reason: redact((error as Error).message), required: true });
    } finally {
      await runner.stopAll();
      results.push(...runner.results);
      if (interrupted) results.push({ suite: suite.name, name: "interrupted", command: "", exitCode: null, durationMs: 0, status: "fail", reason: `stopped by ${interrupted}`, required: true });
      await cleanup(suite);
      active = undefined;
    }
  }
  if (!matchedOnly && !interrupted) results.push({ suite: opts.suite, name: "--only", command: "", exitCode: null, durationMs: 0, status: "fail", reason: `no step is named "${opts.only}"`, required: true });
  return finish();
}

async function main(argv: string[], env: Env): Promise<number> {
  // The shadow-replay tools (docs/verification-oracle.md) take their own options. The oracle starts engines, so it refuses live keys as every suite does.
  if (argv[0] === "anonymize") return (await import("./oracle/anonymize.ts")).anonymizeMain(argv.slice(1));
  if (argv[0] === "oracle") {
    const refusal = liveKeyRefusal(env);
    if (refusal) { console.error(refusal); return 2; }
    return (await import("./oracle/cli.ts")).oracleMain(argv.slice(1), env);
  }
  let command: Command;
  try {
    command = parseCli(argv, env);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`${error.message}\n${USAGE}`);
    return 2;
  }
  if (command.kind === "help") { console.log(USAGE); return 0; }
  const refusal = liveKeyRefusal(env);
  if (refusal) { console.error(refusal); return 2; }
  if (command.kind === "list") {
    for (const s of SUITES) console.log(`${s.name}\n  runs:     ${s.summary}\n  time:     ${s.estimate}\n  needs:    ${s.needs.length ? s.needs.map((n) => NEED_TEXT[n]).join("; ") : "nothing (no database, browser or key)"}\n`);
    console.log(`release\n  runs:     ${RELEASE.parts.join(" + ")}, each on its own databases, and one overall verdict (incomplete when a part is skipped, for example ui without a browser)\n  time:     the sum of its parts\n  needs:    everything its parts need\n`);
    console.log("anonymize\n  runs:     scrubs every personal value out of a Shopify export into a directory outside git, then a leak scan (docs/verification-oracle.md)\n  needs:    nothing\n");
    console.log("oracle\n  runs:     --money, --analytics, --catalog, --customers: replays the anonymized export through the importer and compares with Shopify's numbers; --self-test: no database\n  needs:    a local Postgres (DATABASE_URL on a loopback host) and anonymized fixtures\n");
    return 0;
  }
  return run(command, env);
}

if (import.meta.main) process.exit(await main(process.argv.slice(2), process.env));
