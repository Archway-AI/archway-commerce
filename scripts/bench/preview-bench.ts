// Preview bench: read-only catalog operations against a deployed, protected preview API.
// Never sends a cart write or a checkout request. The bypass secret is read from the environment and never printed or saved:
//   node scripts/bench/preview-bench.ts --base https://<api-preview-host> --out <dir> [--n 50] [--label run1]
// Environment: VERCEL_AUTOMATION_BYPASS_SECRET_API (required), ARCHWAY_BENCH_BASE_URL (optional fallback for --base).
import os from "node:os";
import { mkdirSync, writeFileSync } from "node:fs";
import { loadFixtures, makeAgent, post, runLoad, variantLabel, f1, sleep } from "./lib.ts";
import type { Target } from "./lib.ts";

const arg = (name: string, d: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : d; };
const secret = process.env.VERCEL_AUTOMATION_BYPASS_SECRET_API;
if (!secret) throw new Error("VERCEL_AUTOMATION_BYPASS_SECRET_API is not set (export it in your shell or secret store)");
const rawBase = arg("base", process.env.ARCHWAY_BENCH_BASE_URL ?? "").trim();
if (!rawBase) throw new Error("Target preview URL is required: pass --base <url> or set ARCHWAY_BENCH_BASE_URL");
const base = new URL(rawBase);
const N = Number(arg("n", "50"));
const outDir = arg("out", "./out");
const label = arg("label", "run");
mkdirSync(outDir, { recursive: true });
const target: Target = { base, headers: { "x-vercel-protection-bypass": secret, "X-Shopify-Storefront-Access-Token": "prototype-not-a-secret" } };

const fixtures = loadFixtures().filter((f) => !f.isCart); // read-only catalog and content operations only
const body = (f: { query: string; variables: unknown }) => JSON.stringify({ query: f.query, variables: f.variables });
const API = fixtures[0].path;

const result: any = { label, base: base.origin, startedAt: new Date().toISOString(), client: { node: process.version, cpus: os.cpus().length }, cold: null, first: {}, cells: [] };
const save = () => writeFileSync(`${outDir}/preview-${label}.json`, JSON.stringify(result, null, 1));

// Cold: the very first request of the run, which lands on a function instance that has been idle (the caller spaces runs apart).
{
  const agent = makeAgent(base, 1);
  const probe = fixtures.find((f) => f.op === "getCollection")!;
  const first = await post(target, agent, API, body(probe));
  const second = await post(target, agent, API, body(probe));
  const third = await post(target, agent, API, body(probe));
  result.cold = { op: probe.id, firstMs: first.ms, firstTtfbMs: first.ttfbMs, secondMs: second.ms, thirdMs: third.ms, ok: first.ok && second.ok };
  console.error(`cold first ${f1(first.ms)} ms (ttfb ${f1(first.ttfbMs)}), then ${f1(second.ms)}, ${f1(third.ms)} ms`);
  agent.destroy();
}

for (const f of fixtures) {
  const b = body(f);
  // first hit of this operation on a warm instance (cold query path, one request)
  const agent = makeAgent(base, 1);
  const firstHit = await post(target, agent, API, b);
  agent.destroy();
  result.first[f.id] = { ms: firstHit.ms, ok: firstHit.ok, bytes: firstHit.bytes };
  const cells: any = {};
  for (const c of [1, 5]) {
    const r = await runLoad(target, API, Array(N).fill(b), c);
    cells[c] = r;
    result.cells.push({ id: f.id, op: f.op, label: variantLabel(f), c, ...r });
  }
  console.error(`${f.id.padEnd(34)} first ${f1(firstHit.ms).padStart(7)} | c1 p50 ${f1(cells[1].p50)} p95 ${f1(cells[1].p95)} | c5 p50 ${f1(cells[5].p50)} p95 ${f1(cells[5].p95)} err ${cells[1].errors + cells[5].errors} ${firstHit.status !== 200 ? "STATUS " + firstHit.status : ""}`);
  save();
}
result.finishedAt = new Date().toISOString();
save();
