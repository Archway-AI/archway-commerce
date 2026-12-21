// Times two checkouts of the app against one seeded database, interleaved: each round runs bench.ts in one checkout, then the other, and the
// next round starts with the other side, so warmup, caches and other load on the host favour neither. Per scenario it prints the median of
// the rounds' p50s for each side, their range, head over base, and the rows each side read (a check that both did the same work).
//
// The base checkout gets this checkout's bench.ts and seed.ts (scripts/catalog-bench/), so both sides run the same scenarios.
//
// Usage: DATABASE_URL=... node scripts/catalog-bench/compare.ts --base <checkout> [--head <checkout>] [--rounds 7] [--runs 5] [--org 1]
//   [--only <regexp>] [--out result.json]
// A checkout needs its node_modules (a link to this one's is enough).
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const here = fileURLToPath(new URL(".", import.meta.url));
const base = flag("base");
if (!base) throw new Error("--base <checkout> is required");
const head = resolve(flag("head") ?? join(here, "../.."));
const rounds = Number(flag("rounds") ?? 7);
const passOn = ["--runs", flag("runs") ?? "5", "--org", flag("org") ?? "1", ...(flag("only") ? ["--only", flag("only")!] : [])];

mkdirSync(join(base, "scripts/catalog-bench"), { recursive: true });
for (const f of ["bench.ts", "seed.ts"]) copyFileSync(join(here, f), join(base, "scripts/catalog-bench", f));

type Result = { scenario: string; p50Ms: number; rows: number };
const sides = { base: resolve(base), head } as const;
const p50s: Record<keyof typeof sides, Map<string, number[]>> = { base: new Map(), head: new Map() };
const rowsRead: Record<keyof typeof sides, Map<string, number>> = { base: new Map(), head: new Map() };
const order: string[] = [];
const dir = mkdtempSync(join(tmpdir(), "catalog-compare-"));
for (let round = 0; round < rounds; round++) {
  for (const side of (round % 2 ? ["head", "base"] : ["base", "head"]) as (keyof typeof sides)[]) {
    const out = join(dir, `${side}-${round}.json`);
    execFileSync(process.execPath, ["--expose-gc", join(sides[side], "scripts/catalog-bench/bench.ts"), ...passOn, "--out", out], { stdio: ["ignore", "ignore", "inherit"] });
    for (const r of (JSON.parse(readFileSync(out, "utf8")) as { results: Result[] }).results) {
      if (!order.includes(r.scenario)) order.push(r.scenario);
      p50s[side].set(r.scenario, [...(p50s[side].get(r.scenario) ?? []), r.p50Ms]);
      rowsRead[side].set(r.scenario, r.rows);
    }
  }
}

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
const rows = order.map((scenario) => {
  const b = p50s.base.get(scenario)!, h = p50s.head.get(scenario)!;
  return { scenario, baseMs: median(b), baseRange: [Math.min(...b), Math.max(...b)], headMs: median(h), headRange: [Math.min(...h), Math.max(...h)],
    ratio: +(median(h) / median(b)).toFixed(2), baseRows: rowsRead.base.get(scenario), headRows: rowsRead.head.get(scenario) };
});
const out = flag("out");
if (out) writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), rounds, args: passOn, rows }, null, 2) + "\n");
console.log(`Median of ${rounds} interleaved rounds' p50 (range).\n\n| Scenario | base ms | head ms | head / base | rows base / head |\n|---|---|---|---|---|`);
for (const r of rows) {
  console.log(`| ${r.scenario} | ${r.baseMs} (${r.baseRange.join("–")}) | ${r.headMs} (${r.headRange.join("–")}) | ${r.ratio} | ${r.baseRows} / ${r.headRows} |`);
}
