import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { parse } from "graphql";
import { loadCursorFile, parseMirrorCliArgs, runMirrorCli, saveCursorFile } from "../../scripts/shopify-mirror.ts";
import { validateAddress } from "../customer/addresses.ts";
import type { Api, ApiResponse } from "./api.ts";
import { customerInput } from "./input.ts";
import type { MetafieldDraft } from "./model.ts";
import {
  MIRROR_GRAPHQL_QUERIES,
  mirrorShopifyWebhookEvent,
  pollShopifyDelta,
  verifyShopifyMirrorWebhookHmac,
} from "./shopify-mirror.ts";

/**
 * Stateful in-memory fake of Archway Commerce's governed importer routes so mirror tests exercise
 * the full `pollShopifyDelta` / `mirrorShopifyWebhookEvent` -> `runImport` pipeline with zero external DB.
 */
function createFakeCommerceApi() {
  let seq = 1;
  let orderNumberSeq = 1000;
  const products = new Map<string, any>();
  const customers = new Map<string, any>();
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

  const api: Api = {
    async call(method: string, path: string, body?: unknown): Promise<ApiResponse> {
      calls.push({ method, path, body });
      const url = new URL(path, "http://commerce.invalid");
      const pathname = url.pathname;

      if (method === "GET" && pathname === "/imports/product") {
        const sourceId = url.searchParams.get("sourceId");
        const found = [...products.values()].find((p) => p.shopifyId === sourceId) ?? null;
        return { status: 200, json: { product: found ? { ...found, metafields: getMf("PRODUCT", found.id) } : null } };
      }
      if (method === "GET" && pathname === "/products") {
        const handle = url.searchParams.get("handle");
        const found = [...products.values()].find((p) => p.handle === handle) ?? null;
        return { status: 200, json: { product: found ? { ...found, metafields: getMf("PRODUCT", found.id) } : null } };
      }
      if (method === "POST" && pathname === "/products") {
        const data = body as Record<string, any>;
        const id = `prod-${seq++}`;
        const row = { ...data, id, version: 1, variants: [], media: [] };
        products.set(id, row);
        return { status: 201, json: { id, version: 1 } };
      }
      if (method === "PATCH" && pathname.startsWith("/products/")) {
        const id = pathname.slice("/products/".length);
        const existing = products.get(id);
        if (!existing) return { status: 404, json: { error: "not found" } };
        const data = body as Record<string, any>;
        const next = { ...existing, ...data, version: existing.version + 1 };
        products.set(id, next);
        return { status: 200, json: { id, version: next.version } };
      }
      if (method === "POST" && /^\/products\/[^/]+\/variants$/.test(pathname)) {
        const productId = pathname.split("/")[2]!;
        const product = products.get(productId);
        if (!product) return { status: 404, json: { error: "product not found" } };
        const data = body as Record<string, any>;
        const variant = { ...data, id: `var-${seq++}`, version: 1, onHandAtDefault: 0, image: null };
        product.variants.push(variant);
        return { status: 201, json: { id: variant.id, version: variant.version } };
      }
      if (method === "PATCH" && pathname.startsWith("/variants/") && !pathname.endsWith("/stock")) {
        const variantId = pathname.slice("/variants/".length);
        const data = body as Record<string, any>;
        for (const product of products.values()) {
          const idx = product.variants.findIndex((v: any) => v.id === variantId);
          if (idx >= 0) {
            const next = { ...product.variants[idx], ...data, version: product.variants[idx].version + 1 };
            product.variants[idx] = next;
            return { status: 200, json: { id: variantId, version: next.version } };
          }
        }
        return { status: 404, json: { error: "variant not found" } };
      }
      if (method === "PUT" && /^\/variants\/[^/]+\/stock$/.test(pathname)) {
        const variantId = pathname.split("/")[2]!;
        const data = body as { onHand: number };
        for (const product of products.values()) {
          const variant = product.variants.find((v: any) => v.id === variantId);
          if (variant) {
            variant.onHandAtDefault = data.onHand;
            return { status: 200, json: { id: variantId, onHand: data.onHand } };
          }
        }
        return { status: 404, json: { error: "variant not found" } };
      }
      if (method === "PUT" && /^\/products\/[^/]+\/media$/.test(pathname)) {
        const productId = pathname.split("/")[2]!;
        const product = products.get(productId);
        if (!product) return { status: 404, json: { error: "product not found" } };
        const data = body as { media: Array<{ originalSource: string; alt: string | null; variantIds?: string[] }> };
        product.media = data.media.map((m, i) => ({ url: m.originalSource, alt: m.alt ?? null, position: i }));
        for (const m of data.media) {
          for (const vId of m.variantIds ?? []) {
            const variant = product.variants.find((v: any) => v.id === vId);
            if (variant) variant.image = m.originalSource;
          }
        }
        return { status: 200, json: { id: productId, version: product.version } };
      }

      if (method === "GET" && pathname === "/imports/customer") {
        const sourceId = url.searchParams.get("sourceId");
        const found = [...customers.values()].find((c) => c.shopifyId === sourceId) ?? null;
        return { status: 200, json: { customer: found } };
      }
      if (method === "GET" && pathname === "/customers") {
        const email = url.searchParams.get("email")?.toLowerCase();
        const found = [...customers.values()].find((c) => c.email === email) ?? null;
        return { status: 200, json: { customer: found } };
      }
      if (method === "POST" && pathname === "/customers") {
        const data = body as Record<string, any>;
        try {
          const patch = customerInput(data);
          for (const a of patch.addresses ?? []) {
            const addrErrors = validateAddress({
              address1: a.address1,
              address2: a.address2 ?? null,
              city: a.city ?? null,
              company: a.company ?? null,
              countryCode: a.countryCode,
              firstName: a.firstName ?? null,
              lastName: a.lastName ?? null,
              phoneNumber: a.phone ?? null,
              zip: a.zip ?? null,
              zoneCode: a.provinceCode ?? null,
            });
            if (addrErrors.length) return { status: 400, json: { error: `addresses: ${addrErrors.map((e) => e.message).join("; ")}` } };
          }
        } catch (err: any) {
          return { status: err?.status ?? 400, json: { error: err?.message ?? "invalid customer" } };
        }
        const id = `cust-${seq++}`;
        const row = {
          id,
          version: 1,
          redacted: false,
          email: data.email,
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
          liveEvents: data.liveEvents ?? false,
        };
        customers.set(id, row);
        return { status: 201, json: { id, version: 1 } };
      }
      if (method === "PATCH" && pathname.startsWith("/customers/")) {
        const id = pathname.slice("/customers/".length);
        const existing = customers.get(id);
        if (!existing) return { status: 404, json: { error: "customer not found" } };
        const data = body as Record<string, any>;
        try {
          const patch = customerInput(data, { allow: ["expectedVersion"] });
          for (const a of patch.addresses ?? []) {
            const addrErrors = validateAddress({
              address1: a.address1,
              address2: a.address2 ?? null,
              city: a.city ?? null,
              company: a.company ?? null,
              countryCode: a.countryCode,
              firstName: a.firstName ?? null,
              lastName: a.lastName ?? null,
              phoneNumber: a.phone ?? null,
              zip: a.zip ?? null,
              zoneCode: a.provinceCode ?? null,
            });
            if (addrErrors.length) return { status: 400, json: { error: `addresses: ${addrErrors.map((e) => e.message).join("; ")}` } };
          }
        } catch (err: any) {
          return { status: err?.status ?? 400, json: { error: err?.message ?? "invalid customer" } };
        }
        const next = {
          ...existing,
          email: data.email ?? existing.email,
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
          liveEvents: data.liveEvents ?? false,
          version: existing.version + 1,
        };
        customers.set(id, next);
        return { status: 200, json: { id, version: next.version } };
      }

      if (method === "GET" && pathname.startsWith("/orders-by-source/")) {
        const sourceId = decodeURIComponent(pathname.slice("/orders-by-source/".length));
        const found = orders.get(sourceId) ?? null;
        return { status: 200, json: { order: found } };
      }
      if (method === "POST" && pathname === "/orders/import") {
        const data = body as Record<string, any>;
        const sourceId = String(data.sourceIdentifier);
        const existing = orders.get(sourceId);
        if (existing) return { status: 200, json: existing };
        const id = `ord-${seq++}`;
        const number = typeof data.number === "number" ? data.number : ++orderNumberSeq;
        const row = { id, number, sourceIdentifier: sourceId, body: data };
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

      if (method === "POST" && pathname === "/imports/records/preview") {
        return { status: 200, json: { action: "create" } };
      }
      if (method === "POST" && pathname === "/imports/records") {
        return { status: 201, json: { id: `rec-${seq++}`, action: "create" } };
      }

      return { status: 404, json: { error: `unhandled fake route ${method} ${path}` } };
    },
  };

  return { api, products, customers, orders, metafields, calls, getMf };
}

function money(amount: string, currencyCode = "USD") {
  return { shopMoney: { amount, currencyCode }, presentmentMoney: { amount, currencyCode } };
}

describe("shopify-mirror GraphQL documents", () => {
  test("all mirror GraphQL documents parse cleanly and contain strictly read-only queries (zero mutations)", () => {
    for (const [name, document] of Object.entries(MIRROR_GRAPHQL_QUERIES)) {
      const ast = parse(document);
      assert.ok(ast.definitions.length > 0, `${name} must define an operation`);
      for (const def of ast.definitions) {
        assert.equal(def.kind, "OperationDefinition", `${name} must be an operation`);
        assert.equal(def.operation, "query", `${name} must be strictly read-only query`);
      }
    }
  });
});

describe("pollShopifyDelta", () => {
  test("polls products, customers, and orders with updated_at overlap window, runs silent idempotent import, and advances cursors", async () => {
    const fake = createFakeCommerceApi();
    const seenQueries: Array<{ query: string; variables: Record<string, unknown> }> = [];

    const source = {
      async query<T>(query: string, variables: Record<string, unknown>): Promise<T> {
        seenQueries.push({ query, variables });
        if (query.includes("MirrorShopCurrency")) {
          return { shop: { currencyCode: "USD" } } as T;
        }
        if (query.includes("MirrorProductsDelta")) {
          return {
            products: {
              nodes: [
                {
                  id: "gid://shopify/Product/101",
                  updatedAt: "2026-10-01T12:05:00Z",
                  handle: "harbor-mug",
                  title: "Harbor Ceramic Mug",
                  descriptionHtml: "<p>Stoneware mug</p>",
                  vendor: "Northwind Goods",
                  productType: "Drinkware",
                  tags: ["ceramic", "kitchen"],
                  status: "ACTIVE",
                  variants: {
                    nodes: [
                      {
                        id: "gid://shopify/ProductVariant/1011",
                        sku: "NW-MUG-01",
                        price: "24.00",
                        compareAtPrice: null,
                        taxable: true,
                        barcode: "0123456789012",
                        inventoryPolicy: "DENY",
                        inventoryQuantity: 15,
                        selectedOptions: [{ name: "Color", value: "Sand" }],
                        inventoryItem: { tracked: true, requiresShipping: true },
                      },
                    ],
                  },
                  media: { nodes: [] },
                  metafields: {
                    nodes: [
                      { id: "gid://shopify/Metafield/1", namespace: "catalog", key: "care", type: "single_line_text_field", value: "dishwasher-safe" },
                    ],
                  },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          } as T;
        }
        if (query.includes("MirrorCustomersDelta")) {
          return {
            customers: {
              nodes: [
                {
                  id: "gid://shopify/Customer/201",
                  updatedAt: "2026-10-01T12:06:30Z",
                  firstName: "Alex",
                  lastName: "Rivera",
                  tags: ["vip"],
                  defaultEmailAddress: { emailAddress: "alex@northwind.example", marketingState: "SUBSCRIBED", marketingUpdatedAt: "2026-10-01T10:00:00Z" },
                  defaultAddress: { address1: "100 Harbor Way", city: "Portland", countryCodeV2: "US", provinceCode: "OR", zip: "97201" },
                  addressesV2: { nodes: [] },
                  metafields: {
                    nodes: [
                      { id: "gid://shopify/Metafield/2", namespace: "loyalty", key: "tier", type: "single_line_text_field", value: "gold" },
                    ],
                  },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          } as T;
        }
        if (query.includes("MirrorOrdersDelta")) {
          return {
            orders: {
              nodes: [
                {
                  id: "gid://shopify/Order/301",
                  updatedAt: "2026-10-01T12:07:00Z",
                  name: "#4001",
                  number: 4001,
                  email: "alex@northwind.example",
                  currencyCode: "USD",
                  processedAt: "2026-10-01T12:01:00Z",
                  displayFinancialStatus: "PARTIALLY_REFUNDED",
                  displayFulfillmentStatus: "FULFILLED",
                  totalPriceSet: money("48.00"),
                  subtotalPriceSet: money("48.00"),
                  totalShippingPriceSet: money("0.00"),
                  totalTaxSet: money("0.00"),
                  totalDiscountsSet: money("0.00"),
                  lineItems: {
                    nodes: [
                      {
                        id: "gid://shopify/LineItem/3011",
                        title: "Harbor Ceramic Mug",
                        sku: "NW-MUG-01",
                        quantity: 2,
                        requiresShipping: true,
                        originalUnitPriceSet: money("24.00"),
                        discountAllocations: [],
                        taxLines: [],
                      },
                    ],
                  },
                  fulfillments: [
                    {
                      id: "gid://shopify/Fulfillment/3012",
                      status: "SUCCESS",
                      createdAt: "2026-10-01T12:04:00Z",
                      trackingInfo: [{ company: "UPS", number: "1Z999AA101", url: "https://tracking.northwind.example/1Z999AA101" }],
                      fulfillmentLineItems: {
                        nodes: [{ id: "gid://shopify/FulfillmentLineItem/1", quantity: 2, lineItem: { id: "gid://shopify/LineItem/3011" } }],
                      },
                    },
                  ],
                  refunds: [
                    {
                      id: "gid://shopify/Refund/3013",
                      createdAt: "2026-10-01T12:06:00Z",
                      note: "One mug chipped",
                      totalRefundedSet: money("24.00"),
                      refundLineItems: {
                        nodes: [
                          {
                            lineItem: { id: "gid://shopify/LineItem/3011" },
                            quantity: 1,
                            restockType: "RETURN",
                            subtotalSet: money("24.00"),
                            totalTaxSet: money("0.00"),
                          },
                        ],
                      },
                      refundShippingLines: { nodes: [] },
                    },
                  ],
                  metafields: {
                    nodes: [
                      { id: "gid://shopify/Metafield/3", namespace: "fulfillment", key: "gift_note", type: "single_line_text_field", value: "Happy birthday" },
                    ],
                  },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          } as T;
        }
        throw new Error(`Unexpected GraphQL query: ${query}`);
      },
    };

    const first = await pollShopifyDelta({
      source,
      api: fake.api,
      cursors: {
        products: "2026-10-01T12:00:00.000Z",
        customers: "2026-10-01T12:00:00.000Z",
        orders: "2026-10-01T12:00:00.000Z",
      },
      overlapSeconds: 60,
    });

    assert.equal(first.currency, "USD");
    assert.equal(first.summary.created, 3);
    assert.equal(first.summary.errors, 0);
    assert.equal(first.byResource.products.queryFilter, "updated_at:>='2026-10-01T11:59:00.000Z'");
    assert.equal(first.byResource.customers.queryFilter, "updated_at:>='2026-10-01T11:59:00.000Z'");
    assert.equal(first.byResource.orders.queryFilter, "updated_at:>='2026-10-01T11:59:00.000Z'");
    for (const op of ["MirrorProductsDelta", "MirrorCustomersDelta", "MirrorOrdersDelta"]) {
      const q = seenQueries.find((entry) => entry.query.includes(op));
      assert.equal(q?.variables.query, "updated_at:>='2026-10-01T11:59:00.000Z'");
    }
    assert.equal(first.cursors.products, "2026-10-01T12:05:00.000Z");
    assert.equal(first.cursors.customers, "2026-10-01T12:06:30.000Z");
    assert.equal(first.cursors.orders, "2026-10-01T12:07:00.000Z");

    // Verify zero liveEvents were requested on any Commerce write.
    const orderWrite = fake.calls.find((c) => c.method === "POST" && c.path === "/orders/import");
    const customerWrite = fake.calls.find((c) => c.method === "POST" && c.path === "/customers");
    assert.equal((orderWrite?.body as Record<string, unknown>)?.liveEvents, undefined);
    assert.equal((customerWrite?.body as Record<string, unknown>)?.liveEvents, undefined);

    // Verify customer and order metafields were imported.
    const [storedCustomer] = [...fake.customers.values()];
    const storedOrder = fake.orders.get("301");
    assert.deepEqual(fake.getMf("CUSTOMER", storedCustomer.id), [
      { namespace: "loyalty", key: "tier", type: "single_line_text_field", value: "gold" },
    ]);
    assert.deepEqual(fake.getMf("ORDER", storedOrder.id), [
      { namespace: "fulfillment", key: "gift_note", type: "single_line_text_field", value: "Happy birthday" },
    ]);
    assert.equal(storedOrder.body.refunds.length, 1);
    assert.equal(storedOrder.body.fulfillments.length, 1);

    // Second poll with identical overlapping data is completely idempotent (0 creates, 0 updates, 3 unchanged).
    const second = await pollShopifyDelta({
      source,
      api: fake.api,
      currency: "USD",
      cursors: first.cursors,
      overlapSeconds: 60,
    });
    assert.equal(second.summary.created, 0);
    assert.equal(second.summary.updated, 0);
    assert.equal(second.summary.unchanged, 3);
    assert.equal(second.summary.errors, 0);
    // Monotonic cursors stay at the high watermark.
    assert.deepEqual(second.cursors, first.cursors);
    assert.ok(seenQueries.every((q) => !q.query.trim().startsWith("mutation")));
  });

  test("preserves previous cursor on resource error so failed records are retried on the next poll", async () => {
    const failingApi: Api = {
      async call(method, path) {
        if (method === "GET" && path.startsWith("/orders-by-source/")) return { status: 200, json: { order: null } };
        if (method === "POST" && path === "/orders/import") return { status: 500, json: { error: "temporary outage" } };
        return { status: 200, json: {} };
      },
    };
    const result = await pollShopifyDelta({
      source: {
        async query<T>() {
          return {
            orders: {
              nodes: [
                {
                  id: "gid://shopify/Order/999",
                  updatedAt: "2026-10-02T09:00:00Z",
                  name: "#4999",
                  currencyCode: "USD",
                  processedAt: "2026-10-02T08:55:00Z",
                  displayFinancialStatus: "PAID",
                  totalPriceSet: money("19.00"),
                  lineItems: { nodes: [{ id: "gid://shopify/LineItem/1", title: "Pin", quantity: 1, originalUnitPriceSet: money("19.00") }] },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          } as T;
        },
      },
      api: failingApi,
      currency: "USD",
      resources: ["orders"],
      cursors: { orders: "2026-10-02T08:00:00.000Z" },
    });

    assert.equal(result.summary.errors, 1);
    assert.equal(result.cursors.orders, "2026-10-02T08:00:00.000Z");
  });
  test("paginates multi-page GraphQL delta connections and handles empty initial polls", async () => {
    const fake = createFakeCommerceApi();
    let pageCalls = 0;
    const result = await pollShopifyDelta({
      source: {
        async query<T>(_doc: string, vars: Record<string, unknown>): Promise<T> {
          pageCalls++;
          if (vars.cursor === null) {
            return {
              customers: {
                nodes: [{
                  id: "gid://shopify/Customer/401",
                  updatedAt: "2026-10-03T10:00:00Z",
                  firstName: "Page",
                  lastName: "One",
                  defaultEmailAddress: { emailAddress: "page1@northwind.example" },
                  addressesV2: { nodes: [] },
                  metafields: { nodes: [] },
                }],
                pageInfo: { hasNextPage: true, endCursor: "cursor-page-2" },
              },
            } as T;
          }
          assert.equal(vars.cursor, "cursor-page-2");
          return {
            customers: {
              nodes: [{
                id: "gid://shopify/Customer/402",
                updatedAt: "2026-10-03T11:30:00Z",
                firstName: "Page",
                lastName: "Two",
                defaultEmailAddress: { emailAddress: "page2@northwind.example" },
                addressesV2: { nodes: [] },
                metafields: { nodes: [] },
              }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          } as T;
        },
      },
      api: fake.api,
      currency: "USD",
      resources: ["customers"],
      pageSize: 1,
    });
    assert.equal(pageCalls, 2);
    assert.equal(result.summary.created, 2);
    assert.equal(result.byResource.customers.fetched, 2);
    assert.equal(result.cursors.customers, "2026-10-03T11:30:00.000Z");

    // Empty initial poll anchors cursor to now().
    const emptyRes = await pollShopifyDelta({
      source: {
        async query<T>(): Promise<T> {
          return { products: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } as T;
        },
      },
      api: fake.api,
      currency: "USD",
      resources: ["products"],
      now: () => new Date("2026-10-05T08:00:00.000Z"),
    });
    assert.equal(emptyRes.summary.created, 0);
    assert.equal(emptyRes.cursors.products, "2026-10-05T08:00:00.000Z");
  });

  test("single-quotes UTC ISO-8601 cursor timestamps so Shopify search preserves time-of-day colons", async () => {
    const fake = createFakeCommerceApi();
    const seenFilters: unknown[] = [];
    const result = await pollShopifyDelta({
      source: {
        async query<T>(_doc: string, vars: Record<string, unknown>): Promise<T> {
          seenFilters.push(vars.query);
          return { orders: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } as T;
        },
      },
      api: fake.api,
      currency: "USD",
      resources: ["orders"],
      cursors: { orders: "2026-10-01T14:30:45+02:00" },
      overlapSeconds: 90,
    });

    const expected = "updated_at:>='2026-10-01T12:29:15.000Z'";
    assert.equal(result.byResource.orders.queryFilter, expected);
    assert.deepEqual(seenFilters, [expected]);
    const quotedIso = /^updated_at:>='([^']+)'$/.exec(result.byResource.orders.queryFilter ?? "")?.[1];
    assert.equal(quotedIso, "2026-10-01T12:29:15.000Z");
    assert.equal(Date.parse(quotedIso!), Date.parse("2026-10-01T12:29:15.000Z"));
  });
});

describe("Shopify webhook mirror adapter", () => {
  test("verifyShopifyMirrorWebhookHmac uses timing-safe HMAC-SHA256 and fails closed on missing or invalid signatures", () => {
    const signingKey = "test-hook-signing-key";
    const body = JSON.stringify({ id: 5001, email: "sam@northwind.example" });
    const validSig = createHmac("sha256", signingKey).update(body).digest("base64");

    assert.equal(verifyShopifyMirrorWebhookHmac(body, validSig, signingKey), true);
    assert.equal(verifyShopifyMirrorWebhookHmac(Buffer.from(body, "utf8"), validSig, signingKey), true);
    assert.equal(verifyShopifyMirrorWebhookHmac(body, "invalid-sig", signingKey), false);
    assert.equal(verifyShopifyMirrorWebhookHmac(body, createHmac("sha256", "other-key").update(body).digest("base64"), signingKey), false);
    assert.equal(verifyShopifyMirrorWebhookHmac(body, "", signingKey), false);
    assert.equal(verifyShopifyMirrorWebhookHmac(body, validSig, ""), false);
    assert.equal(verifyShopifyMirrorWebhookHmac(body, null, signingKey), false);
  });

  test("mirrors customers, products, orders, refunds, and fulfillments webhooks idempotently with silent mode by default", async () => {
    const fake = createFakeCommerceApi();
    const signingKey = "northwind-test-key";
    const sign = (raw: string) => createHmac("sha256", signingKey).update(raw).digest("base64");

    // 1. customers/create then customers/update (with HMAC verification)
    const customerCreateRaw = JSON.stringify({
      id: 710,
      email: "jordan@northwind.example",
      first_name: "Jordan",
      last_name: "Lee",
      tags: "subscriber, beta",
      email_marketing_consent: { state: "subscribed", consent_updated_at: "2026-10-01T10:00:00Z" },
      addresses: [{ address1: "42 Oak Ave", city: "Seattle", country_code: "US", province_code: "WA", zip: "98101" }],
      metafields: [{ namespace: "crm", key: "segment", type: "single_line_text_field", value: "early" }],
    });
    const c1 = await mirrorShopifyWebhookEvent({
      topic: "customers/create",
      rawBody: customerCreateRaw,
      hmacHeader: sign(customerCreateRaw),
      webhookSecret: signingKey,
      api: fake.api,
      currency: "USD",
    });
    assert.equal(c1.summary.created, 1);
    assert.equal(c1.summary.errors, 0);

    // Invalid HMAC is rejected fail-closed with 401.
    await assert.rejects(
      () => mirrorShopifyWebhookEvent({
        topic: "customers/update",
        rawBody: customerCreateRaw,
        hmacHeader: "ZmFrZQ==",
        webhookSecret: signingKey,
        api: fake.api,
        currency: "USD",
      }),
      (err: unknown) => err instanceof Error && err.message.includes("Invalid Shopify webhook HMAC"),
    );

    // Replay of identical customer payload is unchanged.
    const cReplay = await mirrorShopifyWebhookEvent({
      topic: "customers/update",
      rawBody: customerCreateRaw,
      hmacHeader: sign(customerCreateRaw),
      webhookSecret: signingKey,
      api: fake.api,
      currency: "USD",
    });
    assert.equal(cReplay.summary.unchanged, 1);

    // Updated customer payload applies delta.
    const customerUpdateRaw = JSON.stringify({
      id: 710,
      email: "jordan@northwind.example",
      first_name: "Jordan",
      last_name: "Park",
      tags: "subscriber, beta, repeat",
    });
    const c2 = await mirrorShopifyWebhookEvent({
      topic: "customers/update",
      rawBody: customerUpdateRaw,
      hmacHeader: sign(customerUpdateRaw),
      webhookSecret: signingKey,
      api: fake.api,
      currency: "USD",
    });
    assert.equal(c2.summary.updated, 1);

    // 2. products/update
    const productRaw = JSON.stringify({
      id: 810,
      handle: "pine-candle",
      title: "Pine Cedar Candle",
      body_html: "<p>Hand-poured soy candle</p>",
      vendor: "Northwind Goods",
      product_type: "Home",
      tags: "seasonal, soy",
      status: "active",
      options: [{ name: "Size", position: 1, values: ["8oz"] }],
      variants: [
        {
          id: 8101,
          sku: "NW-CNDL-8",
          price: "28.00",
          taxable: true,
          requires_shipping: true,
          inventory_policy: "deny",
          inventory_management: "shopify",
          inventory_quantity: 40,
          grams: 320,
          option1: "8oz",
        },
      ],
      images: [{ id: 91, src: "https://media.northwind.example/candle.jpg", alt: "Pine candle" }],
    });
    const p1 = await mirrorShopifyWebhookEvent({
      topic: "products/update",
      rawBody: productRaw,
      hmacHeader: sign(productRaw),
      webhookSecret: signingKey,
      api: fake.api,
      currency: "USD",
    });
    assert.equal(p1.summary.created, 1);
    const pReplay = await mirrorShopifyWebhookEvent({
      topic: "products/update",
      rawBody: productRaw,
      hmacHeader: sign(productRaw),
      webhookSecret: signingKey,
      api: fake.api,
      currency: "USD",
    });
    assert.equal(pReplay.summary.unchanged, 1);

    // 3. orders/create then orders/updated with new metafield
    const orderPayload = {
      id: 910,
      name: "#5010",
      order_number: 5010,
      email: "jordan@northwind.example",
      currency: "USD",
      processed_at: "2026-10-03T15:00:00Z",
      financial_status: "paid",
      total_price: "28.00",
      subtotal_price: "28.00",
      total_tax: "0.00",
      total_discounts: "0.00",
      line_items: [{ id: 9101, title: "Pine Cedar Candle", sku: "NW-CNDL-8", quantity: 1, price: "28.00", requires_shipping: true }],
    };
    const o1 = await mirrorShopifyWebhookEvent({
      topic: "orders/create",
      payload: orderPayload,
      api: fake.api,
      currency: "USD",
    });
    assert.equal(o1.summary.created, 1);

    const o2 = await mirrorShopifyWebhookEvent({
      topic: "orders/updated",
      payload: {
        ...orderPayload,
        metafields: [{ namespace: "shipping", key: "carrier_tier", type: "single_line_text_field", value: "ground" }],
      },
      api: fake.api,
      currency: "USD",
    });
    assert.equal(o2.summary.updated, 1);

    // 4. refunds/create and fulfillments/create with read-only GraphQL parent order hydration
    const hydratedOrderNode = {
      id: "gid://shopify/Order/920",
      name: "#5020",
      number: 5020,
      email: "jordan@northwind.example",
      currencyCode: "USD",
      processedAt: "2026-10-03T16:00:00Z",
      displayFinancialStatus: "REFUNDED",
      displayFulfillmentStatus: "FULFILLED",
      totalPriceSet: money("28.00"),
      lineItems: { nodes: [{ id: "gid://shopify/LineItem/9201", title: "Pine Cedar Candle", quantity: 1, originalUnitPriceSet: money("28.00") }] },
      fulfillments: [{
        id: "gid://shopify/Fulfillment/9202",
        status: "SUCCESS",
        createdAt: "2026-10-03T16:30:00Z",
        trackingInfo: [{ company: "USPS", number: "9400111899", url: "https://tracking.northwind.example/9400111899" }],
        fulfillmentLineItems: { nodes: [{ id: "gid://shopify/FulfillmentLineItem/9203", quantity: 1, lineItem: { id: "gid://shopify/LineItem/9201" } }] },
      }],
      refunds: [{
        id: "gid://shopify/Refund/9204",
        createdAt: "2026-10-03T17:00:00Z",
        note: "Customer return",
        totalRefundedSet: money("28.00"),
        refundLineItems: { nodes: [{ lineItem: { id: "gid://shopify/LineItem/9201" }, quantity: 1, restockType: "RETURN", subtotalSet: money("28.00"), totalTaxSet: money("0.00") }] },
        refundShippingLines: { nodes: [] },
      }],
    };
    const hydratingSource = {
      async query<T>(_doc: string, vars: Record<string, unknown>): Promise<T> {
        assert.equal(vars.id, "gid://shopify/Order/920");
        return { order: hydratedOrderNode } as T;
      },
    };
    const r1 = await mirrorShopifyWebhookEvent({
      topic: "refunds/create",
      payload: { id: 9204, order_id: 920 },
      source: hydratingSource,
      api: fake.api,
      currency: "USD",
    });
    assert.equal(r1.summary.created, 1);

    const f1 = await mirrorShopifyWebhookEvent({
      topic: "fulfillments/update",
      payload: { id: 9202, order_id: 920, status: "success" },
      source: hydratingSource,
      api: fake.api,
      currency: "USD",
    });
    assert.equal(f1.summary.unchanged, 1);

    // 5. Standalone fulfillments/create with embedded order merges fulfillment cleanly; bare payload without source skips cleanly.
    const fEmbedded = await mirrorShopifyWebhookEvent({
      topic: "fulfillments/create",
      payload: {
        id: 9302,
        order_id: 930,
        status: "success",
        created_at: "2026-10-03T18:00:00Z",
        tracking_company: "UPS",
        tracking_number: "1Z555000",
        line_items: [{ id: 9301, quantity: 1 }],
        order: {
          id: 930,
          name: "#5030",
          order_number: 5030,
          email: "jordan@northwind.example",
          currency: "USD",
          processed_at: "2026-10-03T17:45:00Z",
          financial_status: "paid",
          total_price: "28.00",
          line_items: [{ id: 9301, title: "Pine Cedar Candle", quantity: 1, price: "28.00" }],
        },
      },
      api: fake.api,
      currency: "USD",
    });
    assert.equal(fEmbedded.summary.created, 1);
    assert.equal(fake.orders.get("930").body.fulfillments.length, 1);

    const fBare = await mirrorShopifyWebhookEvent({
      topic: "fulfillments/create",
      payload: { id: 9402, order_id: 940, status: "success" },
      api: fake.api,
      currency: "USD",
    });
    assert.equal(fBare.summary.skipped, 1);
    assert.equal(fBare.summary.errors, 0);

    // Confirm no write ever turned liveEvents on.
    for (const call of fake.calls) {
      if (call.body && typeof call.body === "object" && "liveEvents" in call.body) {
        assert.notEqual((call.body as { liveEvents?: unknown }).liveEvents, true);
      }
    }
  });
});

describe("scripts/shopify-mirror.ts CLI runner", () => {
  test("parses flags, persists cursors atomically except on --dry-run, supports interval loop, and never prints credentials", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shopify-mirror-cli-"));
    const cursorFile = join(dir, "cursors.json");
    try {
      const parsed = parseMirrorCliArgs(["--once", "--cursor-file", cursorFile, "--dry-run"]);
      assert.equal(parsed.once, true);
      assert.equal(parsed.dryRun, true);
      assert.equal(parsed.cursorFile, cursorFile);

      const shopifyCred = "test-shopify-mirror-credential";
      const commerceCred = "test-commerce-mirror-credential";
      const env = {
        SHOPIFY_SHOP_DOMAIN: "northwind-goods.myshopify.com",
        SHOPIFY_ADMIN_TOKEN: shopifyCred,
        COMMERCE_API_URL: "http://127.0.0.1:4732",
        COMMERCE_ORG_ID: "org-northwind",
        COMMERCE_ADMIN_TOKEN: commerceCred,
      };

      const stdout: string[] = [];
      const stderr: string[] = [];

      // Missing env vars fail with exit code 2.
      const missingRes = await runMirrorCli(["--once"], {}, { writeLine: (l) => stdout.push(l), writeError: (l) => stderr.push(l) });
      assert.equal(missingRes.exitCode, 2);

      // Dry run does not write cursor file.
      const dryRunResult = await runMirrorCli(
        ["--once", "--cursor-file", cursorFile, "--dry-run"],
        env,
        {
          writeLine: (l) => stdout.push(l),
          writeError: (l) => stderr.push(l),
          poll: async (opts) => ({
            dryRun: opts.dryRun === true,
            currency: "USD",
            cursors: { products: "2026-10-04T00:00:00.000Z", customers: null, orders: null },
            summary: { created: 1, updated: 0, unchanged: 0, skipped: 0, errors: 0, pendingApproval: 0 },
            byResource: {
              products: { fetched: 1, queryFilter: null, highWatermark: "2026-10-04T00:00:00.000Z" },
              customers: { fetched: 0, queryFilter: null, highWatermark: null },
              orders: { fetched: 0, queryFilter: null, highWatermark: null },
            },
            report: { dryRun: true, items: [], counts: {}, errors: [], runId: null },
          }),
        },
      );
      assert.equal(dryRunResult.exitCode, 0);
      assert.equal(existsSync(cursorFile), false);

      // Interval mode runs multiple cycles and stops cleanly on abort.
      const controller = new AbortController();
      let ticks = 0;
      const intervalRun = await runMirrorCli(
        ["--interval-seconds", "15", "--cursor-file", cursorFile],
        env,
        {
          signal: controller.signal,
          writeLine: (l) => stdout.push(l),
          writeError: (l) => stderr.push(l),
          sleep: async (ms) => {
            assert.equal(ms, 15_000);
            if (ticks >= 2) {
              controller.abort();
              throw new Error("aborted");
            }
          },
          poll: async () => {
            ticks++;
            return {
              dryRun: false,
              currency: "USD",
              cursors: { products: `2026-10-04T0${ticks}:00:00.000Z`, customers: "2026-10-04T01:05:00.000Z", orders: "2026-10-04T01:10:00.000Z" },
              summary: { created: 1, updated: 0, unchanged: 0, skipped: 0, errors: 0, pendingApproval: 0 },
              byResource: {
                products: { fetched: 1, queryFilter: null, highWatermark: `2026-10-04T0${ticks}:00:00.000Z` },
                customers: { fetched: 0, queryFilter: null, highWatermark: null },
                orders: { fetched: 0, queryFilter: null, highWatermark: null },
              },
              report: { dryRun: false, items: [], counts: {}, errors: [], runId: null },
            };
          },
        },
      );
      assert.equal(intervalRun.exitCode, 0);
      assert.equal(ticks, 2);
      assert.deepEqual(loadCursorFile(cursorFile), {
        products: "2026-10-04T02:00:00.000Z",
        customers: "2026-10-04T01:05:00.000Z",
        orders: "2026-10-04T01:10:00.000Z",
      });

      // Verify error sanitization strips credentials even if an upstream error includes them.
      const errRun = await runMirrorCli(
        ["--once"],
        env,
        {
          writeLine: (l) => stdout.push(l),
          writeError: (l) => stderr.push(l),
          poll: async () => { throw new Error(`auth failed for ${shopifyCred} and ${commerceCred}`); },
        },
      );
      assert.equal(errRun.exitCode, 1);
      const allOutput = [...stdout, ...stderr, readFileSync(cursorFile, "utf8")].join("\n");
      assert.ok(!allOutput.includes(shopifyCred), "Shopify credential leaked");
      assert.ok(!allOutput.includes(commerceCred), "Commerce credential leaked");

      // Direct save/load helper sanity check.
      saveCursorFile(cursorFile, { products: null, customers: null, orders: "2026-10-05T00:00:00.000Z" });
      assert.equal(loadCursorFile(cursorFile).orders, "2026-10-05T00:00:00.000Z");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("downward-edited overpaid Shopify orders with negative totalOutstandingSet / total_outstanding", () => {
  test("clamps negative GraphQL totalOutstandingSet and REST total_outstanding to 0 without failing import", async () => {
    const fake = createFakeCommerceApi();
    const source = {
      async query<T>(query: string): Promise<T> {
        if (query.includes("MirrorShopCurrency")) return { shop: { currencyCode: "USD" } } as T;
        if (query.includes("MirrorProductsDelta")) return { products: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } as T;
        if (query.includes("MirrorCustomersDelta")) return { customers: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } as T;
        if (query.includes("MirrorOrdersDelta")) {
          return {
            orders: {
              nodes: [
                {
                  id: "gid://shopify/Order/9901",
                  updatedAt: "2026-10-10T10:00:00Z",
                  name: "#9901",
                  number: 9901,
                  email: "reader@storybook.example",
                  currencyCode: "USD",
                  processedAt: "2026-10-09T10:00:00Z",
                  displayFinancialStatus: "PAID",
                  displayFulfillmentStatus: "UNFULFILLED",
                  totalPriceSet: money("45.00"),
                  subtotalPriceSet: money("45.00"),
                  totalShippingPriceSet: money("0.00"),
                  totalTaxSet: money("0.00"),
                  totalDiscountsSet: money("0.00"),
                  totalOutstandingSet: money("-15.00"),
                  currentTotalPriceSet: money("45.00"),
                  lineItems: {
                    nodes: [
                      {
                        id: "gid://shopify/LineItem/99011",
                        title: "Hardcover Edition",
                        sku: "SB-HC-01",
                        quantity: 1,
                        requiresShipping: true,
                        originalUnitPriceSet: money("45.00"),
                        discountAllocations: [],
                        taxLines: [],
                      },
                    ],
                  },
                  transactions: [
                    { id: "gid://shopify/OrderTransaction/99012", kind: "SALE", status: "SUCCESS", amountSet: money("60.00"), createdAt: "2026-10-09T10:00:00Z" },
                  ],
                  fulfillments: [],
                  refunds: [],
                  shippingLines: { nodes: [] },
                  taxLines: [],
                  discountApplications: { nodes: [] },
                  discountCodes: [],
                  metafields: { nodes: [] },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          } as T;
        }
        throw new Error(`unexpected query ${query}`);
      },
    };

    const delta = await pollShopifyDelta({
      source,
      api: fake.api,
      resources: ["orders"],
      dryRun: false,
      by: "mirror-overpaid-test",
    });
    assert.equal(delta.summary.errors, 0, JSON.stringify(delta.report.errors));
    assert.equal(delta.summary.created, 1);
    const gqlOrder = fake.orders.get("9901");
    assert.ok(gqlOrder);
    assert.equal(gqlOrder.body.totalMinor, 4500);
    assert.equal(gqlOrder.body.outstandingMinor, 0);

    // REST webhook payload with negative total_outstanding also clamps cleanly to 0.
    const restRaw = JSON.stringify({
      id: 9902,
      order_number: 9902,
      name: "#9902",
      email: "reader@storybook.example",
      currency: "USD",
      processed_at: "2026-10-09T11:00:00Z",
      financial_status: "paid",
      fulfillment_status: null,
      total_price: "45.00",
      subtotal_price: "45.00",
      total_tax: "0.00",
      total_discounts: "0.00",
      total_outstanding: "-15.00",
      current_total_price: "45.00",
      total_shipping_price_set: { shop_money: { amount: "0.00", currency_code: "USD" } },
      line_items: [{ id: 99021, title: "Hardcover Edition", quantity: 1, price: "45.00", requires_shipping: true }],
      fulfillments: [],
      refunds: [],
      shipping_lines: [],
      tax_lines: [],
    });
    const signingKey = "storybook-test-key";
    const restResult = await mirrorShopifyWebhookEvent({
      topic: "orders/updated",
      rawBody: restRaw,
      hmacHeader: createHmac("sha256", signingKey).update(restRaw).digest("base64"),
      webhookSecret: signingKey,
      api: fake.api,
      currency: "USD",
      by: "webhook-overpaid-test",
    });
    assert.equal(restResult.summary.errors, 0);
    assert.equal(restResult.summary.created, 1);
    const restOrder = fake.orders.get("9902");
    assert.ok(restOrder);
    assert.equal(restOrder.body.totalMinor, 4500);
    assert.equal(restOrder.body.outstandingMinor, 0);
  });
});

describe("Shopify customer and address phone normalization in delta mirror and webhooks", () => {
  test("normalizes US/CA formatted phones, preserves international E.164, and drops unparseable phones with PII-free warnings", async () => {
    const fake = createFakeCommerceApi();
    const source = {
      async query<T>(query: string): Promise<T> {
        if (query.includes("MirrorShopCurrency")) return { shop: { currencyCode: "USD" } } as T;
        if (query.includes("MirrorCustomersDelta")) {
          return {
            customers: {
              nodes: [
                {
                  id: "gid://shopify/Customer/7101",
                  updatedAt: "2026-10-12T10:00:00Z",
                  firstName: "Avery",
                  lastName: "Northwind",
                  defaultEmailAddress: { emailAddress: "avery@northwind.example", marketingState: "SUBSCRIBED", marketingUpdatedAt: "2026-10-12T09:00:00Z" },
                  defaultPhoneNumber: { phoneNumber: "(555) 555-0199" },
                  defaultAddress: {
                    address1: "100 Harbor Way",
                    city: "Portland",
                    provinceCode: "OR",
                    countryCodeV2: "US",
                    zip: "97201",
                    phone: "(555) 555-0199",
                  },
                  addressesV2: {
                    nodes: [
                      {
                        id: "gid://shopify/MailingAddress/71011",
                        address1: "200 Maple Rd",
                        city: "Toronto",
                        provinceCode: "ON",
                        countryCodeV2: "CA",
                        zip: "M5V 1A1",
                        phone: "1-555-555-0144",
                      },
                      {
                        id: "gid://shopify/MailingAddress/71012",
                        address1: "14 Baker Ln",
                        city: "London",
                        countryCodeV2: "GB",
                        zip: "NW1 6XE",
                        phone: "+44 20 7946 0958",
                      },
                    ],
                  },
                  metafields: { nodes: [] },
                },
                {
                  id: "gid://shopify/Customer/7102",
                  updatedAt: "2026-10-12T10:05:00Z",
                  firstName: "Morgan",
                  lastName: "Alpine",
                  defaultEmailAddress: { emailAddress: "morgan@alpine.example", marketingState: "NOT_SUBSCRIBED" },
                  defaultPhoneNumber: { phoneNumber: "(555) 555-0188 ext 42" },
                  defaultAddress: {
                    address1: "55 Summit Blvd",
                    city: "Denver",
                    provinceCode: "CO",
                    countryCodeV2: "US",
                    zip: "80202",
                    phone: "N/A - call office",
                  },
                  addressesV2: {
                    nodes: [
                      {
                        id: "gid://shopify/MailingAddress/71021",
                        address1: "22 Fleet St",
                        city: "London",
                        countryCodeV2: "GB",
                        zip: "EC4Y 1AA",
                        phone: "020 7946 0958",
                      },
                    ],
                  },
                  metafields: { nodes: [] },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          } as T;
        }
        throw new Error(`unexpected query ${query}`);
      },
    };

    const delta = await pollShopifyDelta({
      source,
      api: fake.api,
      resources: ["customers"],
      dryRun: false,
      by: "mirror-phone-test",
    });
    assert.equal(delta.summary.errors, 0, JSON.stringify(delta.report.errors));
    assert.equal(delta.summary.created, 2);

    const avery = [...fake.customers.values()].find((c) => c.email === "avery@northwind.example");
    assert.ok(avery);
    assert.equal(avery.phone, "+15555550199");
    assert.deepEqual(
      avery.addresses.map((a: any) => ({ countryCode: a.countryCode, phone: a.phone })),
      [
        { countryCode: "US", phone: "+15555550199" },
        { countryCode: "CA", phone: "+15555550144" },
        { countryCode: "GB", phone: "+442079460958" },
      ],
    );

    const morgan = [...fake.customers.values()].find((c) => c.email === "morgan@alpine.example");
    assert.ok(morgan);
    assert.equal(morgan.phone, null);
    assert.deepEqual(
      morgan.addresses.map((a: any) => ({ countryCode: a.countryCode, phone: a.phone })),
      [
        { countryCode: "US", phone: null },
        { countryCode: "GB", phone: null },
      ],
    );
    const morganItem = delta.report.items.find((i) => i.ref === "7102");
    assert.ok(morganItem?.warnings?.includes("omitted invalid customer phone number"));
    assert.ok(morganItem?.warnings?.includes("omitted invalid address phone number"));
    assert.equal(JSON.stringify(morganItem?.warnings).includes("555-0188"), false, "warnings must never leak raw phone PII");
    assert.equal(JSON.stringify(morganItem?.warnings).includes("020 7946"), false, "warnings must never leak raw phone PII");

    // Re-running the same delta is idempotent (0 updates, 0 errors).
    const rerun = await pollShopifyDelta({
      source,
      api: fake.api,
      resources: ["customers"],
      dryRun: false,
      by: "mirror-phone-test",
    });
    assert.equal(rerun.summary.errors, 0);
    assert.equal(rerun.summary.unchanged, 2);

    // REST customers/update webhook also normalizes US/CA formatted phones and drops invalid ones cleanly.
    const restRaw = JSON.stringify({
      id: 7103,
      email: "casey@northwind.example",
      first_name: "Casey",
      last_name: "Northwind",
      phone: "555-555-0177",
      default_address: {
        address1: "300 Pine St",
        city: "Seattle",
        province_code: "WA",
        country_code: "US",
        zip: "98101",
        phone: "(555) 555-0177",
      },
      addresses: [
        {
          address1: "301 Pine St",
          city: "Seattle",
          province_code: "WA",
          country_code: "US",
          zip: "98101",
          phone: "555-555-0177 ext 9",
        },
      ],
    });
    const signingKey = "northwind-webhook-key";
    const webhookRes = await mirrorShopifyWebhookEvent({
      topic: "customers/create",
      rawBody: restRaw,
      hmacHeader: createHmac("sha256", signingKey).update(restRaw).digest("base64"),
      webhookSecret: signingKey,
      api: fake.api,
      currency: "USD",
      by: "webhook-phone-test",
    });
    assert.equal(webhookRes.summary.errors, 0, JSON.stringify(webhookRes.report.errors));
    assert.equal(webhookRes.summary.created, 1);
    const casey = [...fake.customers.values()].find((c) => c.email === "casey@northwind.example");
    assert.ok(casey);
    assert.equal(casey.phone, "+15555550177");
    assert.deepEqual(
      casey.addresses.map((a: any) => ({ address1: a.address1, phone: a.phone })),
      [
        { address1: "300 Pine St", phone: "+15555550177" },
        { address1: "301 Pine St", phone: null },
      ],
    );
  });
});
