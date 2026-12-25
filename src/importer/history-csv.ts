import { minorAsNumber, numberAsMinor, positiveMinor, sumMinor } from "../money/money.ts";
import { isDeepStrictEqual } from "node:util";
import type { AddressDraft, Drafts, OrderDraft } from "./model.ts";
import { parseMinor } from "./model.ts";
import { csvRows, csvValue, splitTags } from "./shopify-csv.ts";

type Row = Record<string, string>;
const get = (row: Row, ...keys: string[]) => csvValue(row, ...keys)?.trim() || null;
const yes = (value: string | null) => /^(true|yes|y|1)$/i.test(value ?? "");
const statusOf = (value: string | null, fallback: string) => (value ?? fallback).toUpperCase().replace(/[ -]+/g, "_");

function date(value: string | null): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new Error("invalid date or timestamp");
  return parsed.toISOString();
}

function csvAddress(row: Row, prefix: "Shipping" | "Billing"): AddressDraft | null {
  const col = (name: string) => get(row, `${prefix} ${name}`);
  const address1 = col("Address1") ?? col("Street");
  const countryCode = col("Country Code") ?? col("Country");
  if (!address1 || !countryCode || !/^[A-Z]{2}$/i.test(countryCode)) return null;
  const [firstName, ...last] = (col("Name") ?? "").split(/\s+/);
  return {
    address1, address2: col("Address2"), city: col("City"), company: col("Company"), countryCode: countryCode.toUpperCase(),
    firstName: firstName || null, lastName: last.join(" ") || null, phone: col("Phone"), provinceCode: col("Province"), zip: col("Zip"),
  };
}

type HistoryRecord = Record<string, unknown>;

function historyRecord(value: unknown): HistoryRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Archway History must contain order objects");
  return value as HistoryRecord;
}

function checkHistory(field: string, visible: unknown, history: unknown) {
  if (history !== undefined && !isDeepStrictEqual(history, visible)) {
    throw new Error(`Archway History conflicts with the Shopify columns (${field}). Clear the history cell to import the visible values.`);
  }
}

/** What a request asks of the import rather than says about the order: the run alone sets it (src/importer/run.ts), never a file (Codex IS1REV1 P3). */
const REQUEST_CONTROLS = ["liveEvents"];

