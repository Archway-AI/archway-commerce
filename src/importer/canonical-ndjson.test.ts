import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { parseBackfillCliArgs, runBackfillCli } from "../../scripts/import-canonical-ndjson.ts";
import { checkInvariants } from "../checkout/invariants.ts";
import { seedShop } from "../checkout/test-support.ts";
import { ADMIN_TOKEN, mockShop, type MockShop } from "../content/test-support.ts";
import { emailHash } from "../customer/privacy.ts";
import { redactedEmails } from "../db/schema.ts";
import { createKey, ROLE_PRESETS } from "../governance/keys.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { appApi, type Api, type ApiResponse } from "./api.ts";
import {
  CANONICAL_CONTRACT_VERSION,
  canonicalCustomerToDraft,
  canonicalOrderToDraft,
  importCanonicalNdjson,
  importCanonicalNdjsonFile,
  normalizeCanonicalTimestamp,
  parseCanonicalNdjsonLine,
} from "./canonical-ndjson.ts";
import { customerInput, orderImportInput } from "./input.ts";
import type { MetafieldDraft } from "./model.ts";

function makeCustomerRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    contract_version: CANONICAL_CONTRACT_VERSION,
    entity_type: "customer",
    source_system: "shopify",
    external_id: "7001",
    source_updated_at: "2025-10-01 12:34:56+00",
    source_created_at: "2025-09-01 08:00:00+00",
    is_deleted: false,
    email: "alex@northwind.example",
    phone: "+15035550101",
    first_name: "Alex",
    last_name: "Rivera",
    accepts_email_marketing: true,
    accepts_sms_marketing: false,
    orders_count: 3,
    total_spent_minor: 12500,
    currency: "USD",
    tags: "vip, repeat",
    default_address_json: JSON.stringify({
      address1: "100 Harbor Way",
      address2: "Suite 4",
      city: "Portland",
      province_code: "OR",
      country_code: "US",
      zip: "97201",
    }),
    payload_json: JSON.stringify({
      state: "ENABLED",
      verified_email: true,
      tax_exempt: false,
      note: "Prefers afternoon delivery",
      email_marketing_consent_state: "SUBSCRIBED",
      email_marketing_consent_updated_at: "2025-10-01 12:00:00+00",
    }),
    ...overrides,
  };
}

function makeOrderRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    contract_version: CANONICAL_CONTRACT_VERSION,
    entity_type: "order",
    source_system: "shopify",
    external_id: "9001",
    source_updated_at: "2025-10-02 15:00:00+00",
    source_created_at: "2025-10-02 14:30:00+00",
    is_deleted: false,
    order_number: 4001,
    order_name: "#4001",
    customer_external_id: "7001",
    email: "alex@northwind.example",
    currency: "USD",
    subtotal_minor: 4500,
    tax_minor: 500,
    shipping_minor: 400,
    discount_minor: 500,
    total_minor: 5400,
    financial_status: "PAID",
    fulfillment_status: "FULFILLED",
    cancelled_at: null,
    closed_at: "2025-10-03 10:00:00+00",
    tags: "expedited, seasonal",
    note: "Leave on porch",
    payload_json: JSON.stringify({
      line_item_count: 2,
      total_quantity: 2,
      line_items_total_minor: 5000,
      refund_count: 0,
      total_refunded_minor: 0,
      presentment_currency: "USD",
      source_name: "web",
      processed_at: "2025-10-02 14:30:00+00",
      shipping_address: {
        address1: "100 Harbor Way",
        city: "Portland",
        province_code: "OR",
        country_code: "US",
        zip: "97201",
      },
    }),
    ...overrides,
  };
}

/**
 * Stateful in-memory fake of Archway Commerce's governed importer and admin read routes,
 * mirroring `GET /imports/customer`, `GET /customers?email=`, `GET /customers/:id`,
 * `GET /orders-by-source/:sourceId`, `GET /orders/:id`, `POST /customers`, `PATCH /customers/:id`,
 * `POST /orders/import`, `GET /metafields`, `PUT /metafields`, and `PUT /imports/order-metafields`.
 */
