// `archway doctor`: is this machine ready to run Archway Commerce, and are the engine and the admin app answering? It reads .env for which names are
// set and for the host ports, never prints a value, and sends a Storefront token only to the engine it was given.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { API_VERSION } from "../../../src/http/api-version.ts";

export type Check = { name: string; status: "ok" | "warn" | "fail" | "skip"; detail: string };
/** `apiUrl` and `adminUrl` are the flags as given; unset, they come from the environment and the ports in .env. */
export type DoctorOptions = { apiUrl?: string; adminUrl?: string; demo?: boolean; cwd: string; env: NodeJS.ProcessEnv; nodeVersion: string; fetch: typeof fetch; timeoutMs?: number };

/** The seeded demo shop's public Storefront token (scripts/seed-mockshop.ts). */
export const DEMO_STOREFRONT_TOKEN = "prototype-not-a-secret";

/** Either set of names lets the engine reach its database: Node on the host reads DATABASE_URL, and Docker Compose builds it from the two passwords. */
const MODES = [
  { label: "Docker Compose", names: ["POSTGRES_PASSWORD", "POSTGRES_APP_PASSWORD"] },
  { label: "host Node", names: ["DATABASE_URL"] },
];
const RECOMMENDED = ["ARCHWAY_ADMIN_TOKEN", "ARCHWAY_ADMIN_TOKEN_ORG", "ADMIN_SESSION_SECRET"];

/** An http(s) origin without credentials, a query or a fragment, with no trailing slash. */
export function httpUrl(value: string | undefined, flag: string): string {
  let url: URL;
  try { url = new URL(value ?? ""); } catch { throw new Error(`${flag} must be an absolute HTTP or HTTPS URL`); }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error(`${flag} must be an HTTP or HTTPS URL without credentials, a query or a fragment`);
  }
  return url.href.replace(/\/+$/, "");
}

/** One dotenv value: a quoted value keeps a `#`; unquoted, a `#` at the start or after whitespace begins a comment. */
function envValue(raw: string): string {
  const quote = raw[0];
  if (quote === '"' || quote === "'") {
    const end = raw.indexOf(quote, 1);
    if (end > 0 && /^\s*(?:#.*)?$/.test(raw.slice(end + 1))) return raw.slice(1, end);
  }
  return raw.replace(/(?:^|\s)#.*$/, "").trim();
}

/** The names a .env file sets to a non-empty value, with their values. */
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

function nodeCheck(version: string): Check {
  const major = Number(version.replace(/^v/, "").split(".")[0]);
  return major >= 26 ? { name: "node", status: "ok", detail: `Node ${version}` } : { name: "node", status: "fail", detail: `Node ${version}; Archway Commerce needs Node 26 or later` };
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

/** The engine and admin origins: a flag, then ARCHWAY_API_URL or ADMIN_BASE_URL, then loopback on the Compose host ports (the shell before .env, as Compose reads them). */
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

async function probe(o: DoctorOptions, name: string, url: string, init: RequestInit = {}, optional = false): Promise<Check & { body?: unknown }> {
  let res: Response;
  try {
    res = await o.fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(o.timeoutMs ?? 5_000) });
  } catch (e) {
    return { name, status: "fail", detail: `${url} did not answer (${(e as Error).message})` };
  }
  if (optional && res.status === 404) return { name, status: "skip", detail: `${url} is not served by this version` };
  if (!res.ok) return { name, status: "fail", detail: `${url} answered ${res.status}` };
  const body: unknown = await res.json().catch(() => null);
  return { name, status: "ok", detail: `${url} answered ${res.status}`, body };
}

async function playgroundCheck(o: DoctorOptions, apiUrl: string, setting: (name: string) => string | undefined): Promise<Check> {
  const name = "engine /playground";
  if (setting("NODE_ENV") === "production" && setting("ARCHWAY_ENABLE_PLAYGROUND") !== "1") {
    return { name, status: "skip", detail: "NODE_ENV is production; the engine serves it only with ARCHWAY_ENABLE_PLAYGROUND=1" };
  }
  const { status, detail } = await probe(o, name, `${apiUrl}/playground`, { headers: { accept: "text/html" } }, true);
  return { name, status, detail };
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
  const [health, ready, playground, admin, storefront] = await Promise.all([
    probe(o, "engine /health", `${apiUrl}/health`),
    probe(o, "engine /ready", `${apiUrl}/ready`, {}, true),
    playgroundCheck(o, apiUrl, setting),
    probe(o, "admin /api/health", `${adminUrl}/api/health`),
    storefrontCheck(o, apiUrl),
  ]);
  return [nodeCheck(o.nodeVersion), ...envChecks(o.cwd, dotenv), strip(health), strip(ready), playground, strip(admin), storefront];
}

const MARK = { ok: "ok  ", warn: "warn", fail: "FAIL", skip: "skip" } as const;

export const formatChecks = (checks: Check[]) => checks.map((c) => `${MARK[c.status]}  ${c.name.padEnd(20)} ${c.detail}`).join("\n");
