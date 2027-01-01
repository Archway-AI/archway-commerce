// The scheduler of the self-hosted Compose stack (docs/self-hosting.md). It calls each cron route of vercel.json when its schedule is due, in UTC
// as Vercel Cron does, so that file stays the only list of jobs.
// Usage: node scripts/docker-cron.ts [--status-file <path>]           run until SIGTERM or SIGINT
//        node scripts/docker-cron.ts --once [--status-file <path>]    call every route once now, whatever its schedule; exit 1 unless every call succeeds (optional delivery 503 not_configured is skipped as ok)
// Env: CRON_SECRET (required in production or with --once), COMMERCE_API_URL (default http://app:4318), CRON_TIMEOUT_MS (default 55000, held to 1000..240000).
// The log holds routes, statuses, durations and bounded structural failure indicators. It never holds the secret, a response body or an error's text, which can quote either.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const MINUTE_MS = 60_000;
const DEFAULT_API_URL = "http://app:4318";
/** Longer than the 50 seconds the engine gives a job, so the engine ends a slow job before this caller gives up on it. */
const DEFAULT_TIMEOUT_MS = 55_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 240_000;
/** Under the 10 seconds Docker waits after SIGTERM before it kills the container. */
const SHUTDOWN_GRACE_MS = 8_000;
/** A timer can fire just before the boundary it was set for. */
const EARLY_TIMER_MS = 500;

export type CronSchedule = {
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
  /** Cron's rule: when both day fields are restricted, a day that matches either one is due. */
  readonly eitherDay: boolean;
};
export type CronRoute = { readonly path: string; readonly schedule: CronSchedule };
export type CronConfig = { readonly apiUrl: string; readonly secret: string; readonly timeoutMs: number; readonly statusFile?: string };
export type CronResult = { route: string; status: number | null; durationMs: number; ok: boolean; skipped?: "not_configured"; failure?: string };
export type CronJobState = {
  route: string;
  lastRunAt: string | null;
  lastSuccessAt: string | null;
  consecutiveFailures: number;
  lastStatus: number | null;
  lastError: string | null;
};
export type CronStatusSnapshot = {
  updatedAt: string;
  ok: boolean;
  jobs: Record<string, CronJobState>;
};
export type CronLog = (level: "info" | "warn" | "error", entry: Record<string, unknown>) => void;

const UNCONFIGURED_DELIVERY_ERRORS: Readonly<Record<string, ReadonlySet<string>>> = {
  "/internal/webhooks/deliver": new Set(["Set ARCHWAY_WEBHOOK_KEY", "not_configured"]),
  "/internal/outbox/deliver": new Set(["Set ARCHWAY_STOREFRONT_WEBHOOK_URL and SHOPIFY_WEBHOOK_SECRET", "not_configured"]),
};
const MAX_INSPECTED_ERROR_BYTES = 4096;
const MAX_INSPECTED_JSON_BYTES = 1_048_576;
const MAX_PAYLOAD_DEPTH = 4;

function isUnconfiguredRecord(route: string | undefined, status: number, record: unknown): boolean {
  if (status !== 503 || !route || !record || typeof record !== "object" || Array.isArray(record)) return false;
  const expectedErrors = UNCONFIGURED_DELIVERY_ERRORS[route];
  if (!expectedErrors) return false;
  const obj = record as Record<string, unknown>;
  if (typeof obj.error === "string" && expectedErrors.has(obj.error)) return true;
  if (typeof obj.code === "string" && obj.code.toLowerCase() === "not_configured") return true;
  return false;
}

/** Recognizes the engine's explicit unconfigured 503 response on optional delivery routes without ever logging response text. */
function isUnconfiguredDelivery(route: string, status: number, body: ArrayBuffer): boolean {
  if (status !== 503 || body.byteLength === 0 || body.byteLength > MAX_INSPECTED_ERROR_BYTES) return false;
  if (!UNCONFIGURED_DELIVERY_ERRORS[route]) return false;
  try {
    return isUnconfiguredRecord(route, status, JSON.parse(new TextDecoder().decode(body)));
  } catch {
    return false;
  }
}

