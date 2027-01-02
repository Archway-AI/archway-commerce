import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import pg from "pg";
import { adminRoutes } from "../admin/routes.ts";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import {
  collectionProducts,
  collections,
  customerAddresses,
  customerPaymentMethods,
  customers,
  discountCodes,
  fulfillmentLines,
  fulfillments,
  inventoryLevels,
  locations,
  media,
  metafields,
  orderDiscounts,
  orderLines,
  orders,
  paymentTransactions,
  privacyRequests,
  productOptionValues,
  productOptions,
  products,
  variantOptionValues,
  variants,
} from "../db/schema.ts";
import { makeAppRole } from "../db/rls-test-support.ts";
import { createKey } from "../governance/keys.ts";
import { runtimeFor } from "../governance/runtime.ts";
import { standaloneGovernance } from "../governance/standalone.ts";
import { API_VERSION } from "../http/api-version.ts";
import { setLogSink } from "../ops/log.ts";
import { adminGraphqlRoutes } from "./routes.ts";

const execFileAsync = promisify(execFile);

type SqlTrace = {
  total: number;
  dataQueries: number;
  beginReadOnly: number;
  overlaps: number;
  warnings: number;
  queries: string[];
};

async function traceSql<T>(fn: () => Promise<T>): Promise<{ value: T; trace: SqlTrace }> {
  const active = new WeakMap<pg.Client, number>();
  const trace: SqlTrace = { total: 0, dataQueries: 0, beginReadOnly: 0, overlaps: 0, warnings: 0, queries: [] };
  const onWarning = (error: Error) => {
    if (error.name === "DeprecationWarning" && error.message.includes("Calling client.query()")) trace.warnings++;
  };
  process.on("warning", onWarning);
  const original = pg.Client.prototype.query;
  pg.Client.prototype.query = new Proxy(original, {
    apply(query, client: pg.Client, args) {
      const pending = active.get(client) ?? 0;
      if (pending) trace.overlaps++;
      active.set(client, pending + 1);
      const raw = typeof args[0] === "string" ? args[0] : args[0]?.text ?? "";
      const text = String(raw).trim();
      trace.total++;
      trace.queries.push(text.replace(/\s+/g, " "));
      if (/^begin\s+read only/i.test(text)) trace.beginReadOnly++;
      if (!/^(begin|commit|rollback|set\s+local|select\s+set_config)/i.test(text)) trace.dataQueries++;
      const done = () => active.set(client, (active.get(client) ?? 1) - 1);
      const cb = args.at(-1);
      if (typeof cb === "function") {
        args[args.length - 1] = (...vals: unknown[]) => {
          done();
          return cb(...vals);
        };
      }
      const res = Reflect.apply(query, client, args);
      if (res instanceof Promise) res.then(done, done);
      return res;
    },
  });
  try {
    const value = await fn();
    await new Promise((r) => setImmediate(r));
    return { value, trace };
  } finally {
    pg.Client.prototype.query = original;
    process.off("warning", onWarning);
  }
}

