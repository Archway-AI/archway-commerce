import { readFileSync } from "node:fs";
import { parseCsvRecords } from "../../src/importer/csv.ts";
import history from "./sample-orders.json" with { type: "json" };

function cents(amount: string, currency = "CAD"): number {
  const value = Number(amount.replace(".", ""));
  if (currency !== "CAD" || !/^\d+\.\d{2}$/.test(amount) || !Number.isSafeInteger(value)) {
    throw new Error(`Expected a CAD amount with two decimal places, got ${currency} ${amount}`);
  }
  return value;
}

function inventoryQty(raw: string | undefined, handle: string, sku: string): number {
  if (!raw || !/^\d+$/.test(raw.trim())) {
    throw new Error(`Expected a non-negative whole Variant Inventory Qty for ${handle} / ${sku}`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value)) {
    throw new Error(`Invalid Variant Inventory Qty for ${handle} / ${sku}`);
  }
  return value;
}

export type Variant = {
  sku: string;
  priceMinor: number;
  taxable: boolean;
  inventoryQty: number;
  options: { name: string; value: string }[];
};
export type Product = { handle: string; title: string; variants: Variant[] };

type SavedVariant = {
  id: string;
  version: number;
  sku: string;
  priceMinor: number;
  taxable: boolean;
  onHand?: number;
  onHandAtDefault?: number;
};
type SavedProduct = { handle: string; title: string; variants: SavedVariant[] };
type SavedOrder = { id: string; currency: string; totals: { totalMinor: string; refundedMinor: string } };
type SavedCustomerLookup = { id: string; email: string; version: number; redacted?: boolean };
type SavedCustomerDetail = { id: string; email: string; state: "DISABLED" | "INVITED" | "ENABLED"; version: number };
type InviteResponse = {
  invite: { id: string; emailStatus: "queued" | "not_configured"; emailQueued: boolean };
  customer: { id: string; version: number; state: "DISABLED" | "INVITED" | "ENABLED" };
};
type BulkImportResponse = {
  dryRun: boolean;
  accepted: number;
  created: number;
  updated: number;
  unchanged: number;
  skippedStale: number;
  skippedDeleted: number;
  rejected: number;
  errors: { line: number; kind: string; ref: string; message: string }[];
};

export type HistoricalOrder = (typeof history)[number];

export type ReconciliationRow = {
  check: string;
  source: string | number | boolean;
  saved: unknown;
  result: "PASS" | "FAIL";
};

export function catalog(csv: string): Product[] {
  const products = new Map<string, Product>();
  for (const row of parseCsvRecords(csv).records) {
    const handle = row.Handle;
    const product: Product = products.get(handle) ?? { handle, title: row.Title, variants: [] };
    const sku = row["Variant SKU"];
    const flag = row["Variant Taxable"];
    if (!handle || !product.title || !sku || !["TRUE", "FALSE"].includes(flag) || product.variants.some(v => v.sku === sku)) {
      throw new Error(`Check handle, title, SKU and taxable flag for ${handle} / ${sku}`);
    }
    product.variants.push({
      sku,
      priceMinor: cents(row["Variant Price"]),
      taxable: flag === "TRUE",
      inventoryQty: inventoryQty(row["Variant Inventory Qty"], handle, sku),
      options: [{ name: row["Option1 Name"], value: row["Option1 Value"] }],
    });
    products.set(handle, product);
  }
  if (!products.size) throw new Error("Empty catalog");
  return [...products.values()];
}

const money = ({ shopMoney }: { shopMoney: { amount: string; currencyCode: string } }) =>
  cents(shopMoney.amount, shopMoney.currencyCode);

const tailId = (gid: string) => gid.split("/").at(-1)!;

