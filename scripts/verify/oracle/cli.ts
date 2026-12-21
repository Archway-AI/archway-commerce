// pnpm verify oracle --money|--analytics|--catalog|--customers [--fixtures <anon-dir>] [--shop-tz <iana>] [--out <dir>] [--keep-db] [--verbose]
// pnpm verify oracle --self-test [--out <dir>]
//
// Shadow replay: each part loads the ANONYMIZED fixtures into its own throwaway database through the engine's importer (scripts/import-shopify/cli.ts
// against src/server.ts, the path a merchant's import takes), then compares what the engine says with what Shopify said in the same export
// (part.ts, model.ts). Built on the verify runner: databases from db-lifecycle.ts (commerce_t_verify_oracle_<runid>_<part>, dropped at the end),
// steps run and logged by run.ts, VERDICT.json and REPORT.md written by verdict.ts. REPORT.md holds tokens and numbers only.
//
//   --money      every order's total, tax, discount, shipping, refunded, net payment and current total, penny for penny; scripts/check-invariants.sql;
//                base.cm_money_rule_rows(null, null) when the database has it (it arrives with PR #54): 0 rows, else that part is skipped and the run incomplete
//   --analytics  gross, net and total sales per day and per month (GET /reports/sales) against the same figures computed from the export's rows
//   --catalog    products, variants and metafields, then collection filters through the Storefront GraphQL endpoint against a filter over the export
//   --customers  orders count, total spent, tags, consent and addresses per customer; then an erasure through the engine, which must change no money
//                and no report number; then the invariants again
//   --self-test  no database: the synthetic export, anonymized, must keep every number, and the comparison must report a planted one-cent difference
//                as exactly one row
//
// Exit codes: 0 pass; 1 fail or incomplete (fixtures missing, a part skipped, nothing compared); 2 usage error or refusal.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import pg from "pg";
import { checkTarget, databaseName, dropDatabases, leftoverPrefixes, serverVersion } from "../db-lifecycle.ts";
import { freePort, Runner, type Context, type Step } from "../run.ts";
import { redact, type Env } from "../safety.ts";
import { invariants, resetDatabase } from "../suites/steps.ts";
import { exitCodeOf, overallOf, renderReport, type StepResult, type Verdict } from "../verdict.ts";
import { anonymizeMain, businessFacts, readExport, verifyFixtures } from "./anonymize.ts";
import { bucketSales, catalogOf, compareMoney, compareSales, loadExport, salesEvents, shopifyMoney, type Difference, type MoneyFacts } from "./model.ts";
import { defaultFixtureRoot, outsideGit, REPO } from "./paths.ts";
import { seedOracleShop } from "./seed.ts";
import { synthesize, writeSynthetic } from "./synthetic.ts";
import { engineAt, runPart as comparePart, type PartResult } from "./part.ts";

export const ORACLE_PARTS = ["money", "analytics", "catalog", "customers"] as const;
export type OraclePart = (typeof ORACLE_PARTS)[number];
export type OracleOptions = { parts: OraclePart[]; selfTest: boolean; fixtures: string; shopTz?: string; out?: string; keepDb: boolean; verbose: boolean };

export const ORACLE_USAGE = `Usage: pnpm verify oracle --money|--analytics|--catalog|--customers [--fixtures <anon-dir>] [--shop-tz <iana>] [--out <dir>] [--keep-db] [--verbose]
       pnpm verify oracle --self-test [--out <dir>]`;

export class OracleUsageError extends Error {}

export function parseOracle(argv: string[]): OracleOptions | "help" {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, strict: true, allowPositionals: false, options: {
      money: { type: "boolean" }, analytics: { type: "boolean" }, catalog: { type: "boolean" }, customers: { type: "boolean" }, "self-test": { type: "boolean" },
      fixtures: { type: "string" }, "shop-tz": { type: "string" }, out: { type: "string" }, "keep-db": { type: "boolean" }, verbose: { type: "boolean" }, help: { type: "boolean", short: "h" },
    } }));
  } catch (error) { throw new OracleUsageError((error as Error).message); }
  if (values.help) return "help";
  const parts = ORACLE_PARTS.filter((p) => values[p]);
  if (!parts.length && !values["self-test"]) throw new OracleUsageError("name a part (--money, --analytics, --catalog, --customers) or --self-test");
  if (parts.length && values["self-test"]) throw new OracleUsageError("--self-test runs alone");
  if (values["shop-tz"] !== undefined) {
    try { new Intl.DateTimeFormat("en", { timeZone: values["shop-tz"] }); } catch { throw new OracleUsageError(`--shop-tz ${values["shop-tz"]} is not an IANA timezone`); }
  }
  return { parts, selfTest: !!values["self-test"], fixtures: resolve(values.fixtures ?? join(defaultFixtureRoot(), "anon")), shopTz: values["shop-tz"], out: values.out, keepDb: !!values["keep-db"], verbose: !!values.verbose };
}

