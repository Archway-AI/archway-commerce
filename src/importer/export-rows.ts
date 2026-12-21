import { and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { customerTotals } from "../admin/customer-totals.ts";
import type { Db } from "../db/client.ts";
import { collections, customerAddresses, customers, discountCodes, giftCards, inventoryLevels, locations, productOptions, productOptionValues, products, shops, variantOptionValues, variants } from "../db/schema.ts";
import type { CsvRow } from "./csv.ts";
import { decimalOf } from "./read.ts";

const PAGE_SIZE = 100;
const yesNo = (value: boolean) => value ? "yes" : "no";

// https://help.shopify.com/en/manual/customers/import-export-customers
export const CUSTOMER_HEADERS = [
  "Customer ID", "First Name", "Last Name", "Email", "Accepts Email Marketing", "Default Address Company", "Default Address Address1", "Default Address Address2", "Default Address City",
  "Default Address Province Code", "Default Address Country Code", "Default Address Zip", "Default Address Phone", "Phone", "Accepts SMS Marketing", "Accepts WhatsApp Marketing", "Total Spent", "Total Orders", "Note", "Tax Exempt", "Tags",
];

export async function* customerRows(db: Db, orgId: string, filter: SQL | undefined): AsyncGenerator<CsvRow> {
  const [shop] = await db.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId));
  if (!shop) return;
  let after: string | undefined;
  for (;;) {
    const rows = await db.select().from(customers).where(and(eq(customers.orgId, orgId), isNull(customers.redactedAt), filter, after ? gt(customers.id, after) : undefined))
      .orderBy(asc(customers.id)).limit(PAGE_SIZE);
    if (!rows.length) return;
    const ids = rows.map((r) => r.id);
    const [addresses, totals] = await Promise.all([
      db.select().from(customerAddresses).where(and(eq(customerAddresses.orgId, orgId), eq(customerAddresses.isDefault, true), inArray(customerAddresses.customerId, ids))),
      customerTotals(db, orgId, ids),
    ]);
    const byCustomer = new Map(addresses.map((address) => [address.customerId, address]));
    for (const c of rows) {
      const a = byCustomer.get(c.id), summary = totals.get(c.id);
      yield [String(c.legacyId), c.firstName, c.lastName, c.email, yesNo(c.acceptsMarketing), a?.company, a?.address1, a?.address2, a?.city, a?.zoneCode, a?.countryCode, a?.zip, a?.phone, c.phone, yesNo(c.smsMarketingState === "subscribed"), "no", decimalOf(summary ? summary.totalSpentMinor : "0", shop.currency), summary?.ordersCount ?? 0, c.note, yesNo(c.taxExempt), c.tags.join(", ")];
    }
    after = rows[rows.length - 1].id;
  }
}

// https://help.shopify.com/en/manual/discounts/export-discount-codes
export const DISCOUNT_HEADERS = ["Code", "Title", "Method", "Value Type", "Value", "Currency", "Minimum Subtotal", "Usage Limit", "Once Per Customer", "Starts At", "Ends At", "Status", "Archway Rules"];

export async function* discountRows(db: Db, orgId: string, filter: SQL | undefined): AsyncGenerator<CsvRow> {
  const [shop] = await db.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId));
  if (!shop) return;
  let after: string | undefined;
  for (;;) {
    const rows = await db.select().from(discountCodes).where(and(eq(discountCodes.orgId, orgId), filter, after ? gt(discountCodes.id, after) : undefined))
      .orderBy(asc(discountCodes.id)).limit(PAGE_SIZE);
    if (!rows.length) return;
    const productIds = [...new Set(rows.flatMap((d) => [...d.productIds, ...d.getProductIds]))];
    const collectionIds = [...new Set(rows.flatMap((d) => [...d.collectionIds, ...d.getCollectionIds]))];
    const [matchedProducts, matchedCollections] = await Promise.all([
      productIds.length ? db.select({ id: products.id, handle: products.handle }).from(products).where(and(eq(products.orgId, orgId), inArray(products.id, productIds))) : [],
      collectionIds.length ? db.select({ id: collections.id, handle: collections.handle }).from(collections).where(and(eq(collections.orgId, orgId), inArray(collections.id, collectionIds))) : [],
    ]);
    const productRefs = new Map(matchedProducts.map((row) => [row.id, row.handle]));
    const collectionRefs = new Map(matchedCollections.map((row) => [row.id, row.handle]));
    for (const d of rows) {
      const currency = d.currency ?? shop.currency;
      yield [d.code, d.title ?? d.code, d.method, d.kind, d.percentOff ?? decimalOf(d.amountOffMinor, currency), d.currency, decimalOf(d.minSubtotalMinor, currency), d.usageLimit,
        yesNo(d.oncePerCustomer), d.startsAt.toISOString(), d.endsAt?.toISOString(), d.active ? "active" : "inactive",
        JSON.stringify({
          discountClass: d.class, combinesWith: { product: d.combinesWithProduct, order: d.combinesWithOrder, shipping: d.combinesWithShipping },
          minQuantity: d.minQuantity, appliesTo: d.appliesTo, productRefs: d.productIds.map((id) => productRefs.get(id) ?? id), collectionRefs: d.collectionIds.map((id) => collectionRefs.get(id) ?? id), customerIds: d.customerIds,
          buyQuantity: d.buyQuantity, getQuantity: d.getQuantity, getAppliesTo: d.getAppliesTo, getProductRefs: d.getProductIds.map((id) => productRefs.get(id) ?? id), getCollectionRefs: d.getCollectionIds.map((id) => collectionRefs.get(id) ?? id),
          maxShippingMinor: d.maxShippingMinor?.toString() ?? null,
        }),
      ];
    }
    after = rows[rows.length - 1].id;
  }
}