export function canonicalNdjson(orders: readonly HistoricalOrder[]): {
  ndjson: string;
  recordCount: number;
  customers: { externalId: string; email: string; firstName: string; lastName: string }[];
} {
  const customerMap = new Map<string, {
    externalId: string;
    email: string;
    firstName: string;
    lastName: string;
    ordersCount: number;
    totalSpentMinor: bigint;
    createdAt: string;
    updatedAt: string;
  }>();

  for (const order of orders) {
    const email = order.customer.email.toLowerCase();
    const existing = customerMap.get(email);
    const orderTotal = BigInt(money(order.totalPriceSet));
    if (!existing) {
      customerMap.set(email, {
        externalId: tailId(order.customer.id),
        email,
        firstName: order.customer.firstName,
        lastName: order.customer.lastName,
        ordersCount: 1,
        totalSpentMinor: orderTotal,
        createdAt: order.processedAt,
        updatedAt: order.updatedAt,
      });
    } else {
      existing.ordersCount++;
      existing.totalSpentMinor += orderTotal;
      if (order.processedAt < existing.createdAt) existing.createdAt = order.processedAt;
      if (order.updatedAt > existing.updatedAt) existing.updatedAt = order.updatedAt;
    }
  }

  const lines: string[] = [];

  for (const customer of customerMap.values()) {
    lines.push(JSON.stringify({
      contract_version: "archway.migration.v1",
      entity_type: "customer",
      source_system: "shopify",
      external_id: customer.externalId,
      source_updated_at: customer.updatedAt,
      source_created_at: customer.createdAt,
      is_deleted: false,
      email: customer.email,
      phone: null,
      first_name: customer.firstName,
      last_name: customer.lastName,
      accepts_email_marketing: false,
      accepts_sms_marketing: false,
      orders_count: customer.ordersCount,
      total_spent_minor: Number(customer.totalSpentMinor),
      currency: "CAD",
      tags: "rehearsal-import",
      default_address_json: null,
      payload_json: { note: "Imported during Shopify migration rehearsal" },
    }));
  }

  for (const order of orders) {
    const totalMinor = money(order.totalPriceSet);
    lines.push(JSON.stringify({
      contract_version: "archway.migration.v1",
      entity_type: "order",
      source_system: "shopify",
      external_id: tailId(order.id),
      source_updated_at: order.updatedAt,
      source_created_at: order.processedAt,
      is_deleted: false,
      order_number: order.orderNumber,
      order_name: order.name,
      customer_external_id: tailId(order.customer.id),
      email: order.customer.email.toLowerCase(),
      currency: order.totalPriceSet.shopMoney.currencyCode,
      subtotal_minor: totalMinor,
      tax_minor: 0,
      shipping_minor: 0,
      discount_minor: 0,
      total_minor: totalMinor,
      financial_status: order.displayFinancialStatus,
      fulfillment_status: order.displayFulfillmentStatus,
      cancelled_at: null,
      closed_at: null,
      tags: "rehearsal-import",
      note: null,
      payload_json: {
        processed_at: order.processedAt,
        line_items: order.lineItems.nodes.map(line => ({
          id: tailId(line.id),
          title: line.title,
          sku: line.sku,
          quantity: line.quantity,
          price_minor: money(line.originalUnitPriceSet),
        })),
        refunds: order.refunds.map(refund => ({
          id: tailId(refund.id),
          created_at: refund.createdAt,
          note: refund.note,
          amount_minor: money(refund.totalRefundedSet),
          refund_line_items: refund.refundLineItems.map(rl => ({
            line_item_id: tailId(rl.lineItemId),
            quantity: rl.quantity,
            restock_type: rl.restockType,
            subtotal_minor: money(rl.subtotalSet),
            tax_minor: money(rl.totalTaxSet),
          })),
        })),
      },
    }));
  }

  return {
    ndjson: `${lines.join("\n")}\n`,
    recordCount: lines.length,
    customers: [...customerMap.values()].map(({ externalId, email, firstName, lastName }) => ({
      externalId,
      email,
      firstName,
      lastName,
    })),
  };
}