/** Inspects a parsed JSON object from a 2xx cron response for application-level failure indicators without ever echoing raw body text. */
function detectPayloadFailure(record: Record<string, unknown>, route: string | undefined, depth = 0): string | null {
  if (record.ok === false) return "ok=false";
  if (typeof record.failed === "number" && Number.isFinite(record.failed) && record.failed > 0) return `failed=${record.failed}`;
  if (Array.isArray(record.failed) && record.failed.length > 0) return `failed=${record.failed.length}`;
  if (typeof record.errors === "number" && Number.isFinite(record.errors) && record.errors > 0) return `errors=${record.errors}`;
  if (Array.isArray(record.errors) && record.errors.length > 0) return `errors=${record.errors.length}`;
  if (typeof record.error === "string" && record.error.trim().length > 0) return "error";
  if (typeof record.differences === "number" && Number.isFinite(record.differences) && record.differences > 0) return `differences=${record.differences}`;

  if (Array.isArray(record.shops)) {
    for (const shop of record.shops) {
      if (!shop || typeof shop !== "object" || Array.isArray(shop)) continue;
      const entry = shop as Record<string, unknown>;
      if (typeof entry.status === "number" && (entry.status < 200 || entry.status >= 300)) {
        if (isUnconfiguredRecord(route, entry.status, entry.result ?? entry)) continue;
        return `shops:status=${entry.status}`;
      }
      if (typeof entry.error === "string" && entry.error.trim().length > 0) return "shops:error";
      if (depth < MAX_PAYLOAD_DEPTH && entry.result && typeof entry.result === "object" && !Array.isArray(entry.result)) {
        const nested = detectPayloadFailure(entry.result as Record<string, unknown>, route, depth + 1);
        if (nested) return `shops:${nested}`;
      }
    }
  }

  if (depth < MAX_PAYLOAD_DEPTH) {
    for (const value of Object.values(record)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const nested = detectPayloadFailure(value as Record<string, unknown>, route, depth + 1);
      if (nested) return `nested:${nested}`;
    }
  }
  return null;
}

/** Pure response-body classifier for HTTP 2xx cron responses. Returns a static, PII-free failure indicator when the JSON reports job failures. */
export function inspectCronResponseBody(
  body: ArrayBuffer,
  options: { route?: string; contentType?: string | null } = {},
): { ok: true } | { ok: false; reason: string } {
  if (body.byteLength === 0) return { ok: true };
  if (body.byteLength > MAX_INSPECTED_JSON_BYTES) return { ok: false, reason: "payload_too_large" };
  const text = new TextDecoder().decode(body).trim();
  if (!text) return { ok: true };
  const expectsJson = (options.contentType ?? "").toLowerCase().includes("json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return expectsJson ? { ok: false, reason: "invalid_json" } : { ok: true };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: true };
  const reason = detectPayloadFailure(parsed as Record<string, unknown>, options.route);
  return reason ? { ok: false, reason } : { ok: true };
}

function parseField(field: string, min: number, max: number): Set<number> {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const match = /^(?:\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    const [, first, last, stepText] = match ?? [];
    const from = first === undefined ? min : Number(first);
    const to = last !== undefined ? Number(last) : first !== undefined ? from : max;
    const step = stepText === undefined ? 1 : Number(stepText);
    const stepOnOneValue = stepText !== undefined && first !== undefined && last === undefined;
    if (!match || stepOnOneValue || step < 1 || from < min || to > max || from > to) {
      throw new Error(`Invalid cron field ${JSON.stringify(field)}: expected values from ${min} to ${max}`);
    }
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return values;
}

export function parseCronSchedule(expression: string): CronSchedule {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error(`Invalid cron schedule ${JSON.stringify(expression)}: expected 5 fields`);
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields as [string, string, string, string, string];
  return {
    minutes: parseField(minute, 0, 59),
    hours: parseField(hour, 0, 23),
    daysOfMonth: parseField(dayOfMonth, 1, 31),
    months: parseField(month, 1, 12),
    // 7 is Sunday too.
    daysOfWeek: new Set([...parseField(dayOfWeek, 0, 7)].map((day) => day % 7)),
    eitherDay: !dayOfMonth.startsWith("*") && !dayOfWeek.startsWith("*"),
  };
}

export function isDue(schedule: CronSchedule, at: Date): boolean {
  const dayOfMonth = schedule.daysOfMonth.has(at.getUTCDate());
  const dayOfWeek = schedule.daysOfWeek.has(at.getUTCDay());
  return schedule.minutes.has(at.getUTCMinutes())
    && schedule.hours.has(at.getUTCHours())
    && schedule.months.has(at.getUTCMonth() + 1)
    && (schedule.eitherDay ? dayOfMonth || dayOfWeek : dayOfMonth && dayOfWeek);
}

export function parseCronRoutes(vercelJson: string): CronRoute[] {
  const crons: unknown = JSON.parse(vercelJson)?.crons;
  if (!Array.isArray(crons) || crons.length === 0) throw new Error("vercel.json lists no crons");
  return crons.map(({ path, schedule }: { path?: unknown; schedule?: unknown }) => {
    if (typeof path !== "string" || !/^\/[\w-]+(\/[\w-]+)*$/.test(path)) throw new Error(`Invalid cron path ${JSON.stringify(path)} in vercel.json`);
    if (typeof schedule !== "string") throw new Error(`${path} has no schedule in vercel.json`);
    return { path, schedule: parseCronSchedule(schedule) };
  });
}

/** Messages name the variable, never its value: a URL can hold credentials. */
export function readCronConfig(env: NodeJS.ProcessEnv): CronConfig {
  const secret = env.CRON_SECRET ?? "";
  if (!secret.trim()) throw new Error("CRON_SECRET is not set. Set the same value for the engine and the scheduler.");
  // The engine reads the token up to the first space or comma (src/http/bearer.ts), so such a secret could never match.
  if (!/^[\x21-\x7e]+$/.test(secret) || secret.includes(",")) throw new Error("CRON_SECRET must be printable ASCII without spaces or commas.");

  const url = URL.parse(env.COMMERCE_API_URL?.trim() || DEFAULT_API_URL);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) throw new Error("COMMERCE_API_URL must be an http or https URL.");
  if (url.username || url.password || url.search || url.hash) throw new Error("COMMERCE_API_URL must not hold credentials, a query or a fragment.");

  const timeout = env.CRON_TIMEOUT_MS?.trim() || String(DEFAULT_TIMEOUT_MS);
  if (!/^\d+$/.test(timeout)) throw new Error("CRON_TIMEOUT_MS must be a whole number of milliseconds.");
  return {
    apiUrl: url.origin + url.pathname.replace(/\/+$/, ""),
    secret,
    timeoutMs: Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Number(timeout))),
  };
}

