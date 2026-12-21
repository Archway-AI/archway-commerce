// Markdown tables from one bench.sh output folder: the runs at concurrency 16 (per operation, median of the timed runs with the p95 range), the
// service time at concurrency 1, and the run-level counters. Usage: node scripts/bench/order-path/report.ts <out dir>
import { existsSync, readFileSync } from "node:fs";

const dir = process.argv[2];
const load = (p: string) => (existsSync(`${dir}/${p}`) ? JSON.parse(readFileSync(`${dir}/${p}`, "utf8")) : null);
const BUDGET = 150;
const ORDER = ["sf_search", "sf_cart_create", "sf_cart_lines_add", "sf_cart_lines_update", "sf_cart_get", "sf_checkout_start", "sf_webhook",
  "ucp_search_catalog", "ucp_create_cart", "ucp_update_cart", "ucp_get_cart", "ucp_create_checkout", "ucp_complete_checkout"];
const med = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
const f = (x: number) => (Number.isFinite(x) ? (Math.round(x * 10) / 10).toString() : "n/a");
const out: string[] = [];

function perOp(title: string, res: any) {
  const runs = res.runs as any[];
  const counted = runs.filter((r) => !Object.keys(r.errors).length);
  out.push(`### ${title}`, "", `${runs.length} timed runs of ${res.meta.seconds} s after a ${res.meta.warmup} s warm-up; ${counted.length} without any error (only those count). Cells are the median over the counted runs; "p95 range" is the lowest and highest run.`, "",
    "| operation | requests | p50 ms | p95 ms | p95 range | p99 ms | errors | statements | server ms (mean) | engine ms | db ms | pool wait ms | outside handler ms | large shop p95 | within 150 ms p95 |",
    "|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|:-:|");
  for (const op of ORDER) {
    const cells = counted.map((r) => r.ops[op]).filter(Boolean);
    if (!cells.length) continue;
    const m = (k: string) => med(cells.map((c: any) => c[k]));
    const p95s = cells.map((c: any) => c.p95);
    const large = cells.filter((c: any) => c.large.n).map((c: any) => c.large.p95);
    const errs = runs.reduce((a, r) => a + (r.ops[op]?.errors ?? 0), 0);
    out.push(`| ${op} | ${cells.reduce((a: number, c: any) => a + c.n, 0)} | ${f(m("p50"))} | ${f(m("p95"))} | ${f(Math.min(...p95s))}–${f(Math.max(...p95s))} | ${f(m("p99"))} | ${errs} | ${f(m("statements"))} | ${f(m("meanServerMs"))} | ${f(m("meanEngineMs"))} | ${f(m("meanDbMs"))} | ${f(m("meanPoolMs"))} | ${f(m("meanMs") - m("meanServerMs"))} | ${large.length ? `${f(med(large))} (n ${cells.reduce((a: number, c: any) => a + c.large.n, 0)})` : "n/a"} | ${m("p95") <= BUDGET ? "yes" : "no"} |`);
  }
  out.push("", "| run | seconds | shoppers | requests | req/s | errors | Storefront orders (webhooks / found) | UCP orders (completed / found) | server event loop busy (per process) | server CPU cores | client CPU cores | Postgres backends active / idle in transaction (mean) | load average at start → end | free memory MB at start → end |",
    "|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|");
  for (const r of [res.warmup, ...runs]) {
    const v = r.verified;
    out.push(`| ${r.label} | ${r.durationS} | ${r.flows} | ${r.requests} | ${r.rps} | ${Object.values(r.errors).reduce((a: number, b: any) => a + b, 0)} | ${v.storefrontWebhooks} / ${v.storefrontOrdersFound} | ${v.ucpOrdersCompleted} / ${v.ucpOrdersFound} | ${(r.server.eachEventLoopUtilization ?? [r.server.eventLoopUtilization]).map((x: number) => `${f(x * 100)}%`).join(", ")} | ${r.server.cpuCores} | ${r.client.cpuCores} | ${r.postgres.meanActive} / ${r.postgres.meanIdleInTransaction} | ${r.host.start.loadavg.map(f).join("/")} → ${r.host.end.loadavg.map(f).join("/")} | ${r.host.start.freeMemMb} → ${r.host.end.freeMemMb} |`);
  }
  const errors = [res.warmup, ...runs].flatMap((r) => Object.entries(r.errors).map(([k, n]) => `- ${r.label}: ${n} x ${k}`));
  out.push("", errors.length ? `Errors:\n${errors.join("\n")}` : "No errors in any run, warm-up included.", "");
}

const c16 = load("c16/results.json");
if (c16) perOp(`Concurrency ${c16.meta.concurrency}, 50 shops, ${c16.meta.catalogue.skus} SKUs`, c16);
const two = load("c16-two-processes/results.json");
if (two) perOp(`Experiment: concurrency ${two.meta.concurrency} over two server processes (not the product's configuration)`, two);
const c1 = load("c1/results.json");
if (c1) perOp(`Service time: concurrency ${c1.meta.concurrency}, same catalogue`, c1);
console.log(out.join("\n"));
