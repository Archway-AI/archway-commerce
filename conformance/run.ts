// Replays every recorded non-cart Storefront request against a running server and compares with Shopify's response.
// Usage: pnpm conformance   (server on CONFORMANCE_URL, default http://localhost:4318)
// Every fixture is replayed at the one supported API version (src/http/api-version.ts), whatever version it was recorded at: the responses did not differ.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFORMANCE_MARKETS, expectedInMarket } from "./lib/country.ts";
import { firstDiff, firstShapeDiff, show } from "./lib/diff.ts";
import { restoreSourceImageUrls } from "./lib/image-urls.ts";
import { conclude, gitCommit, makeEvidence, oracleState, parseFlags, type Flags } from "./lib/evidence.ts";
import { listConformanceFixtures, loadStorefrontQueries } from "./lib/oracle.ts";
import { POLICY_ALLOWANCE_FILES, POLICY_ALLOWANCE_REASONS, withPolicyBodyAllowance } from "./lib/policy-allowance.ts";
import { atSupportedVersion } from "../src/http/api-version.ts";

export type OracleMode = "required-complete" | "required" | "optional";

export type ConformanceManifest = {
  schema: "archway.conformance-manifest/v1";
  suite: "storefront";
  commit: string | null;
  expectedFixtureCount: number;
  executedCount: number;
  exactMatches: number;
  shapeOnly: number;
  policyAllowances: number;
  failures: number;
  skips: number;
  oracleMode: OracleMode;
  missingFixtures: string[];
  failedFixtures: string[];
  shapeOnlyFixtures: string[];
  policyAllowanceFixtures: string[];
};

export type RunnerFlags = Flags & {
  requireCompleteCorpus: boolean;
  manifest: string | undefined;
};

function isTruthyEnvFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

export function parseRunnerFlags(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): RunnerFlags {
  const base = parseFlags(argv);
  let manifest: string | undefined;
  const at = argv.indexOf("--manifest");
  if (at >= 0) {
    manifest = argv[at + 1]?.trim();
    if (!manifest || manifest.startsWith("--")) throw new Error("--manifest needs a file path");
  }
  const inline = argv.find((a) => a.startsWith("--manifest="));
  if (inline !== undefined) {
    manifest = inline.slice("--manifest=".length).trim();
    if (!manifest) throw new Error("--manifest needs a file path");
  }
  const requireCompleteCorpus = argv.includes("--require-complete-corpus")
    || argv.includes("--strict-oracle")
    || isTruthyEnvFlag(env.CONFORMANCE_REQUIRE_COMPLETE)
    || isTruthyEnvFlag(env.ARCHWAY_RELEASE_QUALIFICATION);
  return {
    ...base,
    requireOracle: base.requireOracle || requireCompleteCorpus,
    requireCompleteCorpus,
    manifest,
  };
}

export function expectedNonCartFixtureFiles(): string[] {
  return loadStorefrontQueries()
    .filter((entry) => !entry.op.startsWith("Cart"))
    .map((entry) => entry.file)
    .sort((a, b) => a.localeCompare(b));
}

export function buildConformanceManifest(input: {
  commit: string | null;
  expectedFixtures: readonly string[];
  executedFixtures: readonly string[];
  exactMatches: number;
  shapeOnlyFixtures: readonly string[];
  failedFixtures: readonly string[];
  policyAllowanceFixtures: readonly string[];
  oracleMode: OracleMode;
}): ConformanceManifest {
  const executedSet = new Set(input.executedFixtures);
  const missingFixtures = [...input.expectedFixtures].filter((file) => !executedSet.has(file)).sort((a, b) => a.localeCompare(b));
  const failedFixtures = [...input.failedFixtures].sort((a, b) => a.localeCompare(b));
  const shapeOnlyFixtures = [...input.shapeOnlyFixtures].sort((a, b) => a.localeCompare(b));
  const policyAllowanceFixtures = [...input.policyAllowanceFixtures].sort((a, b) => a.localeCompare(b));
  return {
    schema: "archway.conformance-manifest/v1",
    suite: "storefront",
    commit: input.commit,
    expectedFixtureCount: input.expectedFixtures.length,
    executedCount: input.executedFixtures.length,
    exactMatches: input.exactMatches,
    shapeOnly: shapeOnlyFixtures.length,
    policyAllowances: policyAllowanceFixtures.length,
    failures: failedFixtures.length,
    skips: missingFixtures.length,
    oracleMode: input.oracleMode,
    missingFixtures,
    failedFixtures,
    shapeOnlyFixtures,
    policyAllowanceFixtures,
  };
}

