import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { API_VERSION } from "../../src/http/api-version.ts";
import { startRecordingProxy } from "./proxy.ts";
import type { GraphqlTraceEntry, RecordingProxy } from "./proxy.ts";
import { buildVerificationReport, formatReportMarkdown } from "./report.ts";

const HARNESS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HARNESS_DIR, "../..");
const FIXTURES_DIR = join(REPO_ROOT, "conformance", "fixtures");
const HYDROGEN_REPO_URL = "https://github.com/Shopify/hydrogen.git";
const HYDROGEN_TEMPLATE_PATH = "templates/react-router";
const DEFAULT_STOREFRONT_TOKEN = "prototype-not-a-secret";
const EXPECTED_STEPS = 6;
// Playwright falls back to the Chromium it installed when none of these exists and CHROMIUM_PATH is unset.
const SYSTEM_BROWSERS = ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"];

type CliOptions = {
  workDir: string | null;
  reuseClone: string | null;
  archwayUrl: string | null;
  skipSeed: boolean;
  keepWorkDir: boolean;
  hydrogenRef: string;
  storefrontToken: string;
  archwayPort: number;
  hydrogenPort: number;
};

function parsePort(raw: string | undefined, fallback: number, flagName: string): number {
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`${flagName} must be an integer between 1 and 65535, got "${raw}"`);
  }
  return parsed;
}

function parseCli(argv: string[]): CliOptions {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    options: {
      "work-dir": { type: "string" },
      "reuse-clone": { type: "string" },
      "archway-url": { type: "string" },
      "skip-seed": { type: "boolean", default: false },
      "keep-work-dir": { type: "boolean", default: false },
      "hydrogen-ref": { type: "string", default: "main" },
      "storefront-token": { type: "string", default: DEFAULT_STOREFRONT_TOKEN },
      "archway-port": { type: "string" },
      "hydrogen-port": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help) {
    process.stdout.write(
      [
        "Usage: node scripts/verify-hydrogen/run.ts [options]",
        "",
        "Options:",
        "  --work-dir <dir>           Working directory outside the git repo",
        "  --reuse-clone <dir>        Reuse an existing Shopify/hydrogen clone outside the repo",
        "  --archway-url <url>        Use an already running Archway server (skips DB reset/seed)",
        "  --skip-seed                Start local Archway on DATABASE_URL without resetting/seeding",
        "  --keep-work-dir            Keep the temporary work directory on exit",
        "  --hydrogen-ref <ref>       Git ref or commit SHA of Shopify/hydrogen (default: main)",
        "  --storefront-token <tok>   Storefront token written to Hydrogen .env",
        "  --archway-port <n>         Local Archway port (default: 14318)",
        "  --hydrogen-port <n>        Local Hydrogen dev server port (default: 15173)",
      ].join("\n") + "\n",
    );
    process.exit(0);
  }

  return {
    workDir: values["work-dir"] ?? null,
    reuseClone: values["reuse-clone"] ?? null,
    archwayUrl: values["archway-url"] ?? null,
    skipSeed: Boolean(values["skip-seed"]),
    keepWorkDir: Boolean(values["keep-work-dir"]),
    hydrogenRef: values["hydrogen-ref"] ?? "main",
    storefrontToken: values["storefront-token"] ?? DEFAULT_STOREFRONT_TOKEN,
    archwayPort: parsePort(values["archway-port"], 14318, "--archway-port"),
    hydrogenPort: parsePort(values["hydrogen-port"], 15173, "--hydrogen-port"),
  };
}

function assertOutsideRepo(candidatePath: string, label: string): string {
  const resolved = resolve(candidatePath);
  const rel = relative(REPO_ROOT, resolved);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    throw new Error(`Refusing ${label} inside git repository: ${resolved}`);
  }
  return resolved;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const FORBIDDEN_DBS = new Set(["postgres", "template0", "template1"]);

