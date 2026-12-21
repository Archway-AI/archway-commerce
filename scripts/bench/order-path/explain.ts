// What each operation's SQL costs inside Postgres: reads the statements run.ts --trace recorded (one shopper of each kind, on an idle server), runs
// EXPLAIN (ANALYZE, BUFFERS) of every SELECT, INSERT, UPDATE and DELETE, each in its own transaction that is rolled back, and prints per operation the
// statement count, the time Node saw the statements in flight (by kind), Postgres's own planning and execution time of the statements it could explain,
// and the slowest statements with the plan of the slowest one. A write is explained against the database as it is after the trace, so one that would
// break a unique key now fails and is counted as not explained. BEGIN, COMMIT, set_config and savepoints are not explained: their time is the round trip.
// Each explained statement is also replayed once, as sent, from a bare pg client on this host (in a rolled-back transaction): its round trip with no
// app around it. In flight in the app minus the replay is time the app's own process spent inside the statement's interval (pg encoding and parsing,
// waiting for the event loop).
// Usage: DATABASE_URL=... node scripts/bench/order-path/explain.ts <trace.json> > explain.txt
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import pg from "pg";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL");
const { traces } = JSON.parse(readFileSync(process.argv[2], "utf8")) as { traces: { op: string; statements: { text: string; values: unknown[]; ms: number }[] }[] };
const client = new pg.Client({ connectionString: url });
await client.connect();
const flat = (s: string) => s.replace(/\s+/g, " ").trim();
const summary: string[] = ["| operation | statements | in flight as Node saw it (ms) | of which BEGIN, COMMIT, set_config, savepoints (ms) | explained / not | in flight in the app, explained statements (ms) | same statements replayed from a bare client (ms) | Postgres planning (ms) | Postgres execution (ms) | slowest statement in Postgres (ms) |", "|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|"];
const kindOf = (text: string) => { const t = text.trim().toLowerCase(); return /^select set_config/.test(t) ? "control" : /^(begin|commit|rollback|savepoint|release|start)\b/.test(t) ? "control" : /^(with\b|select\b|insert\b|update\b|delete\b)/.test(t) ? "dml" : "other"; };
const details: string[] = [];

for (const { op, statements } of traces) {
  const explained: { text: string; ms: number; planning: number; exec: number; replay: number; plan: string[] }[] = [];
  let failed = 0;
  for (const s of statements) {
    if (kindOf(s.text) !== "dml") continue;
    await client.query("begin");
    try {
      const { rows } = await client.query(`explain (analyze, buffers, costs off) ${s.text}`, s.values as unknown[]);
      const plan = rows.map((r) => String(r["QUERY PLAN"]));
      const time = (name: string) => Number(new RegExp(`${name} Time: ([\\d.]+)`).exec(plan.join("\n"))?.[1] ?? NaN);
      await client.query("rollback");
      await client.query("begin");
      const t0 = performance.now();
      await client.query(s.text, s.values as unknown[]);
      const replay = performance.now() - t0;
      explained.push({ text: s.text, ms: s.ms, planning: time("Planning"), exec: time("Execution"), replay, plan });
    } catch {
      failed++;
    } finally {
      await client.query("rollback");
    }
  }
  const sum = (xs: number[]) => xs.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
  const inFlight = sum(statements.map((s) => s.ms));
  const control = sum(statements.filter((s) => kindOf(s.text) === "control").map((s) => s.ms));
  const planning = sum(explained.map((s) => s.planning));
  const exec = sum(explained.map((s) => s.exec));
  const slow = [...explained].sort((a, b) => (b.exec || 0) - (a.exec || 0))[0];
  summary.push(`| ${op} | ${statements.length} | ${inFlight.toFixed(1)} | ${control.toFixed(1)} | ${explained.length} / ${failed} | ${sum(explained.map((s) => s.ms)).toFixed(1)} | ${sum(explained.map((s) => s.replay)).toFixed(1)} | ${planning.toFixed(1)} | ${exec.toFixed(1)} | ${slow ? slow.exec.toFixed(2) : ""} |`);
  details.push(`\n=== ${op}: ${statements.length} statements, ${inFlight.toFixed(1)} ms in flight, ${explained.length} explained (${planning.toFixed(1)} ms planning, ${exec.toFixed(1)} ms execution), ${failed} not explained`);
  details.push("slowest statements as Node saw them:");
  for (const s of [...statements].sort((a, b) => b.ms - a.ms).slice(0, 5)) details.push(`  ${s.ms.toFixed(2).padStart(7)} ms  ${flat(s.text).slice(0, 220)}`);
  if (slow) {
    details.push(`slowest statement inside Postgres (${slow.exec.toFixed(2)} ms execution, ${slow.planning.toFixed(2)} ms planning): ${flat(slow.text).slice(0, 300)}`);
    for (const line of slow.plan) details.push(`  | ${line}`);
  }
}
await client.end();
console.log(summary.join("\n"));
console.log(details.join("\n"));
