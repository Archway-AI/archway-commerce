// Shared helpers for the L15 bench scripts: fixtures, a keep-alive HTTP load runner, percentiles, markdown tables.
import http from "node:http";
import https from "node:https";
import { loadStorefrontQueries } from "../../conformance/lib/oracle.ts";
import { atSupportedVersion } from "../../src/http/api-version.ts";

export type Fixture = { file: string; id: string; op: string; path: string; query: string; variables: Record<string, any>; isCart: boolean };

export function loadFixtures(): Fixture[] {
  return loadStorefrontQueries().map((j) => {
    const hash = j.file.replace(/\.json$/, "").split("--")[1] ?? "0000";
    return { file: j.file, id: `${j.op}#${hash.slice(0, 4)}`, op: j.op, path: atSupportedVersion(j.path), query: j.query, variables: j.variables, isCart: /^Cart/.test(j.op) };
  });
}

/** A short human label for the variables that distinguish fixtures of one operation. */
export function variantLabel(f: Fixture): string {
  const v = f.variables;
  const bits: string[] = [];
  for (const k of ["handle", "type", "intent", "query", "first", "sortKey", "page"]) if (v[k] !== undefined) bits.push(`${k}=${v[k]}`);
  return bits.join(" ");
}

export type Sample = { ms: number; ttfbMs: number; status: number; bytes: number; ok: boolean };
export type Target = { base: URL; headers: Record<string, string> };

export function makeAgent(base: URL, maxSockets: number) {
  const mod = base.protocol === "https:" ? https : http;
  return new (mod.Agent)({ keepAlive: true, maxSockets, maxFreeSockets: maxSockets });
}

/** One POST; resolves with timing and a cheap success check (HTTP 200, no top-level errors, no userErrors). */
export function post(target: Target, agent: http.Agent, path: string, body: string): Promise<Sample> {
  return new Promise((resolve) => {
    const mod = target.base.protocol === "https:" ? https : http;
    const start = performance.now();
    let ttfb = 0;
    const req = mod.request({
      agent, method: "POST", hostname: target.base.hostname, port: target.base.port || undefined, path,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...target.headers },
    }, (res) => {
      ttfb = performance.now() - start;
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        const text = buf.toString("utf8");
        const ok = res.statusCode === 200 && !text.includes('"errors"') && !text.includes('"userErrors":[{') && !text.startsWith('{"data":null');
        resolve({ ms: performance.now() - start, ttfbMs: ttfb, status: res.statusCode ?? 0, bytes: buf.length, ok });
      });
    });
    req.on("error", () => resolve({ ms: performance.now() - start, ttfbMs: ttfb, status: 0, bytes: 0, ok: false }));
    req.end(body);
  });
}

export async function postJson(target: Target, agent: http.Agent, path: string, body: unknown): Promise<any> {
  return new Promise((resolve, reject) => {
    const mod = target.base.protocol === "https:" ? https : http;
    const s = JSON.stringify(body);
    const req = mod.request({ agent, method: "POST", hostname: target.base.hostname, port: target.base.port || undefined, path,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(s), ...target.headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (e) { reject(e); } });
    });
    req.on("error", reject);
    req.end(s);
  });
}

export type LoadResult = { n: number; concurrency: number; wallMs: number; rps: number; errors: number; p50: number; p95: number; p99: number; mean: number; max: number; ttfbP50: number; bytes: number; statuses: Record<string, number> };

export const pct = (sorted: number[], p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))] : NaN;

/** Closed loop: `concurrency` workers pull the next prepared body until none are left. */
export async function runLoad(target: Target, path: string, bodies: string[], concurrency: number): Promise<LoadResult> {
  const agent = makeAgent(target.base, concurrency);
  const samples: Sample[] = new Array(bodies.length);
  let next = 0;
  const start = performance.now();
  await Promise.all(Array.from({ length: concurrency }, async () => {
    for (;;) {
      const i = next++;
      if (i >= bodies.length) return;
      samples[i] = await post(target, agent, path, bodies[i]);
    }
  }));
  const wallMs = performance.now() - start;
  agent.destroy();
  const lat = samples.map((s) => s.ms).sort((a, b) => a - b);
  const ttfb = samples.map((s) => s.ttfbMs).sort((a, b) => a - b);
  const statuses: Record<string, number> = {};
  for (const s of samples) statuses[s.status] = (statuses[s.status] ?? 0) + 1;
  return {
    n: samples.length, concurrency, wallMs, rps: samples.length / (wallMs / 1000), errors: samples.filter((s) => !s.ok).length,
    p50: pct(lat, 50), p95: pct(lat, 95), p99: pct(lat, 99), mean: lat.reduce((a, b) => a + b, 0) / lat.length, max: lat.at(-1)!,
    ttfbP50: pct(ttfb, 50), bytes: Math.round(samples.reduce((a, s) => a + s.bytes, 0) / samples.length), statuses,
  };
}

export const f1 = (x: number) => (Number.isFinite(x) ? x.toFixed(1) : "n/a");
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