function createFakeCommerceApi(opts: { defaultUpdatedAt?: string } = {}) {
  let seq = 1;
  let orderNumberSeq = 1000;
  const customers = new Map<string, any>();
  const redactedEmails = new Set<string>();
  const orders = new Map<string, any>();
  const metafields = new Map<string, MetafieldDraft[]>();
  const calls: { method: string; path: string; body?: unknown }[] = [];

  const mfKey = (ownerType: string, ownerId: string) => `${ownerType}:${ownerId}`;
  const getMf = (ownerType: string, ownerId: string) => metafields.get(mfKey(ownerType, ownerId)) ?? [];
  const upsertMf = (list: Array<{ ownerType: string; ownerId: string; namespace: string; key: string; type: string; value: string }>) => {
    for (const entry of list) {
      const key = mfKey(entry.ownerType, entry.ownerId);
      const current = [...(metafields.get(key) ?? [])];
      const idx = current.findIndex((m) => m.namespace === entry.namespace && m.key === entry.key);
      const saved = { namespace: entry.namespace, key: entry.key, type: entry.type, value: entry.value };
      if (idx >= 0) current[idx] = saved;
      else current.push(saved);
      metafields.set(key, current);
    }
  };

  const customerSummaryView = (c: any) => ({
    redacted: c.redacted,
    id: c.id,
    version: c.version,
    email: c.email,
    firstName: c.firstName,
    lastName: c.lastName,
    phone: c.phone,
    shopifyId: c.shopifyId,
    tags: c.tags,
    note: c.note,
    taxExempt: c.taxExempt,
    addresses: c.addresses,
    acceptsMarketing: c.acceptsMarketing,
    marketingConsentAt: c.marketingConsentAt,
    smsMarketingConsent: c.smsMarketingConsent,
  });

  const api: Api = {
    async call(method: string, path: string, body?: unknown): Promise<ApiResponse> {
      calls.push({ method, path, body });
      const url = new URL(path, "http://commerce.invalid");
      const pathname = url.pathname;

      if (method === "GET" && pathname === "/imports/customer") {
        const sourceId = url.searchParams.get("sourceId");
        const found = [...customers.values()].find((c) => c.shopifyId === sourceId) ?? null;
        return { status: 200, json: { customer: found ? (found.redacted ? { redacted: true } : customerSummaryView(found)) : null } };
      }
      if (method === "GET" && pathname === "/customers") {
        const email = url.searchParams.get("email")?.toLowerCase() ?? "";
        if (redactedEmails.has(email)) return { status: 200, json: { customer: { redacted: true } } };
        const found = [...customers.values()].find((c) => c.email === email) ?? null;
        return { status: 200, json: { customer: found ? (found.redacted ? { redacted: true } : customerSummaryView(found)) : null } };
      }
      if (method === "GET" && pathname.startsWith("/customers/")) {
        const id = decodeURIComponent(pathname.slice("/customers/".length));
        const found = customers.get(id);
        if (!found) return { status: 404, json: { error: "Customer not found" } };
        if (found.redacted) return { status: 200, json: { id: found.id, redacted: true, version: found.version } };
        return {
          status: 200,
          json: {
            ...customerSummaryView(found),
            emailMarketingConsent: {
              marketingState: found.acceptsMarketing ? "SUBSCRIBED" : "NOT_SUBSCRIBED",
              consentUpdatedAt: found.marketingConsentAt,
            },
            createdAt: found.createdAt,
            updatedAt: found.updatedAt,
          },
        };
      }
      if (method === "POST" && pathname === "/customers") {
        const data = body as Record<string, any>;
        // Validate against real Commerce `customerInput` parser so wire incompatibilities fail tests immediately.
        customerInput(data);
        if (redactedEmails.has(String(data.email).toLowerCase())) {
          return { status: 409, json: { error: "customer was redacted" } };
        }
        const id = `cust-${seq++}`;
        const ts = opts.defaultUpdatedAt ?? data.emailMarketingConsent?.consentUpdatedAt ?? "2025-10-01T12:34:56.000Z";
        const row = {
          id,
          version: 1,
          redacted: false,
          email: String(data.email).toLowerCase(),
          firstName: data.firstName ?? null,
          lastName: data.lastName ?? null,
          phone: data.phone ?? null,
          shopifyId: data.shopifyId ?? null,
          tags: data.tags ?? [],
          note: data.note ?? null,
          taxExempt: data.taxExempt ?? false,
          addresses: data.addresses ?? [],
          acceptsMarketing: data.emailMarketingConsent?.marketingState === "SUBSCRIBED",
          marketingConsentAt: data.emailMarketingConsent?.consentUpdatedAt ?? null,
          smsMarketingConsent: data.smsMarketingConsent ?? null,
          createdAt: ts,
          updatedAt: ts,
          liveEvents: data.liveEvents ?? false,
        };
        customers.set(id, row);
        return { status: 201, json: { id, version: 1 } };
      }
      if (method === "PATCH" && pathname.startsWith("/customers/")) {
        const id = decodeURIComponent(pathname.slice("/customers/".length));
        const existing = customers.get(id);
        if (!existing || existing.redacted) return { status: 404, json: { error: "customer not found" } };
        const data = body as Record<string, any>;
        customerInput(data, { allow: ["expectedVersion"] });
        const next = {
          ...existing,
          email: data.email ? String(data.email).toLowerCase() : existing.email,
          firstName: data.firstName !== undefined ? data.firstName : existing.firstName,
          lastName: data.lastName !== undefined ? data.lastName : existing.lastName,
          phone: data.phone !== undefined ? data.phone : existing.phone,
          shopifyId: data.shopifyId ?? existing.shopifyId,
          tags: data.tags ?? existing.tags,
          note: data.note !== undefined ? data.note : existing.note,
          taxExempt: data.taxExempt !== undefined ? data.taxExempt : existing.taxExempt,
          addresses: [...existing.addresses, ...(data.addresses ?? [])],
          acceptsMarketing: data.emailMarketingConsent
            ? data.emailMarketingConsent.marketingState === "SUBSCRIBED"
            : existing.acceptsMarketing,
          marketingConsentAt: data.emailMarketingConsent?.consentUpdatedAt ?? existing.marketingConsentAt,
          smsMarketingConsent: data.smsMarketingConsent ?? existing.smsMarketingConsent,
          updatedAt: opts.defaultUpdatedAt ?? data.emailMarketingConsent?.consentUpdatedAt ?? existing.updatedAt,
          liveEvents: data.liveEvents ?? false,
          version: existing.version + 1,
        };
        customers.set(id, next);
        return { status: 200, json: { id, version: next.version } };
      }

      if (method === "GET" && pathname.startsWith("/orders-by-source/")) {
        const sourceId = decodeURIComponent(pathname.slice("/orders-by-source/".length));
        const found = orders.get(sourceId) ?? null;
        return { status: 200, json: { order: found ? { id: found.id, number: found.number } : null } };
      }
      if (method === "GET" && pathname.startsWith("/orders/")) {
        const id = decodeURIComponent(pathname.slice("/orders/".length));
        const found = [...orders.values()].find((o) => o.id === id) ?? null;
        if (!found) return { status: 404, json: { error: "order not found" } };
        return {
          status: 200,
          json: {
            order: {
              id: found.id,
              number: found.number,
              placedAt: found.placedAt,
              updatedAt: found.updatedAt,
            },
          },
        };
      }
      if (method === "POST" && pathname === "/orders/import") {
        const data = body as Record<string, any>;
        // Validate against real Commerce `orderImportInput` parser so wire incompatibilities fail tests immediately.
        orderImportInput(data);
        if (typeof data.email === "string" && redactedEmails.has(data.email.toLowerCase())) {
          return { status: 409, json: { error: "order belongs to redacted customer" } };
        }
        const sourceId = String(data.sourceIdentifier);
        const existing = orders.get(sourceId);
        if (existing) return { status: 200, json: { id: existing.id, number: existing.number } };
        const id = `ord-${seq++}`;
        const number = typeof data.number === "number" ? data.number : ++orderNumberSeq;
        const row = {
          id,
          number,
          sourceIdentifier: sourceId,
          placedAt: data.processedAt,
          updatedAt: opts.defaultUpdatedAt ?? data.processedAt,
          body: data,
        };
        orders.set(sourceId, row);
        return { status: 201, json: { id, number } };
      }

      if (method === "GET" && pathname === "/metafields") {
        const ownerType = url.searchParams.get("ownerType") ?? "";
        const ownerId = url.searchParams.get("ownerId") ?? "";
        return { status: 200, json: { metafields: getMf(ownerType, ownerId) } };
      }
      if (method === "PUT" && (pathname === "/metafields" || pathname === "/imports/order-metafields")) {
        const data = body as { metafields: Array<{ ownerType: string; ownerId: string; namespace: string; key: string; type: string; value: string }> };
        upsertMf(data.metafields);
        return { status: 200, json: { metafields: data.metafields } };
      }

      return { status: 404, json: { error: `unhandled fake route ${method} ${path}` } };
    },
  };

  function seedCustomer(partial: Record<string, any>) {
    const id = partial.id ?? `cust-${seq++}`;
    const row = {
      id,
      version: 1,
      redacted: false,
      email: String(partial.email).toLowerCase(),
      firstName: null,
      lastName: null,
      phone: null,
      shopifyId: null,
      tags: [],
      note: null,
      taxExempt: false,
      addresses: [],
      acceptsMarketing: false,
      marketingConsentAt: null,
      smsMarketingConsent: null,
      createdAt: "2025-09-01T00:00:00.000Z",
      updatedAt: "2025-10-05T12:00:00.000Z",
      ...partial,
    };
    customers.set(id, row);
    return row;
  }

  function seedOrder(partial: Record<string, any>) {
    const id = partial.id ?? `ord-${seq++}`;
    const number = partial.number ?? ++orderNumberSeq;
    const sourceIdentifier = String(partial.sourceIdentifier);
    const row = {
      id,
      number,
      sourceIdentifier,
      placedAt: "2025-10-02T14:30:00.000Z",
      updatedAt: "2025-10-05T12:00:00.000Z",
      body: partial.body ?? {},
      ...partial,
    };
    orders.set(sourceIdentifier, row);
    return row;
  }

  return { api, customers, redactedEmails, orders, metafields, calls, getMf, seedCustomer, seedOrder };
}

describe("normalizeCanonicalTimestamp", () => {
  test("normalizes BigQuery, Postgres, DuckDB SQL timestamps and ISO-8601 strings to UTC ISO-8601", () => {
    assert.equal(normalizeCanonicalTimestamp(null, "source_updated_at"), null);
    assert.equal(normalizeCanonicalTimestamp("2025-10-01T12:34:56Z", "ts"), "2025-10-01T12:34:56.000Z");
    assert.equal(normalizeCanonicalTimestamp("2025-10-01 12:34:56+00", "ts"), "2025-10-01T12:34:56.000Z");
    assert.equal(normalizeCanonicalTimestamp("2025-10-01 12:34:56-05", "ts"), "2025-10-01T17:34:56.000Z");
    assert.equal(normalizeCanonicalTimestamp("2025-10-01 12:34:56+0530", "ts"), "2025-10-01T07:04:56.000Z");
    assert.equal(normalizeCanonicalTimestamp("2025-10-01 12:34:56", "ts"), "2025-10-01T12:34:56.000Z");
    assert.equal(normalizeCanonicalTimestamp("2025-10-01 12:34:56.123456+00:00", "ts"), "2025-10-01T12:34:56.123Z");
  });

  test("rejects malformed, out-of-range, and non-string timestamps", () => {
    for (const bad of ["2025-10-01", "2025-02-30T12:00:00Z", "2025-10-01T25:00:00Z", "2025-10-01T12:00:00+25:00", "", 1700000000]) {
      assert.throws(() => normalizeCanonicalTimestamp(bad, "source_updated_at"), `expected rejection for ${JSON.stringify(bad)}`);
    }
  });
});

