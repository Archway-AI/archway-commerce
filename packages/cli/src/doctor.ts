import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { API_VERSION } from "./constants.ts";

export type Check = { name: string; status: "ok" | "warn" | "fail" | "skip"; detail: string };
export type DoctorOptions = {
  apiUrl?: string; adminUrl?: string; demo?: boolean; remoteSecurity?: boolean; cwd: string; env: NodeJS.ProcessEnv; nodeVersion: string; fetch: typeof fetch; timeoutMs?: number;
  /** The release this checkout is; read from the repository's package.json when unset, null when there is none. */
  localVersion?: string | null;
};

export const DEMO_STOREFRONT_TOKEN = "prototype-not-a-secret";
export const REMOTE_CRON_PROBE_PATH = "/internal/cron/reconcile-stripe";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

const MODES = [
  { label: "Docker Compose", names: ["POSTGRES_PASSWORD", "POSTGRES_APP_PASSWORD"] },
  { label: "host Node", names: ["DATABASE_URL"] },
];
const RECOMMENDED = ["ARCHWAY_ADMIN_TOKEN", "ARCHWAY_ADMIN_TOKEN_ORG", "ADMIN_SESSION_SECRET"];

export function httpUrl(value: string | undefined, flag: string): string {
  let url: URL;
  try { url = new URL(value ?? ""); } catch { throw new Error(`${flag} must be an absolute HTTP or HTTPS URL`); }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error(`${flag} must be an HTTP or HTTPS URL without credentials, a query or a fragment`);
  }
  return url.href.replace(/\/+$/, "");
}

