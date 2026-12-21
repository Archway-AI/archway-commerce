// PR #91 round 4 review P1-1 and P1-2, acceptance: on the synthetic export plus the canary export, the anonymized copy imports every record kind the
// raw copy imports (the import step exits 0), and the oracle's catalog part gives the same difference rows for both. Needs DATABASE_URL (it creates
// and drops its own databases, like pnpm verify oracle); skipped without it. The raw copy is generated here: never a real export.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { anonymizeMain, serialize } from "./anonymize.ts";
import { canaryExport } from "./canary.ts";
import { parseOracle, runOracle } from "./cli.ts";
import { scratchBase } from "./paths.ts";
import { writeSynthetic } from "./synthetic.ts";

const url = process.env.DATABASE_URL;

describe("fidelity: the anonymized copy imports and compares like the raw copy", { skip: url ? false : "needs DATABASE_URL" }, () => {
  const base = mkdtempSync(join(scratchBase(), "fidelity-"));
  after(() => rmSync(base, { recursive: true, force: true }));
  const raw = join(base, "raw"), anon = join(base, "anon");
  writeSynthetic(raw);
  // The engine refuses collection sort order RELEVANCE (an engine gap, in REPORT.md); the canary keeps it to test the anonymizer, this copy does not.
  writeFileSync(join(raw, "canary.jsonl"), serialize(canaryExport().files.find((f) => f.name === "bulk.jsonl")!).replace('"sortOrder":"RELEVANCE"', '"sortOrder":"MANUAL"'));
  const runs: Record<"raw" | "anon", { verdict: any; items: any[]; rows: any[] }> = {} as any;
  test("both copies run through the catalog part", { timeout: 15 * 60_000 }, async () => {
    assert.equal(anonymizeMain(["--in", raw, "--out", anon]), 0);
    // Each run has its own run id, so its own databases and output directory: the two copies run at once.
    await Promise.all((["raw", "anon"] as const).map(async (which) => {
      const out = join(base, `out-${which}`);
      const opts = parseOracle(["--catalog", "--fixtures", which === "raw" ? raw : anon, "--out", out]);
      await runOracle(opts as Exclude<typeof opts, "help">, process.env, { generatedRaw: which === "raw" });
      const read = (f: string) => JSON.parse(readFileSync(join(out, f), "utf8"));
      runs[which] = { verdict: read("VERDICT.json"), items: read("oracle-catalog-import.json").items, rows: read("oracle-catalog.json").differences };
    }));
  });
  test("the import step exits 0 for the anonymized copy", () => {
    const status = runs.anon.verdict.steps.find((s: any) => /import the fixtures/.test(s.name))?.status;
    console.log(`[fidelity] raw copy errors: ${JSON.stringify(runs.raw.items.filter((i) => i.action === "error").map((i) => `${i.kind} ${i.ref}: ${String(i.detail ?? i.error ?? "").slice(0, 120)}`))}`);
    console.log(`[fidelity] anonymized copy errors: ${JSON.stringify(runs.anon.items.filter((i) => i.action === "error" || i.action === "fail").map((i) => `${i.kind} ${i.ref}: ${String(i.detail ?? i.error ?? i.message ?? "").slice(0, 160)}`))}`);
    console.log(`[fidelity] actions: ${[...new Set(runs.anon.items.map((i) => i.action))].join(", ")}`);
    assert.equal(status, "pass");
  });
  test("every record kind the raw copy imports, the anonymized copy imports, as often", () => {
    const tally = (items: any[]) => { const t: Record<string, number> = {}; for (const i of items) { const k = `${i.kind}: ${i.action}`; t[k] = (t[k] ?? 0) + 1; } return t; };
    const kinds = new Set(runs.raw.items.map((i) => i.kind));
    for (const kind of ["page", "blog", "article", "menu", "metaobjectDefinition", "metaobject", "redirect", "collection"]) assert.ok(kinds.has(kind), `the raw copy has a ${kind}`);
    // An unknown record type is skipped under its own name, which the anonymized copy tokenizes.
    const known = (t: Record<string, number>) => Object.fromEntries(Object.entries(t).filter(([k]) => !/^(TEXT_|Widget)/.test(k)));
    const a = known(tally(runs.anon.items)), r = known(tally(runs.raw.items));
    for (const [k, n] of Object.entries(r)) {
      if (k.endsWith(": error")) assert.ok((a[k] ?? 0) <= n, `${k}: no new errors`);
      else assert.ok((a[k] ?? 0) >= n, `${k}: ${a[k] ?? 0} in the anonymized copy, ${n} in the raw copy`);
    }
    for (const k of Object.keys(a)) if (k.endsWith(": error")) assert.ok((r[k] ?? 0) >= a[k], `${k}: an error only the anonymized copy has`);
    for (const kind of ["page", "blog", "article", "menu", "metaobjectDefinition", "metaobject", "redirect", "collection"]) assert.equal(a[`${kind}: create`], r[`${kind}: create`], kind);
  });
  test("the catalog part gives identical difference rows (smart collections on a price and a part of a title included)", () => {
    // A row names a metafield value only by its digest, and a text value is a token in the anonymized copy: compare the rows without the digests.
    const plain = (rows: any[]) => JSON.parse(JSON.stringify(rows).replace(/value sha256:[0-9a-f]{8}/g, "value"));
    assert.deepEqual(plain(runs.anon.rows), plain(runs.raw.rows));
  });
});
