// Replays the events fixtures (real Shopify Storefront API answers, kept in the private archway-commerce-oracle repository and read through ARCHWAY_ORACLE_DIR) against a running Archway engine
// and reports, per fixture, whether the engine's answer matches Shopify's in shape, and then every difference, grouped by field.
//
// Usage:  node conformance/events/run.ts [--area <area>] [--verbose] [--require-oracle] [--report <file.json>] [--json]
//   With no oracle fixtures the run is SKIPPED (exit 0); --require-oracle makes that exit 1. --report writes the evidence
//   { commit, timestamp, suite, executed, passed, failed, skipped, status, reason }; the per-fixture detail goes to --detail <file.json>.
//   CONFORMANCE_URL   the engine (default http://localhost:4328)
//   STOREFRONT_TOKEN  its Storefront access token (default events-engine-token, set by scripts/shopify-events/seed-engine.ts)
//   SHOPIFY_EVENTS_GIFT_CARD_CODE  sent where a fixture asks for @gift-card-code (Archway has no gift cards, so any text works)
// The engine must hold the catalogue of scripts/shopify-events/catalogue.ts, loaded by scripts/shopify-events/seed-engine.ts.
// Exit code 0 when every fixture matches or its differences are all listed, with a reason, in allowances.ts; 1 on any other difference, and on an
// allowance that no longer matches one (so the list shrinks as differences are fixed). A full run (no --area) checks the stale allowances too.
// A fixture whose differences are all allowed is counted as matching `with allowances`. A request the engine rejects is a difference, not a crash.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { conclude, makeEvidence, oracleState, parseFlags } from "../lib/evidence.ts";
import { listConformanceFixtures } from "../lib/oracle.ts";
import { compare, place, show } from "./lib/compare.ts";
import type { Diff } from "./lib/compare.ts";
import { Refs } from "./lib/refs.ts";
import { allowances } from "./allowances.ts";

const argv = process.argv.slice(2);
const flag = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const area = flag("--area");
const verbose = argv.includes("--verbose");
const flags = parseFlags(argv);
const detailFile = flag("--detail");
const base = process.env.CONFORMANCE_URL ?? "http://localhost:4328";
const token = process.env.STOREFRONT_TOKEN ?? "events-engine-token";
const dir = new URL("./fixtures/", import.meta.url);

type Fixture = { area: string; name: string; seq: number; flow?: string; op: string; path: string; query: string; variables: Record<string, unknown>; response: { data?: unknown; errors?: unknown; extensions?: unknown } };

async function send(path: string, query: string, variables?: Record<string, unknown>) {
  const res = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": token }, body: JSON.stringify({ query, variables: variables ?? {} }) });
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) as { data?: any; errors?: any; extensions?: unknown } }; }
  catch { return { status: res.status, body: { errors: [{ message: `not JSON: ${text.slice(0, 120)}` }] } as any }; }
}

const oracle = oracleState("conformance/events/fixtures");
if (flags.requireOracle && oracle.count === 0) {
  console.error(`ERROR: external oracle fixtures missing: ${oracle.problem}`);
  process.exit(conclude(makeEvidence("events", { passed: 0, failed: 0 }, oracle.problem), flags, true));
}
const fixtures = listConformanceFixtures(fileURLToPath(dir), "conformance/events/fixtures")
  .map(({ file, fullPath }) => ({ file, ...(JSON.parse(readFileSync(fullPath, "utf8")) as Fixture) }));
if (fixtures.length === 0) {
  const msg = "0 recorded events conformance fixtures present (set ARCHWAY_ORACLE_DIR to run private oracle suite)";
  console.log(`SKIPPED: ${msg}`);
  process.exit(conclude(makeEvidence("events", { passed: 0, failed: 0 }, msg), flags, flags.requireOracle));
}
const refs = new Refs((query, variables) => send(fixtures[0]?.path ?? "/api/2026-10/graphql.json", query, variables).then((r) => r.body), process.env.SHOPIFY_EVENTS_GIFT_CARD_CODE ?? "EVENTSGIFT0000000");