function envValue(raw: string): string {
  const quote = raw[0];
  if (quote === '"' || quote === "'") {
    const end = raw.indexOf(quote, 1);
    if (end > 0 && /^\s*(?:#.*)?$/.test(raw.slice(end + 1))) return raw.slice(1, end);
  }
  return raw.replace(/(?:^|\s)#.*$/, "").trim();
}

export function parseEnv(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const value = envValue(m[2]);
    if (value) values.set(m[1], value);
    else values.delete(m[1]);
  }
  return values;
}

function nodeCheck(version: string, opts: { demo?: boolean; dockerStack?: boolean } = {}): Check {
  const major = Number(version.replace(/^v/, "").split(".")[0]);
  if (major >= 26) return { name: "node", status: "ok", detail: `Node ${version}` };
  if (opts.demo && opts.dockerStack && major >= 22) {
    return {
      name: "node",
      status: "ok",
      detail: `Node ${version} (host Node 22/24 LTS works for the CLI and Docker demo tour; local source development uses Node 26+)`,
    };
  }
  return { name: "node", status: "fail", detail: `Node ${version}; Archway Commerce needs Node 26 or later` };
}

function envChecks(cwd: string, dotenv: Map<string, string> | null): Check[] {
  if (!dotenv) return [{ name: ".env", status: "warn", detail: `no .env in ${cwd}; run ./scripts/quickstart.sh to create one and start the stack` }];
  const found = MODES.filter((m) => m.names.every((n) => dotenv.has(n)));
  const unset = RECOMMENDED.filter((n) => !dotenv.has(n));
  const database: Check = found.length
    ? { name: ".env", status: "ok", detail: found.map((m) => `${m.label} mode: ${m.names.join(" and ")} set`).join("; ") }
    : { name: ".env", status: "fail", detail: "set POSTGRES_PASSWORD and POSTGRES_APP_PASSWORD for Docker Compose (./scripts/quickstart.sh writes them), or DATABASE_URL to run Node on the host" };
  return [database, ...(unset.length ? [{ name: ".env recommended", status: "warn" as const, detail: `not set: ${unset.join(", ")}` }] : [])];
}

function hostPort(value: string | undefined, fallback: string, name: string): string {
  const port = value ?? fallback;
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error(`${name} must be a port from 1 to 65535`);
  return port;
}

function origins(o: DoctorOptions, setting: (name: string) => string | undefined) {
  const pick = (flag: string, given: string | undefined, urlName: string, portName: string, port: string) => {
    if (given !== undefined) return httpUrl(given, flag);
    if (o.env[urlName]) return httpUrl(o.env[urlName], urlName);
    return `http://127.0.0.1:${hostPort(setting(portName), port, portName)}`;
  };
  return {
    apiUrl: pick("--api-url", o.apiUrl, "ARCHWAY_API_URL", "COMMERCE_PORT", "4318"),
    adminUrl: pick("--admin-url", o.adminUrl, "ADMIN_BASE_URL", "ADMIN_PORT", "3713"),
  };
}

function shouldRunRemoteSecurity(apiUrl: string, force?: boolean): boolean {
  if (force) return true;
  const parsed = new URL(apiUrl);
  return parsed.protocol === "https:" && !LOOPBACK_HOSTS.has(parsed.hostname);
}

/** Validates RFC 6797 Strict-Transport-Security directives: requires exactly one positive integer max-age. */
export function parseHstsMaxAge(header: string): { ok: true; maxAge: number } | { ok: false; reason: string } {
  const directives = header
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
  const maxAgeValues: string[] = [];
  for (const directive of directives) {
    const eq = directive.indexOf("=");
    const name = (eq >= 0 ? directive.slice(0, eq) : directive).trim().toLowerCase();
    if (name !== "max-age") continue;
    if (eq < 0) return { ok: false, reason: "max-age directive has no value" };
    let raw = directive.slice(eq + 1).trim();
    if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
      raw = raw.slice(1, -1);
    }
    maxAgeValues.push(raw);
  }
  if (maxAgeValues.length === 0) return { ok: false, reason: "missing max-age directive" };
  if (maxAgeValues.length > 1) return { ok: false, reason: "duplicate max-age directives" };
  const raw = maxAgeValues[0]!;
  if (!/^\d+$/.test(raw)) return { ok: false, reason: `invalid max-age value "${raw}"` };
  const maxAge = Number(raw);
  if (!Number.isFinite(maxAge) || maxAge <= 0) return { ok: false, reason: "max-age is 0 (HSTS disabled)" };
  return { ok: true, maxAge };
}

type Probed = Check & { body?: unknown; code?: number; version?: string | null; hsts?: string | null };

async function probe(o: DoctorOptions, name: string, url: string, init: RequestInit = {}, optional = false): Promise<Probed> {
  let res: Response;
  try {
    res = await o.fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(o.timeoutMs ?? 5_000) });
  } catch (e) {
    return { name, status: "fail", detail: `${url} did not answer (${(e as Error).message})` };
  }
  const version = res.headers.get("x-archway-version");
  const hsts = res.headers.get("strict-transport-security");
  if (optional && res.status === 404) return { name, status: "skip", detail: `${url} is not served by this version`, code: 404, version, hsts };
  if (!res.ok) return { name, status: "fail", detail: `${url} answered ${res.status}`, code: res.status, version, hsts };
  const body: unknown = await res.json().catch(() => null);
  return { name, status: "ok", detail: `${url} answered ${res.status}`, body, code: res.status, version, hsts };
}

async function internalCronExposureCheck(o: DoctorOptions, apiUrl: string): Promise<Check> {
  const name = "remote /internal/cron";
  const url = `${apiUrl}${REMOTE_CRON_PROBE_PATH}`;
  let res: Response;
  try {
    res = await o.fetch(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(o.timeoutMs ?? 5_000) });
  } catch (e) {
    return { name, status: "fail", detail: `${url} did not answer (${(e as Error).message})` };
  }
  if (res.status === 404) {
    return { name, status: "ok", detail: `${url} returned 404 (internal cron routes are not publicly exposed)` };
  }
  if (res.status === 200 || res.status === 401 || res.status === 403) {
    return { name, status: "fail", detail: `${url} answered ${res.status}; block /internal/* at the edge proxy so internal cron routes return 404 publicly` };
  }
  return { name, status: "warn", detail: `${url} answered HTTP ${res.status}; expected 404 for blocked /internal/* routes` };
}