describe("parseCanonicalNdjsonLine schema conformance", () => {
  test("accepts conforming customer (shopify + klaviyo) and order records with string or object JSON payloads", () => {
    const shopifyCustomer = parseCanonicalNdjsonLine(`\uFEFF${JSON.stringify(makeCustomerRow())}`, 1);
    assert.equal(shopifyCustomer.ok, true);
    if (shopifyCustomer.ok) {
      assert.equal(shopifyCustomer.record.entity_type, "customer");
      assert.equal(shopifyCustomer.record.source_system, "shopify");
      assert.equal(shopifyCustomer.record.source_updated_at, "2025-10-01T12:34:56.000Z");
      assert.equal(shopifyCustomer.record.default_address_json?.city, "Portland");
    }

    const klaviyoCustomer = parseCanonicalNdjsonLine(JSON.stringify(makeCustomerRow({
      source_system: "klaviyo",
      external_id: "01JKLAVIYO999",
      default_address_json: { address1: "55 Pine Rd", city: "Denver", province_code: "CO", country_code: "US", zip: "80202" },
      payload_json: { locale: "en-US", upstream_external_id: "7001" },
    })), 2);
    assert.equal(klaviyoCustomer.ok, true);
    if (klaviyoCustomer.ok) {
      assert.equal(klaviyoCustomer.record.source_system, "klaviyo");
      assert.equal(klaviyoCustomer.record.default_address_json?.city, "Denver");
    }

    const orderRes = parseCanonicalNdjsonLine(JSON.stringify(makeOrderRow({
      payload_json: { source_name: "pos", processed_at: "2025-10-02 14:30:00" },
    })), 3);
    assert.equal(orderRes.ok, true);
    if (orderRes.ok) {
      assert.equal(orderRes.record.entity_type, "order");
      assert.equal(orderRes.record.closed_at, "2025-10-03T10:00:00.000Z");
    }
  });

  test("rejects schema violations cleanly with line numbers", () => {
    const cases: Array<[string, string, RegExp]> = [
      ["invalid json", "{broken", /valid JSON/i],
      ["non-object json", "[1, 2, 3]", /JSON object/i],
      ["wrong contract_version", JSON.stringify(makeCustomerRow({ contract_version: "archway.migration.v2" })), /contract_version/],
      ["unknown entity_type", JSON.stringify(makeCustomerRow({ entity_type: "product" })), /entity_type/],
      ["klaviyo order forbidden", JSON.stringify(makeOrderRow({ source_system: "klaviyo" })), /source_system/],
      ["unknown customer source_system", JSON.stringify(makeCustomerRow({ source_system: "stripe" })), /source_system/],
      ["extra property forbidden on customer", JSON.stringify({ ...makeCustomerRow(), extra_col: 123 }), /additionalProperties/],
      ["extra property forbidden on order", JSON.stringify({ ...makeOrderRow(), unexpected: true }), /additionalProperties/],
      ["missing required customer key", JSON.stringify((() => { const r = makeCustomerRow(); delete r.tags; return r; })()), /missing required key/],
      ["missing required order key", JSON.stringify((() => { const r = makeOrderRow(); delete r.payload_json; return r; })()), /missing required key/],
      ["non-integer total_minor", JSON.stringify(makeOrderRow({ total_minor: 54.5 })), /safe integer/],
      ["non-boolean is_deleted", JSON.stringify(makeCustomerRow({ is_deleted: "false" })), /is_deleted/],
      ["invalid payload_json string", JSON.stringify(makeOrderRow({ payload_json: "{not-json" })), /valid JSON/],
      ["array payload_json string", JSON.stringify(makeCustomerRow({ default_address_json: "[1,2]" })), /JSON object/],
      ["empty external_id", JSON.stringify(makeCustomerRow({ external_id: "   " })), /external_id/],
      ["invalid timestamp", JSON.stringify(makeOrderRow({ cancelled_at: "2025-13-01 00:00:00" })), /cancelled_at/],
    ];

    for (const [idx, [label, raw, pattern]] of cases.entries()) {
      const lineNum = idx + 1;
      const res = parseCanonicalNdjsonLine(raw, lineNum);
      assert.equal(res.ok, false, `${label} should be rejected`);
      if (!res.ok) {
        assert.equal(res.error.line, lineNum);
        assert.match(res.error.message, pattern, `${label}: ${res.error.message}`);
      }
    }
  });
});

describe("canonical draft conversion and Commerce input contract parity", () => {
  test("converts shopify/klaviyo customers and summary/enriched orders into valid Commerce importer inputs", () => {
    const custParsed = parseCanonicalNdjsonLine(JSON.stringify(makeCustomerRow()), 1);
    assert.equal(custParsed.ok, true);
    assert.equal(custParsed.record.entity_type, "customer");
    const custDraft = canonicalCustomerToDraft(custParsed.record);
    assert.equal(custDraft.sourceId, "7001");
    assert.equal(custDraft.email, "alex@northwind.example");
    assert.equal(custDraft.addresses.length, 1);
    assert.equal(custDraft.addresses[0]?.countryCode, "US");
    assert.deepEqual(custDraft.tags, ["vip", "repeat"]);
    assert.equal(custDraft.note, "Prefers afternoon delivery");
    assert.equal(custDraft.consent?.marketingState, "SUBSCRIBED");
    assert.equal(custDraft.smsConsent?.marketingState, "UNSUBSCRIBED");

    // Klaviyo customer keeps sourceId null so it never overwrites Shopify's customer ID.
    const klaviyoParsed = parseCanonicalNdjsonLine(JSON.stringify(makeCustomerRow({ source_system: "klaviyo", external_id: "KL-88" })), 2);
    assert.equal(klaviyoParsed.ok, true);
    assert.equal(klaviyoParsed.record.entity_type, "customer");
    const klaviyoDraft = canonicalCustomerToDraft(klaviyoParsed.record);
    assert.equal(klaviyoDraft.sourceId, null);
    assert.equal(klaviyoDraft.ref, "klaviyo:KL-88");

    // Summary-only warehouse order synthesizes a balanced summary line item and passes Commerce's `orderImportInput`.
    const summaryOrderParsed = parseCanonicalNdjsonLine(JSON.stringify(makeOrderRow()), 3);
    assert.equal(summaryOrderParsed.ok, true);
    assert.equal(summaryOrderParsed.record.entity_type, "order");
    const summaryOrderDraft = canonicalOrderToDraft(summaryOrderParsed.record);
    const validatedSummary = orderImportInput(summaryOrderDraft.body);
    assert.equal(validatedSummary.sourceIdentifier, "9001");
    assert.equal(validatedSummary.number, 4001);
    assert.equal(validatedSummary.totalMinor, 5400n);
    assert.equal(validatedSummary.lineItems.length, 1);
    assert.equal(validatedSummary.lineItems[0]?.priceMinor, 5000n);
    assert.equal(summaryOrderDraft.warnings.length, 1);

    // Enriched order with explicit line_items, refunds, fulfillments, addresses, and metafields.
    const enrichedParsed = parseCanonicalNdjsonLine(JSON.stringify(makeOrderRow({
      external_id: "gid://shopify/Order/9002",
      order_number: 4002,
      order_name: "#4002",
      subtotal_minor: 6000,
      tax_minor: 0,
      shipping_minor: 0,
      discount_minor: 0,
      total_minor: 6000,
      financial_status: "PARTIALLY_REFUNDED",
      payload_json: JSON.stringify({
        source_name: "web",
        processed_at: "2025-10-02 16:00:00+00",
        line_items: [
          { id: "90021", title: "Alpine Wool Blanket", sku: "AG-BLK-1", quantity: 2, price_minor: 3000, requires_shipping: true },
        ],
        refunds: [
          {
            id: "90022",
            created_at: "2025-10-04 09:00:00+00",
            note: "Returned one blanket",
            amount_minor: 3000,
            refund_line_items: [
              { line_item_id: "90021", quantity: 1, subtotal_minor: 3000, tax_minor: 0, restock_type: "RETURN" },
            ],
          },
        ],
        fulfillments: [
          {
            id: "90023",
            status: "success",
            created_at: "2025-10-03 08:00:00+00",
            tracking_company: "UPS",
            tracking_number: "1ZALPINE01",
            tracking_url: "https://tracking.alpine.example/1ZALPINE01",
            line_items: [{ id: "90021", quantity: 2 }],
          },
        ],
        billing_address: { address1: "10 Summit Way", city: "Bend", province_code: "OR", country_code: "US", zip: "97701" },
        metafields: [{ namespace: "fulfillment", key: "gift_wrap", type: "single_line_text_field", value: "linen" }],
      }),
    })), 4);
    assert.equal(enrichedParsed.ok, true);
    assert.equal(enrichedParsed.record.entity_type, "order");
    const enrichedDraft = canonicalOrderToDraft(enrichedParsed.record);
    const validatedEnriched = orderImportInput(enrichedDraft.body);
    assert.equal(validatedEnriched.sourceIdentifier, "9002");
    assert.equal(validatedEnriched.lineItems.length, 1);
    assert.equal(validatedEnriched.refunds?.length, 1);
    assert.equal(validatedEnriched.refunds?.[0]?.amountMinor, 3000n);
    assert.equal(validatedEnriched.fulfillments?.length, 1);
    assert.equal(enrichedDraft.metafields?.length, 1);
    assert.equal(enrichedDraft.warnings.length, 0);

    // Warehouse summary order with total_refunded_minor (no refunds array) synthesizes summary refund cleanly.
    const refundedSummaryParsed = parseCanonicalNdjsonLine(JSON.stringify(makeOrderRow({
      external_id: "9003",
      order_number: 4003,
      order_name: "#4003",
      subtotal_minor: 4000,
      tax_minor: 0,
      shipping_minor: 0,
      discount_minor: 0,
      total_minor: 4000,
      financial_status: "PARTIALLY_REFUNDED",
      payload_json: JSON.stringify({
        line_item_count: 1,
        total_quantity: 1,
        line_items_total_minor: 4000,
        refund_count: 1,
        total_refunded_minor: 1500,
        processed_at: "2025-10-02 14:30:00+00",
      }),
    })), 5);
    assert.equal(refundedSummaryParsed.ok, true);
    assert.equal(refundedSummaryParsed.record.entity_type, "order");
    const refundedSummaryDraft = canonicalOrderToDraft(refundedSummaryParsed.record);
    const validatedRefunded = orderImportInput(refundedSummaryDraft.body);
    assert.equal(validatedRefunded.refunds?.length, 1);
    assert.equal(validatedRefunded.refunds?.[0]?.amountMinor, 1500n);

    // $0 subscriber-credit book + free-shipping code (net $0 shipping, $3.99 order-level shipping discount).
    const zeroCreditParsed = parseCanonicalNdjsonLine(JSON.stringify(makeOrderRow({
      external_id: "9004",
      order_number: 4004,
      order_name: "#4004",
      email: "reader@storybook.example",
      subtotal_minor: 0,
      tax_minor: 0,
      shipping_minor: 0,
      discount_minor: 399,
      total_minor: 0,
      payload_json: JSON.stringify({
        processed_at: "2025-10-05 11:12:10+00",
        source_name: "web",
        discount_codes: ["FREESHIPCREDIT"],
        line_items: [
          {
            id: "90041",
            title: "Forest Lantern Tale",
            variant_title: "Hardcover / Subscriber Credit",
            sku: "SB-FLT-SUBC",
            quantity: 1,
            price_minor: 0,
            discount_minor: 0,
            requires_shipping: true,
          },
        ],
      }),
    })), 6);
    assert.equal(zeroCreditParsed.ok, true);
    assert.equal(zeroCreditParsed.record.entity_type, "order");
    const zeroCreditDraft = canonicalOrderToDraft(zeroCreditParsed.record);
    const validatedZeroCredit = orderImportInput(zeroCreditDraft.body);
    assert.equal(validatedZeroCredit.totalMinor, 0n);
    assert.equal(validatedZeroCredit.subtotalMinor, 0n);
    assert.equal(validatedZeroCredit.shippingMinor, 0n);
    assert.equal(validatedZeroCredit.discountMinor, 399n);
    assert.equal(validatedZeroCredit.lineItems[0]?.priceMinor, 0n);

    // 100% order-level book discount + free-shipping code where warehouse REST line_items carry placeholder discount_minor: 0.
    const fullComboParsed = parseCanonicalNdjsonLine(JSON.stringify(makeOrderRow({
      external_id: "9005",
      order_number: 4005,
      order_name: "#4005",
      email: "reader@storybook.example",
      subtotal_minor: 0,
      tax_minor: 0,
      shipping_minor: 0,
      discount_minor: 4898,
      total_minor: 0,
      payload_json: JSON.stringify({
        processed_at: "2025-10-05 21:02:41+00",
        source_name: "web",
        discount_codes: ["STORYBOOK-GIFT-BOOK|STORYBOOK-GIFT-SHIP"],
        line_items: [
          {
            id: "90051",
            title: "Moonlit Compass",
            variant_title: "Hardcover / Standard",
            sku: "SB-MLC-STD",
            quantity: 1,
            price_minor: 4499,
            discount_minor: 0,
            requires_shipping: true,
          },
        ],
      }),
    })), 7);
    assert.equal(fullComboParsed.ok, true);
    assert.equal(fullComboParsed.record.entity_type, "order");
    const fullComboDraft = canonicalOrderToDraft(fullComboParsed.record);
    const validatedFullCombo = orderImportInput(fullComboDraft.body);
    assert.equal(validatedFullCombo.totalMinor, 0n);
    assert.equal(validatedFullCombo.subtotalMinor, 0n);
    assert.equal(validatedFullCombo.discountMinor, 4898n);
    assert.equal(validatedFullCombo.lineItems[0]?.priceMinor, 4499n);
    assert.equal(validatedFullCombo.lineItems[0]?.discountMinor, undefined);
  });
});

