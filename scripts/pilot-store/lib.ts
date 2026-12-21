// What the pilot-store scripts share: the admin API client, the settings (all from flags and PILOT_* variables, none about shop behaviour), and the state file.
// Nothing here writes to the database. The scripts reach the engine only over HTTP, and print no key.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

export const DEFAULTS = {
  port: 4718,
  orgId: "00000000-0000-4000-8000-000000000718",
  storefrontToken: "pilot-store-not-a-secret",
  shopName: "Archway Pilot Store",
  currency: "USD",
  country: "US",
} as const;

/** The address links in content point at (a section's button must be an absolute URL). The storefront rewrites it to its own origin. */
export const SITE = "https://pilot.archway.test";

export const STATE_DIR = new URL("./.state/", import.meta.url);

export type State = { orgId: string; keyId: string; key: string };
const stateFile = (database: string) => new URL(`${database}.json`, STATE_DIR);

/** The builder's key lives in a file only the owner can read; a key is shown once and the database keeps only its hash. */
export function readState(database: string): State | null {
  const file = stateFile(database);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as State) : null;
}
export function writeState(database: string, state: State): void {
  mkdirSync(STATE_DIR, { recursive: true });
  const file = stateFile(database);
  writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
  chmodSync(file, 0o600);
}

export type Res = { status: number; json: any };
export class Refused extends Error {
  res?: Res;
  constructor(message: string, res?: Res) { super(message); this.res = res; }
}

export type Admin = {
  orgId: string;
  baseUrl: string;
  call(method: string, path: string, body?: unknown): Promise<Res>;
  /** A call that must succeed (2xx). A 202 means a person has to approve it, which the builder's key never needs. */
  ok(method: string, path: string, body?: unknown): Promise<any>;
  get(path: string): Promise<any>;
};

export function adminClient(baseUrl: string, orgId: string, key: string): Admin {
  const root = `${baseUrl.replace(/\/+$/, "")}/admin/v1/orgs/${orgId}`;
  const call: Admin["call"] = async (method, path, body) => {
    const res = await fetch(`${root}${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json: unknown = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { error: text.slice(0, 200) }; }
    return { status: res.status, json };
  };
  const ok: Admin["ok"] = async (method, path, body) => {
    const r = await call(method, path, body);
    if (r.status === 202) throw new Refused(`${method} ${path} waits for a person to approve it (202)`, r);
    if (r.status < 200 || r.status >= 300) throw new Refused(`${method} ${path}: HTTP ${r.status} ${JSON.stringify(r.json).slice(0, 400)}`, r);
    return r.json;
  };
  return { orgId, baseUrl, call, ok, get: (path) => ok("GET", path) };
}

export const log = (stage: string, message: string) => console.log(`[${stage}] ${message}`);

/** Money: a decimal string such as "24.50" to minor units, in a currency with two decimals (the pilot shop's). */
export const toMinor = (amount: string | number): number => Math.round(Number(amount) * 100);

export async function waitForHealth(baseUrl: string, tries = 60): Promise<void> {
  for (let i = 0; i < tries; i++) {
    try { if ((await fetch(`${baseUrl}/health`)).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`the engine at ${baseUrl} did not answer /health`);
}
