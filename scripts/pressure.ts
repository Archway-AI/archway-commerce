// Runs the money and stock pressure scenarios (src/checkout/pressure.ts) against a throwaway Postgres and prints what each one checked.
// Usage: DATABASE_URL=postgres://.../commerce_l8 node scripts/pressure.ts [--runs 3]
// DATABASE_URL names a server and a database whose name starts with commerce_l8: each scenario makes its own database next to it and drops it.
// The app listens on PRESSURE_PORT (default 4610). Stripe is an in-process fake. Exit code 1 when any check fails.
import { checkerScenario, discountScenario, doubleClickScenario, raceScenario, replayScenario } from "../src/checkout/pressure.ts";
import type { Report } from "../src/checkout/pressure.ts";

const base = process.env.DATABASE_URL;
if (!base) throw new Error("Set DATABASE_URL (e.g. postgres://postgres:dev@127.0.0.1:54417/commerce_l8)");
const runsAt = process.argv.indexOf("--runs");
const runs = runsAt > 0 ? Number(process.argv[runsAt + 1]) : 1;
const port = Number(process.env.PRESSURE_PORT ?? 4610);

const scenarios: [string, () => Promise<Report>][] = [
  ["checker", () => checkerScenario()],
  ["race", () => raceScenario({ port })],
  ["journey", () => raceScenario({ port, staged: false })],
  ["double-click", () => doubleClickScenario({ port })],
  ["replay", () => replayScenario({ port })],
  ["discount", () => discountScenario({ port })],
];

console.log(`pressure run ${new Date().toISOString()}  node ${process.version}  database ${new URL(base).pathname.slice(1)}  app port ${port}  runs ${runs}`);
let failedTotal = 0;
const table: string[] = [];
for (let run = 1; run <= runs; run++) {
  console.log(`\n######## run ${run} of ${runs}`);
  for (const [, scenario] of scenarios) {
    const report = await scenario();
    if (!report.checks.length) report.checks.push({ name: "the scenario recorded at least one check", ok: false, detail: "no checks" });
    const failed = report.checks.filter((c) => !c.ok);
    failedTotal += failed.length;
    console.log(`\n== ${report.scenario}  (${report.ms} ms)`);
    for (const c of report.checks) console.log(`  ${c.ok ? "ok  " : "FAIL"} ${c.name}${c.detail && (!c.ok || !/^(got |no violations)/.test(c.detail)) ? `  [${c.detail}]` : ""}`);
    for (const [name, value] of Object.entries(report.facts)) console.log(`  fact ${name}: ${value}`);
    table.push(`run ${run}  ${failed.length ? "FAIL" : "pass"}  ${String(report.checks.length - failed.length).padStart(3)}/${String(report.checks.length).padEnd(3)} checks  ${String(report.ms).padStart(6)} ms  ${report.scenario}`);
  }
}
console.log("\n######## summary");
for (const line of table) console.log(line);
console.log(failedTotal ? `\n${failedTotal} check(s) FAILED` : `\nall scenarios passed${runs > 1 ? ` in ${runs} runs in a row` : ""}`);
process.exitCode = failedTotal ? 1 : 0;
