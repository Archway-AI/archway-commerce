import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { coverageTable } from "./coverage.ts";
import type { AppScan } from "./scan.ts";

const emptyScan = (overrides: Partial<AppScan> = {}): AppScan => ({
  topics: [],
  requiredScopes: [],
  optionalScopes: [],
  documents: [],
  diagnostics: [],
  ...overrides,
});

describe("coverageTable scope and webhook filter reporting", () => {
  test("classifies scopes against src/apps/scopes.ts (api, recorded, retired, unknown)", () => {
    const table = coverageTable(
      emptyScan({
        requiredScopes: ["read_products", "read_all_orders", "read_price_rules", "read_nonexistent"],
        optionalScopes: ["read_themes", "write_orders", "unauthenticated_read_content"],
      }),
      { source: "test" },
    );

    assert.doesNotMatch(table, /Shopify grant unavailable/);
    assert.match(table, /\| Required scope \| read_products \| Supported \| Products, variants and collections\. \|/);
    assert.match(table, /\| Required scope \| read_all_orders \| Supported \| Extends read_orders and write_orders/);
    assert.match(table, /\| Required scope \| read_price_rules \| Unsupported \| Removed in API version 2026-10\. Use read_discounts\. \|/);
    assert.match(table, /\| Required scope \| read_nonexistent \| Unsupported \| Unknown Shopify access scope \|/);
    assert.match(table, /\| Optional scope \| read_themes \| Recorded \| Recorded on OAuth grant; no Admin GraphQL enforcement\./);
    assert.match(table, /\| Optional scope \| write_orders \| Supported \| Orders,/);
    assert.match(table, /\| Optional scope \| unauthenticated_read_content \| Recorded \| Recorded on OAuth grant; no Admin GraphQL enforcement\./);
  });

  test("validates webhook filters with src/events/shopify/filter.ts instead of rejecting all filters", () => {
    const table = coverageTable(
      emptyScan({
        topics: [
          { topic: "orders/create", filter: "financial_status:paid AND total_price:>100" },
          { topic: "orders/updated", filter: "(financial_status:paid" },
          { topic: "products/update", filter: 'vendor:"Archway' },
          { topic: "themes/publish", filter: "id:*" },
          { topic: "orders/paid" },
        ],
      }),
      { source: "test" },
    );

    assert.doesNotMatch(table, /Archway does not apply webhook filters/);
    assert.match(
      table,
      /\| Webhook \| orders\/create \(filter: financial_status:paid AND total_price:>100\) \| Supported \| Emitted by Archway\. Filter syntax valid \(fields: financial_status, total_price\); evaluated at delivery time against the rendered payload \|/,
    );
    assert.match(
      table,
      /\| Webhook \| orders\/updated \(filter: \(financial_status:paid\) \| Unsupported \| Emitted by Archway\. Invalid webhook filter: filter has an opening parenthesis that is never closed \|/,
    );
    assert.match(
      table,
      /\| Webhook \| products\/update \(filter: vendor:"Archway\) \| Unsupported \| Emitted by Archway\. Invalid webhook filter: filter has a quote that is never closed \|/,
    );
    assert.match(
      table,
      /\| Webhook \| themes\/publish \(filter: id:\*\) \| Unsupported \| Absent from the event catalogue\. Filter syntax valid/,
    );
    assert.match(table, /\| Webhook \| orders\/paid \| Supported \| Emitted by Archway \|/);
  });
});
