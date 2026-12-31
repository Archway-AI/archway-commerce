// `archway doctor`: is this machine ready to run Archway Commerce, and are the engine and the admin app answering? It reads variable names from .env
// and never their values, and sends the Storefront token only to the engine it was given.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { API_VERSION } from "../../../src/http/api-version.ts";

export type Check = { name: string; status: "ok" | "warn" | "fail" | "skip"; detail: string };
export type DoctorOptions = { apiUrl: string; adminUrl: string; cwd: string; env: NodeJS.ProcessEnv; nodeVersion: string; fetch: typeof fetch; timeoutMs?: number };

const REQUIRED = ["DATABASE_URL"];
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

/** The names in a .env file that have a value. */
export function envNames(text: string): Set<string> {
  const names = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (m && m[2].trim().replace(/^(["'])(.*)\1$/, "$2") !== "") names.add(m[1]);
  }
  return names;
}

function nodeCheck(version: string): Check {
  const major = Number(version.replace(/^v/, "").split(".")[0]);
  return major >= 26 ? { name: "node", status: "ok", detail: `Node ${version}` } : { name: "node", status: "fail", detail: `Node ${version}; Archway Commerce needs Node 26 or later` };
}

function envChecks(cwd: string): Check[] {
  const path = join(cwd, ".env");
  if (!existsSync(path)) return [{ name: ".env", status: "warn", detail: `no .env in ${cwd}; copy .env.example to .env` }];
  const names = envNames(readFileSync(path, "utf8"));
  const missing = REQUIRED.filter((n) => !names.has(n));
  const unset = RECOMMENDED.filter((n) => !names.has(n));
  return [
    missing.length ? { name: ".env", status: "fail", detail: `missing ${missing.join(", ")}` } : { name: ".env", status: "ok", detail: `${REQUIRED.join(", ")} set` },
    ...(unset.length ? [{ name: ".env recommended", status: "warn" as const, detail: `not set: ${unset.join(", ")}` }] : []),
  ];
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

async function storefrontCheck(o: DoctorOptions): Promise<Check> {
  const token = o.env.ARCHWAY_STOREFRONT_TOKEN;
  const name = "storefront graphql";
  if (!token) return { name, status: "skip", detail: "set ARCHWAY_STOREFRONT_TOKEN to query { shop { name } }" };
  const url = `${o.apiUrl}/api/${API_VERSION}/graphql.json`;
  const answer = await probe(o, name, url, {
    method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": token }, body: JSON.stringify({ query: "{ shop { name } }" }),
  });
  if (answer.status !== "ok") return { name, status: answer.status, detail: answer.detail };
  const shop = (answer.body as { data?: { shop?: { name?: string } } } | null)?.data?.shop?.name;
  return shop ? { name, status: "ok", detail: `shop "${shop}"` } : { name, status: "fail", detail: `${url} answered without data.shop.name` };
}

export async function doctor(o: DoctorOptions): Promise<Check[]> {
  const strip = ({ name, status, detail }: Check): Check => ({ name, status, detail });
  const [health, ready, admin, storefront] = await Promise.all([
    probe(o, "engine /health", `${o.apiUrl}/health`),
    probe(o, "engine /ready", `${o.apiUrl}/ready`, {}, true),
    probe(o, "admin /api/health", `${o.adminUrl}/api/health`),
    storefrontCheck(o),
  ]);
  return [nodeCheck(o.nodeVersion), ...envChecks(o.cwd), strip(health), strip(ready), strip(admin), storefront];
}

const MARK = { ok: "ok  ", warn: "warn", fail: "FAIL", skip: "skip" } as const;

export const formatChecks = (checks: Check[]) => checks.map((c) => `${MARK[c.status]}  ${c.name.padEnd(20)} ${c.detail}`).join("\n");
