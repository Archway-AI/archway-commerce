// The money oracle's ledger rule step (db/0723 rules) passes after importing one paid order through the anonymizer and the oracle. Needs DATABASE_URL (it
// creates and drops its own databases, like pnpm verify oracle); skipped without it. Split from fidelity.test.ts so the two run in separate test processes.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Verdict } from "../verdict.ts";
import { anonymizeMain, serialize } from "./anonymize.ts";
import { oracleMain } from "./cli.ts";
import { scratchBase } from "./paths.ts";

const url = process.env.DATABASE_URL;

test("money oracle passes the ledger rule check after importing a paid order", { skip: url ? false : "needs DATABASE_URL", timeout: 15 * 60_000 }, async (t) => {
  const base = mkdtempSync(join(scratchBase(), "ledger-oracle-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const anon = join(base, "anon"), out = join(base, "verify");
  const orderId = "gid://shopify/Order/1";
  const price = { shopMoney: { amount: "10.00", currencyCode: "USD" } };
  writeFileSync(join(base, "bulk.jsonl"), serialize({ name: "bulk.jsonl", format: "jsonl", records: [
    { id: orderId, name: "#1", processedAt: "2025-01-01T00:00:00Z", currencyCode: "USD", displayFinancialStatus: "PAID", totalPriceSet: price, netPaymentSet: price, currentTotalPriceSet: price },
    { id: "gid://shopify/LineItem/1", __parentId: orderId, title: "Fixture item", quantity: 1, originalUnitPriceSet: price, requiresShipping: false },
  ] }));
  assert.equal(anonymizeMain(["--in", base, "--out", anon]), 0);

  const code = await oracleMain(["--money", "--fixtures", anon, "--out", out], process.env);
  const verdict: Verdict = JSON.parse(readFileSync(join(out, "VERDICT.json"), "utf8"));
  const ledger = verdict.steps.find((step) => step.name.startsWith("money: ledger rules"));
  assert.equal(ledger?.status, "pass", ledger?.reason ?? "ledger step did not run");
  assert.equal(code, 0);
});