/** History supplies details the Shopify columns cannot express, such as tracking and partial fulfillment quantities. */
function withOrderHistory(csv: HistoryRecord, text: string, fulfilledAt: string | null): HistoryRecord {
  const history = Object.fromEntries(Object.entries(historyRecord(JSON.parse(text))).filter(([key]) => !REQUEST_CONTROLS.includes(key)));
  for (const key of ["sourceIdentifier", "name", "currency", "totalMinor", "shippingMinor", "taxMinor", "discountMinor",
    "financialStatus", "fulfillmentStatus", "shippingTitle", "email", "phone", "note", "tags", "discountCodes", "outstandingMinor"]) {
    checkHistory(key, csv[key], history[key]);
  }
  const lines = csv.lineItems as HistoryRecord[];
  const details = history.lineItems;
  if (details !== undefined && (!Array.isArray(details) || details.length !== lines.length)) {
    throw new Error("Archway History conflicts with the number of Shopify line items");
  }
  const lineItems = lines.map((line, i) => {
    if (!details) return line;
    const extra = historyRecord(details[i]);
    const title = [extra.title, extra.variantTitle].filter((part) => part && part !== "Default Title").join(" - ");
    if (extra.title !== undefined) checkHistory("Lineitem name", line.title, title);
    for (const key of ["quantity", "priceMinor", "discountMinor", "sku", "requiresShipping"]) checkHistory(key, line[key], extra[key]);
    // A file with the gift card column says it for each line it fills; a cell left empty, or a file without the column, does not.
    if (line.isGiftCard !== undefined) checkHistory("Lineitem gift card", line.isGiftCard, extra.isGiftCard);
    // Exported tax columns describe the order. Only history has the tax split for each line.
    return { ...line, ...extra, title: extra.title ?? line.title, sourceId: extra.sourceId, taxLines: extra.taxLines, taxMinor: extra.taxMinor };
  });
  const refunds = history.refunds;
  if (refunds !== undefined) {
    if (!Array.isArray(refunds)) throw new Error("Archway History refunds must be a list");
    const sum = (items: unknown[]) => items.reduce<number>((n, r) => n + Number(historyRecord(r).amountMinor), 0);
    checkHistory("Refunded Amount", sum(csv.refunds as unknown[]), sum(refunds));
  }
  const fulfillments = history.fulfillments;
  if (fulfillments !== undefined) {
    if (!Array.isArray(fulfillments)) throw new Error("Archway History fulfillments must be a list");
    const fulfilled = new Map<number, number>();
    let lastFulfilledAt: string | null = null;
    for (const entry of fulfillments.map(historyRecord)) {
      if (entry.status === "failure" || entry.status === "cancelled") continue;
      const createdAt = date(String(entry.createdAt ?? csv.processedAt));
      if (createdAt && (!lastFulfilledAt || createdAt > lastFulfilledAt)) lastFulfilledAt = createdAt;
      if (!Array.isArray(entry.lineItems)) throw new Error("Archway History fulfillment needs line items");
      for (const item of entry.lineItems.map(historyRecord)) {
        const index = Number(item.lineIndex);
        fulfilled.set(index, (fulfilled.get(index) ?? 0) + Number(item.quantity));
      }
    }
    if (fulfilledAt) checkHistory("Fulfilled at", fulfilledAt, lastFulfilledAt);
    for (const [i, line] of lines.entries()) {
      checkHistory("Lineitem fulfillment status", line.fulfillmentStatus === "FULFILLED", (fulfilled.get(i) ?? 0) >= Number(line.quantity));
    }
  }
  const taxes = history.taxLines;
  if (taxes !== undefined) {
    if (!Array.isArray(taxes)) throw new Error("Archway History tax lines must be a list");
    const displayedTaxes = taxes.slice(0, 5).map((value) => {
      const tax = historyRecord(value);
      return { title: tax.title, rate: null, amountMinor: tax.amountMinor };
    });
    if (displayedTaxes.length) checkHistory("tax lines", csv.taxLines, displayedTaxes);
  }
  return { ...history, ...csv, lineItems, refunds: refunds ?? csv.refunds, fulfillments: fulfillments ?? csv.fulfillments,
    shippingLines: history.shippingLines ?? csv.shippingLines, taxLines: Array.isArray(taxes) && taxes.length ? taxes : csv.taxLines };
}