// Shopify's export discloses only the last four characters of the code.
// https://help.shopify.com/en/manual/products/gift-card-products/manage-purchased-gift-cards
export const GIFTCARD_HEADERS = [
  "Id", "Last Characters", "Customer Name", "Email", "Recipient Name", "Recipient Email", "Order Name", "Date Issued", "Send At", "Expires On", "Initial Balance", "Current Balance", "Currency", "Issue method", "Expired?", "Activated?", "Deactivated At", "Issuing Staff Member", "Message", "Note",
];

export async function* giftCardRows(db: Db, orgId: string, filter: SQL | undefined): AsyncGenerator<CsvRow> {
  const now = Date.now();
  let after: string | undefined;
  for (;;) {
    const rows = await db.select({
      id: giftCards.id, legacyId: giftCards.legacyId, lastCharacters: giftCards.lastCharacters, currency: giftCards.currency, initialMinor: giftCards.initialMinor, balanceMinor: giftCards.balanceMinor,
      createdAt: giftCards.createdAt, expiresAt: giftCards.expiresAt, disabledAt: giftCards.disabledAt, status: giftCards.status, note: giftCards.note,
    }).from(giftCards).where(and(eq(giftCards.orgId, orgId), filter, after ? gt(giftCards.id, after) : undefined)).orderBy(asc(giftCards.id)).limit(PAGE_SIZE);
    if (!rows.length) return;
    for (const g of rows) {
      yield [String(g.legacyId), g.lastCharacters, "", "", "", "", "", g.createdAt.toISOString(), "", g.expiresAt ? new Date(g.expiresAt.getTime() - 86_400_000).toISOString().slice(0, 10) : "",
        decimalOf(g.initialMinor, g.currency), decimalOf(g.balanceMinor, g.currency), g.currency, "issued", yesNo(!!g.expiresAt && g.expiresAt.getTime() <= now),
        yesNo(g.status === "active"), g.disabledAt?.toISOString(), "", "", g.note];
    }
    after = rows[rows.length - 1].id;
  }
}

// Shopify inventory CSV, All states format.
// https://help.shopify.com/en/manual/inventory-and-locations/setup/inventory-csv
export const INVENTORY_HEADERS = [
  "Handle", "Title", "Option1 Name", "Option1 Value", "Option2 Name", "Option2 Value", "Option3 Name", "Option3 Value", "SKU", "Location", "Bin name",
  "Incoming (not editable)", "Unavailable (not editable)", "Committed (not editable)", "Available (not editable)", "On hand (current)", "On hand (new)",
];

export async function* inventoryRows(db: Db, orgId: string, filter: SQL | undefined): AsyncGenerator<CsvRow> {
  let after: { variantId: string; locationId: string } | undefined;
  for (;;) {
    const rows = await db.select({
      variantId: variants.id, locationId: locations.id, handle: products.handle, productId: products.id, title: products.title, sku: variants.sku,
      location: locations.name, onHand: inventoryLevels.onHand, committed: inventoryLevels.committed, reserved: inventoryLevels.reserved, incoming: inventoryLevels.incoming,
    }).from(inventoryLevels)
      .innerJoin(variants, and(eq(variants.orgId, inventoryLevels.orgId), eq(variants.id, inventoryLevels.variantId)))
      .innerJoin(products, and(eq(products.orgId, variants.orgId), eq(products.id, variants.productId)))
      .innerJoin(locations, and(eq(locations.orgId, inventoryLevels.orgId), eq(locations.id, inventoryLevels.locationId)))
      .where(and(eq(inventoryLevels.orgId, orgId), filter, after ? sql`(${inventoryLevels.variantId}, ${inventoryLevels.locationId}) > (${after.variantId}::uuid, ${after.locationId}::uuid)` : undefined))
      .orderBy(asc(inventoryLevels.variantId), asc(inventoryLevels.locationId)).limit(PAGE_SIZE);
    if (!rows.length) return;
    const options = await db.select({ variantId: variantOptionValues.variantId, productId: productOptions.productId, name: productOptions.name, value: productOptionValues.name })
      .from(variantOptionValues)
      .innerJoin(productOptions, and(eq(productOptions.orgId, variantOptionValues.orgId), eq(productOptions.id, variantOptionValues.optionId)))
      .innerJoin(productOptionValues, and(eq(productOptionValues.orgId, variantOptionValues.orgId), eq(productOptionValues.id, variantOptionValues.optionValueId)))
      .where(and(eq(variantOptionValues.orgId, orgId), inArray(variantOptionValues.variantId, [...new Set(rows.map((row) => row.variantId))])))
      .orderBy(asc(productOptions.position));
    for (const r of rows) {
      const [one, two, three] = options.filter((o) => o.variantId === r.variantId && o.productId === r.productId);
      yield [r.handle, r.title, one?.name ?? "Title", one?.value ?? "Default Title", two?.name, two?.value, three?.name, three?.value, r.sku, r.location,
        "", r.incoming, r.reserved, r.committed, r.onHand - r.reserved - r.committed, r.onHand, ""];
    }
    after = rows[rows.length - 1];
  }
}