describe("Admin GraphQL SQL batching, read-only org tx, lazy loading, and Admin REST read bundling", () => {
  let tDb: Awaited<ReturnType<typeof testDatabase>>;
  let orgId: string;
  let token: string;
  let locationId: string;
  let inactiveLocationId: string;
  let app: Hono;
  let seededProductIds: string[] = [];
  let seededCustomerIds: string[] = [];
  let restoreLog: () => void;

  before(async () => {
    restoreLog = setLogSink(() => {});
    tDb = await testDatabase("agql_batching");
    const shop = await seedShop(tDb.db, { stockA: 10, stockB: 20 });
    orgId = shop.orgId;
    locationId = shop.locationId;
    token = (await createKey(tDb.db, { orgId, kind: "person", role: "owner", display: "Batch Owner" })).key;

    inactiveLocationId = randomUUIDv7();
    await tDb.db.insert(locations).values({
      orgId, id: inactiveLocationId, name: "Archived Annex", active: true,
    });

    const colId = randomUUIDv7();
    await tDb.db.insert(collections).values({
      orgId, id: colId, legacyId: 500001n, title: "Catalog All", handle: "catalog-all",
    });

    const discountId = randomUUIDv7();
    await tDb.db.insert(discountCodes).values({
      orgId, id: discountId, code: "BATCH10", kind: "fixed_amount", amountOffMinor: 100n, currency: "CAD",
    });

    // Seed 50 products (each with 2 variants, 1 option with 2 values, media, inventory, collection, metafields).
    const prodRows: (typeof products.$inferInsert)[] = [];
    const optRows: (typeof productOptions.$inferInsert)[] = [];
    const optValRows: (typeof productOptionValues.$inferInsert)[] = [];
    const varRows: (typeof variants.$inferInsert)[] = [];
    const vovRows: (typeof variantOptionValues.$inferInsert)[] = [];
    const mediaRows: (typeof media.$inferInsert)[] = [];
    const invRows: (typeof inventoryLevels.$inferInsert)[] = [];
    const cpRows: (typeof collectionProducts.$inferInsert)[] = [];
    const mfRows: (typeof metafields.$inferInsert)[] = [];
    const varIds: string[] = [];

    for (let i = 0; i < 50; i++) {
      const pid = randomUUIDv7();
      seededProductIds.push(pid);
      const oid = randomUUIDv7();
      const ov1 = randomUUIDv7();
      const ov2 = randomUUIDv7();
      const mid = randomUUIDv7();
      const v1 = randomUUIDv7();
      const v2 = randomUUIDv7();
      varIds.push(v1, v2);

      prodRows.push({
        orgId, id: pid, legacyId: BigInt(100_000 + i), handle: `batch-prod-${i}`, title: `Batch Product ${i}`,
      });
      optRows.push({
        orgId, id: oid, legacyId: BigInt(200_000 + i), productId: pid, name: "Size", position: 1,
      });
      optValRows.push(
        { orgId, id: ov1, legacyId: BigInt(210_000 + i * 2), optionId: oid, name: "S", position: 1 },
        { orgId, id: ov2, legacyId: BigInt(210_000 + i * 2 + 1), optionId: oid, name: "L", position: 2 },
      );
      mediaRows.push({
        orgId, id: mid, legacyId: BigInt(220_000 + i), productId: pid, url: `https://cdn.example.test/p-${i}.jpg`, alt: `Alt ${i}`, position: 1,
      });
      varRows.push(
        { orgId, id: v1, legacyId: BigInt(230_000 + i * 2), productId: pid, title: "S", sku: `SKU-${i}-S`, priceMinor: 1500n, currency: "CAD", position: 1, mediaId: mid },
        { orgId, id: v2, legacyId: BigInt(230_000 + i * 2 + 1), productId: pid, title: "L", sku: `SKU-${i}-L`, priceMinor: 1800n, currency: "CAD", position: 2, mediaId: mid },
      );
      vovRows.push(
        { orgId, variantId: v1, optionId: oid, optionValueId: ov1 },
        { orgId, variantId: v2, optionId: oid, optionValueId: ov2 },
      );
      invRows.push(
        { orgId, variantId: v1, locationId, onHand: 10 + (i % 5), committed: 1, reserved: 0 },
        { orgId, variantId: v1, locationId: inactiveLocationId, onHand: 4, committed: 0, reserved: 0 },
        { orgId, variantId: v2, locationId, onHand: 7, committed: 0, reserved: 0 },
      );
      cpRows.push({ orgId, collectionId: colId, productId: pid, position: i + 1 });
      mfRows.push(
        { orgId, id: randomUUIDv7(), legacyId: BigInt(240_000 + i * 2), ownerType: "PRODUCT", ownerId: pid, namespace: "custom", key: "tier", type: "single_line_text_field", value: `tier-${i}` },
        { orgId, id: randomUUIDv7(), legacyId: BigInt(240_000 + i * 2 + 1), ownerType: "PRODUCTVARIANT", ownerId: v1, namespace: "custom", key: "bin", type: "single_line_text_field", value: `bin-${i}` },
      );
    }

    await tDb.db.insert(products).values(prodRows);
    await tDb.db.insert(productOptions).values(optRows);
    await tDb.db.insert(productOptionValues).values(optValRows);
    await tDb.db.insert(media).values(mediaRows);
    await tDb.db.insert(variants).values(varRows);
    await tDb.db.insert(variantOptionValues).values(vovRows);
    await tDb.db.insert(inventoryLevels).values(invRows);
    await tDb.db.update(locations).set({ active: false }).where(and(eq(locations.orgId, orgId), eq(locations.id, inactiveLocationId)));
    await tDb.db.insert(collectionProducts).values(cpRows);

    // Seed 50 customers (with addresses) and 50 orders (with line items, transactions, fulfillments, discounts, metafields).
    const custRows: (typeof customers.$inferInsert)[] = [];
    const addrRows: (typeof customerAddresses.$inferInsert)[] = [];
    const orderRows: (typeof orders.$inferInsert)[] = [];
    const lineRows: (typeof orderLines.$inferInsert)[] = [];
    const txRows: (typeof paymentTransactions.$inferInsert)[] = [];
    const fulRows: (typeof fulfillments.$inferInsert)[] = [];
    const fulLineRows: (typeof fulfillmentLines.$inferInsert)[] = [];
    const odRows: (typeof orderDiscounts.$inferInsert)[] = [];

    for (let i = 0; i < 50; i++) {
      const cid = randomUUIDv7();
      seededCustomerIds.push(cid);
      const ordId = randomUUIDv7();
      const lineId = randomUUIDv7();
      const fulId = randomUUIDv7();
      const paid = i % 10 !== 0; // 45 paid, 5 pending
      const refunded = i % 5 === 1 ? 500n : 0n;
      const captured = paid ? 2500n : 0n;

      custRows.push({
        orgId, id: cid, legacyId: BigInt(300_000 + i), email: `batch-cust-${i}@example.com`,
        firstName: `First${i}`, lastName: `Last${i}`,
      });
      addrRows.push({
        orgId, id: randomUUIDv7(), legacyId: BigInt(310_000 + i), customerId: cid,
        address1: `${100 + i} King St`, city: "Toronto", zoneCode: "ON", countryCode: "CA", zip: "M5V 1A1", isDefault: true,
      });
      orderRows.push({
        orgId, id: ordId, legacyId: BigInt(400_000 + i), number: 5000 + i,
        customerId: cid, email: `batch-cust-${i}@example.com`, currency: "CAD",
        status: "open",
        financialStatus: !paid ? "pending" : refunded > 0n ? "partially_refunded" : "paid",
        fulfillmentStatus: "fulfilled",
        subtotalMinor: 2600n, discountMinor: 100n, shippingMinor: 0n, taxMinor: 0n, totalMinor: 2500n,
        stripeAmountTotalMinor: 2500n, stripeCheckoutSessionId: `cs_batch_${i}`,
        capturedMinor: captured, refundedMinor: refunded, placedAt: new Date(),
      });
      lineRows.push({
        orgId, id: lineId, orderId: ordId,
        productId: seededProductIds[i], variantId: varIds[i * 2],
        productTitle: `Batch Product ${i}`, variantTitle: "S", sku: `SKU-${i}-S`,
        quantity: 2, unitPriceMinor: 1300n, discountMinor: 0n,
      });
      txRows.push({
        orgId, id: randomUUIDv7(), orderId: ordId, kind: "sale", status: paid ? "succeeded" : "pending",
        amountMinor: 2500n, currency: "CAD", provider: "stripe", stripeObjectId: `pi_batch_${i}`, providerEventId: `evt_batch_${i}`,
      });
      fulRows.push({
        orgId, id: fulId, legacyId: BigInt(410_000 + i), orderId: ordId, locationId,
        status: "success", trackingCompany: "UPS", trackingNumber: `1ZBATCH${i}`,
      });
      fulLineRows.push({
        orgId, fulfillmentId: fulId, orderId: ordId, orderLineId: lineId, quantity: 2,
      });
      odRows.push({
        orgId, id: randomUUIDv7(), orderId: ordId, discountCodeId: discountId, code: "BATCH10", kind: "fixed_amount", amountMinor: 100n,
      });
      mfRows.push({
        orgId, id: randomUUIDv7(), legacyId: BigInt(420_000 + i), ownerType: "ORDER", ownerId: ordId,
        namespace: "custom", key: "channel", type: "single_line_text_field", value: `web-${i}`,
      });
    }

    await tDb.db.insert(customers).values(custRows);
    await tDb.db.insert(customerAddresses).values(addrRows);
    await tDb.db.insert(orders).values(orderRows);
    await tDb.db.insert(orderLines).values(lineRows);
    await tDb.db.insert(paymentTransactions).values(txRows);
    await tDb.db.insert(fulfillments).values(fulRows);
    await tDb.db.insert(fulfillmentLines).values(fulLineRows);
    await tDb.db.insert(orderDiscounts).values(odRows);
    await tDb.db.insert(metafields).values(mfRows);

    // Add a payment method and privacy request on customer[0] for Admin REST customer detail test.
    await tDb.db.insert(customerPaymentMethods).values({
      orgId, id: randomUUIDv7(), customerId: seededCustomerIds[0],
      stripeCustomerId: "cus_batch_0", stripePaymentMethodId: "pm_batch_0",
      brand: "visa", last4: "4242", expMonth: 12, expYear: 2029,
      createdAt: new Date(), updatedAt: new Date(),
    });
    await tDb.db.insert(privacyRequests).values({
      orgId, id: randomUUIDv7(), customerId: seededCustomerIds[0],
      kind: "data_request", requestedBy: "test",
    });

    const runtime = runtimeFor(tDb.db, standaloneGovernance(tDb.db), {});
    app = new Hono();
    app.route("/", adminRoutes(tDb.db, { runtime }));
    app.route("/", adminGraphqlRoutes(tDb.db, { runtime, cost: { maximumAvailable: 200_000, restoreRate: 200_000, maxSingleQueryCost: 100_000 } }));
  });

  after(async () => {
    restoreLog();
    await tDb.drop();
  });

  async function gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const res = await app.request(`/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-shopify-access-token": token },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data?: T; errors?: unknown };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data as T;
  }

  test("products(first: 20) and products(first: 50) stay constant O(1) SQL queries without N+1", async (t) => {
    type ProductsData = {
      products: {
        nodes: {
          id: string;
          title: string;
          handle: string;
          options: { name: string; values: string[]; optionValues: { name: string; hasVariants: boolean }[] }[];
          media: { nodes: { id: string; alt: string | null }[] };
          collections: { nodes: { id: string; title: string }[] };
          tier: { value: string } | null;
          metafields: { nodes: { key: string; value: string }[] };
          variants: {
            nodes: {
              id: string;
              sku: string | null;
              price: string;
              inventoryQuantity: number;
              selectedOptions: { name: string; value: string }[];
              image: { url: string } | null;
              bin: { value: string } | null;
              metafields: { nodes: { key: string; value: string }[] };
            }[];
          };
        }[];
      };
    };
    const query = `query($first: Int!) {
      products(first: $first) {
        nodes {
          id title handle
          options { name values optionValues { name hasVariants } }
          media(first: 5) { nodes { id alt } }
          collections(first: 5) { nodes { id title } }
          tier: metafield(namespace: "custom", key: "tier") { value }
          metafields(first: 5) { nodes { key value } }
          variants(first: 5) {
            nodes {
              id sku price inventoryQuantity
              selectedOptions { name value }
              image { url }
              bin: metafield(namespace: "custom", key: "bin") { value }
              metafields(first: 5) { nodes { key value } }
            }
          }
        }
      }
    }`;

    // Warm schema & document cache once before measuring steady-state SQL counts.
    await gql<ProductsData>(query, { first: 1 });

    const r20 = await traceSql(() => gql<ProductsData>(query, { first: 20 }));
    const r50 = await traceSql(() => gql<ProductsData>(query, { first: 50 }));

    assert.equal(r20.value.products.nodes.length, 20);
    assert.equal(r50.value.products.nodes.length, 50);
    const sample = r50.value.products.nodes.find((p) => p.handle === "batch-prod-10");
    assert.ok(sample);
    assert.equal(sample.tier?.value, "tier-10");
    assert.equal(sample.options[0].name, "Size");
    assert.equal(sample.collections.nodes[0].title, "Catalog All");
    assert.equal(sample.variants.nodes.length, 2);
    assert.equal(sample.variants.nodes[0].selectedOptions[0].value, "S");
    assert.equal(sample.variants.nodes[0].bin?.value, "bin-10");
    assert.equal(sample.variants.nodes[0].image?.url, "https://cdn.example.test/p-10.jpg");

    t.diagnostic(`products(first:20) dataQueries=${r20.trace.dataQueries} (resolver=${r20.trace.dataQueries - 2}); products(first:50) dataQueries=${r50.trace.dataQueries} (resolver=${r50.trace.dataQueries - 2})`);
    assert.equal(r20.trace.overlaps, 0);
    assert.equal(r50.trace.overlaps, 0);
    assert.equal(r20.trace.warnings, 0);
    assert.equal(r50.trace.warnings, 0);
    assert.equal(r50.trace.dataQueries, r20.trace.dataQueries, "SQL count must remain constant from 20 to 50 products");
    assert.ok(r50.trace.dataQueries <= 15, `expected <= 15 data SQL queries for products(first: 50), got ${r50.trace.dataQueries}`);
  });

  test("orders(first: 20) and orders(first: 50) stay constant O(1) SQL queries without N+1", async (t) => {
    type OrdersData = {
      orders: {
        nodes: {
          id: string;
          name: string;
          discountCodes: string[];
          channel?: { value: string } | null;
          customer: {
            id: string;
            email: string | null;
            numberOfOrders: string;
            amountSpent: { amount: string; currencyCode: string };
            defaultAddress: { city: string | null } | null;
          } | null;
          lineItems: {
            nodes: {
              id: string;
              title: string;
              quantity: number;
              product?: { id: string; handle: string } | null;
              variant?: { id: string; sku: string | null } | null;
            }[];
          };
          fulfillments: {
            id: string;
            status: string;
            fulfillmentLineItems?: { nodes: { quantity: number }[] };
          }[];
        }[];
      };
    };
    const standardQuery = `query($first: Int!) {
      orders(first: $first) {
        nodes {
          id name discountCodes
          currentTotalPriceSet { shopMoney { amount } }
          currentSubtotalPriceSet { shopMoney { amount } }
          customer {
            id email numberOfOrders
            amountSpent { amount currencyCode }
            defaultAddress { city }
          }
          lineItems(first: 5) { nodes { id title quantity } }
          transactions(first: 5) { id kind status }
          fulfillments(first: 5) { id status }
          refunds(first: 5) { id }
        }
      }
    }`;

    const fullQuery = `query($first: Int!) {
      orders(first: $first) {
        nodes {
          id name discountCodes
          currentTotalPriceSet { shopMoney { amount } }
          currentSubtotalPriceSet { shopMoney { amount } }
          channel: metafield(namespace: "custom", key: "channel") { value }
          metafields(first: 5) { nodes { key value } }
          customer {
            id email numberOfOrders
            amountSpent { amount currencyCode }
            defaultAddress { city }
          }
          lineItems(first: 5) {
            nodes {
              id title quantity
              product { id handle }
              variant { id sku }
            }
          }
          transactions(first: 5) { id kind status }
          fulfillments(first: 5) {
            id status
            location { id name }
            fulfillmentLineItems(first: 5) { nodes { quantity } }
          }
          refunds(first: 5) { id }
        }
      }
    }`;

    await gql<OrdersData>(standardQuery, { first: 1 });
    const s20 = await traceSql(() => gql<OrdersData>(standardQuery, { first: 20 }));
    const s50 = await traceSql(() => gql<OrdersData>(standardQuery, { first: 50 }));
    assert.equal(s20.value.orders.nodes.length, 20);
    assert.equal(s50.value.orders.nodes.length, 50);
    assert.equal(s20.trace.overlaps, 0);
    assert.equal(s50.trace.overlaps, 0);
    assert.equal(s50.trace.dataQueries, s20.trace.dataQueries, "standard orders SQL count must remain constant from 20 to 50");
    assert.ok(s50.trace.dataQueries - 2 <= 15, `expected <= 15 resolver SQL queries for standard orders(first: 50), got ${s50.trace.dataQueries - 2}`);

    await gql<OrdersData>(fullQuery, { first: 1 });
    const r20 = await traceSql(() => gql<OrdersData>(fullQuery, { first: 20 }));
    const r50 = await traceSql(() => gql<OrdersData>(fullQuery, { first: 50 }));

    assert.equal(r20.value.orders.nodes.length, 20);
    assert.equal(r50.value.orders.nodes.length, 50);
    const sample = r50.value.orders.nodes.find((o) => o.channel?.value === "web-1");
    assert.ok(sample);
    assert.deepEqual(sample.discountCodes, ["BATCH10"]);
    assert.equal(sample.customer?.defaultAddress?.city, "Toronto");
    assert.equal(sample.customer?.numberOfOrders, "1");
    assert.equal(sample.customer?.amountSpent.amount, "20.0"); // 25.00 captured - 5.00 refunded
    assert.equal(sample.lineItems.nodes[0].product?.handle, "batch-prod-1");
    assert.equal(sample.lineItems.nodes[0].variant?.sku, "SKU-1-S");
    assert.equal(sample.fulfillments.length, 1);
    assert.equal(sample.fulfillments[0].fulfillmentLineItems?.nodes[0].quantity, 2);

    t.diagnostic(
      `orders standard(20/50) dataQueries=${s20.trace.dataQueries}/${s50.trace.dataQueries} (resolver=${s50.trace.dataQueries - 2}); ` +
      `orders full(20/50) dataQueries=${r20.trace.dataQueries}/${r50.trace.dataQueries} (resolver=${r50.trace.dataQueries - 2})`,
    );
    assert.equal(r20.trace.overlaps, 0);
    assert.equal(r50.trace.overlaps, 0);
    assert.equal(r20.trace.warnings, 0);
    assert.equal(r50.trace.warnings, 0);
    assert.equal(r50.trace.dataQueries, r20.trace.dataQueries, "full orders SQL count must remain constant from 20 to 50 orders");
    assert.ok(r50.trace.dataQueries <= 21, `expected <= 21 total data SQL queries for full orders(first: 50), got ${r50.trace.dataQueries}`);
  });

  test("customers(first: 50) batches addresses and SQL GROUP BY order totals in constant queries", async (t) => {
    type CustomersData = {
      customers: {
        nodes: {
          id: string;
          email: string | null;
          numberOfOrders: string;
          amountSpent: { amount: string; currencyCode: string };
          defaultAddress: { city: string | null } | null;
          addresses: { city: string | null }[];
        }[];
      };
    };
    const query = `query($first: Int!) {
      customers(first: $first) {
        nodes {
          id email numberOfOrders
          amountSpent { amount currencyCode }
          defaultAddress { city }
          addresses(first: 5) { city }
        }
      }
    }`;

    await gql<CustomersData>(query, { first: 1 });
    const r20 = await traceSql(() => gql<CustomersData>(query, { first: 20 }));
    const r50 = await traceSql(() => gql<CustomersData>(query, { first: 50 }));

    assert.equal(r50.value.customers.nodes.length, 50);
    const unpaid = r50.value.customers.nodes.find((c) => c.email === "batch-cust-0@example.com");
    const refunded = r50.value.customers.nodes.find((c) => c.email === "batch-cust-1@example.com");
    const paid = r50.value.customers.nodes.find((c) => c.email === "batch-cust-2@example.com");
    assert.equal(unpaid?.amountSpent.amount, "0.0");
    assert.equal(refunded?.amountSpent.amount, "20.0");
    assert.equal(paid?.amountSpent.amount, "25.0");
    assert.equal(paid?.numberOfOrders, "1");

    t.diagnostic(`customers(first:20) dataQueries=${r20.trace.dataQueries}; customers(first:50) dataQueries=${r50.trace.dataQueries}`);
    assert.equal(r50.trace.overlaps, 0);
    assert.equal(r50.trace.dataQueries, r20.trace.dataQueries);
    assert.ok(r50.trace.dataQueries <= 6, `expected <= 6 data SQL queries for customers(first: 50), got ${r50.trace.dataQueries}`);
  });

  test("Admin GraphQL read queries execute inside a single read-only org transaction under a non-superuser RLS role", async (t) => {
    const rlsT = await testDatabase("agql_rls_batch");
    const rlsShop = await seedShop(rlsT.db, { stockA: 10, stockB: 20 });
    const { roleDb: { db: rlsDb } } = await makeAppRole(t, rlsT, { grantAll: true, max: 4 });
    const staff = await createKey(rlsT.db, { orgId: rlsShop.orgId, kind: "person", role: "staff", display: "RLS Reader" });
    const runtime = runtimeFor(rlsDb, standaloneGovernance(rlsDb), {});
    const rlsApp = new Hono();
    rlsApp.route("/", adminGraphqlRoutes(rlsDb, { runtime, cost: { maximumAvailable: 50_000, restoreRate: 50_000 } }));

    const query = `{ products(first: 5) { nodes { id variants(first: 5) { nodes { id inventoryQuantity } } } } }`;
    const run = async () => {
      const res = await rlsApp.request(`/admin/api/${API_VERSION}/graphql.json`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-shopify-access-token": staff.key },
        body: JSON.stringify({ query }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { data?: { products: { nodes: { id: string }[] } }; errors?: unknown };
      assert.equal(body.errors, undefined, JSON.stringify(body.errors));
      return body.data!;
    };

    await run(); // warm
    const { value, trace } = await traceSql(run);
    assert.equal(value.products.nodes.length, 1);
    assert.equal(trace.overlaps, 0);
    assert.equal(trace.warnings, 0);
    assert.ok(trace.beginReadOnly >= 1, `expected at least 1 BEGIN READ ONLY tx, got ${trace.beginReadOnly}`);
    // Auth lookup + one execution read-only transaction (never one tx per resolver query).
    assert.ok(trace.beginReadOnly <= 3, `expected <= 3 read-only transactions, got ${trace.beginReadOnly}: ${JSON.stringify(trace.queries)}`);
  });

  test("importing admin-graphql/routes.ts does not eagerly load schema.ts or queries.ts", async () => {
    const script = `
      import { registerHooks } from "node:module";
      const loaded = [];
      registerHooks({
        resolve(specifier, context, nextResolve) {
          const res = nextResolve(specifier, context);
          loaded.push(res.url);
          return res;
        },
      });
      await import("./src/admin-graphql/routes.ts");
      const eager = loaded.filter((u) => /admin-graphql\\/(schema|queries|mutations|apps)\\.ts$/.test(u));
      console.log(JSON.stringify({ count: loaded.length, eager }));
    `;
    const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: process.cwd(),
    });
    const parsed = JSON.parse(stdout.trim()) as { count: number; eager: string[] };
    assert.deepEqual(parsed.eager, [], `expected lazy loading, but eagerly loaded: ${JSON.stringify(parsed.eager)}`);
  });

  test("Admin REST product detail, customer detail, and customer list collapse read waterfalls with zero client overlap", async (t) => {
    type ProductDetail = {
      id: string;
      options: { name: string }[];
      variants: { selectedOptions: { name: string; value: string }[]; onHand: number; inventoryLevels: unknown[] }[];
      collections: unknown[];
    };
    type CustomerDetail = {
      id: string;
      addresses: unknown[];
      defaultAddress: { city: string | null } | null;
      paymentMethods: { last4: string }[];
      privacyRequests: unknown[];
    };
    type CustomerList = {
      customers: { id: string; ordersCount: number; totalSpentMinor: string; defaultAddress: { city: string | null } | null }[];
    };
    const get = async <T>(path: string): Promise<T> => {
      const res = await app.request(`/admin/v1/orgs/${orgId}${path}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(res.status, 200);
      return (await res.json()) as T;
    };

    const prod = await traceSql(() => get<ProductDetail>(`/products/${seededProductIds[0]}`));
    assert.equal(prod.value.id, seededProductIds[0]);
    assert.equal(prod.value.options.length, 1);
    assert.equal(prod.value.options[0].name, "Size");
    assert.equal(prod.value.variants.length, 2);
    assert.deepEqual(prod.value.variants[0].selectedOptions, [{ name: "Size", value: "S" }]);
    // Active + inactive stock included in total onHand (10 + 4 = 14), only active location in inventoryLevels.
    assert.equal(prod.value.variants[0].onHand, 14);
    assert.equal(prod.value.variants[0].inventoryLevels.length, 1);
    assert.equal(prod.value.collections.length, 1);
    assert.equal(prod.trace.overlaps, 0);
    assert.equal(prod.trace.warnings, 0);
    const prodCatalogQueries = prod.trace.queries.filter((q) => /cm__(products|variants|media|inventory_levels|product_options)/i.test(q));
    t.diagnostic(`GET /products/:id catalogQueries=${prodCatalogQueries.length} totalDataQueries=${prod.trace.dataQueries}`);
    assert.ok(prodCatalogQueries.length <= 2, `expected <= 2 product/child SQL queries, got ${prodCatalogQueries.length}: ${JSON.stringify(prodCatalogQueries)}`);

    const cust = await traceSql(() => get<CustomerDetail>(`/customers/${seededCustomerIds[0]}`));
    assert.equal(cust.value.id, seededCustomerIds[0]);
    assert.equal(cust.value.addresses.length, 1);
    assert.equal(cust.value.defaultAddress?.city, "Toronto");
    assert.equal(cust.value.paymentMethods.length, 1);
    assert.equal(cust.value.paymentMethods[0].last4, "4242");
    assert.equal(cust.value.privacyRequests.length, 1);
    assert.equal(cust.trace.overlaps, 0);
    assert.equal(cust.trace.warnings, 0);
    const custDetailQueries = cust.trace.queries.filter((q) => /cm__(customers|customer_addresses|customer_payment_methods|privacy_requests)/i.test(q));
    t.diagnostic(`GET /customers/:id customerQueries=${custDetailQueries.length} totalDataQueries=${cust.trace.dataQueries}`);
    assert.ok(custDetailQueries.length <= 2, `expected <= 2 customer/child SQL queries, got ${custDetailQueries.length}: ${JSON.stringify(custDetailQueries)}`);

    const list = await traceSql(() => get<CustomerList>(`/customers?first=50&includeStats=true&includeDefaultAddress=true`));
    assert.equal(list.value.customers.length, 50);
    const first = list.value.customers.find((c) => c.id === seededCustomerIds[1]);
    assert.ok(first);
    assert.equal(first.ordersCount, 1);
    assert.equal(first.totalSpentMinor, "2000");
    assert.equal(first.defaultAddress?.city, "Toronto");
    assert.equal(list.trace.overlaps, 0);
    assert.equal(list.trace.warnings, 0);
  });
});