const SUITE = "oracle";
const result = (name: string, status: StepResult["status"], reason?: string, durationMs = 0): StepResult => ({ suite: SUITE, name, command: "", exitCode: null, durationMs, status, reason, required: true });

/** Runs `fn` in this process as one step: pass when it returns, fail with its message when it throws. */
async function inProcess(name: string, fn: () => Promise<string | void> | string | void): Promise<StepResult> {
  const started = Date.now();
  try {
    const note = await fn();
    const r = result(name, "pass", note || undefined, Date.now() - started);
    console.log(`[verify] oracle | ${name}: pass${note ? `: ${note}` : ""}`);
    return r;
  } catch (error) {
    const r = result(name, "fail", redact((error as Error).message), Date.now() - started);
    console.log(`[verify] oracle | ${name}: fail: ${r.reason}`);
    return r;
  }
}

// ---- self-test -----------------------------------------------------------------------------------

/** The money the synthetic generator computed by hand, in the oracle's fields: what a perfect engine would answer. */
export function handMoney(): Map<string, MoneyFacts> {
  return new Map(synthesize().priced.map((p) => [p.name, { total: p.total, tax: p.tax, discount: p.discount, shipping: p.shipping,
    shipping_net: p.shipping - (p.included ? p.shippingTax : 0), refunded: p.refunded, net_payment: p.netPayment, current_total: p.current }]));
}

function assertOneRow(rows: Difference[], key: string, field: string): string {
  if (rows.length !== 1 || rows[0].key !== key || rows[0].field !== field || rows[0].difference !== 1) throw new Error(`expected exactly one row (${key}, ${field}, difference 1), got ${rows.length}: ${JSON.stringify(rows.slice(0, 3))}`);
  return `reported ${key} ${field}: shopify ${rows[0].shopify}, engine ${rows[0].engine}, difference 1`;
}

async function selfTest(out: string): Promise<StepResult[]> {
  const dir = join(out, "self-test");
  const raw = join(dir, "raw"), anon = join(dir, "anon");
  const steps: StepResult[] = [];
  steps.push(await inProcess("write the synthetic export", () => { writeSynthetic(raw); return `${synthesize().priced.length} orders`; }));
  steps.push(await inProcess("pnpm verify anonymize on it (leak scan clean)", () => {
    const code = anonymizeMain(["--in", raw, "--out", anon]);
    if (code !== 0) throw new Error(`pnpm verify anonymize exited ${code}`);
  }));
  steps.push(await inProcess("the oracle's gate accepts the output (MANIFEST.json, sha256, clean report, version) and refuses the raw export", () => {
    const ok = verifyFixtures(anon), refused = verifyFixtures(raw);
    if (!ok.ok) throw new Error(ok.reason);
    if (refused.ok) throw new Error("the gate accepted the raw export");
    return "accepted the anonymized output, refused the raw export";
  }));
  steps.push(await inProcess("every money, quantity, date, currency, id and SKU unchanged by anonymization", () => {
    const before = businessFacts(readExport(raw).files.flatMap((f) => f.records)), after = businessFacts(readExport(anon).files.flatMap((f) => f.records));
    const changed = before.filter((v, i) => after[i] !== v).length;
    if (changed || before.length !== after.length) throw new Error(`${changed} of ${before.length} values changed (${after.length} after)`);
    return `${before.length} values compared`;
  }));
  const hand = handMoney();
  steps.push(await inProcess("money: Shopify's numbers in the anonymized export equal the generator's hand arithmetic (0 rows)", () => {
    const rows = compareMoney(shopifyMoney(loadExport(anon)), hand);
    if (rows.length) throw new Error(`${rows.length} rows: ${JSON.stringify(rows.slice(0, 3))}`);
    return `${hand.size} orders, 0 rows`;
  }));
  steps.push(await inProcess("money: a planted one-cent difference is reported as exactly that row", () => {
    const planted = new Map(hand);
    planted.set("#1003", { ...planted.get("#1003")!, total: planted.get("#1003")!.total! + 1 });
    return assertOneRow(compareMoney(shopifyMoney(loadExport(anon)), planted), "#1003", "total");
  }));
  steps.push(await inProcess("analytics: a planted one-cent difference is reported as exactly that row", () => {
    const x = loadExport(anon);
    const tz = String(x.shop?.ianaTimezone ?? "UTC");
    const day = bucketSales(salesEvents(x), "day", tz);
    const same = compareSales("day", day, bucketSales(salesEvents(loadExport(raw)), "day", tz));
    if (same.length) throw new Error(`raw and anonymized exports disagree on ${same.length} day figures`);
    const first = [...day.keys()].sort()[0];
    const planted = new Map(day);
    planted.set(first, { ...day.get(first)!, gross_sales: day.get(first)!.gross_sales + 1 });
    return assertOneRow(compareSales("day", day, planted), `day ${first}`, "gross_sales");
  }));
  return steps;
}