function writeManifest(path: string | undefined, manifest: ConformanceManifest): void {
  if (!path) return;
  const full = resolve(path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, `${JSON.stringify(manifest, null, 2)}\n`);
}

const base = process.env.CONFORMANCE_URL ?? `http://localhost:${process.env.PORT ?? 4318}`;
const token = process.env.STOREFRONT_TOKEN ?? "prototype-not-a-secret";
const dir = new URL("./fixtures/", import.meta.url);

// CONFORMANCE_COUNTRY=CA|GB replays the same recorded requests as a shopper in that country (the recordings were made with country US). Prices then
// differ from the recording by design: each recorded price is turned into the money that country's market must answer with (conformance/lib/country.ts,
// the markets scripts/seed-markets.ts makes), and the answer is compared with that exactly, so a missing or empty field, a wrong currency or a wrong
// amount fails. The shop's own payment settings are exempt: they name the shop's currency.
const country = process.env.CONFORMANCE_COUNTRY?.toUpperCase();
const countryMarket = country && country !== "US" ? CONFORMANCE_MARKETS[country] : undefined;
if (country && country !== "US" && !countryMarket) throw new Error(`No market is known for country ${country}; add it to conformance/lib/country.ts`);
const marketCurrency = countryMarket?.currency;
/** Every currency code a response carries on a price, with where it was found, leaving out the shop's payment settings. */
function currencies(value: unknown, path = "data", found: { path: string; code: string }[] = []) {
  if (Array.isArray(value)) value.forEach((v, i) => currencies(v, `${path}[${i}]`, found));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (k === "paymentSettings") continue;
      if (k === "currencyCode" && typeof v === "string") found.push({ path: `${path}.${k}`, code: v });
      else currencies(v, `${path}.${k}`, found);
    }
  }
  return found;
}

// `pagedFrom`: the variable is a cursor from the recorded first page. A cursor only works on the server that issued it, so the harness
// replays that first page and sends our own cursor (the value at `path` in our response) instead.
type Fixture = {
  op: string; path: string; query: string; variables: Record<string, unknown>;
  pagedFrom?: { fixture: string; variable: string; path: string };
  response: { data?: unknown; errors?: unknown; extensions?: unknown };
};

// Where mock.shop does not do what Shopify documents, only the shape can match. Each reason is listed at the end of the run.
const MOCK_SHOP_SHAPE_ONLY: ((file: string, f: Fixture) => string | undefined)[] = [
  (_file, f) => ((f.op === "searchProducts" || f.op === "searchFacets") && f.variables?.query === "*"
    ? "mock.shop returns nothing for query \"*\", while Archway returns every active product" : undefined),
  (_file, f) => (f.variables?.filters || f.variables?.productFilters
    ? "mock.shop ignores product filters (any filter returns the unfiltered list), while Archway filters" : undefined),
  (file) => (SOLD_OUT_IN_PREDICTIVE.has(file)
    ? "mock.shop ignores unavailableProducts and lists a sold-out product under HIDE, while Archway hides it" : undefined),
];
// Recorded with unavailableProducts HIDE, yet the list holds a sold-out product (hood: the clay hoodie; sun: one pair of sunglasses).
const SOLD_OUT_IN_PREDICTIVE = new Set(["PredictiveSearch--233af8b9fc.json", "PredictiveSearch--7ba9e94907.json"]);
// Fields where mock.shop answers less than the real Shopify store did when conformance/events captured it (111 real Storefront 2026-10 answers).
// The real capture wins, so the engine answers like Shopify and these fields are left out of both sides here. Nothing else on those fixtures is relaxed.
//   trackingParameters: mock.shop sends null; Shopify sends "_pos=1&_psid=...&_psq=...&_ss=e" on every predictive hit.
//   variantsCount:      mock.shop sends null; Shopify sends the count.
//   filters:            mock.shop sends [] when a shop has set no filters; Shopify sends Availability and Price (a store's default).
const MOCK_SHOP_GAPS = new Set(["trackingParameters", "variantsCount"]);
const MOCK_SHOP_EMPTY_WHEN_RECORDED = new Set(["filters", "productFilters"]);
function withoutMockShopGaps(want: unknown, got: unknown): [unknown, unknown] {
  const dropGaps = (v: unknown): unknown => Array.isArray(v) ? v.map(dropGaps)
    : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([k]) => !MOCK_SHOP_GAPS.has(k)).map(([k, x]) => [k, dropGaps(x)])) : v;
  const pair = (w: unknown, g: unknown): [unknown, unknown] => {
    if (Array.isArray(w) && Array.isArray(g)) { const pairs = w.map((x, i) => pair(x, g[i])); return [pairs.map((x) => x[0]), g.length === w.length ? pairs.map((x) => x[1]) : g]; }
    if (w && g && typeof w === "object" && typeof g === "object" && !Array.isArray(w) && !Array.isArray(g)) {
      const wo: Record<string, unknown> = { ...(w as object) };
      const go: Record<string, unknown> = { ...(g as object) };
      for (const key of Object.keys(wo)) {
        if (MOCK_SHOP_EMPTY_WHEN_RECORDED.has(key) && Array.isArray(wo[key]) && !(wo[key] as unknown[]).length) { delete wo[key]; delete go[key]; continue; }
        [wo[key], go[key]] = pair(wo[key], go[key]);
      }
      return [wo, go];
    }
    return [w, g];
  };
  return pair(dropGaps(want), dropGaps(got));
}
const shapeOnlyReason = (file: string, f: Fixture) => MOCK_SHOP_SHAPE_ONLY.map((rule) => rule(file, f)).find(Boolean);