function hstsHeaderCheck(apiUrl: string, health: Probed): Check {
  const name = "remote hsts";
  if (health.status !== "ok") {
    return { name, status: "skip", detail: "engine /health did not answer; cannot inspect Strict-Transport-Security" };
  }
  const hsts = health.hsts?.trim();
  if (!hsts) {
    return { name, status: "warn", detail: `${apiUrl}/health omitted Strict-Transport-Security header; enable HSTS at the TLS edge` };
  }
  const parsed = parseHstsMaxAge(hsts);
  if (!parsed.ok) {
    return { name, status: "warn", detail: `${apiUrl}/health sent an invalid or disabled Strict-Transport-Security header (${parsed.reason}): ${hsts}` };
  }
  return { name, status: "ok", detail: `Strict-Transport-Security: ${hsts}` };
}

const ROOT_PACKAGE = "@archway-ai/commerce";

function repoVersion(): string | null {
  const url = new URL("../../../package.json", import.meta.url);
  if (!existsSync(url)) return null;
  const pkg = JSON.parse(readFileSync(url, "utf8")) as { name?: string; version?: string };
  return pkg.name === ROOT_PACKAGE && pkg.version ? pkg.version : null;
}

/** Orders two release versions (1.2.3, 0.1.0-beta.6): negative when a is older. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, pre] = v.replace(/^v/, "").split("-", 2) as [string, string | undefined];
    return { core: core.split(".").map(Number), pre: pre?.split(".") ?? [] };
  };
  const x = parse(a), y = parse(b);
  for (let i = 0; i < 3; i++) if ((x.core[i] ?? 0) !== (y.core[i] ?? 0)) return (x.core[i] ?? 0) - (y.core[i] ?? 0);
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === undefined || q === undefined) return p === undefined ? -1 : 1;
    if (p === q) continue;
    const numeric = /^\d+$/.test(p) && /^\d+$/.test(q);
    return numeric ? Number(p) - Number(q) : p < q ? -1 : 1;
  }
  return 0;
}

export const PREBUILT_REMEDIATION = "docker compose -f docker-compose.prebuilt.yml pull && docker compose -f docker-compose.prebuilt.yml up -d";

const SEMVER = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

async function engineVersionCheck(o: DoctorOptions, apiUrl: string, health: Probed, ready: Probed, playground: Probed | null): Promise<Check> {
  const name = "engine / image version";
  if (health.status !== "ok") return { name, status: "skip", detail: "engine /health did not answer; start the engine first" };
  const root = await probe(o, name, `${apiUrl}/`, { headers: { accept: "application/json" } }, true);
  const local = o.localVersion === undefined ? repoVersion() : o.localVersion;
  const discovery = root.body && typeof root.body === "object" ? (root.body as { apiVersion?: unknown; version?: unknown }) : {};
  const reported = [typeof discovery.version === "string" ? discovery.version.trim() : null, root.version?.trim() ?? null, ready.version?.trim() ?? null, health.version?.trim() ?? null]
    .find((v) => v && v !== "unknown") ?? null;
  const missing = [ready.code === 404 && "/ready", playground?.code === 404 && "/playground"].filter((p): p is string => Boolean(p));
  const comparable = Boolean(reported && local && SEMVER.test(reported) && SEMVER.test(local));
  const problems = [
    ...(missing.length ? [`it answers /health but not ${missing.join(" or ")}`] : []),
    ...(typeof discovery.apiVersion === "string" && discovery.apiVersion !== API_VERSION ? [`it serves API ${discovery.apiVersion}, this checkout ${API_VERSION}`] : []),
    ...(comparable && compareVersions(reported!, local!) < 0 ? [`it reports version ${reported}, older than this checkout's ${local}`] : []),
  ];
  const advice = `The engine is older than this checkout, often a stale prebuilt Docker image. Pull the current images: ${PREBUILT_REMEDIATION}. From source, rebuild with docker compose up -d --build`;
  if (problems.length) return { name, status: "fail", detail: `${problems.join("; ")}. ${advice}` };
  if (comparable && compareVersions(reported!, local!) > 0) {
    return { name, status: "warn", detail: `the engine reports version ${reported}, newer than this checkout's ${local}; update the checkout (git pull) so the CLI matches` };
  }
  if (!reported) {
    return { name, status: "warn", detail: `${apiUrl}/ did not report an engine version (missing version in GET / and X-Archway-Version header); if it is an older prebuilt image, run ${PREBUILT_REMEDIATION}` };
  }
  const served = ["/ready", ...(playground ? ["/playground"] : [])];
  return { name, status: "ok", detail: `serves ${served.join(", ")} at API ${API_VERSION}; engine ${reported}${local ? `; checkout ${local}` : ""}` };
}

async function playgroundCheck(o: DoctorOptions, apiUrl: string, setting: (name: string) => string | undefined): Promise<Probed | null> {
  if (setting("NODE_ENV") === "production" && setting("ARCHWAY_ENABLE_PLAYGROUND") !== "1") return null;
  return probe(o, "engine /playground", `${apiUrl}/playground`, { headers: { accept: "text/html" } }, true);
}

async function storefrontCheck(o: DoctorOptions, apiUrl: string): Promise<Check> {
  const token = o.demo ? DEMO_STOREFRONT_TOKEN : o.env.ARCHWAY_STOREFRONT_TOKEN;
  const name = "storefront graphql";
  if (!token) return { name, status: "skip", detail: "run with --demo to query the seeded demo shop, or set ARCHWAY_STOREFRONT_TOKEN" };
  const url = `${apiUrl}/api/${API_VERSION}/graphql.json`;
  const answer = await probe(o, name, url, {
    method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": token }, body: JSON.stringify({ query: "{ shop { name } }" }),
  });
  if (answer.status !== "ok") return { name, status: answer.status, detail: answer.detail };
  const shop = (answer.body as { data?: { shop?: { name?: string } } } | null)?.data?.shop?.name;
  if (!shop) return { name, status: "fail", detail: `${url} answered without data.shop.name${o.demo ? "; has the demo shop been seeded?" : ""}` };
  return { name, status: "ok", detail: `shop "${shop}"${o.demo ? " (demo token)" : ""}` };
}

export async function doctor(o: DoctorOptions): Promise<Check[]> {
  const path = join(o.cwd, ".env");
  const dotenv = existsSync(path) ? parseEnv(readFileSync(path, "utf8")) : null;
  const setting = (name: string) => o.env[name] || dotenv?.get(name);
  const { apiUrl, adminUrl } = origins(o, setting);
  const strip = ({ name, status, detail }: Check): Check => ({ name, status, detail });
  const runRemoteSecurity = shouldRunRemoteSecurity(apiUrl, o.remoteSecurity);
  const [health, ready, playground, admin, storefront, remoteCron] = await Promise.all([
    probe(o, "engine /health", `${apiUrl}/health`),
    probe(o, "engine /ready", `${apiUrl}/ready`, {}, true),
    playgroundCheck(o, apiUrl, setting),
    probe(o, "admin /api/health", `${adminUrl}/api/health`),
    storefrontCheck(o, apiUrl),
    runRemoteSecurity ? internalCronExposureCheck(o, apiUrl) : Promise.resolve(null),
  ]);
  const playgroundRow: Check = playground
    ? strip(playground)
    : { name: "engine /playground", status: "skip", detail: "NODE_ENV is production; the engine serves it only with ARCHWAY_ENABLE_PLAYGROUND=1" };
  const version = await engineVersionCheck(o, apiUrl, health, ready, playground);
  const hostNodeOnly = Boolean(dotenv?.has("DATABASE_URL") && !(dotenv.has("POSTGRES_PASSWORD") && dotenv.has("POSTGRES_APP_PASSWORD")));
  const dockerStack = health.status === "ok" && !hostNodeOnly;
  const remoteChecks = runRemoteSecurity ? [remoteCron!, hstsHeaderCheck(apiUrl, health)] : [];
  return [nodeCheck(o.nodeVersion, { demo: o.demo, dockerStack }), ...envChecks(o.cwd, dotenv), strip(health), strip(ready), playgroundRow, version, strip(admin), storefront, ...remoteChecks];
}

const MARK = { ok: "ok  ", warn: "warn", fail: "FAIL", skip: "skip" } as const;

export const formatChecks = (checks: Check[]) => checks.map((c) => `${MARK[c.status]}  ${c.name.padEnd(22)} ${c.detail}`).join("\n");
