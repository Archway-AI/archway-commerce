// Offline unit and integration tests for the 10,000-SKU Shopify migration benchmark CLI.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  canonicalCustomerToDraft,
  canonicalOrderToDraft,
  parseCanonicalNdjsonLine,
} from "../../src/importer/canonical-ndjson.ts";
import { emptyDrafts } from "../../src/importer/model.ts";
import { readProductsCsv } from "../../src/importer/shopify-csv.ts";
import {
  computeLatencySummary,
  formatJsonReport,
  formatMarkdownReport,
  generateShopifyDataset,
  parseAndAuditDataset,
  parseCliArgs,
  runMigrationBenchmark,
} from "./benchmark.ts";

const BENCHMARK_SCRIPT = fileURLToPath(new URL("./benchmark.ts", import.meta.url));

test("generateShopifyDataset is 100% deterministic for the same seed and varies across seeds", () => {
  const first = generateShopifyDataset({ skus: 75, orders: 24, seed: 424242 });
  const second = generateShopifyDataset({ skus: 75, orders: 24, seed: 424242 });
  const different = generateShopifyDataset({ skus: 75, orders: 24, seed: 424243 });

  assert.equal(first.catalogCsv, second.catalogCsv);
  assert.equal(first.canonicalNdjson, second.canonicalNdjson);
  assert.equal(first.catalogChecksum, second.catalogChecksum);
  assert.equal(first.historyChecksum, second.historyChecksum);
  assert.equal(first.expectedSkus, 75);
  assert.equal(first.expectedOrders, 24);
  assert.equal(first.expectedCustomers, 12);

  assert.notEqual(first.catalogChecksum, different.catalogChecksum);
  assert.notEqual(first.historyChecksum, different.historyChecksum);
});

test("generated Shopify CSV and canonical NDJSON validate cleanly against Archway's real importer parsers", () => {
  const dataset = generateShopifyDataset({ skus: 60, orders: 24, seed: 20261001, currency: "CAD" });

  // 1. Validate Products CSV against real src/importer/shopify-csv.ts readProductsCsv.
  const drafts = emptyDrafts();
  readProductsCsv(dataset.catalogCsv, "CAD", drafts);
  assert.deepEqual(drafts.errors, []);
  assert.equal(drafts.products.length, dataset.expectedProducts);
  const realSkuCount = drafts.products.reduce((sum, p) => sum + p.variants.length, 0);
  assert.equal(realSkuCount, 60);

  const importedCollections = drafts.extra.filter((entry) => entry.kind === "collection");
  assert.equal(importedCollections.length, dataset.expectedCollections);

  // 2. Validate Canonical NDJSON against real src/importer/canonical-ndjson.ts parsers.
  const lines = dataset.canonicalNdjson.trim().split("\n");
  assert.equal(lines.length, dataset.expectedCustomers + dataset.expectedOrders);

  let customers = 0;
  let orders = 0;
  for (let i = 0; i < lines.length; i++) {
    const parsed = parseCanonicalNdjsonLine(lines[i]!, i + 1);
    assert.equal(parsed.ok, true, parsed.ok ? undefined : parsed.error.message);
    if (!parsed.ok) continue;
    if (parsed.record.entity_type === "customer") {
      customers++;
      const draft = canonicalCustomerToDraft(parsed.record);
      assert.ok(draft.email.endsWith("@bench.example"));
    } else {
      orders++;
      const draft = canonicalOrderToDraft(parsed.record, "CAD");
      assert.deepEqual(draft.warnings, []);
    }
  }
  assert.equal(customers, dataset.expectedCustomers);
  assert.equal(orders, dataset.expectedOrders);
});