export async function rehearse(url: string, org: string, token: string): Promise<{
  rows: ReconciliationRow[];
  bulkSummary: BulkImportResponse;
  invitedCustomers: { email: string; id: string; state: string; emailStatus: string }[];
}> {
  const base = `${url.replace(/\/+$/, "")}/admin/v1/orgs/${encodeURIComponent(org)}`;

  async function adminJson<T>(
    method: "GET" | "POST" | "PUT",
    path: string,
    body?: object,
    idempotencyKey?: string,
  ): Promise<T> {
    const response = await fetch(base + path, {
      method,
      redirect: "error",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (response.status === 202) throw new Error(`${path} awaits merchant approval. Review it before rerunning.`);
    if (!response.ok) throw new Error(`${method} ${path} returned HTTP ${response.status}`);
    return await response.json() as T;
  }

  async function postNdjson(path: string, ndjson: string): Promise<BulkImportResponse> {
    const response = await fetch(base + path, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/x-ndjson",
      },
      body: ndjson,
    });
    if (response.status === 202) throw new Error(`${path} awaits merchant approval. Review it before rerunning.`);
    if (!response.ok) throw new Error(`POST ${path} returned HTTP ${response.status}`);
    return await response.json() as BulkImportResponse;
  }

  const products = catalog(readFileSync(new URL("./sample-catalog.csv", import.meta.url), "utf8"));
  const batch = canonicalNdjson(history);
  const rows: ReconciliationRow[] = [];
  function compare(check: string, source: string | number | boolean, saved: unknown) {
    rows.push({ check, source, saved, result: source === saved ? "PASS" : "FAIL" });
  }

  const matchedProducts = new Set<string>();
  let expectedVariants = 0;
  let savedVariantsTotal = 0;
  let expectedInventoryUnits = 0;
  let savedInventoryUnits = 0;

  for (const product of products) {
    const lookup = () => adminJson<{ product: SavedProduct | null }>("GET", `/products?handle=${encodeURIComponent(product.handle)}`);
    if (!(await lookup()).product) {
      await adminJson("POST", "/products", {
        handle: product.handle,
        title: product.title,
        status: "draft",
        variants: product.variants.map(v => ({
          sku: v.sku,
          priceMinor: v.priceMinor,
          taxable: v.taxable,
          inventoryTracked: true,
          options: v.options,
        })),
      }, `rehearsal-product-${product.handle}`);
    }

    let saved = (await lookup()).product;
    for (const variant of product.variants) {
      const found = saved?.variants.find(v => v.sku === variant.sku);
      const currentQty = found ? (found.onHandAtDefault ?? found.onHand ?? 0) : null;
      if (found && currentQty !== variant.inventoryQty) {
        await adminJson("PUT", `/variants/${found.id}/stock`, {
          onHand: variant.inventoryQty,
          reason: "received",
          expectedVersion: found.version,
        }, `rehearsal-stock-${variant.sku}-${variant.inventoryQty}`);
      }
    }

    saved = (await lookup()).product;
    if (saved?.handle === product.handle) matchedProducts.add(saved.handle);
    expectedVariants += product.variants.length;
    savedVariantsTotal += saved?.variants.length ?? 0;
    compare(`${product.handle} variants`, product.variants.length, saved?.variants.length);
    for (const variant of product.variants) {
      const found = saved?.variants.find(v => v.sku === variant.sku);
      const savedQty = found ? (found.onHandAtDefault ?? found.onHand) : undefined;
      expectedInventoryUnits += variant.inventoryQty;
      if (typeof savedQty === "number") savedInventoryUnits += savedQty;
      compare(`${variant.sku} cents`, variant.priceMinor, found?.priceMinor);
      compare(`${variant.sku} taxable`, variant.taxable, found?.taxable);
      compare(`${variant.sku} inventory`, variant.inventoryQty, savedQty);
    }
  }
  compare("Distinct sample products", products.length, matchedProducts.size);
  compare("Total sample variants", expectedVariants, savedVariantsTotal);
  compare("Total inventory units", expectedInventoryUnits, savedInventoryUnits);

  const bulkSummary = await postNdjson("/import/canonical-ndjson?defaultCurrency=CAD", batch.ndjson);
  compare("Canonical NDJSON accepted records", batch.recordCount, bulkSummary.accepted);
  compare("Canonical NDJSON rejected records", 0, bulkSummary.rejected);

  const invitedCustomers: { email: string; id: string; state: string; emailStatus: string }[] = [];
  for (const customer of batch.customers) {
    const lookup = await adminJson<{ customer: SavedCustomerLookup | null }>(
      "GET",
      `/customers?email=${encodeURIComponent(customer.email)}`,
    );
    const savedCustomer = lookup.customer;
    compare(`${customer.email} imported`, true, Boolean(savedCustomer?.id && !savedCustomer.redacted));
    if (!savedCustomer?.id) continue;

    const before = await adminJson<SavedCustomerDetail>("GET", `/customers/${savedCustomer.id}`);
    let emailStatus = "already_active";
    if (before.state !== "ENABLED") {
      const invite = await adminJson<InviteResponse>(
        "POST",
        `/customers/${savedCustomer.id}/send-invite`,
        {
          email: {
            subject: "Activate your storefront account",
            customMessage: "Your order history has moved to Archway Commerce. Sign in with a one-time code to view your orders.",
          },
        },
        `rehearsal-invite-${savedCustomer.id}`,
      );
      emailStatus = invite.invite.emailStatus;
    }

    const after = await adminJson<SavedCustomerDetail>("GET", `/customers/${savedCustomer.id}`);
    const activatedOrInvited = after.state === "INVITED" || after.state === "ENABLED";
    compare(`${customer.email} account invite`, true, activatedOrInvited);
    invitedCustomers.push({ email: customer.email, id: savedCustomer.id, state: after.state, emailStatus });
  }

  let expectedOrdersTotalMinor = 0n;
  let savedOrdersTotalMinor = 0n;
  let expectedRefundedTotalMinor = 0n;
  let savedRefundedTotalMinor = 0n;
  let matchedOrdersCount = 0;

  for (const order of history) {
    const sourceId = tailId(order.id);
    const expectedTotal = BigInt(money(order.totalPriceSet));
    const expectedRefunded = order.refunds.reduce((sum, r) => sum + BigInt(money(r.totalRefundedSet)), 0n);
    expectedOrdersTotalMinor += expectedTotal;
    expectedRefundedTotalMinor += expectedRefunded;

    const { order: ref } = await adminJson<{ order: { id: string } | null }>("GET", `/orders-by-source/${sourceId}`);
    const saved = ref ? (await adminJson<{ order: SavedOrder }>("GET", `/orders/${ref.id}`)).order : null;
    if (saved) {
      matchedOrdersCount++;
      savedOrdersTotalMinor += BigInt(saved.totals.totalMinor);
      savedRefundedTotalMinor += BigInt(saved.totals.refundedMinor);
    }
    compare(`${order.name} currency`, order.totalPriceSet.shopMoney.currencyCode, saved?.currency);
    compare(`${order.name} total cents`, String(expectedTotal), saved?.totals.totalMinor);
    compare(`${order.name} refunded cents`, String(expectedRefunded), saved?.totals.refundedMinor);
  }

  compare("Imported orders count", history.length, matchedOrdersCount);
  compare("Aggregate order total cents", String(expectedOrdersTotalMinor), String(savedOrdersTotalMinor));
  compare("Aggregate refunded total cents", String(expectedRefundedTotalMinor), String(savedRefundedTotalMinor));

  console.table(rows);
  console.log(
    `Invited ${invitedCustomers.length} imported customers for passwordless one-time-code sign-in (${invitedCustomers.map(c => `${c.email}:${c.state}/${c.emailStatus}`).join(", ")}).`,
  );
  console.log(`Remaining manual cutover steps
1. Arrange a separate PCI-compliant subscription payment token transfer with your payment providers or keep existing subscriptions on Shopify until they end.
2. Connect Stripe Tax and carrier credentials separately and verify the destination settings.
3. Reconnect Archway apps on both hosts and verify every webhook destination.`);

  const failed = rows.filter(row => row.result === "FAIL");
  if (failed.length) throw new Error(`Reconciliation failed for ${failed.map(row => row.check).join(", ")}`);

  return { rows, bulkSummary, invitedCustomers };
}

if (import.meta.main) {
  const token = process.env.ARCHWAY_OWNER_KEY ?? process.env.ARCHWAY_ADMIN_KEY ?? process.env.ARCHWAY_ADMIN_TOKEN;
  if (!token) throw new Error("Set ARCHWAY_OWNER_KEY to the demo owner's key");
  await rehearse(
    process.env.ARCHWAY_API_URL ?? "http://127.0.0.1:4318",
    process.env.ARCHWAY_ORG_ID ?? "00000000-0000-4000-8000-000000000001",
    token,
  );
}