const writeLog: CronLog = (level, entry) => {
  (level === "info" ? process.stdout : process.stderr).write(`${JSON.stringify(entry)}\n`);
};

export function createCronScheduler(config: CronConfig, routes: readonly CronRoute[], log: CronLog = writeLog) {
  const inFlight = new Map<string, Promise<CronResult>>();
  const shutdown = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const states = new Map<string, CronJobState>(
    routes.map(({ path }) => [path, {
      route: path,
      lastRunAt: null,
      lastSuccessAt: null,
      consecutiveFailures: 0,
      lastStatus: null,
      lastError: null,
    }]),
  );

  function snapshot(): CronStatusSnapshot {
    const jobs: Record<string, CronJobState> = {};
    let allOk = true;
    for (const [path, state] of states) {
      jobs[path] = { ...state };
      if (state.consecutiveFailures > 0) allOk = false;
    }
    return { updatedAt: new Date().toISOString(), ok: allOk, jobs };
  }

  function writeStatusSnapshot(): void {
    if (!config.statusFile) return;
    try {
      mkdirSync(dirname(config.statusFile), { recursive: true });
      const tmpPath = `${config.statusFile}.${process.pid}.tmp`;
      writeFileSync(tmpPath, `${JSON.stringify(snapshot(), null, 2)}\n`);
      renameSync(tmpPath, config.statusFile);
    } catch {
      log("warn", { event: "cron.status_write_failed" });
    }
  }

  async function call(route: string): Promise<CronResult> {
    const started = performance.now();
    let status: number | null = null;
    let ok = false;
    let skipped: "not_configured" | undefined;
    let failure: string | undefined;
    try {
      const response = await fetch(config.apiUrl + route, {
        method: "POST",
        headers: { Authorization: `Bearer ${config.secret}` },
        // A redirect must not carry the secret to another place.
        redirect: "manual",
        signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(config.timeoutMs)]),
      });
      status = response.status;
      // The job counts as running until its whole answer is in.
      const body = await response.arrayBuffer();
      if (response.ok) {
        const inspected = inspectCronResponseBody(body, { route, contentType: response.headers.get("content-type") });
        if (inspected.ok) {
          ok = true;
        } else {
          failure = inspected.reason;
        }
      } else if (isUnconfiguredDelivery(route, status, body)) {
        ok = true;
        skipped = "not_configured";
      }
    } catch {
      // A refused connection, a timeout or a shutdown. The result line below reports it as not ok.
    }
    const durationMs = Math.round(performance.now() - started);
    const result: CronResult = skipped
      ? { route, status, skipped, durationMs, ok }
      : failure
        ? { route, status, durationMs, ok, failure }
        : { route, status, durationMs, ok };

    const nowIso = new Date().toISOString();
    const state = states.get(route) ?? {
      route,
      lastRunAt: null,
      lastSuccessAt: null,
      consecutiveFailures: 0,
      lastStatus: null,
      lastError: null,
    };
    state.lastRunAt = nowIso;
    state.lastStatus = status;
    if (ok) {
      state.lastSuccessAt = nowIso;
      state.consecutiveFailures = 0;
      state.lastError = null;
    } else {
      state.consecutiveFailures += 1;
      state.lastError = failure ?? (status !== null ? `http_${status}` : "request_failed");
    }
    states.set(route, state);
    writeStatusSnapshot();

    log(ok ? "info" : "error", result);
    return result;
  }

  /** Starts a route unless its previous call is still running. */
  function start(route: string): Promise<CronResult> | undefined {
    if (inFlight.has(route)) {
      log("warn", { route, skipped: "previous call still running" });
      return undefined;
    }
    const running = call(route).finally(() => inFlight.delete(route));
    inFlight.set(route, running);
    return running;
  }

  function runDue(at: Date): void {
    for (const { path, schedule } of routes) if (isDue(schedule, at)) void start(path);
  }

  function scheduleNextMinute(): void {
    const now = Date.now();
    const minute = Math.floor((now + EARLY_TIMER_MS) / MINUTE_MS) * MINUTE_MS;
    timer = setTimeout(() => {
      runDue(new Date(Math.floor((Date.now() + EARLY_TIMER_MS) / MINUTE_MS) * MINUTE_MS));
      scheduleNextMinute();
    }, minute + MINUTE_MS - now);
  }

  return {
    runDue,
    start: scheduleNextMinute,
    status: snapshot,
    /** Calls every route once, whatever its schedule. */
    runAll: async (): Promise<CronResult[]> =>
      (await Promise.all(routes.map(({ path }) => start(path)))).filter((result) => result !== undefined),
    /** Starts nothing more, waits for running calls, and gives up on those that outlast the grace window. */
    async stop(graceMs = SHUTDOWN_GRACE_MS): Promise<void> {
      clearTimeout(timer);
      const giveUp = setTimeout(() => shutdown.abort(), graceMs);
      await Promise.all(inFlight.values());
      clearTimeout(giveUp);
    },
  };
}

