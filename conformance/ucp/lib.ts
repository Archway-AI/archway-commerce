// Replays the fixtures in ./fixtures through any function that can POST a JSON-RPC body to /api/ucp/mcp. See README.md for the fixture language.
import { readdirSync, readFileSync } from "node:fs";

type Json = any;
/** `headers` are the step's own request headers (a signature, a token); `header` reads a response header by name. */
export type Send = (body: Json, headers?: Record<string, string>) => Promise<{ status: number; json: Json; header?: (name: string) => string | null }>;
/** Any other request a fixture makes (a discovery document, the Customer Accounts MCP endpoint). */
export type Http = (req: { method: string; path: string; body?: Json; headers?: Record<string, string> }) => Promise<{ status: number; json: Json; header?: (name: string) => string | null }>;
const dir = new URL("./fixtures/", import.meta.url);
const PROFILE = "https://agent.example/profile.json";
const IDEMPOTENCY_KEY = "11111111-1111-4111-8111-111111111111";

/** The first way `actual` is not what `want` describes, or null. A written key must match; wildcards match by type; arrays match element by element, and `[]` means empty. */
export function mismatch(want: Json, actual: Json, path = "$"): string | null {
  if (typeof want === "string" && /^<(string|int|bool|array|object|url)>$/.test(want)) {
    const t = want.slice(1, -1);
    const ok = t === "string" ? typeof actual === "string" : t === "int" ? Number.isInteger(actual) : t === "bool" ? typeof actual === "boolean" : t === "array" ? Array.isArray(actual)
      : t === "object" ? actual !== null && typeof actual === "object" && !Array.isArray(actual) : typeof actual === "string" && /^https?:\/\/[^ ]+$/.test(actual);
    return ok ? null : `${path}: expected ${t}, got ${JSON.stringify(actual)?.slice(0, 80)}`;
  }
  if (Array.isArray(want)) {
    if (!Array.isArray(actual)) return `${path}: expected an array`;
    if (!want.length) return actual.length ? `${path}: expected an empty array, got ${actual.length} items` : null;
    if (actual.length < want.length) return `${path}: expected at least ${want.length} items, got ${actual.length}`;
    for (let i = 0; i < want.length; i++) { const m = mismatch(want[i], actual[i], `${path}[${i}]`); if (m) return m; }
    return null;
  }
  if (want !== null && typeof want === "object") {
    if (actual === null || typeof actual !== "object") return `${path}: expected an object`;
    for (const [k, v] of Object.entries(want)) { const m = mismatch(v, actual[k], `${path}.${k}`); if (m) return m; }
    return null;
  }
  return want === actual ? null : `${path}: expected ${JSON.stringify(want)}, got ${JSON.stringify(actual)}`;
}

const dig = (o: Json, path: string): Json => path.split(".").reduce((x, k) => (x == null ? undefined : x[k]), o);
const fill = (v: Json, vars: Record<string, string>): Json => JSON.parse(JSON.stringify(v).replace(/\{\{(\w+)\}\}/g, (_m, k) => { if (!(k in vars)) throw new Error(`no value for {{${k}}}`); return JSON.stringify(vars[k]).slice(1, -1); }));
const keysDeep = (o: Json, out = new Set<string>()): Set<string> => { if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) { out.add(k); keysDeep(v, out); } return out; };

export type Failure = { fixture: string; step: number; problem: string };