test("parseAndAuditDataset accounts for exact SKU counts, edge cases, unsupported fields, and detects unknown CSV columns", () => {
  const dataset = generateShopifyDataset({ skus: 48, orders: 24, seed: 20261001 });
  const audit = parseAndAuditDataset(dataset);

  assert.deepEqual(audit.errors, []);
  assert.equal(audit.parsedSkus, 48);
  assert.equal(audit.parsedProducts, dataset.expectedProducts);
  assert.equal(audit.parsedCustomers, dataset.expectedCustomers);
  assert.equal(audit.parsedOrders, 24);
  assert.equal(audit.parsedCatalogChecksum, dataset.catalogChecksum);
  assert.equal(audit.parsedHistoryChecksum, dataset.historyChecksum);
  assert.equal(audit.parsedInventoryUnits, dataset.expectedInventoryUnits);
  assert.equal(audit.parsedCatalogValueMinor, dataset.expectedCatalogValueMinor);
  assert.equal(audit.parsedOrdersTotalMinor, dataset.expectedOrdersTotalMinor);
  assert.equal(audit.parsedRefundedTotalMinor, dataset.expectedRefundedTotalMinor);

  // Verify intentional edge cases were generated.
  assert.ok(dataset.edgeCases.utf8Products > 0);
  assert.ok(dataset.edgeCases.multiOptionProducts > 0);
  assert.ok(dataset.edgeCases.zeroInventorySkus > 0);
  assert.ok(dataset.edgeCases.nonTaxableSkus > 0);
  assert.ok(dataset.edgeCases.partiallyRefundedOrders > 0);
  assert.ok(dataset.edgeCases.fullyRefundedOrders > 0);

  // Verify compatibility diff reports supported, conditional, and unsupported fields with accurate affected counts.
  const { compatibility } = audit;
  assert.equal(
    compatibility.totalFieldsInspected,
    compatibility.supportedFieldCount + compatibility.conditionalFieldCount + compatibility.unsupportedFieldCount,
  );
  assert.ok(compatibility.supportedFieldCount >= 25);
  assert.ok(compatibility.conditionalFieldCount >= 4);
  assert.ok(compatibility.unsupportedFieldCount >= 6);

  const byField = new Map(
    [...compatibility.conditionalFields, ...compatibility.unsupportedFields].map((entry) => [entry.field, entry]),
  );
  assert.equal(byField.get("Theme Liquid Template Suffix")?.status, "unsupported");
  assert.ok((byField.get("Theme Liquid Template Suffix")?.affectedRows ?? 0) > 0);
  assert.equal(byField.get("POS Location Register ID")?.status, "unsupported");
  assert.ok((byField.get("POS Location Register ID")?.affectedRows ?? 0) > 0);
  assert.equal(byField.get("B2B Company Catalog Price")?.status, "unsupported");
  assert.ok((byField.get("B2B Company Catalog Price")?.affectedRows ?? 0) > 0);
  assert.equal(byField.get("Customer Password Hash")?.status, "conditional");
  assert.equal(byField.get("Customer Password Hash")?.affectedRows, dataset.expectedCustomers);
  assert.equal(byField.get("Variant Fulfillment Service")?.status, "conditional");
  assert.equal(byField.get("Variant Fulfillment Service")?.affectedRows, 9);

  // Inject an unexpected custom CSV column and verify it is flagged unsupported instead of silently ignored.
  const mutatedCsv = dataset.catalogCsv
    .split("\r\n")
    .map((line, idx) => (!line ? line : idx === 0 ? `${line},Custom ERP Slot` : `${line},slot-1`))
    .join("\r\n");
  const mutatedAudit = parseAndAuditDataset({ ...dataset, catalogCsv: mutatedCsv });
  const customCol = mutatedAudit.compatibility.unsupportedFields.find((entry) => entry.field === "Custom ERP Slot");
  assert.ok(customCol, "unmapped CSV column must appear in unsupportedFields");
  assert.equal(customCol.affectedRows, 48);
});