// https://help.shopify.com/en/manual/fulfillment/managing-orders/exporting-orders
export function readOrdersCsv(text: string, into: Drafts): void {
  const { headers, records } = csvRows(text);
  if (records.length && (!headers.includes("name") || !headers.includes("lineitem name"))) {
    into.errors.push({ kind: "order", ref: "orders.csv", message: 'a Shopify order CSV needs "Name" and "Lineitem name" columns' });
    return;
  }
  const groups = new Map<string, Row[]>();
  const idsByName = new Map<string, string>();
  let previous: string | null = null;
  for (const row of records) {
    const id = get(row, "Id");
    const name = get(row, "Name");
    if (id && name) idsByName.set(name, id);
    const ref: string | null = id ?? (name ? idsByName.get(name) ?? name : previous);
    if (!ref) {
      into.errors.push({ kind: "order", ref: "orders.csv", message: "a line item has no preceding order name" });
      continue;
    }
    previous = ref;
    if (!groups.has(ref)) groups.set(ref, []);
    groups.get(ref)!.push(row);
  }
  for (const [sourceIdentifier, rows] of groups) {
    const first = rows[0];
    const showRef = get(first, "Name") ?? sourceIdentifier;
    try {
      const email = get(first, "Email")?.toLowerCase() ?? null;
      const currency = get(first, "Currency")?.toUpperCase();
      const processedAt = date(get(first, "Created at"));
      if (!currency || !processedAt) throw new Error("Currency and Created at are required");
      const financialStatus = statusOf(get(first, "Financial Status"), "PENDING");
      const fulfillmentStatus = statusOf(get(first, "Fulfillment Status"), "UNFULFILLED");
      const minor = (row: Row, name: string) => parseMinor(get(row, name) ?? "0", currency);
      const taxLines = (row: Row) => [1, 2, 3, 4, 5].flatMap((index) => {
        const title = get(row, `Tax ${index} Name`);
        const value = get(row, `Tax ${index} Value`);
        return title && value ? [{ title, rate: null, amountMinor: parseMinor(value, currency) }] : [];
      });
      const lineItems = rows.flatMap((row, i) => {
        const title = get(row, "Lineitem name");
        if (!title) return [];
        const taxes = taxLines(row);
        return [{
          sourceId: `${sourceIdentifier}:line:${i + 1}`, title, sku: get(row, "Lineitem SKU"),
          quantity: Number(get(row, "Lineitem quantity")), priceMinor: minor(row, "Lineitem price"),
          // A file without the column does not state the line's own discount (writes.ts reads a stated Subtotal against it).
          ...(headers.includes("lineitem discount") ? { discountMinor: minor(row, "Lineitem discount") } : {}), requiresShipping: get(row, "Lineitem requires shipping") === null || yes(get(row, "Lineitem requires shipping")),
          fulfillmentStatus: statusOf(get(row, "Lineitem fulfillment status"), fulfillmentStatus),
          // Archway's export says whether the line sold a gift card (db/0733); a file without the column, or an empty cell, does not say.
          ...(get(row, "Lineitem gift card") !== null ? { isGiftCard: yes(get(row, "Lineitem gift card")) } : {}),
          ...(taxes.length ? { taxLines: taxes, taxMinor: taxes.reduce((sum, tax) => sum + tax.amountMinor, 0) } : {}),
        }];
      });
      const fulfilledLines = lineItems.flatMap((line, lineIndex) => line.fulfillmentStatus === "FULFILLED" ? [{ lineIndex, quantity: line.quantity }] : []);
      const fulfilledAt = date(get(first, "Fulfilled at"));
      const fulfillments = fulfilledLines.length ? [{
        sourceId: `${sourceIdentifier}:csv-fulfillment`, status: "success", createdAt: fulfilledAt ?? undefined, lineItems: fulfilledLines,
      }] : [];
      const refunded = minor(first, "Refunded Amount");
      const refunds = refunded > 0 ? [{ sourceId: `${sourceIdentifier}:csv-refund`, amountMinor: refunded }] : [];
      const orderNumber = /\d+/.exec(showRef)?.[0];
      const orderTaxLines = taxLines(first);
      const shippingMinor = minor(first, "Shipping");
      const shippingTitle = get(first, "Shipping Method");
      const discountCode = get(first, "Discount Code");
      // New exports can carry merchandise-only allocations. If history was cleared, let
      // statedSubtotalOf verify the subtotal against those allocations before separating freight.
      const allocated = headers.includes("archway history") && !get(first, "Archway History") &&
        lineItems.some((l) => l.discountMinor) && sumMinor(lineItems.map((l) => BigInt(l.discountMinor ?? 0))) < BigInt(minor(first, "Discount Amount"));
      const rawOutstanding = get(first, "Outstanding Balance") ? minor(first, "Outstanding Balance") : undefined;
      const body = {
        sourceIdentifier, name: showRef, number: orderNumber ? Number(orderNumber) : undefined, email, phone: get(first, "Phone"),
        currency, processedAt, financialStatus, fulfillmentStatus, cancelledAt: date(get(first, "Canceled at", "Cancelled at")),
        note: get(first, "Notes"), tags: splitTags(get(first, "Tags") ?? undefined),
        lineItems, fulfillments, refunds, totalMinor: minor(first, "Total"), shippingMinor, shippingTitle,
        outstandingMinor: rawOutstanding === undefined ? undefined : minorAsNumber(positiveMinor(numberAsMinor(rawOutstanding))),
        taxMinor: minor(first, "Taxes"), taxLines: orderTaxLines, discountMinor: minor(first, "Discount Amount"),
        // Prefer the verified subtotal in history. Legacy exports deducted freight in the visible subtotal.
        ...(get(first, "Subtotal") && (allocated || !headers.includes("archway history")) ? { subtotalMinor: minor(first, "Subtotal") } : {}),
        ...(headers.includes("archway history") && !allocated ? { linesHoldWholeDiscount: true } : {}),
        shippingLines: shippingTitle ? [{ title: shippingTitle, priceMinor: shippingMinor }] : [],
        discountCodes: splitTags(discountCode ?? undefined),
        shippingAddress: csvAddress(first, "Shipping"), billingAddress: csvAddress(first, "Billing"),
        // Shopify's order export names the order's source_name (web, pos, shopify_draft_order, ...) in its "Source" column. Archway's own export
        // writes its order source there instead, and carries a stated source_name in its history column, which withOrderHistory reads.
        ...(get(first, "Source") && !get(first, "Archway History") ? { sourceName: get(first, "Source")! } : {}),
      };
      const history = get(first, "Archway History");
      into.orders.push({ ref: showRef, warnings: [], body: history ? withOrderHistory(body, history, fulfilledAt) : body });
    } catch (error) {
      into.errors.push({ kind: "order", ref: showRef, message: (error as Error).message });
    }
  }
}

