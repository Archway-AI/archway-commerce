// Writes conformance/PROVENANCE.md: where every tracked file under conformance/ came from, with the evidence for each.
// Usage: node scripts/conformance-provenance.ts [--check]
// Offline: reads git history and file contents only. The two fixture generators are rerun in a temp folder and their output compared byte for byte.
// Each file takes the first group below that matches it (narrow groups come first); a file no group matches fails the run. --check fails when PROVENANCE.md is not what this run would write.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 });
const OUT = "conformance/PROVENANCE.md";

type Origin = "ours: script" | "ours: hand-written" | "ours: code or doc" | "third-party: MIT" | "recorded: mock.shop" | "derived: mock.shop" | "derived: Archway dev store" | "recorded: Archway dev store";
type Group = { id: string; match: (path: string) => boolean; origin: Origin; evidence: string; dependents: string; options: string };

const fixtureName = (p: string) => p.replace(/^conformance\/fixtures\//, "").replace(/\.json$/, "");
// Storefront fixtures that cases.json does not record: the gift-card ones are reproduced by build-gift-card-fixtures.py, the delivery ones are edited from the recorded cart session.
const GIFT_CARD_SCRIPT = ["Cart--2ae19a5263", "CartCreate--8b42c9b010", "CartGiftCardCodesUpdate--0ba493d352", "CartGiftCardCodesAdd--ef27580117", "CartGiftCardCodesUpdate--2fc4725078", "CartGiftCardCodesRemove--cb66ed5cba", "CartCreate--3dc36b2026"];
const SESSION_CART = ["Cart--f51045deb3", "CartBuyerIdentityUpdate--28d711b6e6"];


const GROUPS: Group[] = [
  { id: "G1 provenance", match: (p) => p === OUT, origin: "ours: code or doc", evidence: "Written by `scripts/conformance-provenance.ts`.", dependents: "none", options: "keep" },
  { id: "G2 runners, libs, docs", match: (p) => /\.(ts|mjs|py|md|sql)$/.test(p) && !p.includes("/fixtures/"), origin: "ours: code or doc", evidence: "Source code, SQL and docs of this repository. Some embed third-party query text: `conformance/events/documents.ts` has Hydrogen's `HydrogenCartFragment` (MIT); `conformance/customer-account/build-fixtures.py` embeds query documents copied from vercel/shop and Shopify/hydrogen (see G7).", dependents: "the runners are the dependents of the fixture groups", options: "keep" },
  { id: "G3 storefront cases list", match: (p) => p === "conformance/cases.json", origin: "ours: hand-written", evidence: "The case list `record.ts` sends (operation and variables). Handles and ids name mock.shop products.", dependents: "`conformance/record.ts`", options: "keep" },
  { id: "G3b storefront query corpus", match: (p) => p === "conformance/storefront-queries.json", origin: "third-party: MIT", evidence: "MIT-licensed GraphQL query documents from `vercel/shop` and `@shopify/hydrogen` (see `THIRD_PARTY_NOTICES.md`) paired with our request variables (`cases.json` handles and synthetic cart/line placeholders). Contains zero recorded responses, zero recorded cart IDs/keys, zero query cost blocks, and zero Shopify CDN URLs.", dependents: "`src/catalog/query-count.test.ts`, `src/checkout/wave-c-sql-guards.test.ts`, `src/http/document-cache.test.ts`, `src/http/query-budget.test.ts`, `src/http/query-plan.test.ts`, `load/requests.ts`, `scripts/bench*`, `scripts/verify-hydrogen/report.ts`", options: "keep" },
  { id: "G4 discovery and subscriptions fixtures", match: (p) => /^conformance\/(discovery|subscriptions)\/.*\.json$/.test(p), origin: "ours: hand-written", evidence: "Each file's `source` says hand-written from shopify.dev Storefront docs and checked against the group's `setup.sql`; values follow that SQL. The two `filters-collection*` files take filter id, label and input formats from a Shopify response quoted in a public forum post and the out-of-stock rule from events captures 003 and 019. Added in e103695e (\"hand-written Shopify-shape fixtures\") and b14999a7.", dependents: "`pnpm conformance:discovery`, `pnpm conformance:subscriptions`", options: "keep" },
  { id: "G5 ACP fixtures", match: (p) => p.startsWith("conformance/acp/fixtures/"), origin: "ours: hand-written", evidence: "Each file's `source` names the public ACP 2026-04-17 spec file it follows; bodies use `example.com` buyers and the seeded catalogue. Added in 3bf323b6.", dependents: "`pnpm conformance:acp`, `src/acp/acp.test.ts`", options: "keep" },
  { id: "G6 UCP fixtures", match: (p) => p.startsWith("conformance/ucp/fixtures/"), origin: "ours: hand-written", evidence: "Each file's `source` names the public ucp.dev 2026-08-25 or shopify.dev agents page it follows; bodies are subset matchers with `example.com` and `.test` values. Added in a430ed01, 3bf323b6, 9d369b87, b333b23e, 14aa365b.", dependents: "`pnpm conformance:ucp`, `src/ucp/ucp.test.ts`", options: "keep" },
  { id: "G6b reference cases", match: (p) => /^conformance\/reference\/cases\/.*\.json$/.test(p), origin: "ours: hand-written", evidence: "Each file's `source` says it was authored by Archway from public documentation shapes (shopify.dev Storefront, Admin and Webhooks pages); amounts are worked by hand and the HMAC values were computed with openssl from a made-up secret. No recorded Shopify response, id or domain.", dependents: "`node conformance/reference/run.ts`, `scripts/verify/suites/contract.ts`", options: "keep" },
  { id: "G7 customer-account fixtures", match: (p) => p.startsWith("conformance/customer-account/fixtures/"), origin: "ours: script", evidence: "Rerunning `conformance/customer-account/build-fixtures.py` offline reproduces all 23 files byte for byte (column Reproduced). Responses are hand-written (the script says no real customer was recorded; values like `shop.example`, Ada Lovelace). The `query` of 19 files is copied from vercel/shop or Shopify/hydrogen (`source` key): third-party text under the MIT License (for vercel/shop, per its upstream LICENSE read on 2026-12-14; see `THIRD_PARTY_NOTICES.md`).", dependents: "`pnpm conformance:customer-account`, `src/http/document-cache.test.ts`, `scripts/bench-graphql-documents.ts`", options: "keep" },
  { id: "G8 gift-card cart fixtures", match: (p) => GIFT_CARD_SCRIPT.includes(fixtureName(p)), origin: "ours: script", evidence: "Rerunning `conformance/cart/build-gift-card-fixtures.py` offline reproduces these 7 files byte for byte. Its header: hand-written in the 2026-10 schema's shape because mock.shop has no gift cards. Variant id is a mock.shop id the seed loads.", dependents: "`conformance/cart/flow.ts` (CI), `scripts/verify-hydrogen/proxy.test.ts`", options: "keep" },
  { id: "G9 delivery cart fixtures edited from the recorded session", match: (p) => SESSION_CART.includes(fixtureName(p)), origin: "derived: mock.shop", evidence: "Extracted to private companion repository `archway-commerce-oracle` (activated via `ARCHWAY_ORACLE_DIR`).", dependents: "`conformance/cart/flow.ts` when `ARCHWAY_ORACLE_DIR` is set", options: "extracted to private oracle" },
  { id: "G10 derived VariantSelectedOptions", match: (p) => p.startsWith("conformance/fixtures/") && "derived" in json(p), origin: "derived: mock.shop", evidence: "Extracted to private companion repository `archway-commerce-oracle` (activated via `ARCHWAY_ORACLE_DIR`).", dependents: "`pnpm conformance` when `ARCHWAY_ORACLE_DIR` is set", options: "extracted to private oracle" },
  { id: "G11 mock.shop recordings", match: (p) => p.startsWith("conformance/fixtures/"), origin: "recorded: mock.shop", evidence: "Extracted to private companion repository `archway-commerce-oracle` (activated via `ARCHWAY_ORACLE_DIR`).", dependents: "`pnpm conformance`, `conformance/cart/flow.ts`, `scripts/pilot-store/catalogue.ts` when `ARCHWAY_ORACLE_DIR` is set", options: "extracted to private oracle" },
  { id: "G12 events capture edited from capture 098", match: (p) => p === "conformance/events/fixtures/112-cart-gift-card--shipping-partial.json", origin: "derived: Archway dev store", evidence: "Extracted to private companion repository `archway-commerce-oracle` (activated via `ARCHWAY_ORACLE_DIR`).", dependents: "`pnpm conformance:events` when `ARCHWAY_ORACLE_DIR` is set", options: "extracted to private oracle" },
  { id: "G13 events captures", match: (p) => p.startsWith("conformance/events/fixtures/"), origin: "recorded: Archway dev store", evidence: "Extracted to private companion repository `archway-commerce-oracle` (activated via `ARCHWAY_ORACLE_DIR`).", dependents: "`pnpm conformance:events` when `ARCHWAY_ORACLE_DIR` is set", options: "extracted to private oracle" },
  { id: "G14 events seed images", match: (p) => p === "conformance/events/seed-images.json", origin: "recorded: Archway dev store", evidence: "Extracted to private companion repository `archway-commerce-oracle` (activated via `ARCHWAY_ORACLE_DIR`).", dependents: "`scripts/shopify-events/seed-engine.ts` when `ARCHWAY_ORACLE_DIR` is set", options: "extracted to private oracle" },
  { id: "G15 other hand-written fixtures", match: (p) => p === "conformance/events/subscriber-fixtures/orders-create.json" || p === "conformance/fulfillment/departures.json", origin: "ours: hand-written", evidence: "Small hand-written documents (an orders/create body with three fields; a departures manifest). No Shopify text, ids or domains.", dependents: "`src/events/order-delivery.test.ts`, `src/fulfillment/departures.test.ts`", options: "keep" },
];

const cache = new Map<string, any>();
function json(p: string) { if (!cache.has(p)) cache.set(p, JSON.parse(readFileSync(join(root, p), "utf8"))); return cache.get(p); }

// The commit that last added each path (git log is newest first).
const added = new Map<string, string>();
let commit = "";
for (const line of git("log", "--diff-filter=A", "--format=@@%h %ad", "--date=short", "--name-only", "--", "conformance").split("\n")) {
  if (line.startsWith("@@")) commit = line.slice(2);
  else if (line && !added.has(line)) added.set(line, commit);
}

// A squashed export has one root commit that adds every file, so its log no longer says which commit added each one. The PROVENANCE.md in that same
// root commit does. A row there counts only if it names a commit this repository lacks. A full history gets no exception here, because its root
// commit has no PROVENANCE.md. Later commits cannot change what the root recorded.
function has(object: string): boolean {
  try { execFileSync("git", ["cat-file", "-e", object], { cwd: root, stdio: "ignore" }); return true; } catch { return false; }
}
const recorded = new Map<string, Map<string, string>>();
function recordedAtRoot(hash: string): Map<string, string> {
  let known = recorded.get(hash);
  if (known) return known;
  recorded.set(hash, known = new Map());
  // The raw commit, not rev-list: a shallow clone hides the parents of its oldest commit from rev-list.
  const isRoot = !/^parent /m.test(git("cat-file", "commit", hash).split("\n\n", 1)[0]);
  if (!isRoot || !has(`${hash}:${OUT}`)) return known;
  for (const [, path, cell, sha] of git("show", `${hash}:${OUT}`).matchAll(/^\| `([^`]+)` \| \S+ \| (([0-9a-f]{7,40}) \d{4}-\d{2}-\d{2}) \|/gm)) {
    if (!has(`${sha}^{commit}`)) known.set(`conformance/${path}`, cell);
  }
  return known;
}
function addedIn(p: string): string {
  const own = added.get(p);
  if (own === undefined) return "not committed";
  return recordedAtRoot(own.split(" ")[0]).get(p) ?? own;
}

// Reruns a generator in a temp folder with an empty output folder, so only files it writes can match and the repository is never touched.
function reproduced(script: string, outDir: string): Set<string> {
  const tmp = mkdtempSync(join(tmpdir(), "provenance-"));
  try {
    const copy = join(tmp, script);
    cpSync(join(root, script), copy, { recursive: true });
    mkdirSync(join(tmp, outDir), { recursive: true });
    execFileSync("python3", ["-I", copy], { cwd: tmp, stdio: "ignore" });
    return new Set(readdirSync(join(tmp, outDir)).filter((f) => readFileSync(join(tmp, outDir, f)).equals(readFileSync(join(root, outDir, f)))).map((f) => `${outDir}/${f}`));
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
const same = new Set([...reproduced("conformance/cart/build-gift-card-fixtures.py", "conformance/fixtures"), ...reproduced("conformance/customer-account/build-fixtures.py", "conformance/customer-account/fixtures")]);

const cases: { op: string; variables: unknown }[] = json("conformance/cases.json");
const caseNames = new Set(cases.map((c) => `${c.op}--${createHash("sha256").update(JSON.stringify(c.variables)).digest("hex").slice(0, 10)}`));
const ids = (s: string) => new Set(s.match(/gid:\/\/shopify\/Product\/\d+/g) ?? []);
const caseIds = new Set([...caseNames].flatMap((n) => { try { return [...ids(readFileSync(join(root, `conformance/fixtures/${n}.json`), "utf8"))]; } catch { return []; } }));

function markers(p: string): string {
  if (p === OUT) return "";
  const text = readFileSync(join(root, p), "utf8");
  const m: string[] = [];
  if (p.startsWith("conformance/fixtures/") && caseNames.has(fixtureName(p))) m.push("cases.json hash");
  if (text.includes("mock-shop-production-media")) m.push("mock.shop CDN");
  else if (text.includes("mock.shop")) m.push("mock.shop text");
  if (p.startsWith("conformance/fixtures/") && m.length === 0 && [...ids(text)].some((i) => caseIds.has(i))) m.push("mock.shop product id");
  if (/cdn\.shopify\.com\/s\/files\//.test(text)) m.push("store CDN");
  if (/"path": "\/api\/2026-07\//.test(text)) m.push("path 2026-07");
  if (p.endsWith(".json") && text.includes('"requestedQueryCost"')) m.push("Shopify query cost");
  if (/"pagedFrom"/.test(text)) m.push("pagedFrom");
  if (same.has(p)) m.push("Reproduced");
  return m.join(", ");
}

const files = git("ls-files", "conformance").split("\n").filter(Boolean);
if (!files.includes(OUT)) files.push(OUT);
files.sort();
const rows = files.map((p) => {
  const hits = GROUPS.filter((g) => g.match(p));
  if (hits.length === 0) throw new Error(`${p} matches no group`);
  return { p, g: hits[0], c: p === OUT ? "this file" : addedIn(p), m: markers(p) };
});

// Each claim in a group's evidence that a check can make, checked here.
const fail: string[] = [];
for (const r of rows) {
  if (r.g.origin === "ours: script" && !r.m.includes("Reproduced")) fail.push(`${r.p}: group says script output but the generator does not reproduce it`);
  if (r.g.id.startsWith("G11") && !/cases\.json hash|mock\.shop|path 2026-07|pagedFrom|Shopify query cost/.test(r.m)) fail.push(`${r.p}: no mock.shop marker`);
  if (r.g.id.startsWith("G13") && !json(r.p).source?.includes("dev store")) fail.push(`${r.p}: source is not the dev store`);
  if (r.g.origin.startsWith("ours:") && r.m.includes("Shopify query cost")) fail.push(`${r.p}: ${r.g.origin} but carries a Shopify query cost, the mark of a recorded answer`);
  if (r.g.origin.startsWith("ours: hand") && /mock\.shop CDN|store CDN/.test(r.m)) fail.push(`${r.p}: hand-written but holds a recorded CDN URL`);
}
if (fail.length) { console.error(fail.join("\n")); process.exit(1); }

const count = (f: (r: (typeof rows)[number]) => boolean) => rows.filter(f).length;
const byOrigin = [...new Set(GROUPS.map((g) => g.origin))].map((o) => `| ${o} | ${count((r) => r.g.origin === o)} |`);
const md = [
  "# Provenance of conformance/",
  "",
  `Written by \`node scripts/conformance-provenance.ts\` from git history and file contents (offline). ${rows.length} files. Each file takes the first group, in the order below, that matches it; the script fails on a file no group matches.`,
  "",
  "A commit alone is not evidence here. Each group names the script that writes it, the `source` the files carry, or the content that shows where they came from. \"Reproduced\" means the generator, rerun in a temp folder, writes the identical bytes.",
  "",
  "[docs/data-provenance.md](../docs/data-provenance.md) classifies these files by license and lists the checks to make before redistribution.",
  "",
  "| Origin | Files |",
  "| --- | ---: |",
  ...byOrigin,
  "",
  "## Groups",
  "",
  ...GROUPS.flatMap((g) => [`### ${g.id} (${count((r) => r.g === g)} ${count((r) => r.g === g) === 1 ? "file" : "files"}): ${g.origin}`, "", `- Evidence: ${g.evidence}`, `- Depends on it: ${g.dependents}`, `- Public export: ${g.options}`, ""]),
  "## Files",
  "",
  "Commit is the one that added the file (short hash, date). Markers are what the content shows.",
  "",
  "| File | Group | Added in | Markers |",
  "| --- | --- | --- | --- |",
  ...rows.map((r) => `| \`${r.p.replace(/^conformance\//, "")}\` | ${r.g.id.split(" ")[0]} | ${r.c} | ${r.m} |`),
  "",
].join("\n");

if (process.argv.includes("--check")) {
  if (readFileSync(join(root, OUT), "utf8") !== md) { console.error(`${OUT} is stale: run node scripts/conformance-provenance.ts`); process.exit(1); }
} else writeFileSync(join(root, OUT), md);
console.log(GROUPS.map((g) => `${g.id}: ${count((r) => r.g === g)}`).join("\n"));