type Row = { file: string; area: string; op: string; diffs: Diff[]; allowed: Diff[]; status: number; note?: string };
const used = new Set<number>();
/** Splits a fixture's differences into those an allowance covers (by fixture number, field place and kind) and the rest. */
function allow(file: string, diffs: Diff[]) {
  const number = file.slice(0, 3);
  const rest: Diff[] = [];
  const allowed: Diff[] = [];
  for (const d of diffs) {
    const i = allowances.findIndex((a) => a.fixtures.includes(number) && a.place === place(d.path) && a.kind === d.kind);
    if (i < 0) rest.push(d); else { used.add(i); allowed.push(d); }
  }
  return { rest, allowed };
}
const rows: Row[] = [];
let noExtensions = 0;
let lastFlow: string | undefined;
for (const f of fixtures) {
  if (f.flow !== lastFlow) { refs.reset(); lastFlow = f.flow; }
  if (area && f.area !== area) continue;
  let diffs: Diff[] = [];
  let status = 0;
  let note: string | undefined;
  try {
    const variables = (await refs.resolve(f.variables)) as Record<string, unknown>;
    const got = await send(f.path, f.query, variables);
    status = got.status;
    refs.observe(got.body);
    const { extensions: _e, ...want } = f.response;
    const { extensions: _g, ...have } = got.body;
    diffs = compare(want, have, "");
    if (status !== 200) diffs.unshift({ path: "<http status>", kind: "value", expected: 200, actual: status });
    // The extensions block (query cost) is Shopify bookkeeping. It is counted, not compared.
    if (f.response.extensions && !got.body.extensions) noExtensions++;
  } catch (e) {
    note = (e as Error).message;
    diffs = [{ path: "<runner>", kind: "shape", expected: "a resolved request", actual: note }];
  }
  diffs = diffs.map((d) => ({ ...d, path: d.path.replace(/^\./, "") }));
  const { rest, allowed } = allow(f.file, diffs);
  diffs = rest;
  rows.push({ file: f.file, area: f.area, op: f.op, diffs, allowed, status, note });
  console.log(`${diffs.length ? "DIFF " : allowed.length ? "ALLOW" : "MATCH"} ${f.file.padEnd(58)} ${f.op.padEnd(28)} ${diffs.length ? `${diffs.length} difference(s)` : ""}`);
  if (verbose) for (const d of diffs.slice(0, 12)) console.log(`        ${d.kind.padEnd(14)} ${d.path}  shopify ${show(d.expected)}  archway ${show(d.actual)}`);
}

// Differences grouped by operation, field place (list indexes dropped) and kind.
const groups = new Map<string, { op: string; place: string; kind: string; count: number; files: Set<string>; example: Diff }>();
for (const r of rows) for (const d of r.diffs) {
  const key = `${r.op}|${place(d.path)}|${d.kind}`;
  const g = groups.get(key) ?? { op: r.op, place: place(d.path), kind: d.kind, count: 0, files: new Set(), example: d };
  g.count++; g.files.add(r.file); groups.set(key, g);
}
const matched = rows.filter((r) => !r.diffs.length).length;
const exact = rows.filter((r) => !r.diffs.length && !r.allowed.length).length;
const stale = area ? [] : allowances.flatMap((a, i) => (used.has(i) ? [] : [a]));
for (const a of stale) console.log(`STALE allowance (matches no difference; remove it): fixtures ${a.fixtures.join(",")}  ${a.kind}  ${a.place}`);
if (noExtensions) console.log(`\n${noExtensions} answers lack the extensions block (query cost) that Shopify sends; not counted as a difference.`);
const allowedCount = rows.reduce((n, r) => n + r.allowed.length, 0);
console.log(`\n${exact} of ${rows.length} fixtures match exactly, ${matched - exact} more differ only as allowances.ts says (${allowedCount} differences, each with a reason), ${rows.length - matched} differ without one (${[...groups.values()].reduce((n, g) => n + g.count, 0)} differences in ${groups.size} places) against ${base}`);
const byArea = new Map<string, { ok: number; total: number }>();
for (const r of rows) { const a = byArea.get(r.area) ?? { ok: 0, total: 0 }; a.total++; if (!r.diffs.length) a.ok++; byArea.set(r.area, a); }
console.log([...byArea].map(([a, v]) => `${a} ${v.ok}/${v.total}`).join("  "));
if (detailFile) {
  writeFileSync(detailFile, JSON.stringify({ base, matched, total: rows.length, rows: rows.map((r) => ({ file: r.file, area: r.area, op: r.op, status: r.status, differences: r.diffs, allowed: r.allowed })), groups: [...groups.values()].map((g) => ({ ...g, files: [...g.files] })) }, null, 1));
  console.log(`detail written to ${detailFile}`);
}
const ok = matched === rows.length && !stale.length;
const code = conclude(makeEvidence("events", { passed: ok ? rows.length : matched, failed: ok ? 0 : rows.length - matched + stale.length }, null), flags);
process.exit(ok ? code : 1);