export function parseCronArgs(args: readonly string[]): { once: boolean; statusFile?: string } {
  let once = false;
  let statusFile: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--once") {
      once = true;
    } else if (arg === "--status-file") {
      const next = args[++i]?.trim();
      if (!next || next.startsWith("--")) throw new Error("--status-file needs a file path");
      statusFile = next;
    } else if (arg.startsWith("--status-file=")) {
      const value = arg.slice("--status-file=".length).trim();
      if (!value) throw new Error("--status-file needs a file path");
      statusFile = value;
    } else {
      throw new Error("Usage: node scripts/docker-cron.ts [--once] [--status-file <path>]");
    }
  }
  return statusFile ? { once, statusFile } : { once };
}

async function main(args: readonly string[]): Promise<void> {
  const { once, statusFile } = parseCronArgs(args);
  if (!once && process.env.NODE_ENV !== "production" && !process.env.CRON_SECRET) {
    writeLog("info", { event: "cron.disabled", message: "CRON_SECRET is unset; cron runner disabled in non-production" });
    return;
  }
  const baseConfig = readCronConfig(process.env);
  const config: CronConfig = statusFile ? { ...baseConfig, statusFile } : baseConfig;
  const routes = parseCronRoutes(readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));
  const scheduler = createCronScheduler(config, routes);

  if (once) {
    const results = await scheduler.runAll();
    process.exitCode = results.every(({ ok }) => ok) ? 0 : 1;
    return;
  }

  const stop = async () => {
    await scheduler.stop();
    process.exit(0);
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  scheduler.start();
  writeLog("info", { event: "cron.started", routes: routes.length });
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`docker-cron: ${error instanceof Error ? error.message : "failed to start"}\n`);
    process.exit(1);
  }
}
