// What the purchase order operations accept. Shopify's Admin API has no public purchase order input, so the shape follows its nearest neighbours:
// InventoryTransferCreateInput for the order (lineItems of {inventoryItemId, quantity}, referenceName -> referenceNumber, note, tags, dateCreated),
// MoneyInput for a unit cost ({amount: "12.50"} as a decimal string, in the order's currencyCode) and InventoryShipmentReceiveInput for receiving
// ({lineItems: [{purchaseOrderLineItemId, quantity, reason: ACCEPTED | REJECTED}]}). `inventoryItemId` is the variant's id, as everywhere in src/inventory.
// Mistakes name their field in `userErrors` (the codes are Archway's own: Shopify has no purchase order mutation to take them from).
import { object, readers, userError, uuid, WriteError } from "../admin/input.ts";
import { fractionDigits } from "../format.ts";
import { receiptCounts, receiptLine } from "./input.ts";

const { fields, optional, nullable, list, oneOf, text, nonempty, int32 } = readers;
type Input = Record<string, unknown>;

const MAX_LINES = 250;
/** A unit cost has at most this many whole digits: 10^10 in the currency's own unit, so a line total fits a bigint twice over. */
const MAX_WHOLE_DIGITS = 10;

const positive = (value: unknown, field: string): number => {
  const n = int32(value, field);
  if (n < 1) throw new WriteError(400, `${field} must be at least 1`);
  return n;
};

/** An ISO 4217 code the runtime knows, in capitals. */
const CURRENCIES = new Set(Intl.supportedValuesOf("currency"));
export function currencyCode(value: unknown, field: string): string {
  const code = text(value, field);
  if (!CURRENCIES.has(code)) throw userError(400, ["input", field], `${field} must be an ISO 4217 currency code in capitals, such as CAD`, "INVALID_CURRENCY");
  return code;
}

/** YYYY-MM-DD naming a real day (2026-02-30 is not one). */
const calendarDate = (value: unknown, field: string): string => {
  const s = text(value, field);
  const [y, m, d] = s.split("-").map(Number);
  const day = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(Date.UTC(y, m - 1, d)) : null;
  if (!day || day.getUTCFullYear() !== y || day.getUTCMonth() !== m - 1 || day.getUTCDate() !== d) {
    throw userError(400, ["input", field], `${field} must be a date written YYYY-MM-DD`, "INVALID_DATE");
  }
  return s;
};

/**
 * A MoneyInput amount to minor units, exactly (no floats): "12.50" in CAD is 1250n. A currency with no minor unit (JPY) takes whole numbers only, and a
 * price with more decimals than the currency has is refused, not rounded.
 */
export function unitCostMinor(amount: string, currency: string, path: (string | number)[]): bigint {
  const digits = fractionDigits(currency);
  const m = /^(\d+)(?:\.(\d+))?$/.exec(amount);
  if (!m || m[1].length > MAX_WHOLE_DIGITS || (m[2] ?? "").length > digits) {
    throw userError(400, path, `The amount must be a decimal with at most ${digits} decimal places and ${MAX_WHOLE_DIGITS} whole digits, such as "12.50"`, "INVALID_AMOUNT");
  }
  return BigInt(m[1] + (m[2] ?? "").padEnd(digits, "0"));
}

const amount = (value: unknown, field: string): string => fields(object(value, field), { amount: text }).amount;

const lines = list((value, field) => fields(object(value, field), { inventoryItemId: uuid, quantity: positive, unitCost: amount }));
type Lines = ReturnType<typeof lines>;

function checkLines(items: Lines, currency: string | undefined) {
  if (!items.length) throw userError(400, ["input", "lineItems"], "A purchase order needs at least one line", "LINE_ITEMS_REQUIRED");
  if (items.length > MAX_LINES) throw userError(400, ["input", "lineItems"], `lineItems may have at most ${MAX_LINES} entries`, "INVALID");
  const seen = new Set<string>();
  for (const [i, l] of items.entries()) {
    if (seen.has(l.inventoryItemId)) throw userError(400, ["input", "lineItems", i, "inventoryItemId"], "An item can be on a purchase order once", "DUPLICATE_INVENTORY_ITEM");
    seen.add(l.inventoryItemId);
    if (currency) unitCostMinor(l.unitCost, currency, ["input", "lineItems", i, "unitCost", "amount"]);
  }
}

const supplier = (value: unknown, field: string) => {
  const s = fields(object(value, field), { name: nonempty, email: optional(nullable(text)), phone: optional(nullable(text)) });
  if (s.name.length > 255) throw new WriteError(400, `${field}.name must be at most 255 characters`);
  return s;
};

export function purchaseOrderCreateInput(input: Input) {
  const parsed = fields(input, {
    supplier, destinationLocationId: uuid, currencyCode, lineItems: lines,
    referenceNumber: optional(nullable(text)), paymentTerms: optional(nullable(text)), expectedDate: optional(nullable(calendarDate)), note: optional(nullable(text)), tags: optional(list(text)),
  });
  checkLines(parsed.lineItems, parsed.currencyCode);
  return parsed;
}

/**
 * Every field is optional; `lineItems`, when given, replaces the order's lines. The stored unit costs mean nothing in another currency, so a new
 * `currencyCode` must come with the lines that carry its amounts.
 */
export function purchaseOrderUpdateInput(input: Input) {
  const parsed = fields(input, {
    supplier: optional(supplier), destinationLocationId: optional(uuid), currencyCode: optional(currencyCode), lineItems: optional(lines),
    referenceNumber: optional(nullable(text)), paymentTerms: optional(nullable(text)), expectedDate: optional(nullable(calendarDate)), note: optional(nullable(text)), tags: optional(list(text)),
  }, { allow: ["expectedVersion"] });
  if (parsed.currencyCode && !parsed.lineItems) throw userError(400, ["input", "lineItems"], "Changing the currency needs the lines again, with their costs in the new currency", "LINE_ITEMS_REQUIRED");
  if (parsed.lineItems) checkLines(parsed.lineItems, parsed.currencyCode);
  return parsed;
}

export const purchaseOrderReceiveInput = (input: Input) => {
  const parsed = fields(input, {
    lineItems: optional(list((value, field) => receiptLine(fields(object(value, field), { purchaseOrderLineItemId: uuid, ...receiptCounts, reason: optional(oneOf("ACCEPTED", "REJECTED")) }), field))),
  }, { allow: ["expectedVersion"] });
  // A line may appear twice, once accepted and once rejected, so a receipt that splits a line is one call.
  const keys = parsed.lineItems?.map((l) => `${l.purchaseOrderLineItemId}|${l.reason ?? "ACCEPTED"}`) ?? [];
  if (new Set(keys).size !== keys.length) throw userError(400, ["input", "lineItems"], "lineItems may name each purchase order line once per reason", "INVALID");
  return parsed;
};