test("dry-run benchmark executes over loopback HTTP with zero silent drops, matching SHA-256 checksums, and clean Markdown/JSON output", async () => {
  const report = await runMigrationBenchmark({
    skus: 120,
    orders: 30,
    batchSize: 40,
    mode: "dry-run",
    seed: 99,
  });

  assert.equal(report.schemaVersion, "archway.migration-benchmark.v1");
  assert.equal(report.mode, "dry-run");
  assert.equal(report.integrity.passed, true);
  assert.equal(report.integrity.sourceSkus, 120);
  assert.equal(report.integrity.importedSkus, 120);
  assert.equal(report.integrity.skuDelta, 0);
  assert.equal(report.integrity.silentDrops, 0);
  assert.equal(report.integrity.errorCount, 0);
  assert.equal(report.integrity.catalogChecksumMatch, true);
  assert.equal(report.integrity.historyChecksumMatch, true);
  assert.ok(report.timing.batchLatencyMs.batchCount >= 4);
  assert.ok(report.timing.batchLatencyMs.p95Ms >= report.timing.batchLatencyMs.p50Ms);
  assert.ok(report.timing.importSkusPerSec > 0);
  assert.equal(report.timing.underFiveMinutes, true);

  const md = formatMarkdownReport(report);
  assert.match(md, /^# Shopify to Archway migration benchmark/m);
  assert.match(md, /## Performance/);
  assert.match(md, /## Dataset and integrity verification/);
  assert.match(md, /## Compatibility and unsupported-field diff/);
  assert.match(md, /Theme Liquid Template Suffix/);
  assert.match(md, /POS Location Register ID/);
  assert.match(md, /Silent drops \/ errors \| 0 \/ 0 \| 0 \/ 0 \| PASS/);
  assert.doesNotMatch(md, /[\u2013\u2014]/, "no en or em dashes in Markdown report");

  const json = JSON.parse(formatJsonReport(report)) as typeof report;
  assert.equal(json.integrity.importedSkus, 120);
  assert.equal(json.integrity.catalogChecksum, report.integrity.catalogChecksum);

  const catalogOnly = await runMigrationBenchmark({ skus: 10, orders: 0, batchSize: 5, mode: "dry-run" });
  assert.equal(catalogOnly.integrity.passed, true);
  assert.equal(catalogOnly.integrity.importedSkus, 10);
  assert.equal(catalogOnly.integrity.importedOrders, 0);
  assert.equal(catalogOnly.integrity.importedCustomers, 0);
});

test("live mode imports against a simulated Archway Admin API and fails closed on HTTP errors, 202 approvals, and rejected records", async (t) => {
  const orgId = "00000000-0000-4000-8000-000000000001";
  const base = `/admin/v1/orgs/${orgId}`;
  let mode: "ok" | "ready-503" | "product-202" | "product-500" | "ndjson-rejected" | "sku-drift" = "ok";
  let productCalls = 0;
  let ndjsonCalls = 0;

  const server = createServer(async (req, res) => {
    const rawUrl = req.url ?? "/";
    const pathname = rawUrl.split("?")[0] ?? "/";
    res.setHeader("content-type", "application/json");

    if (req.method === "GET" && pathname === "/ready") {
      if (mode === "ready-503") {
        res.writeHead(503).end(JSON.stringify({ error: "database unavailable" }));
        return;
      }
      res.writeHead(200).end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.headers.authorization !== "Bearer cmk_live_test_key") {
      res.writeHead(401).end(JSON.stringify({ error: "unauthorized" }));
      return;
    }

    const body = await text(req);

    if (req.method === "POST" && pathname === `${base}/products`) {
      productCalls++;
      if (mode === "product-202") {
        res.writeHead(202).end(JSON.stringify({ requestId: "req_1" }));
        return;
      }
      if (mode === "product-500") {
        res.writeHead(500).end(JSON.stringify({ error: "internal failure" }));
        return;
      }
      const parsed = JSON.parse(body) as {
        handle: string;
        variants: { sku: string; priceMinor: number; taxable: boolean }[];
      };
      const variants = parsed.variants.map((v, idx) =>
        mode === "sku-drift" && idx === 0
          ? { ...v, priceMinor: v.priceMinor + 1 }
          : v,
      );
      res.writeHead(201).end(JSON.stringify({ product: { handle: parsed.handle, variants } }));
      return;
    }

    if (req.method === "POST" && pathname === `${base}/import/canonical-ndjson`) {
      ndjsonCalls++;
      const lines = body.trim().split("\n").filter(Boolean);
      if (mode === "ndjson-rejected") {
        res.writeHead(200).end(JSON.stringify({
          dryRun: false,
          accepted: lines.length - 1,
          created: lines.length - 1,
          updated: 0,
          unchanged: 0,
          skippedStale: 0,
          skippedDeleted: 0,
          rejected: 1,
          errors: [{ line: 1, kind: "order", ref: "7000001", message: "invalid currency" }],
        }));
        return;
      }
      res.writeHead(200).end(JSON.stringify({
        dryRun: false,
        accepted: lines.length,
        created: lines.length,
        updated: 0,
        unchanged: 0,
        skippedStale: 0,
        skippedDeleted: 0,
        rejected: 0,
        errors: [],
      }));
      return;
    }

    res.writeHead(404).end(JSON.stringify({ error: `unexpected ${req.method} ${pathname}` }));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const apiUrl = `http://127.0.0.1:${address.port}`;

  // 1. Happy path live import
  const okReport = await runMigrationBenchmark({
    skus: 25,
    orders: 10,
    batchSize: 10,
    concurrency: 4,
    mode: "live",
    apiUrl,
    orgId,
    ownerKey: "cmk_live_test_key",
  });
  assert.equal(okReport.mode, "live");
  assert.equal(okReport.integrity.passed, true);
  assert.equal(okReport.integrity.importedSkus, 25);
  assert.equal(okReport.integrity.importedOrders, 10);
  assert.ok(productCalls > 0);
  assert.ok(ndjsonCalls >= 2);

  // 2. Missing owner key fails closed before any HTTP call
  await assert.rejects(
    () => runMigrationBenchmark({ skus: 5, orders: 2, mode: "live", apiUrl, orgId, ownerKey: "" }),
    /ARCHWAY_OWNER_KEY/,
  );

  // 3. /ready HTTP 503 fails closed
  mode = "ready-503";
  await assert.rejects(
    () => runMigrationBenchmark({ skus: 5, orders: 2, mode: "live", apiUrl, orgId, ownerKey: "cmk_live_test_key" }),
    /Live preflight .* HTTP 503/,
  );

  // 4. POST /products HTTP 202 approval pause fails closed
  mode = "product-202";
  await assert.rejects(
    () => runMigrationBenchmark({ skus: 5, orders: 2, mode: "live", apiUrl, orgId, ownerKey: "cmk_live_test_key" }),
    /HTTP 202 \(awaiting merchant approval\)/,
  );

  // 5. POST /products HTTP 500 fails closed
  mode = "product-500";
  await assert.rejects(
    () => runMigrationBenchmark({ skus: 5, orders: 2, mode: "live", apiUrl, orgId, ownerKey: "cmk_live_test_key" }),
    /POST \/products .* HTTP 500/,
  );

  // 6. Canonical NDJSON rejected record fails closed
  mode = "ndjson-rejected";
  await assert.rejects(
    () => runMigrationBenchmark({ skus: 5, orders: 2, mode: "live", apiUrl, orgId, ownerKey: "cmk_live_test_key" }),
    /Canonical NDJSON batch rejected or incomplete.*invalid currency/,
  );

  // 7. Server-side price drift fails checksum integrity check
  mode = "sku-drift";
  await assert.rejects(
    () => runMigrationBenchmark({ skus: 5, orders: 2, mode: "live", apiUrl, orgId, ownerKey: "cmk_live_test_key" }),
    /catalogChecksumMatch=false/,
  );
});

test("CLI argument parser and subprocess invocation handle --help, --format json, --format markdown, and invalid inputs", () => {
  const parsed = parseCliArgs(["--skus", "50", "--orders", "10", "--mode", "dry-run", "--format", "json"]);
  assert.equal(parsed.help, false);
  if (!parsed.help) {
    assert.equal(parsed.options.skus, 50);
    assert.equal(parsed.options.orders, 10);
    assert.equal(parsed.options.format, "json");
  }

  assert.throws(() => parseCliArgs(["--skus", "0"]), /--skus must be an integer/);
  assert.throws(() => parseCliArgs(["--mode", "invalid"]), /--mode must be/);
  assert.throws(() => parseCliArgs(["--format", "yaml"]), /--format must be/);

  const helpRun = spawnSync(process.execPath, [BENCHMARK_SCRIPT, "--help"], { encoding: "utf8" });
  assert.equal(helpRun.status, 0, helpRun.stderr);
  assert.match(helpRun.stdout, /Usage: node examples\/shopify-import-rehearsal\/benchmark\.ts/);

  const jsonRun = spawnSync(
    process.execPath,
    [BENCHMARK_SCRIPT, "--skus", "30", "--orders", "8", "--format", "json"],
    { encoding: "utf8" },
  );
  assert.equal(jsonRun.status, 0, jsonRun.stderr);
  const report = JSON.parse(jsonRun.stdout) as { integrity: { importedSkus: number; silentDrops: number; passed: boolean } };
  assert.equal(report.integrity.importedSkus, 30);
  assert.equal(report.integrity.silentDrops, 0);
  assert.equal(report.integrity.passed, true);

  const badNegRun = spawnSync(process.execPath, [BENCHMARK_SCRIPT, "--skus=-5"], { encoding: "utf8" });
  assert.equal(badNegRun.status, 2);
  assert.match(badNegRun.stderr, /--skus must be a non-negative integer/);

  const badFlagRun = spawnSync(process.execPath, [BENCHMARK_SCRIPT, "--skus", "abc"], { encoding: "utf8" });
  assert.equal(badFlagRun.status, 2);
  assert.match(badFlagRun.stderr, /--skus must be a non-negative integer/);

  const mdRun = spawnSync(
    process.execPath,
    [BENCHMARK_SCRIPT, "--skus", "20", "--orders", "6", "--format", "markdown"],
    { encoding: "utf8" },
  );
  assert.equal(mdRun.status, 0, mdRun.stderr);
  assert.match(mdRun.stdout, /^# Shopify to Archway migration benchmark/m);
  assert.match(mdRun.stdout, /SKUs \(variants\) \| 20 \| 20 \| PASS/);

  const latencies = computeLatencySummary([10, 2, 5, 8, 1]);
  assert.equal(latencies.minMs, 1);
  assert.equal(latencies.p50Ms, 5);
  assert.equal(latencies.p95Ms, 10);
  assert.equal(latencies.maxMs, 10);
});
