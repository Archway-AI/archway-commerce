// Turns the raw bench JSON into the markdown tables in REPORT.md. Usage: node scripts/bench/tables.ts <data dir>
import { readFileSync, existsSync, readdirSync } from "node:fs";
const dir = process.argv[2];
const load = (p: string) => (existsSync(`${dir}/${p}`) ? JSON.parse(readFileSync(`${dir}/${p}`, "utf8")) : null);
const f1 = (x: number) => (Number.isFinite(x) ? x.toFixed(1) : "n/a");
const avg = (...xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const out: string[] = [];

// ---- local API ----
const runs = ["run1", "run2"].map((r) => load(`${r}/local-api.json`)).filter(Boolean);
if (runs.length) {
  const ids = Object.keys(runs[0].counts);
  out.push(`### Local API latency (ms, mean of ${runs.length} runs) and throughput (req/s)`, "", "| operation | variant | q | c1 p50 | c1 p95 | c1 p99 | c1 rps | c10 p50 | c10 p95 | c10 p99 | c10 rps | c50 p50 | c50 p95 | c50 p99 | c50 rps | spread c1 p50 |", "|---|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|");
  const rows: any[] = [];
  for (const id of ids) {
    const cell = (r: any, c: number) => r.cells.find((x: any) => x.id === id && x.c === c);
    const cs = (c: number) => runs.map((r) => cell(r, c)).filter(Boolean);
    if (!cs(1).length || !cs(10).length || !cs(50).length) continue;
    const m = (c: number, k: string) => avg(...cs(c).map((x: any) => x[k]));
    const errs = [1, 10, 50].reduce((a, c) => a + cs(c).reduce((s: number, x: any) => s + x.errors, 0), 0);
    const spread = cs(1).length > 1 ? Math.abs(cs(1)[0].p50 - cs(1)[1].p50) / m(1, "p50") * 100 : NaN;
    const cnt = runs[0].counts[id];
    rows.push({ id, op: cnt.op, label: cnt.label, q: cnt.count, p: [1, 10, 50].map((c) => ["p50", "p95", "p99", "rps"].map((k) => m(c, k))), errs, spread });
  }
  for (const r of rows) out.push(`| ${r.op} | ${r.label} | ${r.q} | ${r.p.map((x: number[]) => x.map((v, i) => (i === 3 ? v.toFixed(0) : f1(v))).join(" | ")).join(" | ")} | ${Number.isFinite(r.spread) ? r.spread.toFixed(0) + "%" : ""} |`);
  const errTotal = rows.reduce((a, r) => a + r.errs, 0);
  out.push("", `Errors across all cells: ${errTotal}. Host: ${runs[0].host.cpus} CPUs, load average at start ${runs[0].host.loadavgStart.map((x: number) => x.toFixed(1)).join("/")}, at end of last run ${runs.at(-1).host.loadavgEnd?.map((x: number) => x.toFixed(1)).join("/")}.`, "");
  out.push("### Database queries per request (warm, one request, includes BEGIN and COMMIT)", "", "| operation | variant | queries | time in db (ms) | queries at first=1 |", "|---|---|--:|--:|--:|");
  for (const id of ids) { const c = runs[0].counts[id]; out.push(`| ${c.op} | ${c.label} | ${c.count} | ${f1(c.dbMs)} | ${c.extra?.["first=1"] ? c.extra["first=1"].count : ""} |`); }
  out.push("", "### Query count against cart size (N+1 probe)", "", "| lines in cart | Cart query | cartLinesAdd | cartLinesRemove |", "|--:|--:|--:|--:|");
  for (const [k, v] of Object.entries<any>(runs[0].scaling ?? {})) out.push(`| ${k.replace("lines=", "")} | ${v.cartQuery} | ${v.cartLinesAdd} | ${v.cartLinesRemove} |`);
}

// ---- preview ----
const prev = readdirSync(dir).filter((f) => /^preview-.*\.json$/.test(f)).sort().map((f) => load(f));
if (prev.length) {
  out.push("", "### Deployed preview API (read-only catalog operations, 50 requests per cell)", "");
  for (const p of prev) out.push(`Run ${p.label}: cold probe (${p.cold.op}) first request ${f1(p.cold.firstMs)} ms (time to first byte ${f1(p.cold.firstTtfbMs)} ms), then ${f1(p.cold.secondMs)} ms and ${f1(p.cold.thirdMs)} ms.`);
  out.push("", "Cells show run1 / run2.", "", "| operation | variant | first hit (ms) | c1 p50 | c1 p95 | c1 p99 | c5 p50 | c5 p95 | c5 p99 | errors |", "|---|---|--:|--:|--:|--:|--:|--:|--:|--:|");
  const ids = [...new Set(prev[0].cells.map((c: any) => c.id))] as string[];
  const pair = (id: string, c: number, k: string) => prev.map((p: any) => { const x = p.cells.find((y: any) => y.id === id && y.c === c); return x ? f1(x[k]) : "n/a"; }).join(" / ");
  for (const id of ids) {
    const a = prev[0].cells.find((c: any) => c.id === id && c.c === 1);
    const errs = prev.map((p: any) => p.cells.filter((y: any) => y.id === id).reduce((n: number, y: any) => n + y.errors, 0)).join("/");
    out.push(`| ${a.op} | ${a.label} | ${prev.map((p: any) => f1(p.first[id]?.ms)).join(" / ")} | ${pair(id, 1, "p50")} | ${pair(id, 1, "p95")} | ${pair(id, 1, "p99")} | ${pair(id, 5, "p50")} | ${pair(id, 5, "p95")} | ${pair(id, 5, "p99")} | ${errs} |`);
  }
}

// ---- lighthouse ----
for (const file of readdirSync(dir).filter((f) => /^lighthouse-/.test(f) && existsSync(`${dir}/${f}/lighthouse-summary.json`)).sort().map((f) => `${f}/lighthouse-summary.json`)) {
  const l = load(file);
  l.results = l.results.filter((r: any) => r.median || r.error);
  out.push("", `### Lighthouse ${l.lighthouseVersion} (${file}; median of ${l.runs} runs by performance score)`, "", "| page | form | perf | a11y | best-practices | SEO | FCP s | LCP s | TBT ms | CLS | SI s | TTFB ms | page KB | requests |", "|---|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|");
  for (const r of l.results) {
    if (!r.median) { out.push(`| ${r.name} | ${r.form} | failed | | | | | | | | | | | |`); continue; }
    const m = r.median, s = m.scores, x = m.metrics;
    out.push(`| ${r.name} | ${r.form} | ${s.performance} (${r.runs.map((q: any) => q.scores.performance).join("/")}) | ${s.accessibility} | ${s["best-practices"]} | ${s.seo} | ${(x.fcp / 1000).toFixed(2)} | ${(x.lcp / 1000).toFixed(2)} | ${Math.round(x.tbt)} | ${x.cls?.toFixed(3)} | ${(x.si / 1000).toFixed(2)} | ${Math.round(x.ttfb ?? NaN)} | ${Math.round((m.totalBytes ?? 0) / 1024)} | ${m.requestCount} |`);
  }
  out.push("", "Main opportunities (median run):", "");
  for (const r of l.results) if (r.median) out.push(`- ${r.name} ${r.form}: ` + r.median.failing.slice(0, 6).map((f: any) => `${f.title}${f.savingsMs ? ` (-${Math.round(f.savingsMs)} ms)` : f.display ? ` (${f.display})` : ""}`).join("; "));
}
console.log(out.join("\n"));