// ---- the parts -----------------------------------------------------------------------------------

/** Whether the database has the ledger rule function PR #54 adds. */
async function hasLedgerRules(url: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query<{ ok: boolean }>("select exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'base' and p.proname = 'cm_money_rule_rows') as ok");
    return rows[0].ok;
  } finally { await client.end(); }
}

async function ledgerRuleRows(url: string): Promise<number> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try { return (await client.query("select * from base.cm_money_rule_rows(null, null)")).rowCount ?? 0; } finally { await client.end(); }
}

async function runPart(part: OraclePart, opts: OracleOptions, ctx: Context, results: StepResult[]): Promise<void> {
  const runner = new Runner(ctx, opts.verbose);
  const step = async (s: Step) => { const r = await runner.run(s); results.push(r); return r; };
  const { url } = ctx.db(part);
  try {
    const reset = await step(resetDatabase(ctx, part));
    if (reset.status !== "pass") return;
    const x = loadExport(opts.fixtures);
    const tz = opts.shopTz ?? String(x.shop?.ianaTimezone ?? "UTC");
    let shop: Awaited<ReturnType<typeof seedOracleShop>> | undefined;
    const seeded = await inProcess(`${part}: seed an empty shop (${String(x.shop?.currencyCode ?? "USD")}, ${tz})`, async () => { shop = await seedOracleShop(url, { currency: String(x.shop?.currencyCode ?? "USD"), timezone: tz }); });
    results.push(seeded);
    if (!shop) return;
    const port = await ctx.port();
    const engine = `http://127.0.0.1:${port}`;
    const served = await step({ kind: "service", name: `${part}: engine (src/server.ts)`, command: ["node", "src/server.ts"], env: { DATABASE_URL: url, PORT: String(port), ARCHWAY_PUBLIC_URL: engine }, ready: `${engine}/health`, gate: true });
    if (served.status !== "pass") return;
    const bulk = x.bulkFiles.flatMap((f) => ["--bulk", join(opts.fixtures, f)]);
    await step({
      kind: "run", name: `${part}: import the fixtures (scripts/import-shopify/cli.ts)`, timeoutMs: 30 * 60_000,
      command: ["node", "scripts/import-shopify/cli.ts", "import", "--url", engine, "--org", shop.orgId, ...bulk, "--by", "pnpm verify oracle", "--report", join(ctx.out, `oracle-${part}-import`)],
      env: { ARCHWAY_ADMIN_TOKEN: shop.adminKey },
    });
    // The comparisons run in this process, which holds the shop's keys. The import child gets the admin key in ARCHWAY_ADMIN_TOKEN, its documented
    // input (scripts/import-shopify/cli.ts); it is a key of this run's throwaway shop, and no key is written to a file or a log.
    const api = engineAt(engine, shop.orgId, shop.adminKey, shop.storefrontToken);
    const compare = async (name: string, p: PartResult["part"]) => results.push(await inProcess(name, async () => {
      const r = await comparePart(p as Parameters<typeof comparePart>[0], x, api, tz);
      writeFileSync(join(ctx.out, `oracle-${p}.json`), JSON.stringify(r, null, 2) + "\n");
      const summary = `compared ${r.compared}, ${r.differences.length} difference(s) (oracle-${p}.json)`;
      if (r.differences.length) throw new Error(summary);
      return summary;
    }));
    if (part === "money") {
      await compare("money: every order against Shopify's numbers", "money");
      await step(invariants(ctx, part));
      if (await hasLedgerRules(url)) {
        results.push(await inProcess("money: ledger rules (base.cm_money_rule_rows) return 0 rows", async () => { const n = await ledgerRuleRows(url); if (n) throw new Error(`${n} rows`); }));
      } else {
        results.push(result("money: ledger rules (base.cm_money_rule_rows)", "skipped", "ledger rules not present (base.cm_money_rule_rows arrives with PR #54)"));
      }
    } else if (part === "analytics") {
      await compare("analytics: sales per day and month against the export", "analytics");
    } else if (part === "catalog") {
      await compare("catalog: products, metafields and storefront filters against the export", "catalog");
      const bundles = catalogOf(x).products.filter((p) => p.bundle).length;
      if (bundles) results.push(result("catalog: bundles", "skipped", `${bundles} bundle product(s) in the export; src/importer/bulk.ts reads no bundle components (productVariantComponents), so bundles cannot be compared`));
    } else {
      await compare("customers: orders count, total spent, tags, consent, addresses", "customers");
      await compare("customers: erase one through the engine; money and reports unchanged", "erase");
      await step(invariants(ctx, part));
    }
  } finally {
    await runner.stopAll();
  }
}