export async function runFixtures(send: Send, opts: { query: string; http?: Http }): Promise<{ ran: number; failures: Failure[] }> {
  let id = 0;
  const rpc = (method: string, params: Json, headers?: Record<string, string>) => send({ jsonrpc: "2.0", id: ++id, method, params }, headers);
  const call = (tool: string, args: Json, o: { profile?: string | null; key?: boolean; idempotencyKey?: string; headers?: Record<string, string> } = {}) => rpc("tools/call", { name: tool, arguments: {
    meta: { ...(o.profile === null ? {} : { "ucp-agent": { profile: o.profile ?? PROFILE } }), ...(o.key === false ? {} : { "idempotency-key": o.idempotencyKey ?? IDEMPOTENCY_KEY }) }, ...args } }, o.headers);

  // The ids the fixtures talk about come from the shop under test.
  const found = (await call("search_catalog", { catalog: { query: opts.query } })).json.result?.structuredContent?.products?.[0];
  if (!found || found.variants.length < 2) throw new Error(`UCP_QUERY ${JSON.stringify(opts.query)} must find a product with at least two variants`);
  const base: Record<string, string> = { QUERY: opts.query, product: found.id, variant: found.variants[0].id, variant2: found.variants[1].id };

  const failures: Failure[] = [];
  let ran = 0;
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    const fx = JSON.parse(readFileSync(new URL(file, dir), "utf8"));
    const vars = { ...base };
    for (const [i, step] of fx.steps.entries()) {
      ran++;
      const bad = (problem: string) => failures.push({ fixture: fx.name, step: i, problem });
      try {
        const res = step.http
          ? await (opts.http ?? (() => { throw new Error("this run has no way to make plain HTTP requests"); }))({ method: step.http.method, path: step.http.path, body: step.http.body === undefined ? undefined : fill(step.http.body, vars), headers: step.http.headers })
          : step.rpc ? await rpc(step.rpc.method, fill(step.rpc.params, vars), step.headers)
          : await call(step.tool, fill(step.arguments, vars), { profile: step.noProfile ? null : step.profile, key: !step.noIdempotencyKey, idempotencyKey: step.idempotencyKey ? fill(step.idempotencyKey, vars) : undefined, headers: step.headers });
        if (step.expectStatus !== undefined) {
          const want = [step.expectStatus].flat();
          if (!want.includes(res.status)) { bad(`HTTP ${res.status}, expected ${want.join(" or ")}`); continue; }
        }
        for (const [name, pattern] of Object.entries(step.expectHeader ?? {})) {
          const got = res.header?.(name) ?? null;
          if (got === null || !new RegExp(pattern as string).test(got)) bad(`response header ${name} is ${JSON.stringify(got)}, expected it to match ${pattern}`);
        }
        if (step.expectRpcError) {
          const e = res.json?.error;
          if (!e || e.code !== step.expectRpcError.code) bad(`expected JSON-RPC error ${step.expectRpcError.code}, got ${JSON.stringify(res.json).slice(0, 200)}`);
          else if (step.expectRpcError.data) { const m = mismatch(step.expectRpcError.data, e.data); if (m) bad(`error data ${m}`); }
          continue;
        }
        if (!step.http && res.json.error) { bad(`unexpected JSON-RPC error ${JSON.stringify(res.json.error)}`); continue; }
        const plain = step.rpc || step.http;
        if (!res.json && step.http) continue;
        const payload = plain ? res.json : res.json.result.structuredContent;
        if (!plain) {
          const text = JSON.parse(res.json.result.content[0].text);
          if (JSON.stringify(text) !== JSON.stringify(payload)) bad("content[0].text is not the same JSON as structuredContent");
        }
        const m = step.expect ? mismatch(fill(step.expect, vars), plain ? res.json : payload) : null;
        if (m) bad(m);
        if (step.toolNames) { const names = res.json.result.tools.map((t: Json) => t.name).sort(); if (JSON.stringify(names) !== JSON.stringify(step.toolNames)) bad(`tool names ${names.join(",")}`); }
        for (const [k, n] of Object.entries(step.lengths ?? {})) if (dig(payload, k)?.length !== n) bad(`${k} has ${dig(payload, k)?.length} items, expected ${n}`);
        for (const [k, v] of Object.entries(step.save ?? {})) vars[k] = dig(payload, v as string);
        for (const [k, v] of Object.entries(step.differs ?? {})) if (dig(payload, k) === fill(v, vars)) bad(`${k} should differ from ${v}`);
        if (step.absentMessages && payload.messages?.some((x: Json) => x.type === "error")) bad("an empty result must not carry error messages");
        if (step.noDigitsInMessages && (payload.messages ?? []).some((x: Json) => /\d/.test(x.content))) bad("a message carries a number: it could be the stock");
        if (step.absentEverywhere) { const keys = keysDeep(payload); for (const k of step.absentEverywhere) if (keys.has(k)) bad(`the answer has a "${k}" key`); }
      } catch (e) { bad(`threw ${(e as Error).message}`); }
    }
  }
  return { ran, failures };
}