async function runMain(): Promise<number> {
  // --require-oracle: the release gate. Exit 1 unless the external oracle holds fixtures; --require-complete-corpus also requires every expected fixture.
  // --report <file> writes the evidence JSON; --manifest <file> writes the deterministic conformance manifest summary.
  const flags = parseRunnerFlags(process.argv.slice(2));
  const oracleMode: OracleMode = flags.requireCompleteCorpus ? "required-complete" : flags.requireOracle ? "required" : "optional";
  const expectedFixtures = expectedNonCartFixtureFiles();
  const commit = gitCommit();
  const oracle = oracleState("conformance/fixtures");
  if (flags.requireOracle && oracle.count === 0) {
    const manifest = buildConformanceManifest({
      commit,
      expectedFixtures,
      executedFixtures: [],
      exactMatches: 0,
      shapeOnlyFixtures: [],
      failedFixtures: [],
      policyAllowanceFixtures: [],
      oracleMode,
    });
    writeManifest(flags.manifest, manifest);
    console.error(`ERROR: external oracle fixtures missing: ${oracle.problem}`);
    return conclude(makeEvidence("storefront", { passed: 0, failed: 0, skipped: manifest.skips }, oracle.problem), flags, true);
  }
  const entries = listConformanceFixtures(fileURLToPath(dir), "conformance/fixtures");
  const entryByFile = new Map(entries.map((e) => [e.file, e.fullPath]));
  const files = entries.map((e) => e.file);
  const load = (file: string) => {
    const fullPath = entryByFile.get(file);
    if (!fullPath) throw new Error(`Missing fixture ${file}; set ARCHWAY_ORACLE_DIR to the private oracle checkout`);
    return JSON.parse(readFileSync(fullPath, "utf8")) as Fixture;
  };
  let restored = 0;

  // Our response to a fixture's request, with the paging cursor taken from our own first page.
  const replays = new Map<string, Promise<Fixture["response"]>>();
  function replay(file: string): Promise<Fixture["response"]> {
    let hit = replays.get(file);
    if (!hit) replays.set(file, (hit = (async () => {
      const fixture = load(file);
      const variables = { ...fixture.variables };
      if (country && typeof variables.country === "string") variables.country = country;
      if (fixture.pagedFrom) {
        const first = (await replay(fixture.pagedFrom.fixture)) as unknown;
        variables[fixture.pagedFrom.variable] = fixture.pagedFrom.path.split(".").reduce<any>((v, key) => v?.[key], first);
      }
      const res = await fetch(base + atSupportedVersion(fixture.path), {
        method: "POST",
        headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": token },
        body: JSON.stringify({ query: fixture.query, variables }),
      });
      // The only normalisation: a stored Cloudinary image URL goes back to its mock.shop source URL (conformance/lib/image-urls.ts).
      const normalised = restoreSourceImageUrls((await res.json()) as Fixture["response"]);
      restored += normalised.replaced;
      return normalised.value;
    })()));
    return hit;
  }

  let failed = 0;
  let ran = 0;
  let exactMatches = 0;
  const executedFixtures: string[] = [];
  const failedFixtures: string[] = [];
  const shapeOnlyFixtures: string[] = [];
  const policyAllowanceFixtures: string[] = [];
  const shapeReasons = new Map<string, number>();
  const policyReasons = new Set<string>();
  for (const file of files) {
    const fixture = load(file);
    if (fixture.op.startsWith("Cart")) continue;
    ran++;
    executedFixtures.push(file);
    const reason = shapeOnlyReason(file, fixture);
    const shapeOnly = reason !== undefined;
    if (reason) shapeReasons.set(reason, (shapeReasons.get(reason) ?? 0) + 1);
    let outcome: string;
    let passedThis = false;
    let policyAllowanceApplied = false;
    try {
      const actual = await replay(file);
      const { extensions: _e1, ...want } = fixture.response;
      const { extensions: _e2, ...got } = actual;
      // Owner ruling 12 Dec: option 2. The getShopPolicies policy bodies only: four named sanitizer differences applied to the recording.
      const allowance = withPolicyBodyAllowance(file, want);
      policyAllowanceApplied = allowance.applied.length > 0;
      for (const appliedReason of allowance.applied) policyReasons.add(appliedReason);
      const [wantNow, gotNow] = withoutMockShopGaps(allowance.want, got);
      const wantHere = countryMarket ? expectedInMarket(wantNow, countryMarket) : wantNow;
      let diff = shapeOnly ? firstShapeDiff(wantHere, gotNow) : firstDiff(wantHere, gotNow);
      if (!diff && fixture.op === "searchProducts" && shapeOnlyReason(file, fixture) && Number(fixture.variables.first) > 0) {
        const edges = ((got.data as any)?.search?.edges ?? []) as unknown[];
        if (!edges.length) diff = { path: "data.search.edges.length", expected: "at least 1 product", actual: 0 };
      }
      if (!diff && marketCurrency) {
        const wrong = currencies(got.data).find((c) => c.code !== marketCurrency);
        if (wrong) diff = { path: wrong.path, expected: marketCurrency, actual: wrong.code };
      }
      outcome = diff ? `FAIL  ${diff.path}  expected ${show(diff.expected)}  actual ${show(diff.actual)}` : "PASS";
      if (diff) {
        failed++;
        failedFixtures.push(file);
      } else {
        passedThis = true;
      }
    } catch (e) {
      failed++;
      failedFixtures.push(file);
      outcome = `FAIL  request error: ${(e as Error).message}`;
    }
    if (passedThis) {
      if (shapeOnly) shapeOnlyFixtures.push(file);
      else if (policyAllowanceApplied) policyAllowanceFixtures.push(file);
      else exactMatches++;
    }
    const tags = `${shapeOnly ? "[shape] " : ""}${policyAllowanceApplied || POLICY_ALLOWANCE_FILES.has(file) ? "[policy-allowance] " : ""}`;
    console.log(`${fixture.op.padEnd(34)} ${file.padEnd(46)} ${tags}${outcome}`);
  }

  const manifest = buildConformanceManifest({
    commit,
    expectedFixtures,
    executedFixtures,
    exactMatches,
    shapeOnlyFixtures,
    failedFixtures,
    policyAllowanceFixtures,
    oracleMode,
  });
  writeManifest(flags.manifest, manifest);

  if (ran === 0) {
    const msg = "0 recorded non-cart Storefront fixtures present (set ARCHWAY_ORACLE_DIR to run private oracle suite)";
    console.log(`SKIPPED: ${msg}`);
    return conclude(makeEvidence("storefront", { passed: 0, failed: 0, skipped: manifest.skips }, msg), flags, flags.requireOracle);
  }
  for (const [reason, n] of shapeReasons) console.log(`shape-only (${n}): ${reason}`);
  for (const reason of policyReasons) console.log(`policy-body allowance (getShopPolicies, owner ruling 12 Dec): ${POLICY_ALLOWANCE_REASONS[reason]}`);
  if (country) console.log(`\ncountry ${country}: every price is in ${marketCurrency}`);
  console.log(
    `\n${ran - failed} passed (${exactMatches} exact, ${shapeOnlyFixtures.length} shape-only, ${policyAllowanceFixtures.length} policy-allowance), ${failed} failed, ${manifest.skips} skipped (${ran}/${manifest.expectedFixtureCount} non-cart fixtures against ${base}, ${restored} Cloudinary image URLs mapped back to their source URL)`,
  );

  if (flags.requireCompleteCorpus && manifest.missingFixtures.length > 0) {
    const sample = manifest.missingFixtures.slice(0, 5).join(", ");
    const suffix = manifest.missingFixtures.length > 5 ? `, and ${manifest.missingFixtures.length - 5} more` : "";
    const incompleteReason = `incomplete Storefront oracle corpus: executed ${manifest.executedCount}/${manifest.expectedFixtureCount}, missing ${manifest.missingFixtures.length} expected fixture(s) (${sample}${suffix})`;
    console.error(`ERROR: ${incompleteReason}`);
    return conclude(
      { ...makeEvidence("storefront", { passed: ran - failed, failed, skipped: manifest.skips }, incompleteReason), status: "FAIL" },
      flags,
    );
  }
  return conclude(makeEvidence("storefront", { passed: ran - failed, failed, skipped: manifest.skips }, null), flags);
}

if (import.meta.main) {
  process.exit(await runMain());
}
