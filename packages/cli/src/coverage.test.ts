import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parse } from "graphql";
import { COMPATIBILITY_DOC, coverageTable, loadAdminSchema } from "./coverage.ts";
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

describe("Admin GraphQL rows separate schema validity from runtime behavior", () => {
  const admin = loadAdminSchema();
  const scanOf = (source: string) => emptyScan({ documents: [{ path: "app/returns.ts", ast: parse(source), dynamic: false }] });
  const rowOf = (table: string, name: string) => table.split("\n").find((line) => line.startsWith(`| Admin GraphQL | ${name} |`)) ?? "";

  test("a schema-valid query is Schema compatible, never unconditionally Supported, and the footer names the runtime doc", () => {
    const table = coverageTable(scanOf("query Products { products(first: 1) { nodes { id } } }"), admin);
    assert.match(rowOf(table, "Products"), /\| Schema compatible \| app\/returns\.ts \|$/);
    assert.doesNotMatch(table, /\| Admin GraphQL \| [^|]+ \| Supported \|/);
    assert.match(table, /"Schema compatible" means the operation validates against the Admin GraphQL SDL\. That is a schema check, not a runtime test/);
    assert.match(table, new RegExp(`Runtime behavior is documented in ${COMPATIBILITY_DOC.replaceAll(".", "\\.")}`));
  });

  test("returnProcess with exchange lines or a shipping refund is explicitly refused at runtime although it validates", () => {
    const exchange = coverageTable(scanOf(`mutation Exchange($id: ID!, $line: ID!, $variant: ID!) {
      returnProcess(input: { returnId: $id, returnLineItems: [{ id: $line, quantity: 1 }], exchangeLineItems: [{ id: $variant, quantity: 1 }] }) { userErrors { field message } }
    }`), admin);
    assert.match(rowOf(exchange, "Exchange"), /\| Explicitly refused at runtime \| .*returnProcess\(input\.exchangeLineItems\) is refused at runtime/);
    const shipping = coverageTable(scanOf(`mutation ShippingRefund($id: ID!, $line: ID!) {
      returnProcess(input: { returnId: $id, returnLineItems: [{ id: $line, quantity: 1 }], refundShipping: { fullRefund: true } }) { userErrors { field message } }
    }`), admin);
    assert.match(rowOf(shipping, "ShippingRefund"), /\| Explicitly refused at runtime \| .*returnProcess\(input\.refundShipping\)/);
  });

  test("returnProcess through a variable, or with a refund, is conditionally supported; empty refused lists are not refusals", () => {
    const variable = coverageTable(scanOf("mutation Process($input: ReturnProcessInput!) { returnProcess(input: $input) { userErrors { field } } }"), admin);
    assert.match(rowOf(variable, "Process"), /\| Conditionally supported \| .*refused at runtime when input sets exchangeLineItems, refundDuties, refundShipping, tipLineId/);
    const refund = coverageTable(scanOf(`mutation Refund($id: ID!, $line: ID!, $tx: ID!) {
      returnProcess(input: { returnId: $id, returnLineItems: [{ id: $line, quantity: 1 }], exchangeLineItems: [], refundShipping: null,
        financialTransfer: { issueRefund: { orderTransactions: [{ parentId: $tx, transactionAmount: { amount: "1.00", currencyCode: USD } }] } } }) { userErrors { field } }
    }`), admin);
    assert.match(rowOf(refund, "Refund"), /\| Conditionally supported \| .*needs write_orders and is refused when governance runs in base mode/);
    const plain = coverageTable(scanOf(`mutation Plain($id: ID!, $line: ID!) {
      returnProcess(input: { returnId: $id, returnLineItems: [{ id: $line, quantity: 1 }] }) { userErrors { field } }
    }`), admin);
    assert.match(rowOf(plain, "Plain"), /\| Schema compatible \|/);
  });
});