/** A part that compared nothing proves nothing: its step becomes a skipped required step, so the run is incomplete. */
function zeroCounts(out: string, results: StepResult[]): StepResult[] {
  const extra: StepResult[] = [];
  for (const p of ["money", "analytics", "catalog", "customers", "erase"]) {
    const file = join(out, `oracle-${p}.json`);
    if (!existsSync(file)) continue;
    const r = JSON.parse(readFileSync(file, "utf8")) as PartResult;
    if (r.compared === 0 && !results.some((s) => s.name === `${p}: nothing compared`)) extra.push(result(`${p}: nothing compared`, "skipped", `the comparison counted 0 (${r.notes.join("; ") || "empty export"})`));
  }
  return extra;
}

const cell = (v: unknown) => String(v ?? "-").replaceAll("|", "\\|").replaceAll("\n", " ");

/** The differences section appended to REPORT.md: tokens and numbers only, at most 200 rows per part (all of them are in oracle-<part>.json). */
function differencesSection(out: string): string {
  const lines: string[] = [];
  for (const p of ["money", "analytics", "catalog", "customers", "erase"]) {
    const file = join(out, `oracle-${p}.json`);
    if (!existsSync(file)) continue;
    const r = JSON.parse(readFileSync(file, "utf8")) as PartResult;
    lines.push("", `## Oracle ${p}: ${r.differences.length} difference(s) in ${r.compared} compared`, "", ...r.notes.map((n) => `- ${n}`));
    if (!r.differences.length) continue;
    const fields = Object.entries(Object.groupBy(r.differences, (d) => d.field)).map(([f, rows]) => `${f} ${rows!.length}`).join(", ");
    lines.push("", `By field: ${fields}.`, "", "| Key | Field | Shopify | Engine | Difference |", "| --- | --- | --- | --- | --- |",
      ...r.differences.slice(0, 200).map((d) => `| ${cell(d.key)} | ${cell(d.field)} | ${cell(d.shopify)} | ${cell(d.engine)} | ${cell(d.difference)} |`));
    if (r.differences.length > 200) lines.push("", `${r.differences.length - 200} more rows in oracle-${p}.json.`);
  }
  return lines.join("\n");
}

/**
 * The log tails REPORT.md shows for failed steps: every failed step's but the import's. The importer quotes the fixture values it refuses, and the
 * report may travel; its log stays in logs/ next to the report.
 */
export function reportTails(results: StepResult[], tail: (log: string) => string): Map<string, string> {
  return new Map(results.filter((s) => s.status === "fail" && s.log && !/import the fixtures/.test(s.name)).map((s) => [s.log!, tail(s.log!)]));
}

/**
 * `generatedRaw` is for fidelity.test.ts only: it runs the oracle on a raw copy that test generated itself (synthetic and canary data, never a real
 * export) to compare it with the anonymized copy. No command-line flag reaches it.
 */