describe("importCanonicalNdjson streaming, watermark protection, GDPR safety, and silent mode", () => {
  test("streams batches silently (liveEvents=false), reconciles mixed valid/invalid lines, and is idempotent on rerun", async () => {
    const fake = createFakeCommerceApi();
    const lines = [
      JSON.stringify(makeCustomerRow({ external_id: "7001", email: "alex@northwind.example", source_updated_at: "2025-10-01 12:34:56+00" })),
      "",
      "{not-json-at-all",
      JSON.stringify(makeCustomerRow({ source_system: "klaviyo", external_id: "KL-2", email: "jordan@alpine.example", first_name: "Jordan", last_name: "Lee", source_updated_at: "2025-10-01 13:00:00+00" })),
      JSON.stringify(makeOrderRow({ external_id: "9001", order_number: 4001, order_name: "#4001", email: "alex@northwind.example", source_updated_at: "2025-10-02 15:00:00+00" })),
      JSON.stringify(makeOrderRow({ external_id: "9002", order_number: 4002, order_name: "#4002", email: "jordan@alpine.example", source_updated_at: "2025-10-02 16:00:00+00" })),
      JSON.stringify(makeCustomerRow({ external_id: "7099", email: null, is_deleted: false })),
    ];

    async function* streamChunks() {
      for (const line of lines) yield line;
    }

    const first = await importCanonicalNdjson(streamChunks(), {
      api: fake.api,
      batchSize: 2,
      by: "test-backfill",
    });

    assert.equal(first.accepted, 4);
    assert.equal(first.created, 4);
    assert.equal(first.updated, 0);
    assert.equal(first.unchanged, 0);
    assert.equal(first.skippedStale, 0);
    assert.equal(first.skippedDeleted, 0);
    assert.equal(first.rejected, 2);
    assert.equal(first.errors.length, 2);
    assert.equal(first.errors[0]?.line, 3);
    assert.equal(first.errors[1]?.line, 7);

    // Confirm zero write calls ever enabled liveEvents.
    for (const call of fake.calls) {
      if (call.body && typeof call.body === "object" && "liveEvents" in call.body) {
        assert.notEqual((call.body as { liveEvents?: unknown }).liveEvents, true);
      }
    }

    // Re-running the valid lines is completely idempotent: 0 writes, 4 unchanged.
    const validNdjson = [lines[0], lines[3], lines[4], lines[5]].join("\n");
    const callsBeforeRerun = fake.calls.length;
    const second = await importCanonicalNdjson(validNdjson, { api: fake.api, batchSize: 2 });
    assert.equal(second.accepted, 4);
    assert.equal(second.created, 0);
    assert.equal(second.updated, 0);
    assert.equal(second.unchanged, 4);
    assert.equal(second.skippedStale, 0);
    assert.equal(second.rejected, 0);
    assert.deepEqual(second.errors, []);

    const rerunWrites = fake.calls.slice(callsBeforeRerun).filter((c) => c.method !== "GET");
    assert.deepEqual(rerunWrites, [], "idempotent rerun must perform zero write calls");
  });

  test("enforces monotonic source_updated_at watermark protection against newer Commerce customers, orders, and out-of-order stream rows", async () => {
    const fake = createFakeCommerceApi();

    // Seed a live-mirrored customer updated at 2025-10-05T12:00:00Z and a live-mirrored order updated at 2025-10-05T12:00:00Z.
    const liveCust = fake.seedCustomer({
      shopifyId: "8001",
      email: "taylor@northwind.example",
      firstName: "Taylor-Live",
      lastName: "Chen",
      tags: ["live-vip"],
      updatedAt: "2025-10-05T12:00:00.000Z",
    });
    const liveOrder = fake.seedOrder({
      sourceIdentifier: "9501",
      number: 5501,
      placedAt: "2025-10-02T10:00:00.000Z",
      updatedAt: "2025-10-05T12:00:00.000Z",
    });

    const ndjson = [
      // 1. Stale historical customer snapshot (Oct 1 < Oct 5): MUST be skipped without overwriting Taylor-Live.
      JSON.stringify(makeCustomerRow({
        external_id: "8001",
        email: "taylor@northwind.example",
        first_name: "Taylor-Stale",
        tags: "old-tag",
        source_updated_at: "2025-10-01 09:00:00+00",
      })),
      // 2. Stale historical order snapshot (Oct 3 < Oct 5) with metafield: MUST be skipped without writing metafields.
      JSON.stringify(makeOrderRow({
        external_id: "9501",
        order_number: 5501,
        order_name: "#5501",
        email: "taylor@northwind.example",
        source_updated_at: "2025-10-03 09:00:00+00",
        payload_json: JSON.stringify({
          source_name: "web",
          processed_at: "2025-10-02 10:00:00+00",
          metafields: [{ namespace: "stale", key: "flag", type: "single_line_text_field", value: "should-not-write" }],
        }),
      })),
      // 3. Newer snapshot for the same customer (Oct 6 > Oct 5): MUST update cleanly.
      JSON.stringify(makeCustomerRow({
        external_id: "8001",
        email: "taylor@northwind.example",
        first_name: "Taylor-Newer",
        tags: "live-vip, upgraded",
        source_updated_at: "2025-10-06 08:00:00+00",
      })),
      // 4. Out-of-order older row for a brand-new customer within the same stream (Oct 4 created, then Oct 2 skipped).
      JSON.stringify(makeCustomerRow({
        external_id: "8002",
        email: "casey@alpine.example",
        first_name: "Casey-Fresh",
        source_updated_at: "2025-10-04 10:00:00+00",
      })),
      JSON.stringify(makeCustomerRow({
        external_id: "8002",
        email: "casey@alpine.example",
        first_name: "Casey-Older",
        source_updated_at: "2025-10-02 10:00:00+00",
      })),
    ].join("\n");

    const summary = await importCanonicalNdjson(ndjson, { api: fake.api, batchSize: 10 });
    assert.equal(summary.accepted, 5);
    assert.equal(summary.created, 1);
    assert.equal(summary.updated, 1);
    assert.equal(summary.unchanged, 0);
    assert.equal(summary.skippedStale, 3);
    assert.equal(summary.skippedDeleted, 0);
    assert.equal(summary.rejected, 0);
    assert.deepEqual(summary.errors, []);

    assert.equal(fake.customers.get(liveCust.id).firstName, "Taylor-Newer");
    assert.deepEqual(fake.getMf("ORDER", liveOrder.id), [], "stale order must not write metafields");
    const casey = [...fake.customers.values()].find((c) => c.email === "casey@alpine.example");
    assert.equal(casey?.firstName, "Casey-Fresh");

    // Newer snapshot for the existing order (Oct 6 > Oct 5) DOES apply new order metafields.
    const newerOrderSummary = await importCanonicalNdjson(
      JSON.stringify(makeOrderRow({
        external_id: "9501",
        order_number: 5501,
        order_name: "#5501",
        email: "taylor@northwind.example",
        source_updated_at: "2025-10-06 09:00:00+00",
        payload_json: JSON.stringify({
          source_name: "web",
          processed_at: "2025-10-02 10:00:00+00",
          metafields: [{ namespace: "ops", key: "warehouse_wave", type: "single_line_text_field", value: "wave-2" }],
        }),
      })),
      { api: fake.api },
    );
    assert.equal(newerOrderSummary.accepted, 1);
    assert.equal(newerOrderSummary.updated, 1);
    assert.equal(newerOrderSummary.skippedStale, 0);
    assert.deepEqual(fake.getMf("ORDER", liveOrder.id), [
      { namespace: "ops", key: "warehouse_wave", type: "single_line_text_field", value: "wave-2" },
    ]);
  });

  test("never resurrects GDPR-redacted customers or imports is_deleted tombstones, and supports zero-write dryRun", async () => {
    const fake = createFakeCommerceApi();
    fake.redactedEmails.add("erased@northwind.example");

    const ndjson = [
      // Deleted customer tombstone (even with null email).
      JSON.stringify(makeCustomerRow({ external_id: "7101", email: null, is_deleted: true })),
      // Deleted order tombstone.
      JSON.stringify(makeOrderRow({ external_id: "9101", is_deleted: true })),
      // Active backfill row targeting a GDPR-redacted customer.
      JSON.stringify(makeCustomerRow({ external_id: "7102", email: "erased@northwind.example", first_name: "ShouldNotExist", is_deleted: false })),
      // Active order targeting a GDPR-redacted customer.
      JSON.stringify(makeOrderRow({ external_id: "9102", email: "erased@northwind.example", is_deleted: false })),
      // Brand-new valid customer.
      JSON.stringify(makeCustomerRow({ external_id: "7103", email: "sam@alpine.example", first_name: "Sam", is_deleted: false })),
    ].join("\n");

    // Dry run reports exact actions with zero write calls.
    const drySummary = await importCanonicalNdjson(ndjson, { api: fake.api, dryRun: true, batchSize: 2 });
    assert.equal(drySummary.accepted, 5);
    assert.equal(drySummary.created, 1);
    assert.equal(drySummary.skippedDeleted, 4);
    assert.equal(drySummary.rejected, 0);
    assert.equal(fake.calls.filter((c) => c.method !== "GET").length, 0, "dryRun must not execute any write calls");

    // Live silent backfill creates only Sam and never touches erased@northwind.example.
    const liveSummary = await importCanonicalNdjson(ndjson, { api: fake.api, dryRun: false, batchSize: 2 });
    assert.equal(liveSummary.accepted, 5);
    assert.equal(liveSummary.created, 1);
    assert.equal(liveSummary.skippedDeleted, 4);
    assert.equal(liveSummary.rejected, 0);
    assert.deepEqual(liveSummary.errors, []);
    assert.equal([...fake.customers.values()].some((c) => c.email === "erased@northwind.example"), false);
    assert.equal([...fake.customers.values()].some((c) => c.email === "sam@alpine.example"), true);
    assert.equal(fake.orders.has("9101"), false);
    assert.equal(fake.orders.has("9102"), false);
  });

  test("omits customer email PII from lookup error diagnostics", async () => {
    const email = "private.buyer@northwind.example";
    const failingApi: Api = {
      async call() {
        return { status: 403, json: { error: `Denied lookup for ${email}` } };
      },
    };
    const summary = await importCanonicalNdjson(
      JSON.stringify(makeCustomerRow({ external_id: "7555", email })),
      { api: failingApi },
    );
    assert.equal(summary.errors.length, 1);
    assert.equal(summary.errors[0]?.line, 1);
    const serialized = JSON.stringify(summary).toLowerCase();
    assert.equal(serialized.includes(email), false, "customer lookup error must not leak email PII");
  });

  test("streams NDJSON files from disk line-by-line via importCanonicalNdjsonFile", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canonical-ndjson-file-"));
    const ndjsonPath = join(dir, "backfill.ndjson");
    try {
      writeFileSync(
        ndjsonPath,
        [
          JSON.stringify(makeCustomerRow({ external_id: "7201", email: "morgan@northwind.example" })),
          JSON.stringify(makeOrderRow({ external_id: "9201", order_number: 4201, order_name: "#4201", email: "morgan@northwind.example" })),
        ].join("\n") + "\n",
        "utf8",
      );
      const fake = createFakeCommerceApi();
      const summary = await importCanonicalNdjsonFile(ndjsonPath, { api: fake.api, batchSize: 1 });
      assert.equal(summary.accepted, 2);
      assert.equal(summary.created, 2);
      assert.equal(summary.rejected, 0);
      assert.deepEqual(summary.errors, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("scripts/import-canonical-ndjson.ts CLI runner", () => {
  test("parses flags, validates env, runs dry-run/live backfills, and never leaks admin tokens", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canonical-ndjson-cli-"));
    const ndjsonPath = join(dir, "export.ndjson");
    try {
      writeFileSync(ndjsonPath, `${JSON.stringify(makeCustomerRow())}\n`, "utf8");

      const defaults = parseBackfillCliArgs(["--file", ndjsonPath]);
      assert.equal(defaults.batchSize, 500);

      const parsed = parseBackfillCliArgs(["--file", ndjsonPath, "--batch-size", "25", "--dry-run", "--by", "warehouse-backfill", "--currency", "usd"]);
      assert.equal(parsed.file, ndjsonPath);
      assert.equal(parsed.batchSize, 25);
      assert.equal(parsed.dryRun, true);
      assert.equal(parsed.by, "warehouse-backfill");
      assert.equal(parsed.currency, "USD");

      assert.throws(() => parseBackfillCliArgs([]), /--file/);
      assert.throws(() => parseBackfillCliArgs(["--file", ndjsonPath, "--batch-size", "0"]), /--batch-size/);
      assert.throws(() => parseBackfillCliArgs(["--file", ndjsonPath, "--currency", "US"]), /--currency/);

      const secretToken = "test-commerce-backfill-secret-token";
      const env = {
        COMMERCE_API_URL: "http://127.0.0.1:4732",
        COMMERCE_ORG_ID: "org-northwind",
        COMMERCE_ADMIN_TOKEN: secretToken,
      };
      const stdout: string[] = [];
      const stderr: string[] = [];

      // Missing env vars return exit code 2.
      const missingEnv = await runBackfillCli(["--file", ndjsonPath], {}, {
        writeLine: (l) => stdout.push(l),
        writeError: (l) => stderr.push(l),
      });
      assert.equal(missingEnv.exitCode, 2);

      // Missing file returns exit code 2.
      const missingFile = await runBackfillCli(["--file", join(dir, "missing.ndjson")], env, {
        writeLine: (l) => stdout.push(l),
        writeError: (l) => stderr.push(l),
      });
      assert.equal(missingFile.exitCode, 2);

      // Successful dry-run prints structured JSON summary and returns exit code 0.
      const okRun = await runBackfillCli(
        ["--file", ndjsonPath, "--batch-size", "10", "--dry-run", "--by", "ops-backfill"],
        env,
        {
          writeLine: (l) => stdout.push(l),
          writeError: (l) => stderr.push(l),
          runImportFile: async (filePath, options) => {
            assert.equal(filePath, ndjsonPath);
            assert.equal(options.batchSize, 10);
            assert.equal(options.dryRun, true);
            assert.equal(options.by, "ops-backfill");
            return {
              accepted: 1,
              created: 1,
              updated: 0,
              unchanged: 0,
              skippedStale: 0,
              skippedDeleted: 0,
              rejected: 0,
              errors: [],
            };
          },
        },
      );
      assert.equal(okRun.exitCode, 0);
      const printed = JSON.parse(stdout.at(-1)!) as { dryRun: boolean; summary: { created: number } };
      assert.equal(printed.dryRun, true);
      assert.equal(printed.summary.created, 1);

      // Run with rejected lines returns exit code 1 and redacts secret tokens from errors.
      const rejectedRun = await runBackfillCli(
        ["--file", ndjsonPath],
        env,
        {
          writeLine: (l) => stdout.push(l),
          writeError: (l) => stderr.push(l),
          runImportFile: async () => ({
            accepted: 0,
            created: 0,
            updated: 0,
            unchanged: 0,
            skippedStale: 0,
            skippedDeleted: 0,
            rejected: 1,
            errors: [{ line: 1, kind: "source", ref: "line 1", message: `Upstream error leaked ${secretToken}` }],
          }),
        },
      );
      assert.equal(rejectedRun.exitCode, 1);

      // Thrown error also redacts secret tokens.
      const thrownRun = await runBackfillCli(
        ["--file", ndjsonPath],
        env,
        {
          writeLine: (l) => stdout.push(l),
          writeError: (l) => stderr.push(l),
          runImportFile: async () => { throw new Error(`Auth failure for ${secretToken}`); },
        },
      );
      assert.equal(thrownRun.exitCode, 1);

      const allLogs = [...stdout, ...stderr].join("\n");
      assert.equal(allLogs.includes(secretToken), false, "CLI output must never leak COMMERCE_ADMIN_TOKEN");
      assert.ok(allLogs.includes("[REDACTED]"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("POST /admin/v1/orgs/:orgId/import/canonical-ndjson (live PG18)", () => {
  let shop: MockShop;

  before(async () => {
    shop = await mockShop("canonical_bulk");
  });

  after(async () => {
    await shop.dropAll();
  });

  const postBulkNdjson = async (
    body: string,
    query = "",
    opts: { orgId?: string; token?: string; contentType?: string } = {},
  ) => {
    const targetOrg = opts.orgId ?? shop.orgId;
    const token = opts.token ?? ADMIN_TOKEN;
    const res = await shop.app.request(`/admin/v1/orgs/${targetOrg}/import/canonical-ndjson${query}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": opts.contentType ?? "application/x-ndjson",
      },
      body,
    });
    return { status: res.status, json: await res.json() as any };
  };

  test("bulk imports customers, enriched/summary/$0 subscriber-credit orders, dryRun=1, idempotent replay, zero outbox, and passes check-invariants.sql", async () => {
    const outboxBefore = await shop.topics();
    const customersBefore = Number((await shop.one<{ n: number }>("select count(*)::int as n from base.cm__customers where org_id = $1", [shop.orgId])).n);
    const ordersBefore = Number((await shop.one<{ n: number }>("select count(*)::int as n from base.cm__orders where org_id = $1", [shop.orgId])).n);

    // Seed a GDPR-redacted email so we verify bulk import never resurrects redacted customers or orders.
    const redactedEmail = "erased.reader@storybook.example";
    await shop.db.insert(redactedEmails).values({ orgId: shop.orgId, emailSha256: emailHash(redactedEmail) });

    const ndjsonLines = [
      // 1. Shopify customer with default address + email/SMS consents + metafield
      JSON.stringify(makeCustomerRow({
        external_id: "81001",
        email: "clara@storybook.example",
        first_name: "Clara",
        last_name: "Vance",
        source_updated_at: "2025-11-01 10:00:00+00",
        source_created_at: "2025-10-01 08:00:00+00",
        payload_json: JSON.stringify({
          tax_exempt: false,
          note: "Story club member",
          email_marketing_consent_state: "SUBSCRIBED",
          email_marketing_consent_updated_at: "2025-11-01 09:00:00+00",
          sms_marketing_consent_state: "SUBSCRIBED",
          sms_marketing_consent_updated_at: "2025-11-01 09:30:00+00",
          metafields: [{ namespace: "loyalty", key: "tier", type: "single_line_text_field", value: "gold" }],
        }),
      })),
      // 2. Klaviyo customer
      JSON.stringify(makeCustomerRow({
        source_system: "klaviyo",
        external_id: "KL-81002",
        email: "devon@storybook.example",
        first_name: "Devon",
        last_name: "Park",
        source_updated_at: "2025-11-01 11:00:00+00",
        default_address_json: JSON.stringify({
          address1: "22 Cedar Ln",
          city: "Seattle",
          province_code: "WA",
          country_code: "US",
          zip: "98101",
        }),
      })),
      // 3. Enriched order with line items, shipping lines, discount code, fulfillment, and partial refund
      JSON.stringify(makeOrderRow({
        external_id: "89001",
        order_number: 89001,
        order_name: "#89001",
        email: "clara@storybook.example",
        subtotal_minor: 5000,
        tax_minor: 500,
        shipping_minor: 800,
        discount_minor: 1000,
        total_minor: 6300,
        financial_status: "PARTIALLY_REFUNDED",
        fulfillment_status: "FULFILLED",
        source_created_at: "2025-11-02 12:00:00+00",
        source_updated_at: "2025-11-03 12:00:00+00",
        payload_json: JSON.stringify({
          source_name: "web",
          processed_at: "2025-11-02 12:00:00+00",
          discount_codes: ["FALL10"],
          shipping_lines: [{ title: "Standard Ground", price_minor: 800 }],
          line_items: [
            { id: "890011", title: "Illustrated Atlas", sku: "SB-ATLAS-01", quantity: 2, price_minor: 3000, discount_minor: 1000, tax_minor: 500, requires_shipping: true },
          ],
          fulfillments: [
            {
              id: "890012",
              status: "success",
              created_at: "2025-11-02 18:00:00+00",
              tracking_company: "UPS",
              tracking_number: "1ZSTORY89001",
              line_items: [{ id: "890011", quantity: 2 }],
            },
          ],
          refunds: [
            {
              id: "890013",
              created_at: "2025-11-03 11:00:00+00",
              note: "Damaged dust jacket",
              amount_minor: 2500,
              refund_line_items: [
                { line_item_id: "890011", quantity: 1, subtotal_minor: 2500, tax_minor: 0, restock_type: "RETURN" },
              ],
            },
          ],
          metafields: [{ namespace: "ops", key: "gift_note", type: "single_line_text_field", value: "Happy reading" }],
        }),
      })),
      // 4. $0 subscriber-credit book + free-shipping code order (net $0 shipping, $3.99 order-level shipping discount)
      JSON.stringify(makeOrderRow({
        external_id: "89002",
        order_number: 89002,
        order_name: "#89002",
        email: "devon@storybook.example",
        subtotal_minor: 0,
        tax_minor: 0,
        shipping_minor: 0,
        discount_minor: 399,
        total_minor: 0,
        financial_status: "PAID",
        fulfillment_status: "UNFULFILLED",
        source_created_at: "2025-11-02 14:00:00+00",
        source_updated_at: "2025-11-02 14:05:00+00",
        payload_json: JSON.stringify({
          source_name: "web",
          processed_at: "2025-11-02 14:00:00+00",
          discount_codes: ["SUBSCRIBER-FREESHIP"],
          shipping_lines: [{ title: "Subscriber Free Shipping", price_minor: 0 }],
          line_items: [
            { id: "890021", title: "Lantern Cove", variant_title: "Hardcover / Credit", sku: "SB-LC-CRED", quantity: 1, price_minor: 0, discount_minor: 0, requires_shipping: true },
          ],
        }),
      })),
      // 5. Summary order (auto-creates implicit customer for guest/unseen email)
      JSON.stringify(makeOrderRow({
        external_id: "89003",
        order_number: 89003,
        order_name: "#89003",
        email: "new.buyer@storybook.example",
        subtotal_minor: 4500,
        tax_minor: 500,
        shipping_minor: 400,
        discount_minor: 500,
        total_minor: 5400,
        source_created_at: "2025-11-02 15:00:00+00",
        source_updated_at: "2025-11-02 15:00:00+00",
      })),
      // 6. Deleted tombstone customer
      JSON.stringify(makeCustomerRow({ external_id: "81099", email: null, is_deleted: true })),
      // 7. GDPR-redacted customer
      JSON.stringify(makeCustomerRow({ external_id: "81098", email: redactedEmail, first_name: "Never", is_deleted: false })),
      // 8. GDPR-redacted order
      JSON.stringify(makeOrderRow({ external_id: "89098", order_number: 89098, order_name: "#89098", email: redactedEmail, is_deleted: false })),
    ];
    const ndjsonPayload = ndjsonLines.join("\n");

    // 1) ?dryRun=1 returns exact predicted counts and performs ZERO DB mutations.
    const dryRes = await postBulkNdjson(ndjsonPayload, "?dryRun=1");
    assert.equal(dryRes.status, 200, JSON.stringify(dryRes.json));
    assert.equal(dryRes.json.dryRun, true);
    assert.equal(dryRes.json.accepted, 8, JSON.stringify(dryRes.json));
    assert.equal(dryRes.json.created, 5);
    assert.equal(dryRes.json.updated, 0);
    assert.equal(dryRes.json.skippedStale, 0);
    assert.equal(dryRes.json.skippedDeleted, 3);
    assert.equal(dryRes.json.rejected, 0);
    assert.deepEqual(dryRes.json.errors, []);

    assert.equal(Number((await shop.one<{ n: number }>("select count(*)::int as n from base.cm__customers where org_id = $1", [shop.orgId])).n), customersBefore);
    assert.equal(Number((await shop.one<{ n: number }>("select count(*)::int as n from base.cm__orders where org_id = $1", [shop.orgId])).n), ordersBefore);

    // 2) Live bulk import commits everything in ONE transaction with zero outbox emissions.
    const liveRes = await postBulkNdjson(ndjsonPayload);
    assert.equal(liveRes.status, 200, JSON.stringify(liveRes.json));
    assert.equal(liveRes.json.dryRun, false);
    assert.equal(liveRes.json.accepted, 8);
    assert.equal(liveRes.json.created, 5);
    assert.equal(liveRes.json.updated, 0);
    assert.equal(liveRes.json.skippedStale, 0);
    assert.equal(liveRes.json.skippedDeleted, 3);
    assert.equal(liveRes.json.rejected, 0);
    assert.deepEqual(liveRes.json.errors, []);

    assert.deepEqual(await shop.topics(), outboxBefore, "bulk canonical import must emit zero outbox/email/webhook events");

    // Verify customer rows, default address, consents, metafields, shipping lines, and $0 subscriber-credit order.
    const clara = await shop.one("select id, first_name, accepts_marketing, sms_marketing_state, tags from base.cm__customers where org_id = $1 and email = $2", [shop.orgId, "clara@storybook.example"]);
    assert.equal(clara.first_name, "Clara");
    assert.equal(clara.accepts_marketing, true);
    assert.equal(clara.sms_marketing_state, "subscribed");
    const claraAddrs = await shop.t_pool_rows("select address1, is_default from base.cm__customer_addresses where org_id = $1 and customer_id = $2", [shop.orgId, clara.id]);
    assert.deepEqual(claraAddrs, [{ address1: "100 Harbor Way", is_default: true }]);
    const claraMf = await shop.t_pool_rows("select namespace, key, value from base.cm__metafields where org_id = $1 and owner_type = 'CUSTOMER' and owner_id = $2", [shop.orgId, clara.id]);
    assert.deepEqual(claraMf, [{ namespace: "loyalty", key: "tier", value: "gold" }]);

    const creditOrder = await shop.one("select id, total_minor::text total, shipping_minor::text shipping, discount_minor::text discount from base.cm__orders where org_id = $1 and source_id = '89002'", [shop.orgId]);
    assert.deepEqual({ total: creditOrder.total, shipping: creditOrder.shipping, discount: creditOrder.discount }, { total: "0", shipping: "0", discount: "0" });
    const shipLines = await shop.t_pool_rows("select title, price_minor::text price from base.cm__order_shipping_lines where org_id = $1 and order_id in (select id from base.cm__orders where org_id = $1 and source_id in ('89001', '89002')) order by title", [shop.orgId]);
    assert.deepEqual(shipLines, [
      { title: "Standard Ground", price: "800" },
      { title: "Subscriber Free Shipping", price: "0" },
    ]);

    // Redacted person was never created.
    const redactedExists = await shop.one<{ n: number }>("select count(*)::int as n from base.cm__customers where org_id = $1 and email = $2", [shop.orgId, redactedEmail]);
    assert.equal(Number(redactedExists.n), 0);

    // 3) Idempotent replay of the exact 5 active rows yields created: 0, updated: 0, skippedStale: 5, rejected: 0.
    const activeOnlyNdjson = ndjsonLines.slice(0, 5).join("\n");
    const replayRes = await postBulkNdjson(activeOnlyNdjson);
    assert.equal(replayRes.status, 200, JSON.stringify(replayRes.json));
    assert.equal(replayRes.json.created, 0);
    assert.equal(replayRes.json.updated, 0);
    assert.equal(replayRes.json.skippedStale, 5);
    assert.equal(replayRes.json.rejected, 0);
    assert.deepEqual(replayRes.json.errors, []);

    // 4) application/json `{ records: [...] }` updates newer customer while skipping older stale customer.
    const jsonRes = await postBulkNdjson(
      JSON.stringify({
        records: [
          makeCustomerRow({
            external_id: "81001",
            email: "clara@storybook.example",
            first_name: "Clara-Updated",
            last_name: "Vance",
            tags: "vip, founder",
            source_updated_at: "2025-11-05 10:00:00+00",
          }),
          makeCustomerRow({
            source_system: "klaviyo",
            external_id: "KL-81002",
            email: "devon@storybook.example",
            first_name: "Devon-Stale",
            source_updated_at: "2025-10-15 10:00:00+00",
          }),
        ],
      }),
      "",
      { contentType: "application/json" },
    );
    assert.equal(jsonRes.status, 200, JSON.stringify(jsonRes.json));
    assert.equal(jsonRes.json.created, 0);
    assert.equal(jsonRes.json.updated, 1);
    assert.equal(jsonRes.json.skippedStale, 1);
    assert.equal(jsonRes.json.rejected, 0);

    const claraAfter = await shop.one("select first_name, tags from base.cm__customers where org_id = $1 and email = $2", [shop.orgId, "clara@storybook.example"]);
    assert.equal(claraAfter.first_name, "Clara-Updated");
    assert.deepEqual(claraAfter.tags, ["vip", "founder"]);
    const devonAfter = await shop.one("select first_name from base.cm__customers where org_id = $1 and email = $2", [shop.orgId, "devon@storybook.example"]);
    assert.equal(devonAfter.first_name, "Devon");

    // 5) scripts/check-invariants.sql MUST pass with 0 violations across the entire database.
    assert.deepEqual(await checkInvariants(shop.pool), []);
    assert.deepEqual(await shop.topics(), outboxBefore);
  });

  test("isolates malformed/unsupported/invalid rows with PII-redacted errors without aborting valid rows, and enforces limits", async () => {
    const privateEmail = "secret.member@storybook.example";
    const batch = [
      "{not-valid-json",
      JSON.stringify(makeCustomerRow({ entity_type: "product", external_id: "P-1" })),
      JSON.stringify(makeOrderRow({
        external_id: "89501",
        order_number: 89501,
        order_name: "#89501",
        email: privateEmail,
        subtotal_minor: 5000,
        discount_minor: 0,
        shipping_minor: 0,
        tax_minor: 0,
        total_minor: 1000,
        payload_json: JSON.stringify({
          processed_at: "2025-11-04 12:00:00+00",
          line_items: [{ id: "895011", title: "Heavy Book", quantity: 1, price_minor: 5000 }],
        }),
      })),
      JSON.stringify(makeCustomerRow({
        external_id: "81502",
        email: "valid.survivor@storybook.example",
        first_name: "Survivor",
        source_updated_at: "2025-11-04 12:00:00+00",
      })),
    ].join("\n");

    const res = await postBulkNdjson(batch);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.created, 1);
    assert.equal(res.json.rejected, 3);
    assert.equal(res.json.errors.length, 3);
    assert.equal(JSON.stringify(res.json).toLowerCase().includes(privateEmail), false, "errors must never leak email PII");

    const survivor = await shop.one("select first_name from base.cm__customers where org_id = $1 and email = $2", [shop.orgId, "valid.survivor@storybook.example"]);
    assert.equal(survivor.first_name, "Survivor");

    // > 1,000 records returns 400
    const tooMany = Array.from({ length: 1001 }, (_, i) => JSON.stringify(makeCustomerRow({ external_id: `over-${i}`, is_deleted: true, email: null }))).join("\n");
    const overLimit = await postBulkNdjson(tooMany);
    assert.equal(overLimit.status, 400);

    // > 10 MiB body returns 413
    const overBytes = "x".repeat(10 * 1024 * 1024 + 64);
    const tooLarge = await postBulkNdjson(overBytes);
    assert.equal(tooLarge.status, 413);
  });

  test("enforces tenant RLS isolation, PII scope, scoped staff RBAC, and level-1 governance on order imports", async () => {
    const { orgId: otherOrgId } = await seedShop(shop.db);
    const otherOwnerToken = testKey("canonical-bulk-other-org-owner");
    await seedKey(shop.db, otherOrgId, otherOwnerToken, "owner");

    // Cross-org token rejected 401.
    const crossOrg = await postBulkNdjson(
      JSON.stringify(makeCustomerRow({ external_id: "82001", email: "shared@storybook.example" })),
      "",
      { orgId: shop.orgId, token: otherOwnerToken },
    );
    assert.equal(crossOrg.status, 401);

    // Agent key without customer_pii rejected 403.
    const { key: ownerForAgentKey, id: ownerPrincipalId } = await createKey(shop.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Bulk Owner" });
    assert.ok(ownerForAgentKey);
    const { key: agentNoPii } = await createKey(shop.db, { orgId: shop.orgId, kind: "agent", role: "staff", display: "NoPii Agent", onBehalfOf: ownerPrincipalId });
    const agentDenied = await postBulkNdjson(
      JSON.stringify(makeCustomerRow({ external_id: "82002", email: "nopii@storybook.example" })),
      "",
      { token: agentNoPii },
    );
    assert.equal(agentDenied.status, 403);

    // Scoped staff key lacking read_settings / write_customers rejected 403.
    const { key: packerKey } = await createKey(shop.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Scoped Packer", access: ROLE_PRESETS.orders_fulfillment });
    const scopedDenied = await postBulkNdjson(
      JSON.stringify(makeCustomerRow({ external_id: "82003", email: "scoped@storybook.example" })),
      "",
      { token: packerKey },
    );
    assert.equal(scopedDenied.status, 403);

    // Non-owner legacy staff key can import level-2 customers, but gets 409 on level-1 orders (needs owner approval).
    const { key: staffKey } = await createKey(shop.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Legacy Staff" });
    const staffOrder = await postBulkNdjson(
      JSON.stringify(makeOrderRow({ external_id: "89901", order_number: 89901, order_name: "#89901", email: "staff.order@storybook.example" })),
      "",
      { token: staffKey },
    );
    assert.equal(staffOrder.status, 409);

    // Two distinct orgs importing the exact same customer email and order external_id remain completely isolated.
    const sharedBatch = [
      JSON.stringify(makeCustomerRow({ external_id: "83001", email: "tenant.iso@storybook.example", first_name: "OrgA" })),
      JSON.stringify(makeOrderRow({ external_id: "89301", order_number: 89301, order_name: "#89301", email: "tenant.iso@storybook.example" })),
    ].join("\n");
    const orgARes = await postBulkNdjson(sharedBatch, "", { orgId: shop.orgId, token: ADMIN_TOKEN });
    assert.equal(orgARes.status, 200, JSON.stringify(orgARes.json));
    assert.equal(orgARes.json.created, 2);

    const sharedBatchB = [
      JSON.stringify(makeCustomerRow({ external_id: "83001", email: "tenant.iso@storybook.example", first_name: "OrgB" })),
      JSON.stringify(makeOrderRow({ external_id: "89301", order_number: 89301, order_name: "#89301", email: "tenant.iso@storybook.example" })),
    ].join("\n");
    const orgBRes = await postBulkNdjson(sharedBatchB, "", { orgId: otherOrgId, token: otherOwnerToken });
    assert.equal(orgBRes.status, 200, JSON.stringify(orgBRes.json));
    assert.equal(orgBRes.json.created, 2);

    const nameA = await shop.one("select first_name from base.cm__customers where org_id = $1 and email = $2", [shop.orgId, "tenant.iso@storybook.example"]);
    const nameB = await shop.one("select first_name from base.cm__customers where org_id = $1 and email = $2", [otherOrgId, "tenant.iso@storybook.example"]);
    assert.equal(nameA.first_name, "OrgA");
    assert.equal(nameB.first_name, "OrgB");
    assert.deepEqual(await checkInvariants(shop.pool), []);
  });

  test("importCanonicalNdjsonFile automatically posts to bulk endpoint and falls back to legacy REST on 404/405", async () => {
    const dir = mkdtempSync(join(tmpdir(), "canonical-ndjson-bulk-file-"));
    const ndjsonPath = join(dir, "bulk.ndjson");
    try {
      const content = [
        JSON.stringify(makeCustomerRow({ external_id: "84001", email: "stream.bulk@storybook.example", first_name: "Stream" })),
        "",
        "{broken-line",
        JSON.stringify(makeOrderRow({ external_id: "89401", order_number: 89401, order_name: "#89401", email: "stream.bulk@storybook.example" })),
      ].join("\n") + "\n";
      writeFileSync(ndjsonPath, content, "utf8");

      const liveApi = appApi(shop.app, shop.orgId, ADMIN_TOKEN);
      let bulkCalls = 0;
      const spiedApi: Api = {
        call: (m, p, b) => liveApi.call(m, p, b),
        callRaw: (m, p, b, ct) => {
          bulkCalls++;
          return liveApi.callRaw!(m, p, b, ct);
        },
      };

      const bulkSummary = await importCanonicalNdjsonFile(ndjsonPath, { api: spiedApi, batchSize: 500 });
      assert.equal(bulkCalls, 1, "importCanonicalNdjsonFile must use POST /import/canonical-ndjson automatically");
      assert.equal(bulkSummary.created, 2);
      assert.equal(bulkSummary.rejected, 1);
      assert.equal(bulkSummary.errors[0]?.line, 3, "error line number must map back to original file line 3");
      assert.deepEqual(await checkInvariants(shop.pool), []);

      // Graceful 404 fallback to legacy per-record REST.
      const fake = createFakeCommerceApi();
      let attemptedBulk = 0;
      const fallbackApi: Api = {
        call: (m, p, b) => fake.api.call(m, p, b),
        async callRaw(_m, _p, _b, _ct) {
          attemptedBulk++;
          return { status: 404, json: { error: "Not Found" } };
        },
      };
      const fallbackSummary = await importCanonicalNdjsonFile(ndjsonPath, { api: fallbackApi, batchSize: 500 });
      assert.equal(attemptedBulk, 1, "attempts bulk once then switches to legacy REST");
      assert.equal(fallbackSummary.created, 2);
      assert.equal(fallbackSummary.rejected, 1);
      assert.equal(fallbackSummary.errors[0]?.line, 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("canonical NDJSON normalizes US/CA formatted customer & address phones, drops invalid phones, and preserves strict direct /customers validation", async () => {
    const parsedFormatted = parseCanonicalNdjsonLine(
      JSON.stringify(makeCustomerRow({
        external_id: "85001",
        email: "phone.norm@northwind.example",
        phone: "(555) 555-0199",
        default_address_json: JSON.stringify({
          address1: "400 Alpine Way",
          city: "Portland",
          province_code: "OR",
          country_code: "US",
          zip: "97201",
          phone: "1-555-555-0144",
        }),
        payload_json: JSON.stringify({
          addresses: [
            {
              address1: "14 Baker Ln",
              city: "London",
              country_code: "GB",
              zip: "NW1 6XE",
              phone: "+44 20 7946 0958",
            },
            {
              address1: "500 Cedar St",
              city: "Seattle",
              province_code: "WA",
              country_code: "US",
              zip: "98101",
              phone: "(555) 555-0199 ext 12",
            },
          ],
        }),
      })),
      1,
    );
    assert.equal(parsedFormatted.ok, true);
    assert.equal(parsedFormatted.record.entity_type, "customer");
    const formattedDraft = canonicalCustomerToDraft(parsedFormatted.record);
    assert.equal(formattedDraft.phone, "+15555550199");
    assert.deepEqual(
      formattedDraft.addresses.map((a) => ({ countryCode: a.countryCode, phone: a.phone })),
      [
        { countryCode: "US", phone: "+15555550144" },
        { countryCode: "GB", phone: "+442079460958" },
        { countryCode: "US", phone: null },
      ],
    );
    assert.ok(formattedDraft.warnings.includes("omitted invalid address phone number"));
    assert.equal(JSON.stringify(formattedDraft.warnings).includes("555-0199"), false);

    // Server-side POST /import/canonical-ndjson persists normalized E.164 phones and omits invalid phones without rejecting the batch.
    const bulkBody = [
      JSON.stringify(makeCustomerRow({
        external_id: "85001",
        email: "phone.bulk@northwind.example",
        phone: "555-555-0199",
        default_address_json: JSON.stringify({
          address1: "400 Alpine Way",
          city: "Portland",
          province_code: "OR",
          country_code: "US",
          zip: "97201",
          phone: "(555) 555-0199",
        }),
      })),
      JSON.stringify(makeCustomerRow({
        external_id: "85002",
        email: "phone.junk@alpine.example",
        phone: "not-a-phone",
        default_address_json: JSON.stringify({
          address1: "22 Fleet St",
          city: "London",
          country_code: "GB",
          zip: "EC4Y 1AA",
          phone: "020 7946 0958",
        }),
      })),
    ].join("\n");

    const res = await postBulkNdjson(bulkBody);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.created, 2);
    assert.equal(res.json.rejected, 0);
    assert.deepEqual(res.json.errors, []);

    const cust1 = await shop.one("select id, phone from base.cm__customers where org_id = $1 and email = $2", [shop.orgId, "phone.bulk@northwind.example"]);
    assert.equal(cust1.phone, "+15555550199");
    const addr1 = await shop.one("select phone from base.cm__customer_addresses where org_id = $1 and customer_id = $2", [shop.orgId, cust1.id]);
    assert.equal(addr1.phone, "+15555550199");

    const cust2 = await shop.one("select id, phone from base.cm__customers where org_id = $1 and email = $2", [shop.orgId, "phone.junk@alpine.example"]);
    assert.equal(cust2.phone, null);
    const addr2 = await shop.one("select phone from base.cm__customer_addresses where org_id = $1 and customer_id = $2", [shop.orgId, cust2.id]);
    assert.equal(addr2.phone, null);

    // Direct Admin POST /customers must STILL strictly reject locally formatted / invalid phones with HTTP 400.
    const directBadCustomerPhone = await shop.admin("POST", "/customers", {
      email: "strict.direct@northwind.example",
      phone: "(555) 555-0199",
    });
    assert.equal(directBadCustomerPhone.status, 400);
    assert.match(String(directBadCustomerPhone.json.error), /Phone is invalid/);

    const directBadAddressPhone = await shop.admin("POST", "/customers", {
      email: "strict.addr@northwind.example",
      addresses: [
        { address1: "100 Harbor Way", city: "Portland", provinceCode: "OR", countryCode: "US", zip: "97201", phone: "(555) 555-0199" },
      ],
    });
    assert.equal(directBadAddressPhone.status, 400);
    assert.match(String(directBadAddressPhone.json.error), /addresses: Phone is invalid/);
    assert.deepEqual(await checkInvariants(shop.pool), []);
  });
});
