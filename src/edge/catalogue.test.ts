// docs/edge-cases.md is only worth reading if its proofs exist. This test reads the catalogue and checks every row against the repository.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";

const ROOT = new URL("../../", import.meta.url);
const doc = readFileSync(new URL("docs/edge-cases.md", ROOT), "utf8");

type Row = { id: string; scenario: string; shopify: string; ours: string; proof: string; status: string };
const rows: Row[] = doc.split("\n").filter((l) => /^\| [A-Z]+-\d+ \|/.test(l)).map((line) => {
  const cells = line.split("|").slice(1, -1).map((c) => c.trim());
  assert.equal(cells.length, 6, `six cells in: ${line.slice(0, 80)}`);
  const [id, scenario, shopify, ours, proof, status] = cells;
  return { id, scenario, shopify, ours, proof, status };
});

/** The test names a file declares, with template placeholders left as `${…}`. */
const namesIn = (file: string): string[] => {
  const text = readFileSync(new URL(file, ROOT), "utf8");
  return [...text.matchAll(/\b(?:test|it)(?:\.\w+)?\(\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/g)].map((m) => m[2].replace(/\\(["'`])/g, "$1"));
};
/** The scenario names of scripts/pressure.ts, which is run as `pnpm pressure` and has no test names. */
const scenarioNamesIn = (file: string): string[] => [...readFileSync(new URL(file, ROOT), "utf8").matchAll(/^\s*\["([\w-]+)", \(\) =>/gm)].map((m) => m[1]);
const resolveFile = (p: string) => [p, `src/${p}`].find((f) => existsSync(new URL(f, ROOT)));

describe("docs/edge-cases.md", () => {
  test("holds at least 120 scenarios with unique ids, in at least thirteen areas", () => {
    assert.ok(rows.length >= 120, `${rows.length} rows`);
    assert.equal(new Set(rows.map((r) => r.id)).size, rows.length, "ids are unique");
    const areas = new Set(rows.map((r) => r.id.split("-")[0]));
    assert.ok(areas.size >= 13, `areas: ${[...areas].join(" ")}`);
  });

  test("the header counts match the scenarios, areas and statuses", () => {
    const areas = new Set(rows.map(r => r.id.split("-")[0]));
    const counts = ["proven", "fixed", "gap"].map(status => rows.filter(r => r.status.startsWith(status)).length);
    const header = doc.match(/^(\d+) scenarios in (\d+) areas, .*Status counts: proven (\d+), fixed (\d+), gap (\d+)\.$/m);
    assert.ok(header);
    assert.deepEqual(header.slice(1).map(Number), [rows.length, areas.size, ...counts]);
    assert.equal(rows.find(r => r.id === "TAX-02")?.status, "proven");
  });

  test("every row states Shopify's behaviour, ours, a proof and a status", () => {
    for (const r of rows) {
      for (const [k, v] of Object.entries(r)) assert.ok(v.length > 1, `${r.id} has an empty ${k}`);
      assert.match(r.status, /^(proven|fixed: .+|gap \((high|medium|low)\): .+)$/, `${r.id} status`);
      assert.match(r.shopify, /https?:\/\/|unverified/, `${r.id} cites a Shopify page or says it is unverified`);
    }
  });

  test("only a gap may have no test, and every named test exists", () => {
    for (const r of rows) {
      if (r.proof === "none") { assert.match(r.status, /^gap/, `${r.id}: "none" is only for a gap`); continue; }
      for (const part of r.proof.split(/;\s+(?=[\w./-]+\.ts:)/)) {
        const at = part.search(/\.ts:/);
        assert.ok(at > 0, `${r.id}: proof "${part.slice(0, 60)}" is not file:test name`);
        const file = resolveFile(part.slice(0, at + 3));
        assert.ok(file, `${r.id}: no file ${part.slice(0, at + 3)}`);
        const wanted = part.slice(at + 4).trim().replace(/^["'`]|["'`]$/g, "");
        const names = file.endsWith(".test.ts") ? namesIn(file) : scenarioNamesIn(file);
        const head = wanted.replace(/\.\.\.$|…$/, "");
        const matches = (n: string) => n === wanted || n.startsWith(head) || (head.length >= 24 && n.includes(head))
          || (n.includes("${") && new RegExp(`^${n.split(/\$\{[^}]*\}/).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".+")}$`).test(wanted));
        const hit = names.some(matches);
        assert.ok(hit, `${r.id}: ${file} has no test named "${wanted}"`);
      }
    }
  });

  test("the scenarios the brief names are all in it", () => {
    const text = rows.map((r) => r.scenario.toLowerCase()).join("\n");
    for (const needle of [
      "oversell", "price", "stock change", "stacking", "sale", "minimum", "usage limit", "free shipping", "rounding", "zero-decimal", "100%", "zero-total",
      "partial refund", "over-refund", "partial fulfil", "restock", "dispute", "chargeback", "payment failed", "3ds", "duplicate", "out-of-order", "expiry",
      "deleted", "archived", "out of stock", "country", "po box", "tax-exempt", "gift card", "currency", "skip", "pause", "dunning", "erasure", "idempotent",
    ]) assert.ok(text.includes(needle), `no scenario mentions "${needle}"`);
  });
});