export async function runOracle(opts: OracleOptions, env: Env, internal: { generatedRaw?: boolean } = {}): Promise<number> {
  const runid = [...randomBytes(8)].map((b) => (b % 36).toString(36)).join("");
  const target = outsideGit(opts.out ?? join(homedir(), "verify-out", runid));
  if (!target.ok) { console.error(target.reason); return 2; }
  const out = target.path;
  // Fixtures that are present must pass the gate before anything is created: no output directory, no database.
  if (!opts.selfTest && !internal.generatedRaw && existsSync(opts.fixtures)) {
    const gate = verifyFixtures(opts.fixtures);
    if (!gate.ok) { console.error(gate.reason); return 2; }
  }
  mkdirSync(out, { recursive: true });
  const startedAt = new Date().toISOString();
  const results: StepResult[] = [];
  const created = new Set<string>();
  const dropped: string[] = [];

  if (opts.selfTest) {
    results.push(...(await selfTest(out)));
  } else if (!existsSync(opts.fixtures)) {
    results.push(result("fixtures", "skipped", `no anonymized fixtures at ${opts.fixtures}; run pnpm verify anonymize first (docs/verification-oracle.md)`));
  } else {
    // The gate already passed above, before the output directory was created.
    const check = checkTarget(env.DATABASE_URL, databaseName(SUITE, runid, "money"));
    const reachable = check.ok && (await serverVersion(env.DATABASE_URL));
    if (!check.ok || !reachable) {
      results.push(result("database", "skipped", `cannot run here: ${check.ok ? "the Postgres server in DATABASE_URL cannot be reached" : check.reason}`));
    } else {
      const ctx: Context = {
        repo: REPO, out, runid, suite: SUITE, env, options: { baseRef: "origin/m1/v1", chromium: "" }, port: freePort,
        db: (part) => { const name = databaseName(SUITE, runid, part); const t = checkTarget(env.DATABASE_URL, name); if (!t.ok) throw new Error(`database ${name}: ${t.reason}`); created.add(name); return { name, url: t.url }; },
      };
      let interrupted = false;
      const stop = () => { interrupted = true; console.error("\n[verify] oracle: interrupted; dropping this run's databases"); };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      try {
        for (const part of opts.parts) {
          if (interrupted) break;
          await runPart(part, opts, ctx, results);
        }
      } finally {
        if (!opts.keepDb) {
          try {
            const prefixes = leftoverPrefixes(env.DATABASE_URL!, databaseName(SUITE, runid));
            dropped.push(...(await dropDatabases(env.DATABASE_URL!, prefixes)), ...(await dropDatabases(env.DATABASE_URL!, prefixes)));
          } catch (error) { console.error(`[verify] could not drop the oracle databases: ${redact((error as Error).message)}`); }
        }
      }
      if (interrupted) results.push(result("interrupted", "fail", "stopped by a signal"));
    }
  }
  results.push(...zeroCounts(out, results));
  const overall = overallOf(results);
  const verdict: Verdict = {
    schema: 1, suite: SUITE, runid, startedAt, finishedAt: new Date().toISOString(), git: gitState(), node: process.versions.node,
    postgres: (await serverVersion(env.DATABASE_URL)) ?? null, databases: { created: [...created], dropped, kept: opts.keepDb }, steps: results, overall, exitCode: exitCodeOf(overall),
  };
  writeFileSync(join(out, "VERDICT.json"), redact(JSON.stringify(verdict, null, 2)) + "\n");
  const tails = reportTails(results, (log) => tailOf(join(out, log)));
  writeFileSync(join(out, "REPORT.md"), redact(renderReport(verdict, tails) + differencesSection(out) + "\n"));
  console.log(`\n[verify] oracle: ${verdict.overall.toUpperCase()} (exit ${verdict.exitCode}). ${join(out, "VERDICT.json")} and REPORT.md`);
  return verdict.exitCode;
}

function tailOf(path: string): string {
  try { return readFileSync(path, "utf8").trimEnd().split("\n").slice(-60).join("\n"); } catch { return ""; }
}

function gitState(): { sha: string; dirty: boolean } {
  try {
    const quiet = { cwd: REPO, encoding: "utf8" as const, stdio: ["ignore", "pipe", "ignore"] as ["ignore", "pipe", "ignore"] };
    return { sha: execFileSync("git", ["rev-parse", "HEAD"], quiet).trim(), dirty: execFileSync("git", ["status", "--porcelain"], quiet).trim().length > 0 };
  } catch { return { sha: "unknown", dirty: true }; }
}

export async function oracleMain(argv: string[], env: Env): Promise<number> {
  let opts;
  try { opts = parseOracle(argv); } catch (error) {
    if (!(error instanceof OracleUsageError)) throw error;
    console.error(`${error.message}\n${ORACLE_USAGE}`);
    return 2;
  }
  if (opts === "help") { console.log(ORACLE_USAGE); return 0; }
  return runOracle(opts, env);
}

