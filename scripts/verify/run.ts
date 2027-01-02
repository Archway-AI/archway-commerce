// Runs one suite's plan: each step is an existing command of the repository, run from its root, with its output saved to <out>/logs/.
// A "service" step starts a long-running process (an engine) that later steps call; services stop when the suite ends. A "gate" step is setup the
// rest depends on (creating the database, seeding, a service): when one fails, the steps after it are skipped with that reason.
import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync, readFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { redact, type Env } from "./safety.ts";
import type { StepResult } from "./verdict.ts";

export type Need = "database" | "browser" | "stripe-test-key" | "network" | "toxiproxy";

type Common = {
  name: string;
  command: string[];
  /** Variables set on top of the CLI's own environment. undefined removes one. */
  env?: Record<string, string | undefined>;
  /** Relative to the repository root. */
  cwd?: string;
  gate?: boolean;
  /** When set the step is not run and is reported skipped with this reason. */
  skip?: string;
  /** When set the step is not run and is reported FAILED with this reason (a check the plan already knows fails). */
  fail?: string;
  /** A skipped step that is not required does not make the run incomplete. Default true. */
  required?: boolean;
};
export type RunStep = Common & {
  kind: "run"; timeoutMs?: number; /** The output must match, or the step fails although it exited 0. */ expect?: RegExp;
  /** An exit code that means "could not run here" (a chaos scenario whose Toxiproxy or engine did not start): the step is reported skipped, never passed. */
  skipExitCode?: number;
};
export type ServiceStep = Common & { kind: "service"; /** An http(s) URL that answers 2xx-4xx once the service is up. */ ready: string; readyTimeoutMs?: number };
export type Step = RunStep | ServiceStep;

export type Context = {
  repo: string;
  out: string;
  runid: string;
  suite: string;
  env: Env;
  /** The database URL for this suite's database (or one of its extra parts), already checked by db-lifecycle. */
  db: (part?: string) => { name: string; url: string };
  port: () => Promise<number>;
  options: { baseRef: string; chromium: string; strictOracle?: boolean };
};

export type Suite = {
  name: string;
  summary: string;
  estimate: string;
  needs: Need[];
  plan: (ctx: Context) => Promise<Step[]>;
};

