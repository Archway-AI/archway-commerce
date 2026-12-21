// L15 page quality: Lighthouse on a list of pages, mobile and desktop, N runs each, one fresh Chrome per run.
// Preview pages sit behind Vercel deployment protection. The bypass secret is read from the environment, exchanged once for the
// short-lived _vercel_jwt cookie, and that cookie is set inside the browser for the preview host only (no header goes to third parties).
// Usage (with required env vars loaded): node scripts/bench/lighthouse.ts --targets '<json [{name,url,secretEnv?}]>' --out <dir> [--runs 3]
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import lighthouse from "lighthouse";
import desktopConfig from "lighthouse/core/config/desktop-config.js";
import * as chromeLauncher from "chrome-launcher";

const arg = (name: string, d: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : d; };
const targets: { name: string; url: string; secretEnv?: string }[] = JSON.parse(arg("targets", "[]"));
const outDir = arg("out", "./out");
const RUNS = Number(arg("runs", "3"));
const forms = arg("forms", "mobile,desktop").split(",");
mkdirSync(outDir, { recursive: true });
// Lighthouse can reject asynchronously when a page frame it was attaching to goes away (the Stripe iframe on the checkout page). That fails the run, not the script.
process.on("unhandledRejection", (e) => console.error(`unhandled rejection (run will be reported as failed or retried): ${String((e as Error)?.message ?? e).slice(0, 160)}`));

async function bypassCookie(origin: string, secret: string): Promise<{ name: string; value: string }> {
  const res = await fetch(origin + "/", { redirect: "manual", headers: { "x-vercel-protection-bypass": secret, "x-vercel-set-bypass-cookie": "true" } });
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith("_vercel_jwt="));
  if (!cookie) throw new Error(`no bypass cookie from ${origin} (status ${res.status})`);
  return { name: "_vercel_jwt", value: cookie.split(";")[0].slice("_vercel_jwt=".length) };
}

/** Sets a cookie in the launched Chrome through the DevTools protocol (Node's built-in WebSocket). */
async function setCookie(port: number, host: string, cookie: { name: string; value: string }) {
  const targetsList = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; webSocketDebuggerUrl: string }[];
  const page = targetsList.find((t) => t.type === "page");
  if (!page) throw new Error("no page target");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("ws error")); });
  await new Promise<void>((resolve, reject) => {
    ws.onmessage = (m) => { const j = JSON.parse(String(m.data)); if (j.id === 1) j.result?.success ? resolve() : reject(new Error("setCookie failed")); };
    ws.send(JSON.stringify({ id: 1, method: "Network.setCookie", params: { name: cookie.name, value: cookie.value, domain: host, path: "/", secure: true, httpOnly: true, sameSite: "None" } }));
  });
  ws.close();
}

const summarize = (lhr: any) => {
  const a = lhr.audits;
  const num = (id: string) => a[id]?.numericValue ?? null;
  const failing = Object.values<any>(a)
    .filter((x) => x.score !== null && x.score < 0.9 && x.scoreDisplayMode !== "informative" && x.scoreDisplayMode !== "notApplicable" && x.scoreDisplayMode !== "manual")
    .map((x) => ({ id: x.id, title: x.title, score: x.score, display: x.displayValue ?? null, savingsMs: x.details?.overallSavingsMs ?? null, savingsBytes: x.details?.overallSavingsBytes ?? null }))
    .sort((p, q) => (q.savingsMs ?? 0) - (p.savingsMs ?? 0) || p.score - q.score);
  const reqs: any[] = a["network-requests"]?.details?.items ?? [];
  return {
    scores: Object.fromEntries(Object.entries<any>(lhr.categories).map(([k, v]) => [k, Math.round((v.score ?? 0) * 100)])),
    metrics: { fcp: num("first-contentful-paint"), lcp: num("largest-contentful-paint"), tbt: num("total-blocking-time"), cls: num("cumulative-layout-shift"), si: num("speed-index"), tti: num("interactive"), ttfb: num("server-response-time") },
    totalBytes: num("total-byte-weight"), requestCount: reqs.length, domSize: num("dom-size"),
    lcpElement: a["largest-contentful-paint-element"]?.details?.items?.[0]?.items?.[0]?.node?.snippet ?? null,
    benchmarkIndex: lhr.environment?.benchmarkIndex ?? null,
    hosts: [...new Set(reqs.map((r) => { try { return new URL(r.url).host; } catch { return "?"; } }))],
    failing: failing.slice(0, 14),
    runWarnings: lhr.runWarnings ?? [],
    finalUrl: lhr.finalDisplayedUrl,
  };
};

const all: any = { startedAt: new Date().toISOString(), lighthouseVersion: "13.7.0", runs: RUNS, loadavgStart: os.loadavg(), results: [] };
for (const t of targets) {
  const url = new URL(t.url);
  const secret = t.secretEnv ? process.env[t.secretEnv] : undefined;
  if (t.secretEnv && !secret) throw new Error(`${t.secretEnv} is not set`);
  for (const form of forms) {
    const runs: any[] = [];
    for (let i = 0; i < RUNS; i++) {
      const chrome = await chromeLauncher.launch({ chromeFlags: ["--headless=new", "--disable-gpu"], logLevel: "silent" });
      try {
        if (secret) await setCookie(chrome.port, url.hostname, await bypassCookie(url.origin, secret));
        const flags: any = { port: chrome.port, output: "json", logLevel: "error", disableStorageReset: true, onlyCategories: ["performance", "accessibility", "best-practices", "seo"] };
        const r = await lighthouse(t.url, flags, form === "desktop" ? desktopConfig : undefined);
        const lhr = r!.lhr;
        if (lhr.runtimeError) throw new Error(`${lhr.runtimeError.code}: ${lhr.runtimeError.message}`);
        runs.push({ lhr, summary: summarize(lhr) });
        console.error(`${t.name} ${form} run ${i + 1}: perf ${runs.at(-1).summary.scores.performance} LCP ${Math.round(runs.at(-1).summary.metrics.lcp)} TBT ${Math.round(runs.at(-1).summary.metrics.tbt)}`);
      } catch (e) { console.error(`${t.name} ${form} run ${i + 1} FAILED: ${(e as Error).message.slice(0, 200)}`); }
      finally { await chrome.kill(); }
    }
    if (!runs.length) { all.results.push({ name: t.name, form, error: "all runs failed" }); continue; }
    const sorted = [...runs].sort((p, q) => p.summary.scores.performance - q.summary.scores.performance);
    const median = sorted[Math.floor(sorted.length / 2)];
    writeFileSync(`${outDir}/${t.name}-${form}-median.lhr.json`, JSON.stringify(median.lhr)); // full report of the median run (no credentials in it)
    all.results.push({ name: t.name, url: t.url, form, runs: runs.map((r) => r.summary), median: median.summary });
    writeFileSync(`${outDir}/lighthouse-summary.json`, JSON.stringify(all, null, 1));
  }
}
all.finishedAt = new Date().toISOString();
all.loadavgEnd = os.loadavg();
writeFileSync(`${outDir}/lighthouse-summary.json`, JSON.stringify(all, null, 1));