// https://help.shopify.com/en/manual/fulfillment/managing-orders/exporting-orders#transaction-history-csv-structure
export function readOrderTransactionsCsv(text: string, into: Drafts): void {
  const orders = new Map<string, OrderDraft>();
  for (const order of into.orders) {
    orders.set(String(order.body.sourceIdentifier), order);
    if (typeof order.body.name === "string") orders.set(order.body.name, order);
  }
  for (const [index, row] of csvRows(text).records.entries()) {
    const ref = `order transactions CSV line ${index + 2}`;
    const orderId = get(row, "Order");
    const order = orders.get(orderId ?? "") ?? orders.get(get(row, "Name") ?? "");
    if (!order) {
      into.skips.push({ kind: "orderTransaction", ref, reason: "the order was not in this import" });
      continue;
    }
    try {
      const currency = get(row, "Currency")?.toUpperCase() ?? String(order.body.currency);
      const transactions = Array.isArray(order.body.transactions) ? order.body.transactions : [];
      transactions.push({
        sourceId: get(row, "Id", "Transaction Id") ?? `${order.body.sourceIdentifier}:csv-transaction:${transactions.length + 1}`,
        kind: statusOf(get(row, "Kind"), "SALE"), gateway: get(row, "Gateway"), status: statusOf(get(row, "Status"), "SUCCESS"),
        amountMinor: parseMinor(get(row, "Amount") ?? "0", currency), currency, processedAt: date(get(row, "Created At")) ?? undefined,
      });
      order.body.transactions = transactions;
    } catch (error) {
      into.errors.push({ kind: "order", ref, message: (error as Error).message });
    }
  }
}