const quote = (arg: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`);

/** The step as one shell line: env assignments (values redacted), then the command; `cd` when it runs elsewhere. */
const SECRET_NAME = /SECRET|PASSWORD|_KEY$|TOKEN/;
export function commandLine(step: Step): string {
  const env = Object.entries(step.env ?? {}).map(([k, v]) => `${k}=${v === undefined ? "" : SECRET_NAME.test(k) ? "[redacted]" : quote(v)}`);
  const line = [...env, ...step.command.map(quote)].join(" ");
  return redact(step.cwd ? `(cd ${quote(step.cwd)} && ${line})` : line);
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);

async function answers(url: string): Promise<boolean> {
  try {
    if (url.startsWith("https:")) {
      // A local service with a self-signed certificate: readiness only, nothing is sent but a GET.
      return await new Promise((resolve) => {
        const req = httpsRequest(url, { rejectUnauthorized: false, timeout: 2000 }, (res) => { res.resume(); resolve((res.statusCode ?? 500) < 500); });
        req.on("error", () => resolve(false));
        req.on("timeout", () => { req.destroy(); resolve(false); });
        req.end();
      });
    }
    const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
    return res.status < 500;
  } catch {
    return false;
  }
}

/** Tail of a file, at most `count` lines. */
export function tail(path: string, count = 60): string {
  try {
    return readFileSync(path, "utf8").trimEnd().split("\n").slice(-count).join("\n");
  } catch {
    return "";
  }
}

export class Runner {
  readonly results: StepResult[] = [];
  private services: ChildProcess[] = [];
  /** The command running now, so an interrupt can stop it (it runs in its own process group, which a Ctrl-C to the CLI does not reach). */
  private current: ChildProcess | undefined;
  private gateFailure: string | undefined;
  private index = 0;
  private ctx: Context;
  private verbose: boolean;
  constructor(ctx: Context, verbose: boolean) {
    this.ctx = ctx;
    this.verbose = verbose;
    mkdirSync(join(ctx.out, "logs"), { recursive: true });
  }

  private record(step: Step, result: Omit<StepResult, "suite" | "name" | "command" | "required">) {
    const full: StepResult = { suite: this.ctx.suite, name: step.name, command: commandLine(step), required: step.required ?? true, ...result };
    this.results.push(full);
    const extra = full.reason ? `: ${full.reason}` : "";
    console.log(`[verify] ${full.suite} | ${full.name}: ${full.status}${full.exitCode === null ? "" : ` (exit ${full.exitCode})`} in ${(full.durationMs / 1000).toFixed(1)} s${extra}`);
    return full;
  }

  private spawnStep(step: Step, log: string) {
    // A removed variable is set to "", not deleted: src/server.ts loads ./.env for every variable that is NOT set, so a deleted one would come
    // back from the file. No step may allow live Stripe keys, whatever the environment or a .env says.
    const env: Env = { ...this.ctx.env };
    for (const [k, v] of Object.entries(step.env ?? {})) env[k] = v ?? "";
    env.ARCHWAY_ALLOW_LIVE_PAYMENTS = "0";
    env.ARCHWAY_ALLOW_LIVE_STRIPE = "0";
    const child = spawn(step.command[0], step.command.slice(1), {
      cwd: join(this.ctx.repo, step.cwd ?? "."), env: env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"], detached: true,
    });
    const file = createWriteStream(join(this.ctx.out, log));
    // Lines are redacted before they reach the log or the console, so a key a command prints is never written.
    let pending = "";
    const write = (chunk: Buffer) => {
      const text = pending + chunk.toString("utf8");
      const cut = text.lastIndexOf("\n");
      pending = cut === -1 ? text : text.slice(cut + 1);
      if (cut === -1) return;
      const done = redact(text.slice(0, cut + 1));
      file.write(done);
      if (this.verbose) process.stdout.write(done);
    };
    child.stdout!.on("data", write);
    child.stderr!.on("data", write);
    const logClosed = finished(file).catch((error: Error) => error);
    const endLog = () => {
      if (!file.writableEnded) file.end(redact(pending));
    };
    child.once("error", endLog);
    child.once("close", endLog);
    return { child, logClosed };
  }

  async run(step: Step): Promise<StepResult> {
    const skip = step.skip ?? (this.gateFailure && `an earlier setup step failed: ${this.gateFailure}`);
    if (skip) return this.record(step, { exitCode: null, durationMs: 0, status: "skipped", reason: skip });
    if (step.fail) return this.record(step, { exitCode: null, durationMs: 0, status: "fail", reason: step.fail });
    const log = `logs/${String(++this.index).padStart(2, "0")}-${slug(`${this.ctx.suite}-${step.name}`)}.log`;
    const started = Date.now();
    const result = step.kind === "service" ? await this.startService(step, log) : await this.runCommand(step, log);
    const recorded = this.record(step, { ...result, durationMs: Date.now() - started, log });
    if (recorded.status === "fail" && step.gate) this.gateFailure = step.name;
    return recorded;
  }

  private runCommand(step: RunStep, log: string): Promise<Pick<StepResult, "exitCode" | "status" | "reason">> {
    return this.runCommandRaw(step, log).then((r) => stepOutcome(step, r));
  }

  private async runCommandRaw(step: RunStep, log: string): Promise<Pick<StepResult, "exitCode" | "status" | "reason">> {
    const { child, logClosed } = this.spawnStep(step, log);
    const result = await new Promise<Pick<StepResult, "exitCode" | "status" | "reason">>((resolve) => {
      this.current = child;
      const timeoutMs = step.timeoutMs ?? 60 * 60_000;
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; killGroup(child, "SIGTERM"); setTimeout(() => killGroup(child, "SIGKILL"), 5000).unref(); }, timeoutMs);
      child.on("error", (error) => { clearTimeout(timer); resolve({ exitCode: null, status: "fail", reason: `could not start: ${error.message}` }); });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        this.current = undefined;
        const exitCode = code ?? (signal ? 128 : 1);
        if (timedOut) return resolve({ exitCode, status: "fail", reason: `timed out after ${Math.round(timeoutMs / 1000)} s` });
        if (exitCode !== 0) return resolve({ exitCode, status: "fail" });
        resolve({ exitCode, status: "pass" });
      });
    });
    const logError = await logClosed;
    if (result.status === "fail") return result;
    if (logError) return { ...result, status: "fail", reason: `could not write log: ${logError.message}` };
    if (step.expect && !step.expect.test(readFileSync(join(this.ctx.out, log), "utf8"))) {
      return { ...result, status: "fail", reason: `exit 0, but the output does not match ${step.expect}` };
    }
    return result;
  }

  private async startService(step: ServiceStep, log: string): Promise<Pick<StepResult, "exitCode" | "status" | "reason">> {
    const { child } = this.spawnStep(step, log);
    this.services.push(child);
    let exited: number | null | undefined;
    child.on("exit", (code) => { exited = code; });
    const deadline = Date.now() + (step.readyTimeoutMs ?? 90_000);
    while (Date.now() < deadline) {
      if (exited !== undefined) return { exitCode: exited, status: "fail", reason: "the service exited before it was ready" };
      if (await answers(step.ready)) return { exitCode: null, status: "pass" };
      await new Promise((r) => setTimeout(r, 500));
    }
    return { exitCode: null, status: "fail", reason: `not ready at ${step.ready} after ${Math.round((step.readyTimeoutMs ?? 90_000) / 1000)} s` };
  }

  /**
   * Stops every service this runner started and the command running now, and returns only when each one's whole process group is gone: a
   * grandchild (a CREATE DATABASE in flight under the test runner) can outlive its parent, and a database dropped before it ends comes back.
   * SIGTERM, then SIGKILL to the group after `graceMs`.
   */
  async stopAll(graceMs = 10_000) {
    const groups = [...this.services, ...(this.current ? [this.current] : [])].map((c) => c.pid).filter((pid): pid is number => !!pid);
    await Promise.all(groups.map(async (pgid) => {
      signalGroup(pgid, "SIGTERM");
      if (await groupEnds(pgid, graceMs)) return;
      signalGroup(pgid, "SIGKILL");
      await groupEnds(pgid, 5000);
    }));
    this.services = [];
  }
}

/** A run step's result once its skipExitCode is applied: that exit code is "could not run", reported skipped (incomplete), never a pass. */
export function stepOutcome(step: RunStep, r: Pick<StepResult, "exitCode" | "status" | "reason">): Pick<StepResult, "exitCode" | "status" | "reason"> {
  if (step.skipExitCode !== undefined && r.exitCode === step.skipExitCode && !r.reason) return { exitCode: r.exitCode, status: "skipped", reason: "could not run here (see its log)" };
  return r;
}

function signalGroup(pgid: number, signal: NodeJS.Signals) {
  try { process.kill(-pgid, signal); } catch { /* already gone */ }
}

/** True once no process of the group is left (kill(-pgid, 0) fails with ESRCH), false if one still runs after `ms`. */
async function groupEnds(pgid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    try { process.kill(-pgid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return true; }
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals) {
  if (!child.pid) return;
  try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch { /* already gone */ } }
}
