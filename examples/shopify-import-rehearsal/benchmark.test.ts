// Offline unit and integration tests for the 10,000-SKU Shopify migration benchmark CLI.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { sanitizeRichText } from "../../src/admin/input.ts";
import {
  canonicalCustomerToDraft,
  canonicalOrderToDraft,
  parseCanonicalNdjsonLine,
} from "../../src/importer/canonical-ndjson.ts";
import { orderImportInput } from "../../src/importer/input.ts";
import { emptyDrafts } from "../../src/importer/model.ts";
import { readProductsCsv } from "../../src/importer/shopify-csv.ts";
import { planImportedOrder } from "../../src/importer/writes.ts";
import {
  computeLatencySummary,
  formatJsonReport,
  formatMarkdownReport,
  formatMinorDecimal,
  generateShopifyDataset,
  parseAndAuditDataset,
  parseCliArgs,
  parseExactMinor,
  runMigrationBenchmark,
  runWithConcurrency,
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

test("generated Shopify CSV and canonical NDJSON validate cleanly against Archway's real importer parsers, rich-text sanitizer, and order planner for 2-decimal and 0-decimal currencies", () => {
  const sortJson = <T,>(items: readonly T[]): T[] =>
    [...items].sort((a, b) => {
      const left = JSON.stringify(a);
      const right = JSON.stringify(b);
      return left < right ? -1 : left > right ? 1 : 0;
    });

  for (const currency of ["CAD", "JPY"] as const) {
    // 65 orders hits discount (o%5), partial refund (o%8), full refund (o%12), and both overlaps (o=40, o=60).
    const dataset = generateShopifyDataset({ skus: 60, orders: 65, seed: 20261001, currency });

    const drafts = emptyDrafts();
    readProductsCsv(dataset.catalogCsv, currency, drafts);
    assert.deepEqual(drafts.errors, [], `${currency}: readProductsCsv errors`);
    assert.equal(drafts.products.length, dataset.expectedProducts);
    const realSkuCount = drafts.products.reduce((sum, p) => sum + p.variants.length, 0);
    assert.equal(realSkuCount, 60);

    const importedCollections = drafts.extra.filter((entry) => entry.kind === "collection");
    assert.equal(importedCollections.length, dataset.expectedCollections);

    const audit = parseAndAuditDataset(dataset);
    assert.deepEqual(audit.errors, [], `${currency}: parseAndAuditDataset errors`);
    assert.equal(audit.parsedCatalogChecksum, dataset.catalogChecksum);
    assert.equal(audit.parsedHistoryChecksum, dataset.historyChecksum);

    for (const product of audit.products) {
      assert.equal(
        sanitizeRichText(product.descriptionHtml, "description", "descriptionHtml"),
        product.descriptionHtml,
        `${currency}: descriptionHtml must survive sanitizeRichText unchanged`,
      );
    }

    const lines = dataset.canonicalNdjson.trim().split("\n");
    assert.equal(lines.length, dataset.expectedCustomers + dataset.expectedOrders);

    const plannedHistoryHash = createHash("sha256");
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
        plannedHistoryHash.update(
          `${JSON.stringify([
            "customer",
            draft.email.toLowerCase(),
            draft.firstName ?? "",
            draft.lastName ?? "",
            draft.consent?.marketingState === "SUBSCRIBED",
          ])}\n`,
        );
      } else {
        orders++;
        const draft = canonicalOrderToDraft(parsed.record, currency);
        assert.deepEqual(draft.warnings, []);
        const orderInput = orderImportInput(draft.body);
        const plan = planImportedOrder("00000000-0000-4000-8000-000000000001", `ord-${orders}`, orderInput);
        const lineSkuById = new Map(plan.lineRows.map((row) => [row.id, row.l.sku ?? ""]));
        const canonicalLines = sortJson(
          plan.lineRows.map((row) => [row.l.sku ?? "", row.quantity, row.unitPrice.toString(), row.discount.toString()]),
        );
        const canonicalRefunds = sortJson(
          plan.refundPlan.map((entry, idx) => [
            entry.r.amountMinor.toString(),
            sortJson(
              plan.refundRows[idx]!.map((rl) => [
                lineSkuById.get(rl.orderLineId) ?? "",
                rl.quantity,
                rl.subtotalMinor.toString(),
                rl.taxMinor.toString(),
                rl.restockType,
              ]),
            ),
          ]),
        );
        plannedHistoryHash.update(
          `${JSON.stringify([
            "order",
            orderInput.sourceIdentifier,
            (orderInput.email ?? "").toLowerCase(),
            orderInput.currency.toUpperCase(),
            plan.stored.gross.toString(),
            plan.stored.discount.toString(),
            plan.stored.shipping.toString(),
            plan.stored.tax.toString(),
            plan.stored.total.toString(),
            plan.refunded.toString(),
            canonicalLines,
            canonicalRefunds,
          ])}\n`,
        );
      }
    }
    assert.equal(customers, dataset.expectedCustomers);
    assert.equal(orders, dataset.expectedOrders);
    assert.equal(
      plannedHistoryHash.digest("hex"),
      dataset.historyChecksum,
      `${currency}: historyChecksum must match real planImportedOrder persisted lines and refunds bit-for-bit`,
    );
  }

  assert.equal(formatMinorDecimal(1850, "CAD"), "18.50");
  assert.equal(formatMinorDecimal(1850, "JPY"), "1850");
  assert.equal(parseExactMinor("1850", "JPY", "price"), 1850);
  assert.throws(() => parseExactMinor("18.50", "JPY", "price"), /whole JPY amount without decimals/);
  assert.throws(() => parseExactMinor("1850", "CAD", "price"), /two-decimal CAD amount/);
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

  assert.ok(dataset.edgeCases.utf8Products > 0);
  assert.ok(dataset.edgeCases.multiOptionProducts > 0);
  assert.ok(dataset.edgeCases.zeroInventorySkus > 0);
  assert.ok(dataset.edgeCases.nonTaxableSkus > 0);
  assert.ok(dataset.edgeCases.partiallyRefundedOrders > 0);
  assert.ok(dataset.edgeCases.fullyRefundedOrders > 0);

  const { compatibility } = audit;
  assert.equal(
    compatibility.totalFieldsInspected,
    compatibility.supportedFieldCount + compatibility.conditionalFieldCount + compatibility.unsupportedFieldCount,
  );
  assert.equal(compatibility.supportedFieldCount, 29);
  assert.equal(compatibility.conditionalFieldCount, 6);
  assert.equal(compatibility.unsupportedFieldCount, 8);
  assert.ok(!compatibility.supportedFields.includes("Status"), "Status must be conditional, not supported 1:1");

  const byField = new Map(
    [...compatibility.conditionalFields, ...compatibility.unsupportedFields].map((entry) => [entry.field, entry]),
  );
  assert.equal(byField.get("Status")?.status, "conditional");
  assert.equal(byField.get("Status")?.affectedRows, dataset.expectedProducts - Math.floor(dataset.expectedProducts / 10));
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

test("live mode writes products, stock, metafields, collections, and canonical NDJSON, verifies persisted readbacks, and fails closed on every drift or HTTP error", async (t) => {
  const orgId = "00000000-0000-4000-8000-000000000001";
  const base = `/admin/v1/orgs/${orgId}`;
  const defaultLocId = "11111111-1111-4111-8111-111111111111";

  type FaultMode =
    | "ok"
    | "ready-503"
    | "no-locations"
    | "product-202"
    | "product-500"
    | "ndjson-rejected"
    | "ndjson-skipped-deleted"
    | "ndjson-skipped-stale-missing"
    | "ndjson-skipped-stale-diverged"
    | "sku-drift"
    | "stock-drift"
    | "tax-seo-drift"
    | "metafield-drift"
    | "options-drift"
    | "tags-drift"
    | "compare-at-drift"
    | "status-drift"
    | "collection-drop"
    | "collection-capped"
    | "customer-marketing-drift"
    | "order-total-drift"
    | "order-line-drift"
    | "order-refund-drift"
    | "order-customer-missing"
    | "order-customer-swapped";

  let fault: FaultMode = "ok";
  let shopCurrency = "CAD";
  let seq = 0;
  let writeRequests = 0;

  type StoredProduct = {
    id: string;
    version: number;
    handle: string;
    title: string;
    descriptionHtml: string;
    vendor: string;
    productType: string;
    tags: string[];
    status: string;
    taxCode: string | null;
    seo: { title: string | null; description: string | null };
    variants: {
      id: string;
      sku: string;
      options: { name: string; value: string }[];
      priceMinor: number;
      compareAtMinor: number | null;
      barcode: string;
      taxable: boolean;
      requiresShipping: boolean;
      weightGrams: number;
      inventoryPolicy: string;
      inventoryTracked: boolean;
      onHand: number;
      onHandAtDefault: number;
    }[];
    metafields: { namespace: string; key: string; type: string; value: string }[];
  };
  type StoredCollection = {
    id: string;
    version: number;
    handle: string;
    title: string;
    productIds: string[];
  };
  type StoredCustomer = {
    id: string;
    email: string;
    firstName: string | null;
    lastName: string | null;
    acceptsMarketing: boolean;
    redacted: boolean;
  };
  type StoredOrder = {
    id: string;
    sourceId: string;
    customerId: string | null;
    customerEmail: string;
    currency: string;
    subtotalMinor: string;
    discountMinor: string;
    shippingMinor: string;
    taxMinor: string;
    totalMinor: string;
    refundedMinor: string;
    lines: {
      id: string;
      sku: string;
      quantity: number;
      unitPriceMinor: string;
      discountMinor: string;
    }[];
    refunds: {
      id: string;
      amountMinor: string;
      refundLineItems: {
        lineItemId: string;
        quantity: number;
        subtotalMinor: string;
        taxMinor: string;
        restockType: string;
      }[];
    }[];
  };

  let productsByHandle = new Map<string, StoredProduct>();
  let productsById = new Map<string, StoredProduct>();
  let collectionsByHandle = new Map<string, StoredCollection>();
  let collectionsById = new Map<string, StoredCollection>();
  let customersByEmail = new Map<string, StoredCustomer>();
  let ordersBySource = new Map<string, StoredOrder>();
  let ordersById = new Map<string, StoredOrder>();
  let idempotencyLog = new Map<string, { method: string; pathname: string; body: string; status: number; response: string }>();
  let metafieldCalls = 0;
  let collectionMemberCalls = 0;
  let ndjsonCreatedTotal = 0;
  let ndjsonSkippedStaleTotal = 0;

  const resetStore = () => {
    seq = 0;
    writeRequests = 0;
    shopCurrency = "CAD";
    productsByHandle = new Map();
    productsById = new Map();
    collectionsByHandle = new Map();
    collectionsById = new Map();
    customersByEmail = new Map();
    ordersBySource = new Map();
    ordersById = new Map();
    idempotencyLog = new Map();
    metafieldCalls = 0;
    collectionMemberCalls = 0;
    ndjsonCreatedTotal = 0;
    ndjsonSkippedStaleTotal = 0;
  };

  const server = createServer(async (req, res) => {
    const rawUrl = req.url ?? "/";
    const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
    const pathname = parsedUrl.pathname;
    res.setHeader("content-type", "application/json");

    if (req.method === "GET" && pathname === "/ready") {
      if (fault === "ready-503") {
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

    if (req.method === "POST" || req.method === "PUT") {
      writeRequests++;
    }

    const body = await text(req);
    const idempotencyKey = typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : "";
    if (idempotencyKey && (req.method === "POST" || req.method === "PUT")) {
      const prior = idempotencyLog.get(idempotencyKey);
      if (prior) {
        if (prior.method !== req.method || prior.pathname !== pathname || prior.body !== body) {
          res.writeHead(409).end(JSON.stringify({ error: "idempotency key reused with different request parameters" }));
          return;
        }
        res.writeHead(prior.status).end(prior.response);
        return;
      }
    }
    const replyWithIdempotency = (status: number, payload: unknown) => {
      const serialized = JSON.stringify(payload);
      if (idempotencyKey && (req.method === "POST" || req.method === "PUT") && status >= 200 && status < 300) {
        idempotencyLog.set(idempotencyKey, { method: req.method, pathname, body, status, response: serialized });
      }
      res.writeHead(status).end(serialized);
    };

    if (req.method === "GET" && pathname === `${base}/shop`) {
      res.writeHead(200).end(JSON.stringify({ name: "Bench Shop", currencyCode: shopCurrency }));
      return;
    }

    if (req.method === "GET" && pathname === `${base}/locations`) {
      res.writeHead(200).end(JSON.stringify({
        locations: fault === "no-locations" ? [] : [{ id: defaultLocId, name: "Default", active: true, isDefault: true }],
      }));
      return;
    }

    if (req.method === "GET" && pathname === `${base}/collections`) {
      const handle = parsedUrl.searchParams.get("handle") ?? "";
      const found = collectionsByHandle.get(handle) ?? null;
      res.writeHead(200).end(JSON.stringify({
        collection: found ? { id: found.id, version: found.version, handle: found.handle, title: found.title } : null,
      }));
      return;
    }

    if (req.method === "POST" && pathname === `${base}/collections`) {
      const parsed = JSON.parse(body) as { title: string; handle: string };
      const id = `col-${++seq}`;
      const col: StoredCollection = { id, version: 1, handle: parsed.handle, title: parsed.title, productIds: [] };
      collectionsByHandle.set(parsed.handle, col);
      collectionsById.set(id, col);
      replyWithIdempotency(201, { id: col.id, version: col.version });
      return;
    }

    const memberMatch = /^\/admin\/v1\/orgs\/[^/]+\/collections\/([^/]+)\/products\/([^/]+)$/.exec(pathname);
    if (req.method === "PUT" && memberMatch) {
      collectionMemberCalls++;
      const col = collectionsById.get(decodeURIComponent(memberMatch[1]!));
      const prodId = decodeURIComponent(memberMatch[2]!);
      const parsed = JSON.parse(body) as { expectedVersion?: number };
      if (!col || parsed.expectedVersion !== col.version) {
        res.writeHead(409).end(JSON.stringify({ error: "version conflict" }));
        return;
      }
      if (!(fault === "collection-drop" && col.productIds.length === 0)) {
        if (!col.productIds.includes(prodId)) {
          col.productIds.push(prodId);
          col.version++;
        }
      }
      replyWithIdempotency(200, { id: col.id, version: col.version });
      return;
    }

    const colReadMatch = /^\/admin\/v1\/orgs\/[^/]+\/collections\/([^/]+)$/.exec(pathname);
    if (req.method === "GET" && colReadMatch) {
      const col = collectionsById.get(decodeURIComponent(colReadMatch[1]!));
      if (!col) {
        res.writeHead(404).end(JSON.stringify({ error: "not found" }));
        return;
      }
      const members = col.productIds
        .map((pid) => productsById.get(pid))
        .filter((p): p is StoredProduct => Boolean(p))
        .map((p) => ({ id: p.id, handle: p.handle }));
      const returnedMembers = fault === "collection-capped" && members.length > 0 ? members.slice(0, -1) : members;
      res.writeHead(200).end(JSON.stringify({
        id: col.id,
        handle: col.handle,
        title: col.title,
        version: col.version,
        products: returnedMembers,
        productsCount: members.length,
      }));
      return;
    }

    if (req.method === "POST" && pathname === `${base}/products`) {
      if (fault === "product-202") {
        res.writeHead(202).end(JSON.stringify({ requestId: "req_1" }));
        return;
      }
      if (fault === "product-500") {
        res.writeHead(500).end(JSON.stringify({ error: "internal failure" }));
        return;
      }
      const parsed = JSON.parse(body) as {
        handle: string;
        title: string;
        descriptionHtml?: string;
        vendor?: string;
        productType?: string;
        tags?: string[];
        status?: string;
        taxCode?: string | null;
        seo?: { title?: string | null; description?: string | null };
        variants: {
          sku: string;
          options: { name: string; value: string }[];
          priceMinor: number;
          compareAtMinor?: number | null;
          barcode?: string;
          taxable: boolean;
          requiresShipping: boolean;
          weightGrams: number;
          inventoryPolicy: string;
          inventoryTracked: boolean;
          inventoryQuantities?: { locationId: string; availableQuantity: number }[];
        }[];
      };
      const productId = `prod-${++seq}`;
      const isFirstProduct = productsById.size === 0;
      const storedVariants = parsed.variants.map((variant, idx) => {
        const qtyEntry = variant.inventoryQuantities?.find((q) => q.locationId === defaultLocId);
        const onHand = qtyEntry ? qtyEntry.availableQuantity : 0;
        const options = fault === "options-drift" && isFirstProduct && idx === 0
          ? variant.options.map((opt) => ({ name: opt.name, value: "Corrupted" }))
          : variant.options;
        const compareAtMinor = fault === "compare-at-drift" && isFirstProduct && idx === 0
          ? (variant.compareAtMinor ?? 0) + 100
          : (variant.compareAtMinor ?? null);
        return {
          id: `var-${++seq}`,
          sku: variant.sku,
          options,
          priceMinor: fault === "sku-drift" && idx === 0 ? variant.priceMinor + 1 : variant.priceMinor,
          compareAtMinor,
          barcode: variant.barcode ?? "",
          taxable: variant.taxable,
          requiresShipping: variant.requiresShipping,
          weightGrams: variant.weightGrams,
          inventoryPolicy: variant.inventoryPolicy,
          inventoryTracked: variant.inventoryTracked,
          onHand: fault === "stock-drift" && idx === 0 ? onHand + 1 : onHand,
          onHandAtDefault: fault === "stock-drift" && idx === 0 ? onHand + 1 : onHand,
        };
      });
      const stored: StoredProduct = {
        id: productId,
        version: 1,
        handle: parsed.handle,
        title: parsed.title,
        descriptionHtml: parsed.descriptionHtml ?? "",
        vendor: parsed.vendor ?? "",
        productType: parsed.productType ?? "",
        tags: fault === "tags-drift" && isFirstProduct ? [] : (parsed.tags ?? []),
        status: fault === "status-drift" && isFirstProduct ? "active" : (parsed.status ?? "draft"),
        taxCode: fault === "tax-seo-drift" ? null : (parsed.taxCode ?? null),
        seo: {
          title: parsed.seo?.title ?? null,
          description: parsed.seo?.description ?? null,
        },
        variants: storedVariants,
        metafields: [],
      };
      productsByHandle.set(stored.handle, stored);
      productsById.set(stored.id, stored);
      // Match real src/admin/product-create.ts response shape: variants is string[] of variant IDs.
      replyWithIdempotency(201, {
        id: stored.id,
        version: stored.version,
        variants: storedVariants.map((variant) => variant.id),
      });
      return;
    }

    if (req.method === "PUT" && pathname === `${base}/metafields`) {
      metafieldCalls++;
      const parsed = JSON.parse(body) as {
        metafields: { ownerType: string; ownerId: string; namespace: string; key: string; type: string; value: string }[];
      };
      if (fault !== "metafield-drift") {
        for (const mf of parsed.metafields) {
          const prod = productsById.get(mf.ownerId);
          if (prod) {
            prod.metafields.push({ namespace: mf.namespace, key: mf.key, type: mf.type, value: mf.value });
          }
        }
      }
      res.writeHead(200).end(JSON.stringify({ updated: parsed.metafields.length }));
      return;
    }

    if (req.method === "GET" && pathname === `${base}/products`) {
      const handle = parsedUrl.searchParams.get("handle") ?? "";
      res.writeHead(200).end(JSON.stringify({ product: productsByHandle.get(handle) ?? null }));
      return;
    }

    if (req.method === "POST" && pathname === `${base}/import/canonical-ndjson`) {
      const lines = body.trim().split("\n").filter(Boolean);
      if (fault === "ndjson-rejected") {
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
      if (fault === "ndjson-skipped-deleted") {
        res.writeHead(200).end(JSON.stringify({
          dryRun: false,
          accepted: lines.length,
          created: lines.length - 1,
          updated: 0,
          unchanged: 0,
          skippedStale: 0,
          skippedDeleted: 1,
          rejected: 0,
          errors: [],
        }));
        return;
      }
      if (fault === "ndjson-skipped-stale-missing") {
        res.writeHead(200).end(JSON.stringify({
          dryRun: false,
          accepted: lines.length,
          created: 0,
          updated: 0,
          unchanged: 0,
          skippedStale: lines.length,
          skippedDeleted: 0,
          rejected: 0,
          errors: [],
        }));
        return;
      }
      let batchCreated = 0;
      let batchSkippedStale = 0;
      for (const rawLine of lines) {
        const rec = JSON.parse(rawLine) as Record<string, unknown>;
        if (rec.entity_type === "customer") {
          const email = String(rec.email).toLowerCase();
          if (customersByEmail.has(email)) {
            batchSkippedStale++;
            continue;
          }
          const isFirstCustomer = customersByEmail.size === 0;
          if (fault === "ndjson-skipped-stale-diverged" && isFirstCustomer) {
            customersByEmail.set(email, {
              id: `cust-${++seq}`,
              email,
              firstName: "FresherLiveName",
              lastName: rec.last_name ? String(rec.last_name) : null,
              acceptsMarketing: Boolean(rec.accepts_email_marketing),
              redacted: false,
            });
            batchSkippedStale++;
            continue;
          }
          const acceptsMarketing = fault === "customer-marketing-drift" && isFirstCustomer
            ? !Boolean(rec.accepts_email_marketing)
            : Boolean(rec.accepts_email_marketing);
          customersByEmail.set(email, {
            id: `cust-${++seq}`,
            email,
            firstName: rec.first_name ? String(rec.first_name) : null,
            lastName: rec.last_name ? String(rec.last_name) : null,
            acceptsMarketing,
            redacted: false,
          });
          batchCreated++;
        } else if (rec.entity_type === "order") {
          const sourceId = String(rec.external_id);
          if (ordersBySource.has(sourceId)) {
            batchSkippedStale++;
            continue;
          }
          const customerEmail = String(rec.email ?? "").toLowerCase();
          const matchedCustomer = customersByEmail.get(customerEmail) ?? null;
          const payload = rec.payload_json as {
            line_items?: { id: string; sku: string; quantity: number; price_minor: number; discount_minor?: number }[];
            refunds?: {
              id: string;
              amount_minor: number;
              refund_line_items?: {
                line_item_id: string;
                quantity: number;
                subtotal_minor: number;
                tax_minor?: number;
                restock_type?: string;
              }[];
            }[];
          } | null;
          const isFirstOrder = ordersBySource.size === 0;
          const lineIdMap = new Map<string, string>();
          const storedLines = (payload?.line_items ?? []).map((line, idx) => {
            const dbLineId = `ol-${++seq}`;
            lineIdMap.set(line.id, dbLineId);
            return {
              id: dbLineId,
              sku: fault === "order-line-drift" && isFirstOrder && idx === 0 ? "SKU-WRONG" : line.sku,
              quantity: line.quantity,
              unitPriceMinor: String(line.price_minor),
              discountMinor: String(line.discount_minor ?? 0),
            };
          });
          const rawRefunds = payload?.refunds ?? [];
          const refundedSum = rawRefunds.reduce((sum, r) => sum + Number(r.amount_minor ?? 0), 0);
          const storedRefunds = rawRefunds.map((refund, rIdx) => ({
            id: `ref-${++seq}`,
            amountMinor: String(refund.amount_minor),
            refundLineItems: (refund.refund_line_items ?? []).map((rl) => ({
              lineItemId: lineIdMap.get(rl.line_item_id) ?? "",
              quantity: rl.quantity,
              subtotalMinor: String(rl.subtotal_minor),
              taxMinor: String(rl.tax_minor ?? 0),
              restockType: fault === "order-refund-drift" && rIdx === 0 ? "NO_RESTOCK" : String(rl.restock_type ?? "NO_RESTOCK"),
            })),
          }));
          const totalMinor = fault === "order-total-drift" && isFirstOrder
            ? Number(rec.total_minor) + 1
            : Number(rec.total_minor);
          const order: StoredOrder = {
            id: `ord-${++seq}`,
            sourceId,
            customerId: matchedCustomer?.id ?? null,
            customerEmail,
            currency: String(rec.currency),
            subtotalMinor: String(rec.subtotal_minor ?? 0),
            discountMinor: String(rec.discount_minor ?? 0),
            shippingMinor: String(rec.shipping_minor ?? 0),
            taxMinor: String(rec.tax_minor ?? 0),
            totalMinor: String(totalMinor),
            refundedMinor: String(refundedSum),
            lines: storedLines,
            refunds: storedRefunds,
          };
          ordersBySource.set(sourceId, order);
          ordersById.set(order.id, order);
          batchCreated++;
        }
      }
      ndjsonCreatedTotal += batchCreated;
      ndjsonSkippedStaleTotal += batchSkippedStale;
      res.writeHead(200).end(JSON.stringify({
        dryRun: false,
        accepted: batchCreated + batchSkippedStale,
        created: batchCreated,
        updated: 0,
        unchanged: 0,
        skippedStale: batchSkippedStale,
        skippedDeleted: 0,
        rejected: 0,
        errors: [],
      }));
      return;
    }

    if (req.method === "GET" && pathname === `${base}/customers`) {
      const email = (parsedUrl.searchParams.get("email") ?? "").toLowerCase();
      res.writeHead(200).end(JSON.stringify({ customer: customersByEmail.get(email) ?? null }));
      return;
    }

    const orderSourceMatch = /^\/admin\/v1\/orgs\/[^/]+\/orders-by-source\/([^/]+)$/.exec(pathname);
    if (req.method === "GET" && orderSourceMatch) {
      const found = ordersBySource.get(decodeURIComponent(orderSourceMatch[1]!)) ?? null;
      res.writeHead(200).end(JSON.stringify({ order: found ? { id: found.id } : null }));
      return;
    }

    const orderReadMatch = /^\/admin\/v1\/orgs\/[^/]+\/orders\/([^/]+)$/.exec(pathname);
    if (req.method === "GET" && orderReadMatch) {
      const found = ordersById.get(decodeURIComponent(orderReadMatch[1]!)) ?? null;
      const isFirstOrder = found !== null && ordersBySource.values().next().value?.id === found.id;
      let orderCustomer: { id: string; email: string } | null = null;
      if (found) {
        if (fault === "order-customer-missing" && isFirstOrder) {
          orderCustomer = null;
        } else if (fault === "order-customer-swapped" && isFirstOrder) {
          const other = [...customersByEmail.values()].find((c) => c.email !== found.customerEmail);
          orderCustomer = other ? { id: other.id, email: other.email } : { id: "cust-wrong", email: "wrong@bench.example" };
        } else if (found.customerId) {
          orderCustomer = { id: found.customerId, email: found.customerEmail };
        }
      }
      res.writeHead(200).end(JSON.stringify(
        found
          ? {
            order: {
              id: found.id,
              currency: found.currency,
              totals: {
                subtotalMinor: found.subtotalMinor,
                discountMinor: found.discountMinor,
                shippingMinor: found.shippingMinor,
                taxMinor: found.taxMinor,
                totalMinor: found.totalMinor,
                refundedMinor: found.refundedMinor,
              },
            },
            lines: found.lines,
            refunds: found.refunds,
            customer: orderCustomer,
          }
          : { order: null, lines: [], refunds: [], customer: null },
      ));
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

  // 1. Happy path live import persists products, stock, tax/SEO, metafields, collections, customers, and orders (including refunds at o=8 and o=12).
  resetStore();
  fault = "ok";
  const okReport = await runMigrationBenchmark({
    skus: 25,
    orders: 12,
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
  assert.equal(okReport.integrity.importedCollections, okReport.dataset.collections);
  assert.equal(okReport.integrity.importedCustomers, okReport.dataset.customers);
  assert.equal(okReport.integrity.importedOrders, 12);
  assert.equal(okReport.integrity.catalogChecksumMatch, true);
  assert.equal(okReport.integrity.historyChecksumMatch, true);
  assert.ok(metafieldCalls > 0, "expected PUT /metafields calls for custom.material");
  assert.equal(collectionMemberCalls, okReport.dataset.products, "expected collection membership write per product");
  assert.equal(ndjsonCreatedTotal, okReport.dataset.customers + okReport.dataset.orders);
  assert.equal(ndjsonSkippedStaleTotal, 0);

  // 1b. Identical live rerun returns skippedStale (matching real canonical-bulk-route), avoids HTTP 409 on collection versions, and passes via full persisted readback.
  ndjsonCreatedTotal = 0;
  ndjsonSkippedStaleTotal = 0;
  const rerunReport = await runMigrationBenchmark({
    skus: 25,
    orders: 12,
    batchSize: 10,
    concurrency: 4,
    mode: "live",
    apiUrl,
    orgId,
    ownerKey: "cmk_live_test_key",
  });
  assert.equal(rerunReport.integrity.passed, true);
  assert.equal(rerunReport.integrity.catalogChecksumMatch, true);
  assert.equal(rerunReport.integrity.historyChecksumMatch, true);
  assert.equal(ndjsonCreatedTotal, 0, "rerun must not report duplicate records as newly created");
  assert.equal(ndjsonSkippedStaleTotal, okReport.dataset.customers + okReport.dataset.orders, "rerun must return skippedStale for duplicate records");

  // 2. Missing owner key fails closed before any HTTP call.
  await assert.rejects(
    () => runMigrationBenchmark({ skus: 5, orders: 2, mode: "live", apiUrl, orgId, ownerKey: "" }),
    /ARCHWAY_OWNER_KEY/,
  );

  // 3. Destination shop currency mismatch fails closed before any writes.
  resetStore();
  fault = "ok";
  shopCurrency = "CAD";
  await assert.rejects(
    () => runMigrationBenchmark({ skus: 6, orders: 0, currency: "JPY", mode: "live", apiUrl, orgId, ownerKey: "cmk_live_test_key" }),
    /Destination shop currency is CAD.*--currency JPY/,
  );
  assert.equal(writeRequests, 0, "currency mismatch must abort before writing to the shop");

  // 4. Collection exceeding GET /collections/:id's 500-product readback cap fails closed before any writes.
  resetStore();
  fault = "ok";
  await assert.rejects(
    () => runMigrationBenchmark({ skus: 1800, collections: 1, orders: 0, mode: "live", apiUrl, orgId, ownerKey: "cmk_live_test_key" }),
    /exceeding GET \/collections\/:id's 500-product readback cap/,
  );
  assert.equal(writeRequests, 0, "oversized collection must abort before writing to the shop");

  const failClosedCases: readonly [FaultMode, RegExp, number][] = [
    ["ready-503", /Live preflight .* HTTP 503/, 2],
    ["no-locations", /active location from GET \/locations/, 2],
    ["product-202", /HTTP 202 \(awaiting merchant approval\)/, 2],
    ["product-500", /POST \/products .* HTTP 500/, 2],
    ["ndjson-rejected", /Canonical NDJSON batch rejected, skipped, or incomplete.*invalid currency/, 2],
    ["ndjson-skipped-deleted", /skippedDeleted=1/, 2],
    ["ndjson-skipped-stale-missing", /Persisted readback GET \/customers\?email=.*returned missing/, 2],
    ["ndjson-skipped-stale-diverged", /historyChecksumMatch=false/, 2],
    ["sku-drift", /catalogChecksumMatch=false/, 2],
    ["stock-drift", /catalogChecksumMatch=false/, 2],
    ["tax-seo-drift", /catalogChecksumMatch=false/, 2],
    ["metafield-drift", /catalogChecksumMatch=false/, 2],
    ["options-drift", /catalogChecksumMatch=false/, 2],
    ["tags-drift", /catalogChecksumMatch=false/, 2],
    ["compare-at-drift", /catalogChecksumMatch=false/, 2],
    ["status-drift", /expected "draft"/, 2],
    ["collection-drop", /catalogChecksumMatch=false/, 2],
    ["collection-capped", /catalogChecksumMatch=false/, 2],
    ["customer-marketing-drift", /historyChecksumMatch=false/, 2],
    ["order-total-drift", /historyChecksumMatch=false/, 2],
    ["order-line-drift", /historyChecksumMatch=false/, 2],
    ["order-refund-drift", /historyChecksumMatch=false/, 8],
    ["order-customer-missing", /returned no customer association/, 2],
    ["order-customer-swapped", /customer mismatch/, 4],
  ];

  for (const [modeName, expectedError, orderCount] of failClosedCases) {
    resetStore();
    fault = modeName;
    await assert.rejects(
      () => runMigrationBenchmark({ skus: 6, orders: orderCount, batchSize: 10, concurrency: 2, mode: "live", apiUrl, orgId, ownerKey: "cmk_live_test_key" }),
      expectedError,
      `fault ${modeName} must fail closed`,
    );
  }
});

test("runWithConcurrency stops scheduling new work on first failure and waits for active in-flight workers before rejecting", async () => {
  const started: number[] = [];
  let releaseWorker1: (() => void) | undefined;
  let worker1Finished = false;
  let settledEarly = false;

  const worker1Gate = new Promise<void>((resolve) => {
    releaseWorker1 = resolve;
  });

  const runPromise = runWithConcurrency([0, 1, 2, 3, 4, 5], 2, async (item) => {
    started.push(item);
    if (item === 0) {
      throw new Error("boom on item 0");
    }
    if (item === 1) {
      await worker1Gate;
      worker1Finished = true;
    }
    return item;
  }).then(
    () => {
      settledEarly = true;
    },
    (error) => {
      settledEarly = true;
      return error;
    },
  );

  // Allow item 0 to throw and item 1 to block on worker1Gate.
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(started, [0, 1], "queued items 2..5 must not start after item 0 fails");
  assert.equal(worker1Finished, false);
  assert.equal(settledEarly, false, "must wait for active in-flight worker 1 before rejecting");

  releaseWorker1!();
  const result = await runPromise;
  assert.equal(worker1Finished, true, "active worker 1 must finish before rejection settles");
  assert.ok(result instanceof Error && result.message === "boom on item 0");
  assert.deepEqual(started, [0, 1], "no additional items may start after worker 1 drains");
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
