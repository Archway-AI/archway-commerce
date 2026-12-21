// Replays the fixtures in ./fixtures through any HTTP requester for ACP 2026-04-17.
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { mismatch } from "../ucp/lib.ts";

type Json = any;
export type AcpRequest = (method: string, path: string, opts: { headers?: Record<string, string>; body?: string }) => Promise<{ status: number; headers: Record<string, string>; text: string; json: Json }>;
export type AcpFailure = { fixture: string; step: number; problem: string };

const dir = new URL("./fixtures/", import.meta.url);
const API_VERSION = "2026-04-17";
const AGENT_PROFILE = "https://acp-agent.example/profile.json";

const dig = (o: Json, path: string): Json => path.split(".").reduce((x, k) => (x == null ? undefined : x[k]), o);
const fill = (v: Json, vars: Record<string, string>): Json =>
  JSON.parse(JSON.stringify(v).replace(/\{\{(\w+)\}\}/g, (_m, k) => {
    if (!(k in vars)) throw new Error(`no value for {{${k}}}`);
    return JSON.stringify(vars[k]).slice(1, -1);
  }));
const keysDeep = (o: Json, out = new Set<string>()): Set<string> => {
  if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) { out.add(k); keysDeep(v, out); }
  return out;
};

export async function runAcpFixtures(send: AcpRequest, opts: { token: string }): Promise<{ ran: number; failures: AcpFailure[] }> {
  // Seed variant ID from the ACP product feed itself, verifying feed -> checkout interoperability.
  const feedRes = await send("GET", "/feeds/acp/products.json", { headers: { "X-Shopify-Storefront-Access-Token": opts.token } });
  if (feedRes.status !== 200) throw new Error(`GET /feeds/acp/products.json returned ${feedRes.status}`);
  const products = feedRes.json?.products ?? [];
  const availableVariants = products.flatMap((p: Json) => (p.variants ?? []).filter((v: Json) => v.availability?.available));
  if (availableVariants.length < 1) throw new Error("ACP feed must contain at least one available variant");

  const base: Record<string, string> = {
    runId: randomUUID().slice(0, 8),
    storefrontToken: opts.token,
    variant: availableVariants[0].id,
    variant2: (availableVariants[1] ?? availableVariants[0]).id,
    futureExpiry: new Date(Date.now() + 3_600_000).toISOString(),
  };

  const failures: AcpFailure[] = [];
  let ran = 0;

  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    const fx = JSON.parse(readFileSync(new URL(file, dir), "utf8"));
    const vars = { ...base };
    for (const [i, step] of fx.steps.entries()) {
      ran++;
      const bad = (problem: string) => failures.push({ fixture: fx.name, step: i, problem });
      try {
        const method: string = step.method;
        const path: string = fill(step.path, vars);
        const headers: Record<string, string> = {};
        if (!step.noAuth) headers.Authorization = `Bearer ${opts.token}`;
        if (!step.noApiVersion && path.startsWith("/api/acp/")) headers["API-Version"] = step.apiVersion ?? API_VERSION;
        if (method === "POST" && !step.noIdempotencyKey && path.startsWith("/api/acp/")) {
          headers["Idempotency-Key"] = step.idempotencyKey ? fill(step.idempotencyKey, vars) : `acp-fx-${file}-${i}-${Date.now()}`;
        }
        if (path.startsWith("/api/acp/")) headers["ACP-Agent-Profile"] = AGENT_PROFILE;
        if (step.headers) Object.assign(headers, fill(step.headers, vars));
        if (step.body !== undefined) headers["Content-Type"] = "application/json";

        const res = await send(method, path, { headers, body: step.body !== undefined ? JSON.stringify(fill(step.body, vars)) : undefined });
        if (step.expectStatus !== undefined && res.status !== step.expectStatus) {
          bad(`expected HTTP ${step.expectStatus}, got ${res.status} (${res.text.slice(0, 200)})`);
          continue;
        }
        for (const [hk, hv] of Object.entries(step.expectHeaders ?? {})) {
          const got = res.headers[hk.toLowerCase()];
          if (got !== fill(hv, vars)) bad(`header ${hk}: expected ${JSON.stringify(hv)}, got ${JSON.stringify(got)}`);
        }
        if (step.expectJsonl) {
          const lines = res.text.trim().split("\n").filter(Boolean);
          if (!lines.length) { bad("expected non-empty JSONL feed"); continue; }
          const first = JSON.parse(lines[0]);
          const m = mismatch(fill(step.expectJsonl, vars), first);
          if (m) bad(m);
          if (step.absentEverywhere) {
            const keys = keysDeep(first);
            for (const k of step.absentEverywhere) if (keys.has(k)) bad(`JSONL item carries forbidden key "${k}"`);
          }
          continue;
        }
        if (step.expectCsvColumns) {
          const header = res.text.split(/\r?\n/)[0].split(",");
          for (const col of step.expectCsvColumns) if (!header.includes(col)) bad(`CSV missing column "${col}"`);
          for (const col of step.absentCsvColumns ?? []) if (header.includes(col)) bad(`CSV must not contain column "${col}"`);
          continue;
        }
        if (step.expect) {
          const m = mismatch(fill(step.expect, vars), res.json);
          if (m) bad(m);
        }
        if (step.absentEverywhere) {
          const keys = keysDeep(res.json);
          for (const k of step.absentEverywhere) if (keys.has(k)) bad(`response carries forbidden key "${k}"`);
        }
        for (const [k, v] of Object.entries(step.save ?? {})) {
          const val = dig(res.json, v as string);
          if (val === undefined) bad(`save.${k} path ${v} not found in response`);
          else vars[k] = String(val);
        }
      } catch (e) {
        bad(`threw ${(e as Error).message}`);
      }
    }
  }
  return { ran, failures };
}