function validateLocalDatabaseUrl(rawUrl: string | undefined): string {
  if (!rawUrl || !rawUrl.trim()) {
    throw new Error("DATABASE_URL must be set unless --archway-url is provided");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("DATABASE_URL is not a valid URL");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(`Refusing non-Postgres DATABASE_URL protocol: ${parsed.protocol}`);
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Refusing non-loopback DATABASE_URL host: ${parsed.hostname}`);
  }
  for (const forbiddenParam of ["host", "hostaddr", "dbname", "service"]) {
    if (parsed.searchParams.has(forbiddenParam)) {
      throw new Error(`Refusing DATABASE_URL containing query parameter "${forbiddenParam}"`);
    }
  }
  const dbName = parsed.pathname.replace(/^\//, "");
  if (!dbName || !/^[A-Za-z0-9_-]+$/.test(dbName)) {
    throw new Error("DATABASE_URL must specify a simple database name");
  }
  if (FORBIDDEN_DBS.has(dbName)) {
    throw new Error(`Refusing to reset system database "${dbName}"`);
  }
  return dbName;
}

type RunResult = {
  code: number;
  stdout: string;
  stderr: string;
};

function runCommand(
  cmd: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; inherit?: boolean; capture?: boolean },
): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    const capture = options.capture ?? !options.inherit;
    const child = spawn(cmd, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: options.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    if (capture && child.stdout) {
      child.stdout.on("data", (chunk: Buffer | string) => {
        stdout += chunk.toString();
      });
    }
    if (capture && child.stderr) {
      child.stderr.on("data", (chunk: Buffer | string) => {
        stderr += chunk.toString();
      });
    }
    child.on("error", reject);
    child.on("close", (code, signal) => {
      resolvePromise({
        code: code ?? (signal ? 1 : 0),
        stdout,
        stderr,
      });
    });
  });
}

async function runChecked(
  cmd: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; inherit?: boolean; label?: string },
): Promise<string> {
  const result = await runCommand(cmd, args, {
    cwd: options.cwd,
    env: options.env,
    inherit: options.inherit,
    capture: !options.inherit,
  });
  if (result.code !== 0) {
    const detail = [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join("\n").slice(0, 1500);
    throw new Error(
      `${options.label ?? `${cmd} ${args.join(" ")}`} failed with exit code ${result.code}${detail ? `\n${detail}` : ""}`,
    );
  }
  return result.stdout;
}

function spawnDaemon(
  cmd: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; logFile: string },
): ChildProcess {
  mkdirSync(dirname(options.logFile), { recursive: true });
  const fd = openSync(options.logFile, "a");
  const child = spawn(cmd, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    detached: true,
    stdio: ["ignore", fd, fd],
  });
  closeSync(fd);
  return child;
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Process already exited.
    }
  }
}

async function stopProcessGroup(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolveStop) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveStop();
    };
    child.once("exit", finish);
    killGroup(child, "SIGTERM");
    const timer = setTimeout(() => {
      killGroup(child, "SIGKILL");
      setTimeout(finish, 1000).unref();
    }, 5000);
    timer.unref();
  });
}

async function waitForHttpReady(
  url: string,
  child: ChildProcess,
  options: { timeoutMs: number; requireOk: boolean; label: string; logFile: string },
): Promise<void> {
  const deadline = Date.now() + options.timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      const tail = existsSync(options.logFile) ? readFileSync(options.logFile, "utf8").slice(-1500) : "";
      throw new Error(
        `${options.label} exited early (code=${child.exitCode}, signal=${child.signalCode})\n${tail}`,
      );
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (!options.requireOk || res.ok) return;
    } catch {
      // Server not ready yet.
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  const tail = existsSync(options.logFile) ? readFileSync(options.logFile, "utf8").slice(-1500) : "";
  throw new Error(`Timed out waiting for ${options.label} at ${url}\n${tail}`);
}

function logStep(message: string): void {
  process.stderr.write(`[verify-hydrogen] ${message}\n`);
}

async function prepareHydrogenClone(
  cloneDir: string,
  ref: string,
  reuseExisting: boolean,
  pnpmStoreDir: string,
): Promise<string> {
  if (!reuseExisting) {
    if (existsSync(cloneDir)) {
      rmSync(cloneDir, { recursive: true, force: true });
    }
    logStep(`Cloning Shopify/hydrogen (${ref}) into ${cloneDir}`);
    const cloneAttempt = await runCommand(
      "git",
      ["clone", "--depth", "1", "--filter=blob:none", "--sparse", "--branch", ref, HYDROGEN_REPO_URL, cloneDir],
      { cwd: dirname(cloneDir), capture: true },
    );

    if (cloneAttempt.code !== 0) {
      // Fallback for raw commit SHAs that git clone --branch cannot fetch directly.
      rmSync(cloneDir, { recursive: true, force: true });
      await runChecked(
        "git",
        ["clone", "--filter=blob:none", "--sparse", "--no-checkout", HYDROGEN_REPO_URL, cloneDir],
        { cwd: dirname(cloneDir), label: "git clone Shopify/hydrogen" },
      );
      await runChecked("git", ["-C", cloneDir, "fetch", "--depth", "1", "origin", ref], {
        cwd: cloneDir,
        label: `git fetch ${ref}`,
      });
      await runChecked("git", ["-C", cloneDir, "checkout", "FETCH_HEAD"], {
        cwd: cloneDir,
        label: "git checkout FETCH_HEAD",
      });
    }

    await runChecked(
      "git",
      [
        "-C",
        cloneDir,
        "sparse-checkout",
        "set",
        "packages/hydrogen",
        "packages/mini-oxygen",
        HYDROGEN_TEMPLATE_PATH,
        "patches",
        "scripts",
      ],
      { cwd: cloneDir, label: "git sparse-checkout set" },
    );
  } else {
    if (!existsSync(join(cloneDir, HYDROGEN_TEMPLATE_PATH))) {
      throw new Error(`Reused Hydrogen clone is missing ${HYDROGEN_TEMPLATE_PATH}: ${cloneDir}`);
    }
    logStep(`Reusing Hydrogen clone at ${cloneDir}`);
  }

  const needsInstall = !reuseExisting || !existsSync(join(cloneDir, "node_modules"));
  const needsBuild = !reuseExisting || !existsSync(join(cloneDir, "packages/hydrogen/dist"));

  if (needsInstall) {
    logStep("Installing Hydrogen workspace dependencies");
    await runChecked(
      "pnpm",
      [
        "install",
        "--store-dir",
        pnpmStoreDir,
        "--no-frozen-lockfile",
        "--filter",
        "@shopify/hydrogen-template-react-router...",
      ],
      { cwd: cloneDir, label: "pnpm install Hydrogen template" },
    );
  }

  if (needsBuild) {
    logStep("Building @shopify/hydrogen and @shopify/mini-oxygen");
    await runChecked(
      "pnpm",
      ["--filter", "@shopify/hydrogen", "--filter", "@shopify/mini-oxygen", "run", "build"],
      { cwd: cloneDir, label: "pnpm build Hydrogen packages" },
    );
  }

  const commitSha = (await runChecked("git", ["-C", cloneDir, "rev-parse", "HEAD"], { cwd: cloneDir })).trim();
  return commitSha;
}

function readTraceFile(traceFile: string): GraphqlTraceEntry[] {
  if (!existsSync(traceFile)) return [];
  const entries: GraphqlTraceEntry[] = [];
  for (const rawLine of readFileSync(traceFile, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      entries.push(JSON.parse(line) as GraphqlTraceEntry);
    } catch {
      // Skip partial trailing line if interrupted.
    }
  }
  return entries;
}

async function main(): Promise<void> {
  const opts = parseCli(process.argv.slice(2));
  const autoWorkDir = opts.workDir === null;
  const workDir = opts.workDir
    ? assertOutsideRepo(opts.workDir, "--work-dir")
    : mkdtempSync(join(tmpdir(), "verify-hydrogen-"));
  mkdirSync(workDir, { recursive: true });

  const cloneDir = opts.reuseClone
    ? assertOutsideRepo(opts.reuseClone, "--reuse-clone")
    : join(workDir, "hydrogen");

  const pnpmStoreDir = process.env.PNPM_STORE_DIR ?? join(homedir(), ".local/share/pnpm/store");
  const archwayLogFile = join(workDir, "archway.log");
  const hydrogenLogFile = join(workDir, "hydrogen.log");
  const traceFile = join(workDir, "graphql-trace.jsonl");
  const pwJsonPath = join(workDir, "playwright-report.json");
  const pwOutputDir = join(workDir, "playwright-results");
  const cartStateFile = join(workDir, "cart-state.json");

  let archwayProc: ChildProcess | null = null;
  let hydrogenProc: ChildProcess | null = null;
  let proxy: RecordingProxy | null = null;

  const cleanupProcesses = async () => {
    await stopProcessGroup(hydrogenProc);
    hydrogenProc = null;
    if (proxy) {
      await proxy.close().catch(() => {});
      proxy = null;
    }
    await stopProcessGroup(archwayProc);
    archwayProc = null;
  };

  let shuttingDown = false;
  const onSignal = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logStep(`Received ${signal}, stopping child processes`);
    void cleanupProcesses().finally(() => process.exit(1));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  let exitCode = 1;

  try {
    // 1. Prepare Archway (or use externally running instance).
    const managedArchway = opts.archwayUrl === null;
    const targetArchwayUrl = opts.archwayUrl ?? `http://127.0.0.1:${opts.archwayPort}`;

    if (managedArchway) {
      if (!opts.skipSeed) {
        const dbName = validateLocalDatabaseUrl(process.env.DATABASE_URL);
        logStep(`Resetting local database ${dbName}`);
        await runChecked("sh", ["scripts/db-reset.sh", dbName], {
          cwd: REPO_ROOT,
          env: { ...process.env, PG_DIRECT: process.env.PG_DIRECT ?? "1" },
          label: "scripts/db-reset.sh",
        });
        logStep("Seeding mockshop catalog");
        await runChecked(process.execPath, ["scripts/seed-mockshop.ts"], {
          cwd: REPO_ROOT,
          label: "scripts/seed-mockshop.ts",
        });
      } else if (!process.env.DATABASE_URL) {
        throw new Error("DATABASE_URL must be set when starting local Archway with --skip-seed");
      }

      logStep(`Starting Archway on port ${opts.archwayPort}`);
      archwayProc = spawnDaemon(process.execPath, ["src/server.ts"], {
        cwd: REPO_ROOT,
        env: { ...process.env, PORT: String(opts.archwayPort) },
        logFile: archwayLogFile,
      });
      await waitForHttpReady(`${targetArchwayUrl}/health`, archwayProc, {
        timeoutMs: 30_000,
        requireOk: true,
        label: "Archway server",
        logFile: archwayLogFile,
      });
    } else {
      logStep(`Using external Archway server at ${targetArchwayUrl}`);
    }

    // 2. Start transparent recording proxy.
    proxy = await startRecordingProxy({ targetUrl: targetArchwayUrl, traceFile });
    logStep(`Recording proxy listening at ${proxy.url}`);

    // 3. Prepare unmodified Shopify Hydrogen template.
    const commitSha = await prepareHydrogenClone(cloneDir, opts.hydrogenRef, opts.reuseClone !== null, pnpmStoreDir);
    const templateDir = join(cloneDir, HYDROGEN_TEMPLATE_PATH);
    writeFileSync(
      join(templateDir, ".env"),
      `PUBLIC_STORE_DOMAIN=http://127.0.0.1:${proxy.port}\nPRIVATE_STOREFRONT_API_TOKEN=${opts.storefrontToken}\n`,
      "utf8",
    );

    const gitStatus = (await runChecked("git", ["-C", cloneDir, "status", "--porcelain"], { cwd: cloneDir })).trim();
    const unmodified = gitStatus.length === 0;
    logStep(`Hydrogen commit ${commitSha} (unmodified=${unmodified})`);

    // 4. Start Hydrogen dev server.
    logStep(`Starting Hydrogen dev server on port ${opts.hydrogenPort}`);
    hydrogenProc = spawnDaemon(
      "pnpm",
      ["exec", "vite", "dev", "--host", "127.0.0.1", "--port", String(opts.hydrogenPort), "--strictPort"],
      {
        cwd: templateDir,
        env: { ...process.env, NODE_ENV: "development" },
        logFile: hydrogenLogFile,
      },
    );
    const hydrogenBaseUrl = `http://127.0.0.1:${opts.hydrogenPort}`;
    await waitForHttpReady(`${hydrogenBaseUrl}/`, hydrogenProc, {
      timeoutMs: 60_000,
      requireOk: false,
      label: "Hydrogen dev server",
      logFile: hydrogenLogFile,
    });

    // 5. Ensure @playwright/test is installed in the standalone harness directory.
    if (!existsSync(join(HARNESS_DIR, "node_modules/@playwright/test"))) {
      logStep("Installing @playwright/test in scripts/verify-hydrogen");
      await runChecked("pnpm", ["install", "--store-dir", pnpmStoreDir, "--frozen-lockfile", "--filter", "@archway-ai/commerce-verify-hydrogen"], {
        cwd: HARNESS_DIR,
        env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1" },
        label: "pnpm install @playwright/test",
      });
    }

    // 6. Run Playwright suite.
    const systemBrowser = process.env.CHROMIUM_PATH || SYSTEM_BROWSERS.find((path) => existsSync(path));
    logStep(systemBrowser
      ? `Running Playwright E2E suite with ${systemBrowser}`
      : "Running Playwright E2E suite with Playwright's installed Chromium (run pnpm exec playwright install chromium if it is missing)");
    await runCommand("pnpm", ["exec", "playwright", "test", "--config", "playwright.config.mjs"], {
      cwd: HARNESS_DIR,
      inherit: true,
      env: {
        ...process.env,
        HYDROGEN_BASE_URL: hydrogenBaseUrl,
        PROXY_URL: proxy.url,
        CART_STATE_FILE: cartStateFile,
        PLAYWRIGHT_JSON_OUTPUT_NAME: pwJsonPath,
        PLAYWRIGHT_OUTPUT_DIR: pwOutputDir,
        ...(systemBrowser ? { CHROMIUM_PATH: systemBrowser } : {}),
      },
    });

    // 7. Build and emit verification report.
    const traceEntries = readTraceFile(traceFile);
    const playwrightReport: unknown = existsSync(pwJsonPath)
      ? JSON.parse(readFileSync(pwJsonPath, "utf8"))
      : null;
    const archwayLogText = existsSync(archwayLogFile) ? readFileSync(archwayLogFile, "utf8") : "";

    const report = buildVerificationReport({
      hydrogen: {
        ref: opts.hydrogenRef,
        commitSha,
        templatePath: HYDROGEN_TEMPLATE_PATH,
        unmodified,
        apiVersion: API_VERSION,
      },
      archway: {
        url: targetArchwayUrl,
        apiVersion: API_VERSION,
        managed: managedArchway,
      },
      traceEntries,
      playwrightReport,
      archwayLogText,
      fixturesDir: FIXTURES_DIR,
    });

    const reportMarkdown = formatReportMarkdown(report);
    writeFileSync(join(workDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
    writeFileSync(join(workDir, "report.md"), reportMarkdown, "utf8");

    process.stdout.write(reportMarkdown);

    const allSixPassed =
      report.steps.length === EXPECTED_STEPS && report.steps.every((step) => step.status === "passed");
    exitCode = allSixPassed && report.failingOperations.length === 0 ? 0 : 1;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await cleanupProcesses();
    if (autoWorkDir && !opts.keepWorkDir) {
      rmSync(workDir, { recursive: true, force: true });
    } else {
      logStep(`Artifacts kept in ${workDir}`);
    }
  }

  process.exit(exitCode);
}

await main();