// https://help.shopify.com/en/manual/products/gift-card-products/manage-purchased-gift-cards
export function readGiftCardsCsv(text: string, fallbackCurrency: string, into: Drafts): void {
  for (const [index, row] of csvRows(text).records.entries()) {
    const ref = `gift cards CSV line ${index + 2}`;
    try {
      const sourceId = get(row, "Id");
      const full = get(row, "Code")?.replace(/[\s-]+/g, "") ?? null;
      const code = full && /^[A-Z0-9]{8,20}$/i.test(full) ? full : null;
      const lastCharacters = get(row, "Last Characters") ?? code?.slice(-4) ?? null;
      const currency = (get(row, "Currency") ?? fallbackCurrency).toUpperCase();
      const initial = get(row, "Initial Balance", "Initial Value");
      const balance = get(row, "Current Balance", "Balance");
      if (!lastCharacters || lastCharacters.length !== 4 || !initial || !balance) throw new Error("gift card needs a four-character suffix and both balances");
      if (!sourceId && !code) throw new Error("masked gift card needs an Id");
      const expiresOn = date(get(row, "Expires On", "Expiration Date"))?.slice(0, 10) ?? null;
      const activated = get(row, "Activated?", "Enabled");
      into.extra.push({ kind: "giftCard", sourceId, ref: sourceId ?? ref, data: {
        code, lastCharacters, currency, expiresOn, initialValueMinor: parseMinor(initial, currency),
        balanceMinor: parseMinor(balance, currency), enabled: (activated === null || yes(activated)) && !get(row, "Deactivated At"),
        note: get(row, "Note"),
      } });
    } catch (error) {
      into.errors.push({ kind: "giftCard", ref, message: (error as Error).message });
    }
  }
}

// https://help.shopify.com/en/manual/inventory-and-locations/setup/inventory-csv
export function readInventoryCsv(text: string, into: Drafts): void {
  const { records, headers, originalHeaders } = csvRows(text);
  const fixedColumns = new Set(["handle", "title", "sku", "hs code", "coo", "location", "bin name"]);
  for (const [index, row] of records.entries()) {
    const ref = `inventory CSV line ${index + 2}`;
    const productHandle = get(row, "Handle")?.toLowerCase() ?? null;
    const sku = get(row, "SKU");
    const options = [1, 2, 3].flatMap((position) => {
      const value = get(row, `Option ${position} Value`, `Option${position} Value`);
      const name = get(row, `Option ${position} Name`, `Option${position} Name`) ?? "";
      return value ? [{ name, value }] : [];
    });
    if (!productHandle && !sku) {
      into.errors.push({ kind: "inventory", ref, message: "inventory row needs a Handle or SKU" });
      continue;
    }
    const location = get(row, "Location");
    const quantities = location ? [{
      location, quantity: get(row, "On hand (new)") ?? get(row, "On hand (current)") ?? get(row, "Available (not editable)", "Available"),
    }] : headers.filter((header) => !fixedColumns.has(header) && !/^option ?[1-3] /i.test(header)).flatMap((header) => {
      const cell = row[header].trim();
      const originalHeader = originalHeaders.find((name) => name.toLowerCase() === header) ?? header;
      return /^(-?\d+|not stocked)$/i.test(cell) ? [{ location: originalHeader, quantity: cell }] : [];
    });
    for (const { location: stockLocation, quantity } of quantities) {
      if (!quantity || /^not stocked$/i.test(quantity)) continue;
      const onHand = Number(quantity);
      if (!/^-?\d+$/.test(quantity) || !Number.isSafeInteger(onHand) || onHand > 2_147_483_647) {
        into.errors.push({ kind: "inventory", ref, message: "inventory quantity must be a whole number within range" });
        continue;
      }
      if (onHand < 0) into.skips.push({ kind: "inventory", ref, reason: "negative inventory is recorded as zero in Archway" });
      const variantRef = get(row, "Variant ID");
      into.extra.push({ kind: "inventory", sourceId: null, ref: `${productHandle ?? sku}:${options.map((option) => option.value).join("/")}:${stockLocation}`, data: {
        productHandle, variantRef, sku, options, location: stockLocation, onHand: Math.max(0, onHand),
      } });
    }
  }
}

// https://help.shopify.com/en/manual/online-store/menus-and-links/url-redirect
export function readRedirectsCsv(text: string, into: Drafts): void {
  for (const [index, row] of csvRows(text).records.entries()) {
    const path = get(row, "Redirect from");
    const target = get(row, "Redirect to");
    if (!path || !target) {
      into.errors.push({ kind: "redirect", ref: `redirects CSV line ${index + 2}`, message: '"Redirect from" and "Redirect to" are required' });
      continue;
    }
    into.extra.push({ kind: "redirect", sourceId: null, ref: path, data: { path, target } });
  }
}
