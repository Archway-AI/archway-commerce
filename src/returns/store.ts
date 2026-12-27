// Returns and exchanges: a customer's request to send goods back (optionally swapping for exchange variants), and what happens to it.
// States follow Shopify's Return (REQUESTED, OPEN, DECLINED, CLOSED, CANCELED):
//
//   requested --approve--> open --close--> closed          requested --decline--> declined
//                          open <--reopen-- closed
//                          open --cancel--> canceled
//
// An open return takes goods in (`receive`) and puts them back on the shelf (`restock`).
// When a return includes exchangeLineItems, approving reserves (commits) the exchange variant's stock, creates the exchange order line(s)
// marked with `added_by_return_id`, and opens a dedicated new fulfilment order (`cm__fulfillment_orders.return_id = ret.id`).
// Money moves only through governed money actions (`cm.payment.refund` for refunds, `cm.return.settle_exchange` for charging a positive
// exchange balance via Stripe saved method or payment link).
//
// Lock order: when exchange lines are approved, the order row comes first (matching editOrder & createFulfillment), then the return row,
// then products/variants/stock levels in sorted variant order.
// Return cancellations and refund reservations also lock the order row before the return row and any stock levels.
// A return line reserves its credit when it is asked for (creditMinor, creditTaxMinor): an order edit may not take those units or that money off
// the line while the return stands (protectReturnCredits).
import { displayOrderName } from "../orders/name.ts";
import { createHash, randomUUIDv7 } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, lt, notInArray, sql } from "drizzle-orm";
import { allocateLegacyIds } from "../admin/catalog.ts";
import { UserError } from "../admin/input.ts";
import { ordersCutoff } from "../apps/guard.ts";
import { installationGrant } from "../apps/installation-grant.ts";
import { expand, satisfies } from "../apps/scopes.ts";
import type { Actor } from "../governance/port.ts";
import { lockVariantUnderProduct, touchProduct } from "../admin/variants.ts";
import { bundleParts } from "../bundles/stock.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { notifyBackInStock } from "../inventory/waitlist-notify.ts";
import {
  fulfillmentLines, fulfillmentOrders, fulfillments, govRequests, inventoryAdjustments, inventoryLevels, locations,
  orderLines, orders, outbox, products, refunds, returnExchangeLines, returnLines, returnSettlements, returns, shippingLabels, variants,
} from "../db/schema.ts";
import type { DeclineReason, ReturnReason, ReturnSource, ReturnStatus } from "../db/schema.ts";
import { inboundGid, decimal, fractionDigits, gid, iso, parseGid } from "../format.ts";
import { refundableOrderBalance } from "../orders/base-refund-reservation.ts";
import { activeReturnLines, directRefundsForReturn, returnRefundClaims } from "../orders/return-refund-balance.ts";
import { lockOrder } from "../orders/common.ts";
import { move, perVariant, stockLocation } from "../orders/stock.ts";
import { refundedOnLine, settleFirst } from "../orders/paid-units.ts";
import { paidLineOf, paidUnits } from "../orders/paid-units-loader.ts";
import { defaultLocationId, ensureFulfillmentOrder, lineStates, orderLineColumns, refreshFulfillmentState } from "../orders/state.ts";
import { fenceRefusal } from "../orders/fence.ts";
import { claimsReturnedUnits } from "./claims.ts";
import { exchangeBudgets, lineValue as placedTaxLineValue } from "./exchange-budget.ts";
import { computeRestockingFee, effectiveReturnShippingFeeMinor, isProductFinalSale, loadReturnPolicy, returnWindowStatus } from "./policy.ts";
import { lineNetAt } from "../orders/edit.ts";
import { shareMinorRounded, subtractMinor, sumMinor } from "../money/money.ts";

export type ReturnRow = typeof returns.$inferSelect;
export type ReturnLineRow = typeof returnLines.$inferSelect;
export type ReturnExchangeLineRow = typeof returnExchangeLines.$inferSelect;
export type ReturnSettlementRow = typeof returnSettlements.$inferSelect;
export type OrderRow = typeof orders.$inferSelect;
export type OrderLineRow = typeof orderLines.$inferSelect;
/**
 * What the first `k` of the units a line holds now are worth: the share of its net (paid-units.ts valueOfUnits, untaxed) and the share of its tax, each
 * rounded on its own, as a refund by line (refund-calc.ts share) and the money ledger value a unit by its position. Units `a` to `b` are worth
 * lineValue(b) - lineValue(a), so a line's returns give back its net and its tax exactly. The tax is what an edit or the recovery sweep set
 * (editedTaxMinor), else the tax the line was sold with.
 */
export function lineValue(line: Parameters<typeof placedTaxLineValue>[0] & { editedTaxMinor?: bigint | null }, k: number): bigint {
  return sumMinor([placedTaxLineValue({ ...line, taxMinor: 0n }, k), lineTaxAt(line, k)]);
}

/** The tax part of lineValue: the share of the line's tax of its first `k` units. */
function lineTaxAt(line: Parameters<typeof lineValue>[0], k: number): bigint {
  return roundedUnits(line.editedTaxMinor ?? line.taxMinor, k, line.editedQuantity ?? line.quantity);
}

export const RETURN_TOPICS = [
  "returns/request", "returns/approve", "returns/decline", "returns/receive", "returns/restock", "returns/close", "returns/reopen", "returns/cancel", "returns/process",
] as const;
export type ReturnTopic = (typeof RETURN_TOPICS)[number];

export const RETURN_REASONS: readonly ReturnReason[] = [
  "color", "defective", "not_as_described", "other", "size_too_large", "size_too_small", "style", "unknown", "unwanted", "wrong_item",
];
export const DECLINE_REASONS: readonly DeclineReason[] = ["final_sale", "return_period_ended", "other"];
const MAX_LINES = 100;
const MAX_NOTE = 1000;

export const orderName = displayOrderName;
export const returnName = (order: Pick<OrderRow, "number">, ret: Pick<ReturnRow, "number">) => `${displayOrderName(order)}-R${ret.number}`;

// ---- input --------------------------------------------------------------------------------------------------------

const object = (value: unknown, field: string): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new UserError(400, `${field} must be an object`, { field });
  return value as Record<string, unknown>;
};
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const uuidOf = (value: unknown, field: string): string => {
  if (typeof value !== "string" || !UUID.test(value)) throw new UserError(400, `${field} must be a UUID`, { field });
  return value.toLowerCase();
};
/** Accepts a UUID or a Shopify GID (`gid://shopify/LineItem/<uuid>` or `gid://shopify/ProductVariant/<legacyId>`). */
const lineOrUuidOf = (value: unknown, field: string): string => {
  if (typeof value !== "string") throw new UserError(400, `${field} must be a UUID`, { field });
  const stripped = inboundGid(value).replace(/^gid:\/\/shopify\/LineItem\//, "");
  return uuidOf(stripped, field);
};
const variantRefOf = (value: unknown, field: string): string => {
  if (typeof value !== "string" || !value.trim()) throw new UserError(400, `${field} must be a variant UUID or GID`, { field });
  const v = value.trim();
  if (UUID.test(v)) return v.toLowerCase();
  const parsed = parseGid(v);
  if (parsed?.type === "ProductVariant") return inboundGid(v);
  throw new UserError(400, `${field} must be a variant UUID or gid://shopify/ProductVariant/<id>`, { field });
};
const quantityOf = (value: unknown, field: string): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 100_000) throw new UserError(400, `${field} must be a whole number of at least 1`, { field });
  return value;
};
export const noteOf = (value: unknown, field: string): string | null => {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || value.length > MAX_NOTE || value.includes("\0")) throw new UserError(400, `${field} must be text of at most ${MAX_NOTE} characters`, { field });
  return value.trim() || null;
};
/** Shopify writes its enums in capitals; Archway keeps them lower case. Either is accepted. */
const enumOf = <T extends string>(value: unknown, allowed: readonly T[], field: string): T => {
  const wanted = typeof value === "string" ? (value.toLowerCase() as T) : undefined;
  if (!wanted || !allowed.includes(wanted)) throw new UserError(400, `${field} must be one of ${allowed.map((a) => a.toUpperCase()).join(", ")}`, { field });
  return wanted;
};

const percentOf = (value: unknown, field: string): number => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) {
    throw new UserError(400, `${field} must be a percentage between 0 and 100`, { field });
  }
  return Math.round(value * 100) / 100;
};

/** Parses a Shopify MoneyInput (`{ amount: "10.00", currencyCode?: "USD" }`) or `{ amountMinor: 1000 }` into decimal string or minor integer. */
export type MoneySpec = { amountDecimal?: string; amountMinor?: number; currencyCode?: string | null };

export function parseMoneySpec(raw: unknown, field: string): MoneySpec {
  const obj = object(raw, field);
  if (obj.amountMinor !== undefined) {
    if (typeof obj.amountMinor !== "number" || !Number.isSafeInteger(obj.amountMinor) || obj.amountMinor < 0) {
      throw new UserError(400, `${field}.amountMinor must be a non-negative integer`, { field: `${field}.amountMinor` });
    }
    return { amountMinor: obj.amountMinor };
  }
  const inner = obj.amount && typeof obj.amount === "object" && !Array.isArray(obj.amount) ? (obj.amount as Record<string, unknown>) : obj;
  const rawAmount = inner.amount;
  if (typeof rawAmount === "number" && Number.isFinite(rawAmount) && rawAmount >= 0) {
    return { amountDecimal: String(rawAmount), currencyCode: typeof inner.currencyCode === "string" ? inner.currencyCode.toUpperCase() : null };
  }
  if (typeof rawAmount === "string" && /^\d+(?:\.\d{1,4})?$/.test(rawAmount.trim())) {
    return { amountDecimal: rawAmount.trim(), currencyCode: typeof inner.currencyCode === "string" ? inner.currencyCode.toUpperCase() : null };
  }
  throw new UserError(400, `${field}.amount must be a non-negative decimal amount`, { field: `${field}.amount` });
}

export function resolveMoneySpec(spec: MoneySpec, currency: string, field: string): bigint {
  if (spec.currencyCode && spec.currencyCode !== currency) {
    throw new UserError(400, `${field}.currencyCode (${spec.currencyCode}) must match order currency (${currency})`, { field });
  }
  if (spec.amountMinor !== undefined) return BigInt(spec.amountMinor);
  const digits = fractionDigits(currency);
  const parts = /^(\d+)(?:\.(\d+))?$/.exec(spec.amountDecimal ?? "0");
  if (!parts) throw new UserError(400, `${field} must be a plain decimal amount`, { field });
  // More fraction digits than the currency has are refused, not rounded or cut off (trailing zeros are no fraction).
  const fraction = (parts[2] ?? "").replace(/0+$/, "");
  if (fraction.length > digits) throw new UserError(400, `${field} has more decimal places than ${currency} allows (${digits})`, { field });
  const amount = BigInt(parts[1]) * BigInt(10 ** digits) + (digits === 0 ? 0n : BigInt(fraction.padEnd(digits, "0")));
  if (amount > 9_223_372_036_854_775_807n) throw new UserError(400, `${field} exceeds the supported amount`, { field });
  return amount;
}

export type ExchangeAppliedDiscountPlan = {
  percentage?: number;
  amount?: MoneySpec;
  description: string | null;
};

export type ExchangeLinePlan = {
  variantId: string;
  quantity: number;
  appliedDiscount: ExchangeAppliedDiscountPlan | null;
};

export type ReturnLinePlan = {
  /** Set by Admin GraphQL after resolving the fulfillment line against the order. */
  fulfillmentId?: string;
  orderLineId: string;
  quantity: number;
  reason: ReturnReason;
  customerNote: string | null;
  restockingFeePercent?: number | null;
};

export type RequestPlan = {
  orderId: string;
  note: string | null;
  requestedAt: string | null;
  source?: ReturnSource;
  /** Set only by Customer Account GraphQL, never decoded from request data. */
  accountCustomerId?: string;
  ignorePolicy?: boolean;
  returnShippingFee?: MoneySpec | null;
  lines: ReturnLinePlan[];
  exchangeLineItems?: ExchangeLinePlan[];
};

// What a customer may send. Shopify's customer RequestedLineItemInput is lineItemId, quantity, customerNote and the reason; an exchange line is a
// variant and a quantity. The fees, an exchange discount, the request date and the policy override are the shop's to set, so a customer's request
// that names one is refused (the shop's return policy sets the fees).
const CUSTOMER_LINE_KEYS: readonly string[] = ["lineItemId", "quantity", "returnReason", "returnReasonNote", "customerNote"];
const CUSTOMER_EXCHANGE_KEYS: readonly string[] = ["variantId", "quantity"];
const CUSTOMER_REFUSED_KEYS: readonly string[] = ["returnShippingFee", "requestedAt", "ignorePolicy"];
function onlyKeys(item: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(item)) {
    if (!allowed.includes(key)) throw new UserError(400, `${path}.${key} is set by the shop, not by a customer`, { field: `${path}.${key}` });
  }
}

/**
 * Reads the body of a return request or returnCreate, shaped on Shopify's ReturnRequestInput / ReturnInput:
 *   returnLineItems: [{ lineItemId, quantity, returnReason, customerNote, restockingFee?: { percentage } }]
 *   exchangeLineItems?: [{ variantId, quantity, appliedDiscount?: { value: { percentage | amount }, description } }]
 *   returnShippingFee?: { amount: { amount, currencyCode } } | { amountMinor }
 *   requestedAt?, note?
 */
export function parseRequestBody(orderId: string, body: unknown, opts: { allowIgnorePolicy?: boolean; source?: ReturnSource } = {}): RequestPlan {
  const input = object(body, "body");
  const customer = opts.source === "customer_portal";
  if (customer) {
    // A null return shipping fee means "no fee", so it is a value; a null date or override is the same as leaving it out.
    for (const key of CUSTOMER_REFUSED_KEYS) {
      const value = input[key];
      if (value !== undefined && (value !== null || key === "returnShippingFee")) throw new UserError(400, `${key} is set by the shop, not by a customer`, { field: key });
    }
  }
  const items = input.returnLineItems;
  if (!Array.isArray(items) || items.length < 1 || items.length > MAX_LINES) {
    throw new UserError(400, `returnLineItems must list 1 to ${MAX_LINES} lines`, { field: "returnLineItems" });
  }
  const seen = new Set<string>();
  const lines: ReturnLinePlan[] = items.map((raw, index) => {
    const item = object(raw, `returnLineItems[${index}]`);
    if (customer) onlyKeys(item, CUSTOMER_LINE_KEYS, `returnLineItems[${index}]`);
    const orderLineId = lineOrUuidOf(item.lineItemId, `returnLineItems[${index}].lineItemId`);
    if (seen.has(orderLineId)) {
      throw new UserError(400, `returnLineItems[${index}].lineItemId is listed twice: send one line with the whole quantity`, { field: `returnLineItems[${index}].lineItemId` });
    }
    seen.add(orderLineId);
    let restockingFeePercent: number | null | undefined = undefined;
    if (item.restockingFee !== undefined && item.restockingFee !== null) {
      const rf = object(item.restockingFee, `returnLineItems[${index}].restockingFee`);
      restockingFeePercent = percentOf(rf.percentage, `returnLineItems[${index}].restockingFee.percentage`);
    }
    return {
      orderLineId,
      quantity: quantityOf(item.quantity, `returnLineItems[${index}].quantity`),
      reason: enumOf(item.returnReason ?? "unknown", RETURN_REASONS, `returnLineItems[${index}].returnReason`),
      customerNote: noteOf(item.customerNote ?? item.returnReasonNote, `returnLineItems[${index}].customerNote`),
      ...(restockingFeePercent !== undefined ? { restockingFeePercent } : {}),
    };
  });

  let exchangeLineItems: ExchangeLinePlan[] | undefined;
  if (input.exchangeLineItems !== undefined && input.exchangeLineItems !== null) {
    if (!Array.isArray(input.exchangeLineItems) || input.exchangeLineItems.length > MAX_LINES) {
      throw new UserError(400, `exchangeLineItems must be a list of at most ${MAX_LINES} lines`, { field: "exchangeLineItems" });
    }
    exchangeLineItems = input.exchangeLineItems.map((raw, index) => {
      const item = object(raw, `exchangeLineItems[${index}]`);
      if (customer) onlyKeys(item, CUSTOMER_EXCHANGE_KEYS, `exchangeLineItems[${index}]`);
      const variantId = variantRefOf(item.variantId, `exchangeLineItems[${index}].variantId`);
      const quantity = quantityOf(item.quantity, `exchangeLineItems[${index}].quantity`);
      let appliedDiscount: ExchangeAppliedDiscountPlan | null = null;
      if (item.appliedDiscount !== undefined && item.appliedDiscount !== null) {
        const d = object(item.appliedDiscount, `exchangeLineItems[${index}].appliedDiscount`);
        const val = d.value !== undefined ? object(d.value, `exchangeLineItems[${index}].appliedDiscount.value`) : d;
        const description = noteOf(d.description, `exchangeLineItems[${index}].appliedDiscount.description`);
        if (val.percentage !== undefined && val.amount !== undefined) {
          throw new UserError(400, "appliedDiscount.value may set percentage or amount, not both", { field: `exchangeLineItems[${index}].appliedDiscount.value` });
        }
        if (val.percentage !== undefined) {
          appliedDiscount = { percentage: percentOf(val.percentage, `exchangeLineItems[${index}].appliedDiscount.value.percentage`), description };
        } else if (val.amount !== undefined) {
          appliedDiscount = { amount: parseMoneySpec(val.amount, `exchangeLineItems[${index}].appliedDiscount.value.amount`), description };
        } else {
          throw new UserError(400, "appliedDiscount.value must provide percentage or amount", { field: `exchangeLineItems[${index}].appliedDiscount.value` });
        }
      }
      return { variantId, quantity, appliedDiscount };
    });
  }

  let returnShippingFee: MoneySpec | null | undefined;
  if (input.returnShippingFee !== undefined) {
    returnShippingFee = input.returnShippingFee === null ? null : parseMoneySpec(input.returnShippingFee, "returnShippingFee");
  }

  let requestedAt: string | null = null;
  if (input.requestedAt !== undefined && input.requestedAt !== null) {
    if (typeof input.requestedAt !== "string" || Number.isNaN(Date.parse(input.requestedAt))) {
      throw new UserError(400, "requestedAt must be a time", { field: "requestedAt" });
    }
    requestedAt = new Date(input.requestedAt).toISOString();
  }

  const ignorePolicy = opts.allowIgnorePolicy && input.ignorePolicy === true ? true : undefined;
  return {
    orderId,
    note: noteOf(input.note, "note"),
    requestedAt,
    ...(opts.source ? { source: opts.source } : {}),
    ...(ignorePolicy ? { ignorePolicy } : {}),
    ...(returnShippingFee !== undefined ? { returnShippingFee } : {}),
    lines,
    ...(exchangeLineItems?.length ? { exchangeLineItems } : {}),
  };
}

/** A stored plan read back: what parseRequestBody would have made of it. */
export const checkedRequestPlan = (raw: unknown): RequestPlan => {
  const plan = object(raw, "plan");
  const fee = plan.returnShippingFee as MoneySpec | null | undefined;
  const checked = parseRequestBody(
    uuidOf(plan.orderId, "orderId"),
    {
      note: plan.note,
      requestedAt: plan.requestedAt,
      ignorePolicy: plan.ignorePolicy,
      returnShippingFee: fee?.amountDecimal !== undefined ? { amount: fee.amountDecimal, currencyCode: fee.currencyCode } : fee,
      returnLineItems: (Array.isArray(plan.lines) ? plan.lines : []).map((l: Record<string, unknown>) => ({
        lineItemId: l.orderLineId,
        quantity: l.quantity,
        returnReason: l.reason,
        customerNote: l.customerNote,
        ...(l.restockingFeePercent !== undefined && l.restockingFeePercent !== null ? { restockingFee: { percentage: l.restockingFeePercent } } : {}),
      })),
      ...(Array.isArray(plan.exchangeLineItems) && plan.exchangeLineItems.length
        ? {
            exchangeLineItems: plan.exchangeLineItems.map((e: Record<string, unknown>) => ({
              variantId: e.variantId,
              quantity: e.quantity,
              ...(e.appliedDiscount
                ? {
                    appliedDiscount: {
                      description: (e.appliedDiscount as ExchangeAppliedDiscountPlan).description,
                      value: {
                        ...((e.appliedDiscount as ExchangeAppliedDiscountPlan).percentage !== undefined ? { percentage: (e.appliedDiscount as ExchangeAppliedDiscountPlan).percentage } : {}),
                        ...((e.appliedDiscount as ExchangeAppliedDiscountPlan).amount !== undefined ? { amount: (e.appliedDiscount as ExchangeAppliedDiscountPlan).amount } : {}),
                      },
                    },
                  }
                : {}),
            })),
          }
        : {}),
    },
    { allowIgnorePolicy: true, source: plan.source === "customer_portal" ? "customer_portal" : "admin" },
  );
  if (Array.isArray(plan.lines)) {
    for (const [index, line] of checked.lines.entries()) {
      const shipment = plan.lines[index].fulfillmentId;
      if (shipment !== undefined) line.fulfillmentId = uuidOf(shipment, `returnLineItems[${index}].fulfillmentLineItemId`);
    }
  }
  return checked;
};

export type ItemQuantity = { returnLineItemId: string; quantity: number };
/** `[{returnLineItemId, quantity}]` for receive and restock. */
export function parseItems(value: unknown, field = "returnLineItems"): ItemQuantity[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_LINES) throw new UserError(400, `${field} must list 1 to ${MAX_LINES} lines`, { field });
  const seen = new Set<string>();
  return value.map((raw, index) => {
    const item = object(raw, `${field}[${index}]`);
    const returnLineItemId = uuidOf(item.returnLineItemId ?? item.id, `${field}[${index}].returnLineItemId`);
    if (seen.has(returnLineItemId)) throw new UserError(400, `${field}[${index}] is listed twice`);
    seen.add(returnLineItemId);
    return { returnLineItemId, quantity: quantityOf(item.quantity, `${field}[${index}].quantity`) };
  });
}
export const parseDeclineBody = (body: Record<string, unknown>) => ({
  reason: enumOf(body.declineReason, DECLINE_REASONS, "declineReason"), note: noteOf(body.declineNote, "declineNote"),
});

// ---- reading ------------------------------------------------------------------------------------------------------

export async function loadReturn(db: Queryable, orgId: string, id: string, lock = false) {
  const query = db.select().from(returns).where(and(eq(returns.orgId, orgId), eq(returns.id, id)));
  const [ret] = await (lock ? query.for("update") : query);
  if (!ret) throw new UserError(404, "Return not found");
  return ret;
}

async function reservedCredits(db: Queryable, orgId: string, orderId: string, lines: OrderLineRow[]) {
  const byId = new Map(lines.map(line => [line.id, line]));
  const available = new Map(lines.map(line => {
    const units = line.editedQuantity ?? line.quantity;
    return [line.id, { units, net: lineNetAt(line, units), tax: line.editedTaxMinor ?? line.taxMinor }];
  }));
  const legacy = new Map<string, { gross: bigint; tax: bigint }>();
  const reservations = await db.select({ line: returnLines }).from(returnLines)
    .innerJoin(returns, and(eq(returns.orgId, returnLines.orgId), eq(returns.id, returnLines.returnId)))
    .where(and(eq(returnLines.orgId, orgId), eq(returnLines.orderId, orderId), inArray(returnLines.orderLineId, [...available.keys()]), claimsReturnedUnits))
    .orderBy(returns.createdAt, returns.id);
  for (const { line } of reservations) {
    const left = available.get(line.orderLineId)!;
    const credit = line.creditMinor === null || line.creditTaxMinor === null
      ? reserveUnits(byId.get(line.orderLineId)!, left, Math.min(line.quantity, left.units))
      : { gross: line.creditMinor, tax: line.creditTaxMinor };
    // A credit is valued only on a line whose tax is known: on a pending or review line it would read zero tax, so it stays null (TAXREV4 P1 4).
    if (line.creditMinor === null && lineTaxKnown(byId.get(line.orderLineId)!)) legacy.set(line.id, credit);
    left.units -= line.quantity;
    left.net = subtractMinor(left.net, subtractMinor(credit.gross, credit.tax));
    left.tax = subtractMinor(left.tax, credit.tax);
  }
  return { available, legacy };
}

/** An edit can change only the units and money still outside a return. The caller holds the order lock. */
export async function protectReturnCredits(tx: Tx, orgId: string, orderId: string, changes: {
  line: OrderLineRow; quantity: number; net?: bigint; tax?: bigint;
}[]) {
  if (!changes.length) return;
  const { available, legacy } = await reservedCredits(tx, orgId, orderId, changes.map(c => c.line));
  for (const { line, quantity, net, tax } of changes) {
    const ordered = line.editedQuantity ?? line.quantity;
    const left = available.get(line.id)!;
    const reserved = ordered - left.units;
    if (!reserved) continue;
    if (quantity < reserved || (net !== undefined && net < subtractMinor(lineNetAt(line, ordered), left.net))
      || (tax !== undefined && tax < subtractMinor(line.editedTaxMinor ?? line.taxMinor, left.tax))) {
      throw new UserError(409, `${reserved} of "${line.productTitle}" are reserved for returns. Keep those units and their credit on the order.`, { field: ["lineItemId"], code: "RETURN_CREDIT_RESERVED" });
    }
  }
  for (const [id, credit] of legacy) {
    await tx.update(returnLines).set({ creditMinor: credit.gross, creditTaxMinor: credit.tax })
      .where(and(eq(returnLines.orgId, orgId), eq(returnLines.id, id)));
  }
}

/** A return line written before credits were kept is valued as its reservation gives it (reservedCredits): the same on every read until it is stored. */
async function fillLegacyCredits(db: Queryable, orgId: string, orderId: string, items: OrderLineRow[], lines: ReturnLineRow[]) {
  if (!lines.some(line => line.creditMinor === null)) return;
  const { legacy } = await reservedCredits(db, orgId, orderId, items);
  for (const line of lines) {
    const credit = legacy.get(line.id);
    if (credit) { line.creditMinor = credit.gross; line.creditTaxMinor = credit.tax; }
  }
}

/** Stores that value for every such line of the order, once, so a refund and its offer read the same credit whatever happens to the order next. The caller holds the order lock. */
export async function storeLegacyCredits(tx: Tx, orgId: string, orderId: string) {
  const items = await tx.select(orderLineColumns).from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, orderId)));
  const { legacy } = await reservedCredits(tx, orgId, orderId, items);
  for (const [id, credit] of legacy) {
    await tx.update(returnLines).set({ creditMinor: credit.gross, creditTaxMinor: credit.tax })
      .where(and(eq(returnLines.orgId, orgId), eq(returnLines.id, id)));
  }
}

async function detail(db: Queryable, orgId: string, ret: ReturnRow) {
  const [order] = await db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, ret.orderId)));
  const lines = await db.select().from(returnLines).where(and(eq(returnLines.orgId, orgId), eq(returnLines.returnId, ret.id))).orderBy(asc(returnLines.id));
  const exchangeLines = await db.select().from(returnExchangeLines).where(and(eq(returnExchangeLines.orgId, orgId), eq(returnExchangeLines.returnId, ret.id))).orderBy(asc(returnExchangeLines.id));
  const settlements = await db.select().from(returnSettlements).where(and(eq(returnSettlements.orgId, orgId), eq(returnSettlements.returnId, ret.id))).orderBy(asc(returnSettlements.createdAt), asc(returnSettlements.id));
  const items = lines.length
    ? await db.select(orderLineColumns).from(orderLines).where(and(eq(orderLines.orgId, orgId), inArray(orderLines.id, lines.map((l) => l.orderLineId))))
    : [];
  await fillLegacyCredits(db, orgId, ret.orderId, items, lines);
  const foIds = [...new Set(exchangeLines.flatMap((e) => (e.fulfillmentOrderId ? [e.fulfillmentOrderId] : [])))];
  const fos = foIds.length
    ? await db.select().from(fulfillmentOrders).where(and(eq(fulfillmentOrders.orgId, orgId), inArray(fulfillmentOrders.id, foIds)))
    : [];
  return {
    ret,
    order,
    lines,
    exchangeLines,
    settlements,
    orderLines: new Map(items.map((l) => [l.id, l])),
    fulfillmentOrders: new Map(fos.map((f) => [f.id, f])),
  };
}
export type ReturnDetail = Awaited<ReturnType<typeof detail>>;

/** Serialises the exchange charges of one return: whoever holds it reads what is owed and writes the pending settlement row before another can. (Refund requests are serialised by insertRequest's row lock on the return.) Held to the end of the transaction. */
export async function lockReturnMoney(tx: Tx, orgId: string, returnId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`return-money:${orgId}:${returnId}`}, 0))`);
}

export async function returnDetail(db: Queryable, orgId: string, id: string, lock = false): Promise<ReturnDetail> {
  return detail(db, orgId, await loadReturn(db, orgId, id, lock));
}

/** A return as the admin API shows it, in the fields of Shopify's Return. Money is in minor units, as strings. */
export function presentReturn(d: ReturnDetail, extra: Record<string, unknown> = {}) {
  const { ret, order, lines, exchangeLines, settlements } = d;
  const quantity = lines.reduce((sum, l) => sum + l.quantity, 0);
  const chargedMinor = settlements.filter((s) => s.direction === "charge" && s.status === "succeeded").reduce((sum, s) => sum + s.amountMinor, 0n);
  const pendingChargeMinor = settlements.filter((s) => s.direction === "charge" && s.status === "pending").reduce((sum, s) => sum + s.amountMinor, 0n);
  const balanceDueMinor = ret.netDifferenceMinor > chargedMinor ? ret.netDifferenceMinor - chargedMinor : 0n;
  return {
    id: ret.id,
    legacyResourceId: String(ret.legacyId),
    admin_graphql_api_id: gid("Return", ret.legacyId),
    name: returnName(order, ret),
    status: ret.status.toUpperCase(),
    source: ret.source,
    order: { id: order.id, legacyResourceId: String(order.legacyId), name: orderName(order), number: order.number, email: order.email, currency: order.currency },
    returnLineItems: lines.map((l) => ({
      id: l.id,
      quantity: l.quantity,
      returnReason: l.reason.toUpperCase(),
      customerNote: l.customerNote,
      restockingFee: Number(l.restockingFeePercent) > 0 || l.restockingFeeMinor > 0n
        ? { percentage: Number(l.restockingFeePercent), amountMinor: String(l.restockingFeeMinor) }
        : null,
      processedQuantity: l.receivedQuantity,
      unprocessedQuantity: l.quantity - l.receivedQuantity,
      restockedQuantity: l.restockedQuantity,
      lineItem: (({ line }) => line ? {
        id: line.id, title: line.productTitle, variantTitle: line.variantTitle, sku: line.sku, quantity: line.quantity,
        unitPriceMinor: String(line.unitPriceMinor),
      } : null)({ line: d.orderLines.get(l.orderLineId) }),
    })),
    exchangeLineItems: exchangeLines.map((e) => {
      const fo = e.fulfillmentOrderId ? d.fulfillmentOrders.get(e.fulfillmentOrderId) : null;
      return {
        id: e.id,
        variantId: e.variantId,
        productId: e.productId,
        title: e.productTitle,
        variantTitle: e.variantTitle,
        sku: e.sku,
        quantity: e.quantity,
        unitPriceMinor: String(e.unitPriceMinor),
        discountMinor: String(e.discountMinor),
        discountDescription: e.discountDescription,
        lineTotalMinor: String(e.unitPriceMinor * BigInt(e.quantity) - e.discountMinor),
        currency: e.currency,
        locationId: e.locationId,
        stockReservedAt: e.stockReservedAt ? iso(e.stockReservedAt) : null,
        orderLineId: e.orderLineId,
        fulfillmentOrderId: e.fulfillmentOrderId,
        fulfillmentOrderStatus: fo?.status ?? null,
      };
    }),
    isExchange: exchangeLines.length > 0,
    fees: {
      returnShippingFeeMinor: String(ret.returnShippingFeeMinor),
      restockingFeeMinor: String(ret.restockingFeeMinor),
      currency: order.currency,
    },
    financialSummary: {
      returnValueMinor: String(ret.returnValueMinor),
      restockingFeeMinor: String(ret.restockingFeeMinor),
      returnShippingFeeMinor: String(ret.returnShippingFeeMinor),
      exchangeTotalMinor: String(ret.exchangeTotalMinor),
      netDifferenceMinor: String(ret.netDifferenceMinor),
      chargedMinor: String(chargedMinor),
      pendingChargeMinor: String(pendingChargeMinor),
      balanceDueMinor: String(balanceDueMinor),
      currency: order.currency,
    },
    settlements: settlements.map((s) => ({
      id: s.id,
      direction: s.direction,
      method: s.method,
      status: s.status,
      amountMinor: String(s.amountMinor),
      currency: s.currency,
      stripePaymentIntentId: s.stripePaymentIntentId,
      stripeCheckoutSessionId: s.stripeCheckoutSessionId,
      paymentUrl: s.paymentUrl,
      govRequestId: s.govRequestId,
      errorMessage: s.errorMessage,
      createdAt: iso(s.createdAt),
      updatedAt: iso(s.updatedAt),
    })),
    totalQuantity: quantity,
    note: ret.note,
    requestedBy: ret.requestedBy,
    decline: ret.declineReason ? { reason: ret.declineReason.toUpperCase(), note: ret.declineNote } : null,
    requestedAt: iso(ret.requestedAt),
    requestApprovedAt: ret.approvedAt ? iso(ret.approvedAt) : null,
    declinedAt: ret.declinedAt ? iso(ret.declinedAt) : null,
    closedAt: ret.closedAt ? iso(ret.closedAt) : null,
    createdAt: iso(ret.createdAt),
    updatedAt: iso(ret.updatedAt),
    version: ret.version,
    ...extra,
  };
}

/** Newest first (by creation, which the id follows). `limit` is how many rows to fetch; `after` is the id of the last return the caller saw.
 *  Batch-loads child tables across the whole page (6 queries total instead of 6*N sequential N+1 queries). */
export async function listReturns(db: Queryable, orgId: string, opts: { orderId?: string; status?: ReturnStatus; limit: number; after?: string | undefined }) {
  const rows = await db.select().from(returns)
    .where(and(eq(returns.orgId, orgId), opts.after ? lt(returns.id, opts.after) : undefined, opts.orderId ? eq(returns.orderId, opts.orderId) : undefined, opts.status ? eq(returns.status, opts.status) : undefined))
    .orderBy(desc(returns.id)).limit(opts.limit);
  if (!rows.length) return [];
  const returnIds = rows.map((r) => r.id);
  const orderIds = [...new Set(rows.map((r) => r.orderId))];
  const orderRows = await db.select().from(orders).where(and(eq(orders.orgId, orgId), inArray(orders.id, orderIds)));
  const allLines = await db.select().from(returnLines).where(and(eq(returnLines.orgId, orgId), inArray(returnLines.returnId, returnIds))).orderBy(asc(returnLines.id));
  const allExchangeLines = await db.select().from(returnExchangeLines).where(and(eq(returnExchangeLines.orgId, orgId), inArray(returnExchangeLines.returnId, returnIds))).orderBy(asc(returnExchangeLines.id));
  const allSettlements = await db.select().from(returnSettlements).where(and(eq(returnSettlements.orgId, orgId), inArray(returnSettlements.returnId, returnIds))).orderBy(asc(returnSettlements.createdAt), asc(returnSettlements.id));
  const orderLineIds = [...new Set(allLines.map((l) => l.orderLineId))];
  const allOrderLines = orderLineIds.length
    ? await db.select(orderLineColumns).from(orderLines).where(and(eq(orderLines.orgId, orgId), inArray(orderLines.id, orderLineIds)))
    : [];
  const foIds = [...new Set(allExchangeLines.flatMap((e) => (e.fulfillmentOrderId ? [e.fulfillmentOrderId] : [])))];
  const allFos = foIds.length
    ? await db.select().from(fulfillmentOrders).where(and(eq(fulfillmentOrders.orgId, orgId), inArray(fulfillmentOrders.id, foIds)))
    : [];

  const orderById = new Map(orderRows.map((o) => [o.id, o]));
  const linesByReturn = Map.groupBy(allLines, (l) => l.returnId);
  const exByReturn = Map.groupBy(allExchangeLines, (e) => e.returnId);
  const settByReturn = Map.groupBy(allSettlements, (s) => s.returnId);
  const orderLineById = new Map(allOrderLines.map((l) => [l.id, l]));
  const foById = new Map(allFos.map((f) => [f.id, f]));

  const presented = [];
  for (const ret of rows) {
    const order = orderById.get(ret.orderId)!;
    const lines = linesByReturn.get(ret.id) ?? [];
    const exchangeLines = exByReturn.get(ret.id) ?? [];
    const settlements = settByReturn.get(ret.id) ?? [];
    const items = lines.map((l) => orderLineById.get(l.orderLineId)).filter((x): x is OrderLineRow => Boolean(x));
    await fillLegacyCredits(db, orgId, ret.orderId, items, lines);
    const fos = new Map(exchangeLines.flatMap((e) => {
      const f = e.fulfillmentOrderId ? foById.get(e.fulfillmentOrderId) : undefined;
      return f ? [[f.id, f] as const] : [];
    }));
    presented.push(presentReturn({
      ret,
      order,
      lines,
      exchangeLines,
      settlements,
      orderLines: new Map(items.map((l) => [l.id, l])),
      fulfillmentOrders: fos,
    }));
  }
  return presented;
}

// ---- outbox -------------------------------------------------------------------------------------------------------

/** A return in the shape of a `returns/*` webhook: Shopify's fields Archway has. */
export const returnPayload = (d: ReturnDetail) => ({
  id: Number(d.ret.legacyId),
  admin_graphql_api_id: gid("Return", d.ret.legacyId),
  name: returnName(d.order, d.ret),
  status: d.ret.status.toUpperCase(),
  source: d.ret.source,
  order_id: Number(d.order.legacyId),
  order_admin_graphql_api_id: gid("Order", d.order.legacyId),
  order_name: orderName(d.order),
  customer_email: d.order.email,
  return_line_items: d.lines.map((l) => ({
    id: l.id,
    line_item_id: l.orderLineId,
    quantity: l.quantity,
    return_reason: l.reason.toUpperCase(),
    customer_note: l.customerNote,
    restocking_fee_minor: String(l.restockingFeeMinor),
    processed_quantity: l.receivedQuantity,
    restocked_quantity: l.restockedQuantity,
  })),
  exchange_line_items: d.exchangeLines.map((e) => ({
    id: e.id,
    variant_id: e.variantId,
    title: e.productTitle,
    variant_title: e.variantTitle,
    sku: e.sku,
    quantity: e.quantity,
    unit_price_minor: String(e.unitPriceMinor),
    discount_minor: String(e.discountMinor),
    order_line_id: e.orderLineId,
    fulfillment_order_id: e.fulfillmentOrderId,
  })),
  net_difference_minor: String(d.ret.netDifferenceMinor),
  return_shipping_fee_minor: String(d.ret.returnShippingFeeMinor),
  restocking_fee_minor: String(d.ret.restockingFeeMinor),
  currency: d.order.currency,
  decline: d.ret.declineReason ? { reason: d.ret.declineReason.toUpperCase(), note: d.ret.declineNote } : null,
  requested_at: d.ret.requestedAt.toISOString(),
  approved_at: d.ret.approvedAt?.toISOString() ?? null,
  declined_at: d.ret.declinedAt?.toISOString() ?? null,
  closed_at: d.ret.closedAt?.toISOString() ?? null,
  updated_at: d.ret.updatedAt.toISOString(),
});

export async function queueReturnEvent(tx: Tx, orgId: string, topic: ReturnTopic, d: ReturnDetail) {
  await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic, payload: returnPayload(d) });
}

// ---- writes -------------------------------------------------------------------------------------------------------

const lineTaxKnown = (line: OrderLineRow) => line.taxRecoveryState !== "pending" && line.taxRecoveryState !== "review";

/** The one refusal for a line whose tax is not known yet: a return on it is not made, valued or refunded until the sweep or a person settles it. */
export function requireLineTax(line: OrderLineRow) {
  if (!lineTaxKnown(line)) {
    throw new UserError(409, `The original tax on "${line.productTitle}" needs reconciliation before its return credit can be calculated.`, { code: "TAX_RECONCILIATION_REQUIRED" });
  }
}

async function resolveVariantForExchange(tx: Queryable, orgId: string, ref: string, field: string) {
  const parsed = parseGid(ref);
  const where = parsed?.type === "ProductVariant"
    ? and(eq(variants.orgId, orgId), eq(variants.legacyId, BigInt(parsed.id)))
    : and(eq(variants.orgId, orgId), eq(variants.id, ref));
  const [row] = await tx.select({
    id: variants.id,
    productId: variants.productId,
    title: variants.title,
    sku: variants.sku,
    priceMinor: variants.priceMinor,
    currency: variants.currency,
    requiresShipping: variants.requiresShipping,
    productTitle: products.title,
    productStatus: products.status,
  }).from(variants)
    .innerJoin(products, and(eq(products.orgId, variants.orgId), eq(products.id, variants.productId)))
    .where(where);
  if (!row) throw new UserError(404, `exchange variant ${ref} not found`, { field, code: "NOT_FOUND" });
  if (row.productStatus === "archived") throw new UserError(409, `exchange variant "${row.productTitle}" is archived and cannot be exchanged into`, { field, code: "INVALID" });
  return row;
}

export async function shippedReturnLines(db: Queryable, orgId: string, orderId: string) {
  return db.select({
    fulfillmentId: fulfillmentLines.fulfillmentId, orderLineId: fulfillmentLines.orderLineId,
    quantity: fulfillmentLines.quantity, createdAt: fulfillments.createdAt,
  }).from(fulfillmentLines)
    .innerJoin(fulfillments, and(eq(fulfillments.orgId, fulfillmentLines.orgId), eq(fulfillments.id, fulfillmentLines.fulfillmentId)))
    .where(and(eq(fulfillmentLines.orgId, orgId), eq(fulfillmentLines.orderId, orderId), eq(fulfillments.status, "success"), isNull(fulfillments.cancelledAt)))
    .orderBy(asc(fulfillments.createdAt), asc(fulfillments.id), asc(fulfillmentLines.orderLineId));
}

type ShipmentLine = Awaited<ReturnType<typeof shippedReturnLines>>[number];

// A shipment-specific claim needs an exact remaining quantity. A customer can
// still use the line's aggregate when an earlier claim named no shipment.
type ShipmentStock = {
  shipped: number;
  eligible: number;
  unassigned: number;
  remaining: Map<string, number>;
};

export function shipmentStock(
  rows: ShipmentLine[], { claimed, priorReturns }: Awaited<ReturnType<typeof returnClaims>>,
  order: OrderRow, policy: Awaited<ReturnType<typeof loadReturnPolicy>>, now: Date,
) {
  const byLine = new Map<string, ShipmentStock>();
  for (const row of rows) {
    const usage = claimed.get(row.orderLineId);
    const line = byLine.get(row.orderLineId) ?? {
      shipped: 0, eligible: 0, unassigned: usage ? usage.used - usage.cancelled : 0, remaining: new Map<string, number>(),
    };
    line.shipped += row.quantity;
    line.remaining.set(row.fulfillmentId, row.quantity);
    byLine.set(row.orderLineId, line);
  }
  for (const { line } of priorReturns) {
    const stock = byLine.get(line.orderLineId);
    const id = line.fulfillmentId;
    if (!id || !stock?.remaining.has(id)) continue;
    stock.remaining.set(id, Math.max(0, stock.remaining.get(id)! - line.quantity));
    stock.unassigned -= line.quantity;
  }
  for (const row of rows) {
    const stock = byLine.get(row.orderLineId)!;
    const available = stock.remaining.get(row.fulfillmentId)!;
    if (returnWindowStatus(order.placedAt, row.createdAt, policy, now).withinWindow) stock.eligible += available;
    if (stock.unassigned > 0) {
      const known = stock.remaining.size === 1 ? Math.max(0, available - stock.unassigned) : 0;
      stock.remaining.set(row.fulfillmentId, known);
    }
  }
  for (const stock of byLine.values()) stock.eligible = Math.max(0, stock.eligible - stock.unassigned);
  return byLine;
}

export async function returnClaims(db: Queryable, orgId: string, orderId: string) {
  const priorReturns = await activeReturnLines(db, orgId, orderId);
  const priorRefunds = await directRefundsForReturn(db, orgId, orderId);
  const claims = [
    ...priorReturns.map(({ line, createdAt, exchange }) => ({ lineId: line.orderLineId, quantity: line.quantity, createdAt, type: exchange ? "exchange" : "return" })),
    ...priorRefunds.map((row) => ({ ...row, type: row.restockType === "CANCEL" ? "cancel" : "refund" })),
  ].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const refundedUnitsByLine = new Map<string, number>();
  const claimed = new Map<string, { used: number; ordinaryReturns: number; cancelled: number }>();
  // A direct refund can pay out an ordinary return that was already requested.
  for (const { lineId, quantity, type } of claims) {
    const usage = claimed.get(lineId) ?? { used: 0, ordinaryReturns: 0, cancelled: 0 };
    if (type === "cancel") usage.cancelled += quantity;
    const overlap = type === "refund" ? Math.min(usage.ordinaryReturns, quantity) : 0;
    if (overlap) refundedUnitsByLine.set(lineId, (refundedUnitsByLine.get(lineId) ?? 0) + overlap);
    usage.used += quantity - overlap;
    usage.ordinaryReturns += type === "return" ? quantity : -overlap;
    claimed.set(lineId, usage);
  }
  return { priorReturns, claimed, refundedUnitsByLine };
}

/** Shared calculation for a read-only preview and the locked request. Never reserve credit or repair legacy rows here. */
export async function calculateReturn(tx: Queryable, order: OrderRow, plan: RequestPlan, now = new Date()) {
  const orgId = order.orgId;
  if (plan.accountCustomerId && order.customerId !== plan.accountCustomerId) {
    throw new UserError(404, "Order not found", { field: "orderId", code: "NOT_FOUND" });
  }
  // The fence (orders/fence.ts): no return on an edited or exchanged order, or one with two Stripe payments; no exchange anywhere.
  const fenced = await fenceRefusal(tx, order, plan.exchangeLineItems?.length ? "exchange" : "return");
  if (fenced) throw new UserError(409, fenced, plan.exchangeLineItems?.length ? { field: "exchangeLineItems" } : undefined);
  if ((order.financialStatus !== "paid" && order.financialStatus !== "partially_refunded") || order.status === "cancelled") {
    throw new UserError(409, `order #${order.number} is ${order.status === "cancelled" ? "cancelled" : order.financialStatus}: only a paid order can have a return`);
  }

  const policy = await loadReturnPolicy(tx, orgId);
  const enforcePolicy = plan.source === "customer_portal" || !plan.ignorePolicy;

  if (enforcePolicy && !plan.accountCustomerId && plan.lines.some((line) => !line.fulfillmentId)) {
    const [shipped] = await tx.select({ at: fulfillments.createdAt }).from(fulfillments)
      .where(and(eq(fulfillments.orgId, orgId), eq(fulfillments.orderId, order.id), eq(fulfillments.status, "success")))
      .orderBy(desc(fulfillments.createdAt)).limit(1);
    const win = returnWindowStatus(order.placedAt, shipped?.at ?? null, policy, now);
    if (!win.withinWindow) {
      throw new UserError(409, `Return window of ${policy.returnWindowDays} days has ended for order #${order.number}`, { field: null, code: "RETURN_WINDOW_EXPIRED" });
    }
  }

  const lines = await tx.select(orderLineColumns).from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id), inArray(orderLines.id, plan.lines.map((l) => l.orderLineId))));
  const byId = new Map(lines.map((l) => [l.id, l]));
  const productIds = [...new Set(lines.flatMap((l) => (l.productId ? [l.productId] : [])))];
  const productRows = productIds.length
    ? await tx.select({ id: products.id, isFinalSale: products.isFinalSale, tags: products.tags }).from(products).where(and(eq(products.orgId, orgId), inArray(products.id, productIds)))
    : [];
  const productById = new Map(productRows.map((p) => [p.id, p]));

  // The credit each line has left outside other returns, which this return reserves (protectReturnCredits); a return written before credits were kept gets its own now.
  const { available, legacy } = await reservedCredits(tx, orgId, order.id, lines);
  // What the customer paid for each line (orders/paid-units.ts): a raise that is still owed is not returnable, and the units a cut took off a line a refund had paid back are free.
  const paid = await paidUnits(tx, order);
  const claims = await returnClaims(tx, orgId, order.id);
  const { priorReturns, claimed } = claims;
  const shipments = plan.accountCustomerId || plan.lines.some((line) => line.fulfillmentId) ? await shippedReturnLines(tx, orgId, order.id) : [];
  const remaining = shipmentStock(shipments, claims, order, policy, now);
  const dates = new Map(shipments.map((row) => [row.fulfillmentId, row.createdAt]));

  // Exchange items must have shipped. Native order-line requests can otherwise precede
  // shipment. Admin GraphQL additionally checks the specific fulfillment under this lock.
  const shipped = new Map((await lineStates(tx, orgId, order.id)).map((s) => [s.line.id, s.fulfilled]));
  const returnedBefore = new Map<string, number>();
  for (const { line } of priorReturns) returnedBefore.set(line.orderLineId, (returnedBefore.get(line.orderLineId) ?? 0) + line.quantity);

  let returnValueMinor = 0n;
  let totalRestockingFeeMinor = 0n;
  const computedLines: {
    orderLineId: string; fulfillmentId: string | null; quantity: number; reason: ReturnReason; customerNote: string | null;
    restockingFeePercent: number; restockingFeeMinor: bigint; creditMinor: bigint; creditTaxMinor: bigint;
  }[] = [];

  for (let i = 0; i < plan.lines.length; i++) {
    const want = plan.lines[i];
    const line = byId.get(want.orderLineId);
    if (!line) throw new UserError(404, `line item ${want.orderLineId} is not on order #${order.number}`, { field: `returnLineItems[${i}].lineItemId` });
    requireLineTax(line);
    const paidLine = paidLineOf(line, paid, { unitsRefunded: claimed.get(line.id)?.used ?? 0 });
    if (paidLine.owed) {
      throw new UserError(409, settleFirst(line.productTitle, "returning"), { field: `returnLineItems[${i}].lineItemId` });
    }
    const left = paidLine.refundableUnits;
    if (want.quantity > left) {
      throw new UserError(409, `only ${left} of "${line.productTitle}" can still be returned after refunds and other returns`, { field: `returnLineItems[${i}].quantity` });
    }
    let fulfillmentId = want.fulfillmentId ?? null;
    if (plan.accountCustomerId) {
      const stock = remaining.get(line.id);
      if (!stock || want.quantity > stock.eligible) {
        throw new UserError(409, "The return quantity exceeds the eligible fulfilled quantity", { field: `returnLineItems[${i}].quantity` });
      }
      // An order-line request names no shipment. Record a source only if it is unambiguous.
      if (stock.remaining.size === 1) fulfillmentId = stock.remaining.keys().next().value ?? null;
    }
    if (want.fulfillmentId) {
      const available = remaining.get(line.id)?.remaining.get(want.fulfillmentId);
      if (available === undefined) {
        throw new UserError(409, "The fulfillment line is no longer available for return", { field: `returnLineItems[${i}].fulfillmentLineItemId` });
      }
      if (enforcePolicy && !returnWindowStatus(order.placedAt, dates.get(want.fulfillmentId)!, policy, now).withinWindow) {
        throw new UserError(409, "The return window for this shipment has ended", { field: `returnLineItems[${i}].fulfillmentLineItemId`, code: "RETURN_WINDOW_EXPIRED" });
      }
      if (want.quantity > available) {
        throw new UserError(409, `Only ${available} fulfilled units remain available for return`, { field: `returnLineItems[${i}].quantity` });
      }
    }
    const shippedLeft = Math.max(0, (shipped.get(line.id) ?? 0) - (returnedBefore.get(line.id) ?? 0));
    if (line.addedByReturnId && want.quantity > shippedLeft) {
      throw new UserError(409, `only ${shippedLeft} of "${line.productTitle}" shipped and can be returned`, { field: `returnLineItems[${i}].quantity`, code: "INVALID" });
    }
    if (enforcePolicy && line.productId && isProductFinalSale(productById.get(line.productId), policy)) {
      throw new UserError(409, `"${line.productTitle}" is final sale and cannot be returned`, { field: `returnLineItems[${i}].lineItemId`, code: "FINAL_SALE" });
    }
    const credit = reserveUnits(line, available.get(line.id)!, want.quantity);
    // The return is valued once, here: what it reserves. Its fee, its offer and its refund read that value (returnLineCredit), whatever order the
    // returns of the line arrive in.
    const val = credit.gross;
    const pct = want.restockingFeePercent !== undefined && want.restockingFeePercent !== null ? want.restockingFeePercent : policy.restockingFeePercent;
    const fee = computeRestockingFee(val, pct);
    returnValueMinor += val;
    totalRestockingFeeMinor += fee;
    computedLines.push({
      orderLineId: line.id,
      fulfillmentId,
      creditMinor: credit.gross,
      creditTaxMinor: credit.tax,
      quantity: want.quantity,
      reason: want.reason,
      customerNote: want.customerNote,
      restockingFeePercent: pct,
      restockingFeeMinor: fee,
    });
  }

  const wantedExchanges = plan.exchangeLineItems ?? [];
  if (wantedExchanges.length && enforcePolicy && !policy.allowExchanges) {
    throw new UserError(409, "Exchanges are not enabled in this shop's return policy", { field: "exchangeLineItems" });
  }

  // The credit for a returned line includes the tax that was paid on it, and an exchange line is priced without tax: the tax would be paid back and
  // never charged again. The engine has no tax calculation after checkout (order edits refuse a taxed order for the same reason), so it refuses.
  if (wantedExchanges.length && order.taxMinor > 0n) {
    throw new UserError(
      409,
      `order #${order.number} was charged tax (${order.currency} ${order.taxMinor} minor units). An exchange needs the tax on the new items worked out, which exchanges do not do yet: return the items and place a new order`,
      { field: "exchangeLineItems", code: "TAX_RECALCULATION_REQUIRED" },
    );
  }

  let exchangeTotalMinor = 0n;
  const computedExchanges: {
    variantId: string; productId: string; productTitle: string; variantTitle: string; sku: string | null;
    quantity: number; unitPriceMinor: bigint; discountMinor: bigint; discountDescription: string | null; currency: string;
  }[] = [];
  for (let i = 0; i < wantedExchanges.length; i++) {
    const ex = wantedExchanges[i];
    const v = await resolveVariantForExchange(tx, orgId, ex.variantId, `exchangeLineItems[${i}].variantId`);
    if (v.currency !== order.currency) {
      throw new UserError(409, `exchange variant "${v.productTitle}" is priced in ${v.currency}, order #${order.number} is in ${order.currency}`, { field: `exchangeLineItems[${i}].variantId` });
    }
    const gross = v.priceMinor * BigInt(ex.quantity);
    let discountMinor = 0n;
    if (ex.appliedDiscount) {
      if (ex.appliedDiscount.percentage !== undefined) {
        discountMinor = computeRestockingFee(gross, ex.appliedDiscount.percentage);
      } else if (ex.appliedDiscount.amount !== undefined) {
        discountMinor = resolveMoneySpec(ex.appliedDiscount.amount, order.currency, `exchangeLineItems[${i}].appliedDiscount.value.amount`);
      }
      if (discountMinor > gross) discountMinor = gross;
    }
    exchangeTotalMinor += gross - discountMinor;
    computedExchanges.push({
      variantId: v.id,
      productId: v.productId,
      productTitle: v.productTitle,
      variantTitle: v.title,
      sku: v.sku,
      quantity: ex.quantity,
      unitPriceMinor: v.priceMinor,
      discountMinor,
      discountDescription: ex.appliedDiscount?.description ?? null,
      currency: v.currency,
    });
  }

  const returnShippingFeeMinor = plan.returnShippingFee !== undefined
    ? (plan.returnShippingFee === null ? 0n : resolveMoneySpec(plan.returnShippingFee, order.currency, "returnShippingFee"))
    : effectiveReturnShippingFeeMinor(policy);

  const netReturnCreditMinor = returnValueMinor > totalRestockingFeeMinor + returnShippingFeeMinor
    ? returnValueMinor - totalRestockingFeeMinor - returnShippingFeeMinor
    : 0n;
  const netDifferenceMinor = exchangeTotalMinor - netReturnCreditMinor;
  return { computedLines, computedExchanges, returnValueMinor, returnShippingFeeMinor, totalRestockingFeeMinor, exchangeTotalMinor, netDifferenceMinor, legacy };
}

/** The order lock serializes new return and refund claims. Recompute even after a preview or governance approval. */
export async function requestReturn(tx: Tx, orgId: string, plan: RequestPlan, by: string, now = new Date()) {
  const order = await lockOrder(tx, orgId, plan.orderId);
  const { computedLines, computedExchanges, returnValueMinor, returnShippingFeeMinor, totalRestockingFeeMinor, exchangeTotalMinor, netDifferenceMinor, legacy } =
    await calculateReturn(tx, order, plan, now);
  for (const [id, credit] of legacy) {
    await tx.update(returnLines).set({ creditMinor: credit.gross, creditTaxMinor: credit.tax })
      .where(and(eq(returnLines.orgId, orgId), eq(returnLines.id, id)));
  }

  const [legacyId] = await allocateLegacyIds(tx, orgId);
  const [{ next }] = await tx.select({ next: sql<number>`coalesce(max(${returns.number}), 0) + 1` }).from(returns).where(and(eq(returns.orgId, orgId), eq(returns.orderId, order.id)));
  const [ret] = await tx.insert(returns).values({
    orgId,
    id: randomUUIDv7(),
    legacyId,
    orderId: order.id,
    number: next,
    status: "requested",
    source: plan.source ?? "admin",
    note: plan.note,
    requestedBy: by,
    returnShippingFeeMinor,
    restockingFeeMinor: totalRestockingFeeMinor,
    exchangeTotalMinor,
    returnValueMinor,
    netDifferenceMinor,
    requestedAt: plan.requestedAt ? new Date(plan.requestedAt) : now,
    createdAt: now,
    updatedAt: now,
  }).returning();

  await tx.insert(returnLines).values(computedLines.map((l) => ({
    orgId,
    id: randomUUIDv7(),
    returnId: ret.id,
    orderId: order.id,
    ...l,
    restockingFeePercent: l.restockingFeePercent.toFixed(2),
  })));

  if (computedExchanges.length) {
    await tx.insert(returnExchangeLines).values(computedExchanges.map((e) => ({
      orgId,
      id: randomUUIDv7(),
      returnId: ret.id,
      orderId: order.id,
      variantId: e.variantId,
      productId: e.productId,
      productTitle: e.productTitle,
      variantTitle: e.variantTitle,
      sku: e.sku,
      quantity: e.quantity,
      unitPriceMinor: e.unitPriceMinor,
      discountMinor: e.discountMinor,
      discountDescription: e.discountDescription,
      currency: e.currency,
      createdAt: now,
    })));
  }

  const d = await detail(tx, orgId, ret);
  await queueReturnEvent(tx, orgId, "returns/request", d);
  return { return: presentReturn(d) };
}

const stamp = { updatedAt: sql`now()`, version: sql`${returns.version} + 1` };

async function moved(tx: Tx, orgId: string, ret: ReturnRow, topic: ReturnTopic, set: Partial<typeof returns.$inferInsert>) {
  const [saved] = await tx.update(returns).set({ ...set, ...stamp }).where(and(eq(returns.orgId, orgId), eq(returns.id, ret.id))).returning();
  const d = await detail(tx, orgId, saved);
  await queueReturnEvent(tx, orgId, topic, d);
  return { return: presentReturn(d) };
}

const need = (ret: ReturnRow, status: ReturnStatus, verb: string) => {
  if (ret.status !== status) throw new UserError(409, `this return is ${ret.status}; only a ${status} return can be ${verb}`);
};
const sameVersion = (ret: ReturnRow, expected: number) => {
  if (ret.version !== expected) throw new UserError(409, `This return changed (it is at version ${ret.version}, you sent ${expected}). Read it again.`);
};

/**
 * Reserves stock for every exchange line on an approved return, inserts the exchange order line(s)
 * (`added_by_return_id = ret.id`), and creates a dedicated new fulfilment order (`cm__fulfillment_orders.return_id = ret.id`).
 * Caller holds the order lock first (matching editOrder & createFulfillment lock order).
 */
async function reserveExchangeLinesOnApproval(tx: Tx, orgId: string, order: OrderRow, ret: ReturnRow, now: Date) {
  const exLines = await tx.select().from(returnExchangeLines)
    .where(and(eq(returnExchangeLines.orgId, orgId), eq(returnExchangeLines.returnId, ret.id)))
    .orderBy(asc(returnExchangeLines.variantId), asc(returnExchangeLines.id)).for("update");
  if (!exLines.length) return;

  const variantIds = [...new Set(exLines.map((e) => e.variantId))];
  const variantRows = await tx.select().from(variants).where(and(eq(variants.orgId, orgId), inArray(variants.id, variantIds)));
  const variantById = new Map(variantRows.map((v) => [v.id, v]));
  const bundled = await bundleParts(tx, orgId, variantIds);
  const fallbackLocation = await defaultLocationId(tx, orgId);

  // Whether each variant (or bundle component) the exchange ships keeps stock: a tracked one must commit some, as checkout requires (start.ts reserveStock).
  const stocked = new Set<string>();
  const shipped = [...new Set(exLines.flatMap((ex) => [ex.variantId, ...(bundled.get(ex.variantId) ?? []).map((c) => c.variantId)]))];
  if (shipped.length) {
    for (const row of await tx.select({ id: variants.id, tracked: variants.inventoryTracked }).from(variants).where(and(eq(variants.orgId, orgId), inArray(variants.id, shipped)))) {
      if (row.tracked) stocked.add(row.id);
    }
  }

  // Create order lines and reserve (commit) stock in sorted variant order to avoid lock cycles.
  for (const ex of exLines) {
    const v = variantById.get(ex.variantId);
    if (!v) throw new UserError(404, `exchange variant ${ex.variantId} no longer exists`);
    const components = bundled.get(v.id) ?? [];
    const per = [...perVariant([{ variantId: v.id, quantity: ex.quantity, components }])].sort(([a], [b]) => a.localeCompare(b));
    let chosenLocation: string | null = null;
    for (const [vid, qty] of per) {
      const at = await stockLocation(tx, orgId, order.id, vid, true);
      if (at) {
        chosenLocation ??= at;
        await move(tx, orgId, { variantId: vid, locationId: at, committed: qty, reason: "order_placed", refType: "return_exchange", refId: ex.id });
      } else if (stocked.has(vid)) {
        // A tracked item with no stock row at any active location has no stock to commit: approving would ship what the shop never had.
        throw new UserError(409, `"${ex.productTitle}" has no stock at any active location to reserve for the exchange`, { code: "OUT_OF_STOCK" });
      }
    }
    const foLocation = chosenLocation ?? fallbackLocation;
    const fo = await ensureFulfillmentOrder(tx, orgId, order.id, foLocation, ret.id);
    const orderLineId = randomUUIDv7();
    await tx.insert(orderLines).values({
      orgId,
      id: orderLineId,
      orderId: order.id,
      variantId: v.id,
      productId: ex.productId,
      productTitle: ex.productTitle,
      variantTitle: ex.variantTitle,
      sku: ex.sku,
      quantity: ex.quantity,
      unitPriceMinor: ex.unitPriceMinor,
      discountMinor: ex.discountMinor,
      requiresShipping: v.requiresShipping,
      addedByReturnId: ret.id,
      components,
    });
    await tx.update(returnExchangeLines).set({
      locationId: foLocation,
      stockReservedAt: now,
      orderLineId,
      fulfillmentOrderId: fo.id,
    }).where(and(eq(returnExchangeLines.orgId, orgId), eq(returnExchangeLines.id, ex.id)));
  }

  await refreshFulfillmentState(tx, order, now);
}

export async function approveReturn(tx: Tx, orgId: string, id: string, now = new Date()) {
  const [peek] = await tx.select({ orderId: returns.orderId }).from(returns).where(and(eq(returns.orgId, orgId), eq(returns.id, id)));
  if (!peek) throw new UserError(404, "Return not found");
  const hasExchange = await tx.select({ id: returnExchangeLines.id }).from(returnExchangeLines)
    .where(and(eq(returnExchangeLines.orgId, orgId), eq(returnExchangeLines.returnId, id))).limit(1);
  // Lock order before return when exchange lines exist (matches editOrder & createFulfillment lock order).
  const order = hasExchange.length ? await lockOrder(tx, orgId, peek.orderId) : null;
  const ret = await loadReturn(tx, orgId, id, true);
  need(ret, "requested", "approved");
  // The fence (orders/fence.ts): an exchange waiting for approval is not approved now: it would reserve stock and add lines.
  const fenced = order ? await fenceRefusal(tx, order, "exchange") : null;
  if (fenced) throw new UserError(409, fenced);
  if (order) {
    const sourceLines = await tx.select({ id: orderLines.id, quantity: orderLines.quantity, editedQuantity: orderLines.editedQuantity })
      .from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id)));
    const returned = await activeReturnLines(tx, orgId, order.id, true);
    const refunded = await directRefundsForReturn(tx, orgId, order.id);
    const { absorbed } = await paidUnits(tx, order);
    for (const { line } of returned.filter(({ line }) => line.returnId === id)) {
      const source = sourceLines.find((entry) => entry.id === line.orderLineId)!;
      const exchangedUnits = returned.reduce((sum, entry) => sum + (entry.line.orderLineId === source.id ? entry.line.quantity : 0), 0);
      const refundedUnits = refunded.reduce((sum, entry) => sum + (entry.lineId === source.id ? entry.quantity : 0), 0);
      if (exchangedUnits + refundedOnLine(refundedUnits, absorbed.get(source.id) ?? 0) > (source.editedQuantity ?? source.quantity)) {
        throw new UserError(409, "A line in this exchange has already been refunded.", { field: "returnLineItems" });
      }
    }
    await reserveExchangeLinesOnApproval(tx, orgId, order, ret, now);
  }
  return moved(tx, orgId, ret, "returns/approve", { status: "open", approvedAt: now });
}

/** Shopify's `returnCreate`: creates a return (with optional exchanges) directly in OPEN state, reserving exchange stock and creating its fulfilment order. */
export async function createOpenReturn(tx: Tx, orgId: string, plan: RequestPlan, by: string, now = new Date()) {
  const created = await requestReturn(tx, orgId, plan, by, now);
  return approveReturn(tx, orgId, created.return.id, now);
}

export async function declineReturn(tx: Tx, orgId: string, id: string, decline: { reason: DeclineReason; note: string | null }) {
  const ret = await loadReturn(tx, orgId, id, true);
  need(ret, "requested", "declined");
  return moved(tx, orgId, ret, "returns/decline", { status: "declined", declineReason: decline.reason, declineNote: decline.note, declinedAt: new Date() });
}

export type ReturnTransition = "cm.return.close" | "cm.return.reopen" | "cm.return.cancel";

export function checkReturnTransition(ret: ReturnRow, action: ReturnTransition) {
  if (action === "cm.return.close") need(ret, "open", "closed");
  if (action === "cm.return.cancel" && ret.status !== "open") {
    throw new UserError(409, "Only an open return can be canceled.", { field: "id", code: "INVALID_STATE" });
  }
  if (action === "cm.return.reopen" && ret.status !== "closed") {
    throw new UserError(409, "Only a closed return can be reopened.", { field: "id", code: "INVALID_STATE" });
  }
}

// The order lock serializes new refunds and shipment changes. The return lock
// also excludes receipt and the purchase of a return label, including retries.
async function checkCancelable(tx: Tx, order: OrderRow, ret: ReturnRow) {
  const { orgId } = order;
  const refuse = (message: string): never => { throw new UserError(409, message, { field: "id", code: "INVALID_STATE" }); };
  if (order.status === "cancelled" || order.cancelledAt) refuse("The order has been canceled.");
  const { priorReturns, refundedUnitsByLine } = await returnClaims(tx, orgId, order.id);
  const lines = priorReturns.filter(({ line }) => line.returnId === ret.id);
  if (!lines.length || lines.some(({ line }) => line.receivedQuantity || line.restockedQuantity)) {
    refuse("Only an unprocessed return can be canceled.");
  }
  if (ret.exchangeTotalMinor || lines.some(({ exchange }) => exchange)) refuse("A return with exchange items cannot be canceled.");

  // Direct line refunds apply to pre-existing ordinary returns, oldest first.
  // An earlier refund of a different unit does not block this return.
  for (const { line, exchange } of priorReturns) {
    const refunded = refundedUnitsByLine.get(line.orderLineId) ?? 0;
    if (exchange || !refunded) continue;
    if (line.returnId === ret.id) refuse("This return has already been refunded.");
    refundedUnitsByLine.set(line.orderLineId, Math.max(0, refunded - line.quantity));
  }
  const claims = await returnRefundClaims(tx, orgId, order.id);
  if (claims.some((claim) => claim.returnId === ret.id)) refuse("This return already has a refund request.");
  if (order.financialStatus === "refunded" || (order.capturedMinor > 0n && await refundableOrderBalance(tx, order) <= 0n)) {
    refuse("The order has already been fully refunded or reserved for refund.");
  }
  const [settlement] = await tx.select({ id: returnSettlements.id }).from(returnSettlements)
    .where(and(eq(returnSettlements.orgId, orgId), eq(returnSettlements.returnId, ret.id))).limit(1);
  if (settlement) refuse("A return with an exchange settlement cannot be canceled.");
  const [label] = await tx.select({ id: shippingLabels.id }).from(shippingLabels)
    .where(and(eq(shippingLabels.orgId, orgId), eq(shippingLabels.returnId, ret.id), notInArray(shippingLabels.status, ["failed", "voided"]))).limit(1);
  if (label) refuse("A return with an active or pending shipping label cannot be canceled.");

  // Staff requests may identify just the order line. A named shipment must
  // still cover the units itself, even if the same item shipped again.
  const needed = new Map(lines.map(({ line }) => [line.orderLineId, { fulfillmentId: line.fulfillmentId, quantity: line.quantity }]));
  for (const shipment of await shippedReturnLines(tx, orgId, order.id)) {
    const item = needed.get(shipment.orderLineId);
    if (!item || (item.fulfillmentId && shipment.fulfillmentId !== item.fulfillmentId)) continue;
    item.quantity -= shipment.quantity;
    if (item.quantity <= 0) needed.delete(shipment.orderLineId);
  }
  if (needed.size) refuse("The returned items must still have an active fulfillment.");
}

export async function transitionReturn(tx: Tx, orgId: string, id: string, action: ReturnTransition, expectedVersion: number, app?: Actor["app"]) {
  const peek = action === "cm.return.cancel" ? await loadReturn(tx, orgId, id) : null;
  const lockedOrder = peek ? await lockOrder(tx, orgId, peek.orderId) : null;
  const ret = await loadReturn(tx, orgId, id, true);
  checkReturnTransition(ret, action);
  sameVersion(ret, expectedVersion);
  if (app) {
    const grant = await installationGrant(tx, orgId, app.appId, true);
    if (!grant || grant.id !== app.installationId) throw new UserError(403, "The requesting app is no longer installed.");
    const scopes = expand(grant.scopes);
    if (!satisfies(scopes, ["write_returns"])) throw new UserError(403, "The app no longer has return write access.");
    const cutoff = ordersCutoff({ app: { scopes } });
    if (cutoff) {
      const [order] = lockedOrder ? [lockedOrder] : await tx.select({ createdAt: orders.createdAt }).from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, ret.orderId)));
      if (!order || order.createdAt < cutoff) throw new UserError(403, "The order is outside the app's access window.");
    }
  }
  if (lockedOrder) {
    await checkCancelable(tx, lockedOrder, ret);
    return moved(tx, orgId, ret, "returns/cancel", { status: "canceled", closedAt: null });
  }
  return action === "cm.return.close"
    ? moved(tx, orgId, ret, "returns/close", { status: "closed", closedAt: new Date() })
    : moved(tx, orgId, ret, "returns/reopen", { status: "open", closedAt: null });
}

async function lockedLines(tx: Tx, orgId: string, ret: ReturnRow, items: ItemQuantity[]) {
  const rows = await tx.select().from(returnLines)
    .where(and(eq(returnLines.orgId, orgId), eq(returnLines.returnId, ret.id), inArray(returnLines.id, items.map((i) => i.returnLineItemId)))).orderBy(asc(returnLines.id)).for("update");
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const item of items) if (!byId.has(item.returnLineItemId)) throw new UserError(404, `return line item ${item.returnLineItemId} is not on this return`);
  return byId;
}

/** Goods arrived. Each line takes at most what was asked to come back, less what already arrived. */
export async function receiveReturn(tx: Tx, orgId: string, id: string, expected: number, items: ItemQuantity[]) {
  const ret = await loadReturn(tx, orgId, id, true);
  sameVersion(ret, expected);
  need(ret, "open", "received");
  const lines = await lockedLines(tx, orgId, ret, items);
  for (const item of items) {
    const line = lines.get(item.returnLineItemId)!;
    if (line.receivedQuantity + item.quantity > line.quantity) throw new UserError(409, `only ${line.quantity - line.receivedQuantity} more of this line can be received (${line.quantity} asked, ${line.receivedQuantity} received)`);
    await tx.update(returnLines).set({ receivedQuantity: line.receivedQuantity + item.quantity }).where(and(eq(returnLines.orgId, orgId), eq(returnLines.id, line.id)));
  }
  return moved(tx, orgId, ret, "returns/receive", {});
}

/** A uuid made from a governance request and a return line: one stock movement per request and line, so a replay adds nothing. */
const movementId = (requestId: string, lineId: string): string => {
  const hex = createHash("sha256").update(`restock:${requestId}:${lineId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/**
 * Puts received goods back on the shelf. A line restocks at most what arrived, less what is already back. Stock moves in the same transaction, with a
 * `restock` entry in the ledger that adds the units to what is on hand. The sale's commitment (`committed`) is left alone: a cancellation releases
 * it (cancelOrder) and so will fulfilment, and a second release here would count those units twice. A variant that does not track stock moves
 * nothing but is counted.
 * Locks follow setStock: the product, the variant, then the level.
 */
export async function restockReturn(tx: Tx, orgId: string, id: string, expected: number, items: ItemQuantity[], locationId: string | null, requestId: string) {
  const peek = await loadReturn(tx, orgId, id);
  await lockOrder(tx, orgId, peek.orderId);
  const ret = await loadReturn(tx, orgId, id, true);
  sameVersion(ret, expected);
  need(ret, "open", "restocked");
  const lines = await lockedLines(tx, orgId, ret, items);
  const states = await lineStates(tx, orgId, ret.orderId);
  const stateByLine = new Map(states.map((s) => [s.line.id, s]));

  const work = items.map((item) => {
    const line = lines.get(item.returnLineItemId)!;
    if (line.restockedQuantity + item.quantity > line.receivedQuantity) throw new UserError(409, `only ${line.receivedQuantity - line.restockedQuantity} more of this line can be restocked (${line.receivedQuantity} received, ${line.restockedQuantity} already restocked)`);
    const { line: orderLine, returnable } = stateByLine.get(line.orderLineId)!;
    if (item.quantity > returnable) {
      throw new UserError(409, `only ${returnable} more fulfilled unit(s) of "${orderLine.productTitle}" can be restocked`);
    }
    // A bundle goes back as its parts, as they were when it was sold (db/0023); the bundle itself holds no stock.
    const parts = orderLine.components.length
      ? orderLine.components.map((c) => ({ variantId: c.variantId, units: item.quantity * c.quantity }))
      : orderLine.variantId ? [{ variantId: orderLine.variantId, units: item.quantity }] : null;
    if (!parts) throw new UserError(409, `"${orderLine.productTitle}" no longer has a variant to restock`);
    return { line, item, parts };
  });
  // One movement per variant and line, locked in variant order whatever the request's order.
  const moves = work.flatMap(({ line, parts }) => parts.map((p) => ({ line, ...p }))).sort((a, b) => a.variantId.localeCompare(b.variantId) || a.line.id.localeCompare(b.line.id));

  const [place] = await tx.select({ id: locations.id }).from(locations)
    .where(and(eq(locations.orgId, orgId), eq(locations.active, true), locationId ? eq(locations.id, locationId) : undefined))
    .orderBy(sql`${locations.isDefault} desc`, locations.id).limit(1);

  const touched = new Set<string>();
  const restocked: { variantId: string; locationId: string; delta: number }[] = [];
  for (const { line, variantId, units } of moves) {
    const variant = await lockVariantUnderProduct(tx, orgId, variantId);
    if (variant.inventoryTracked) {
      if (!place) throw new UserError(locationId ? 404 : 409, locationId ? "Location not found" : "The shop has no active location");
      const spot = { orgId, variantId, locationId: place.id };
      await tx.insert(inventoryLevels).values({ ...spot, allowOversell: variant.inventoryPolicy === "continue" }).onConflictDoNothing();
      await tx.select().from(inventoryLevels)
        .where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, variantId), eq(inventoryLevels.locationId, place.id))).for("no key update");
      await tx.insert(inventoryAdjustments).values({
        ...spot, id: randomUUIDv7(), reason: "restock", refType: "return_line", refId: movementId(requestId, line.id), onHandDelta: units,
      });
      await tx.update(inventoryLevels).set({ onHand: sql`${inventoryLevels.onHand} + ${units}`, version: sql`${inventoryLevels.version} + 1` })
        .where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, variantId), eq(inventoryLevels.locationId, place.id)));
      await tx.update(variants).set({ version: variant.version + 1 }).where(and(eq(variants.orgId, orgId), eq(variants.id, variantId)));
      touched.add(variant.productId);
      restocked.push({ variantId, locationId: place.id, delta: units });
    }
  }
  await notifyBackInStock(tx, orgId, restocked);
  for (const { line, item } of work) {
    await tx.update(returnLines).set({ restockedQuantity: line.restockedQuantity + item.quantity }).where(and(eq(returnLines.orgId, orgId), eq(returnLines.id, line.id)));
  }
  for (const productId of [...touched].sort()) await touchProduct(tx, orgId, productId);
  return moved(tx, orgId, ret, "returns/restock", {});
}

// ---- refund -------------------------------------------------------------------------------------------------------

function roundedUnits(amount: bigint, units: number, totalUnits: number) {
  return amount > 0n && totalUnits > 0 ? shareMinorRounded(amount, BigInt(units), BigInt(totalUnits)) : 0n;
}

/**
 * The credit of `units` more units of a line, at the positions after the units earlier returns took (lineValue): what a refund by line and the money
 * ledger give those units. The units that end the line take what is left of its net and tax, so its returns together give back exactly what was paid.
 */
export function reserveUnits(line: OrderLineRow, left: { units: number; net: bigint; tax: bigint }, units: number) {
  if (units >= left.units) return { gross: sumMinor([left.net, left.tax]), tax: left.tax };
  const from = (line.editedQuantity ?? line.quantity) - left.units;
  const tax = subtractMinor(lineTaxAt(line, from + units), lineTaxAt(line, from));
  const gross = subtractMinor(lineValue(line, from + units), lineValue(line, from));
  // A credit reserved before this rule may have left a cent less than these positions give: never more than is left.
  return { gross: gross < sumMinor([left.net, left.tax]) ? gross : sumMinor([left.net, left.tax]), tax: tax < left.tax ? tax : left.tax };
}

function reserveLineCredit(left: { units: number; net: bigint; tax: bigint }, units: number) {
  const tax = roundedUnits(left.tax, units, left.units);
  return { gross: sumMinor([roundedUnits(left.net, units, left.units), tax]), tax };
}

/** The credit of a return line's received units: their share of what it reserved (valued, fillLegacyCredits, if written before credits were kept). */
export function returnLineCredit(line: ReturnLineRow, units = line.receivedQuantity) {
  return reserveLineCredit({ units: line.quantity, net: subtractMinor(line.creditMinor!, line.creditTaxMinor!), tax: line.creditTaxMinor! }, units);
}

/** The refund requests (governed `cm.payment.refund`) that reserve value on this return. A local close cannot establish whether Base returned the money. */
export async function refundRequestsOf(db: Queryable, orgId: string, returnId: string) {
  const rows = await db.select({ id: govRequests.id, status: govRequests.status, params: govRequests.params, createdAt: govRequests.createdAt }).from(govRequests)
    .where(and(eq(govRequests.orgId, orgId), eq(govRequests.action, "cm.payment.refund"), sql`${govRequests.params} ->> 'returnId' = ${returnId}`, inArray(govRequests.status, ["pending", "approved", "executed", "outcome_unknown", "closed"])))
    .orderBy(asc(govRequests.createdAt));
  return rows.map((r) => ({ requestId: r.id, status: r.status, amountMinor: BigInt((r.params as { amountMinor: number }).amountMinor), createdAt: iso(r.createdAt) }));
}

/**
 * What the return can still be refunded for. Two caps apply, and the smaller wins:
 * RET2's: the value of the units that arrived, less restocking fees, the return shipping fee, the exchange items and the refunds already asked for it;
 * REF2's: each received line's unpaid value after earlier claims (`remaining`, which splits a request across lines), and the order's refundable balance.
 */
export async function refundableOf(db: Queryable, orgId: string, d: ReturnDetail) {
  // Every line the return covers, received or not: its credit is valued only once its tax is known (reservedCredits).
  for (const line of d.lines) requireLineTax(d.orderLines.get(line.orderLineId)!);
  const claims = await returnRefundClaims(db, orgId, d.order.id);
  const direct = await directRefundsForReturn(db, orgId, d.order.id);
  const paid = await paidUnits(db, d.order);
  const paidByLine = new Map<string, bigint>();
  for (const r of direct) paidByLine.set(r.lineId, (paidByLine.get(r.lineId) ?? 0n) + r.amount);
  for (const claim of claims) {
    for (const [line, amount] of claim.lines) paidByLine.set(line, (paidByLine.get(line) ?? 0n) + amount);
  }
  const requests = claims.filter((c) => c.returnId === d.ret.id);
  // A line an exchange added draws on that exchange's money less what every other return has already taken from it, whatever order they came in
  // (exchangeBudgets); this return's own requests come off it for what is left to ask.
  const room = [...d.orderLines.values()].some((l) => l.addedByReturnId) ? (await exchangeBudgets(db, orgId, d.order.id, claims)).room.get(d.ret.id) : undefined;
  const fromExchange = new Map<string, { forReceived: bigint; forRemaining: bigint }>();
  if (room) {
    const addedBy = new Map([...d.orderLines.values()].flatMap((l) => (l.addedByReturnId ? [[l.id, l.addedByReturnId] as const] : [])));
    const spentThis = new Map<string, bigint>();
    for (const claim of claims) {
      if (claim.returnId !== d.ret.id) continue;
      for (const [line, amount] of claim.lines) {
        const source = addedBy.get(line);
        if (source) spentThis.set(source, (spentThis.get(source) ?? 0n) + amount);
      }
    }
    for (const [source, held] of room) {
      const forRemaining = held - (spentThis.get(source) ?? 0n);
      fromExchange.set(source, { forReceived: held, forRemaining: forRemaining > 0n ? forRemaining : 0n });
    }
  }
  const remaining = new Map<string, bigint>();
  /** Each line's own restocking fee on this return: its credit is kept back from that line (governance/ledger.ts, allocateReturnRefund). */
  const fees = new Map<string, bigint>();
  let received = 0n;
  /** What arrived on this return but is held back because the exchange that added it has not collected that much: refused for that reason, not as nothing received. */
  let heldByExchange = 0n;
  let restockingFee = 0n;
  // Apply direct refunds to the received units of the returns that existed when the refund was made.
  const related = (await activeReturnLines(db, orgId, d.order.id)).filter(({ line }) => d.orderLines.has(line.orderLineId));
  await fillLegacyCredits(db, orgId, d.order.id, [...d.orderLines.values()], related.map(({ line }) => line));
  for (const { line: l, createdAt, exchange } of related) {
    const line = d.orderLines.get(l.orderLineId)!;
    // A line an exchange added is the customer's once shipped (its balance, if any, is a sale on the order): received, it is worth its
    // own value. A line an edit added stays out, as in a direct refund (orders/refund.ts).
    // What the units received on this return line are worth: their share of what the return reserved (returnLineCredit, as the refund's execution
    // takes it), not the units' positions in the order they arrived.
    const value = line.addedByEditId ? 0n : returnLineCredit(l).gross;
    const attributed = claims.reduce((sum, r) => sum + (r.returnId === l.returnId ? r.lines.get(line.id) ?? 0n : 0n), 0n);
    const available = value > attributed ? value - attributed : 0n;
    let unpaid = available;
    for (const refund of direct) {
      // A unit given to an exchange is not refundable in cash, so a direct refund of the line is not about it: it belongs to a plain return's unit.
      if (exchange || refund.lineId !== line.id || refund.createdAt < createdAt) continue;
      const applied = refund.amount < unpaid ? refund.amount : unpaid;
      refund.amount -= applied;
      unpaid -= applied;
    }
    if (l.returnId === d.ret.id) {
      const budget = line.addedByReturnId ? fromExchange.get(line.addedByReturnId) ?? { forReceived: 0n, forRemaining: 0n } : null;
      const worth = budget && value > budget.forReceived ? budget.forReceived : value;
      if (budget) budget.forReceived -= worth;
      received += worth;
      heldByExchange += value - worth;
      // On what the unit is worth, not on what the exchange's money has room for.
      const fee = computeRestockingFee(value, Number(l.restockingFeePercent));
      restockingFee += fee;
      fees.set(line.id, (fees.get(line.id) ?? 0n) + fee);
      const lineBalance = paidLineOf(line, paid, { unitsRefunded: 0, cashRefundedMinor: paidByLine.get(line.id) ?? 0n }).refundableValueMinor;
      let left = unpaid < lineBalance ? unpaid : lineBalance;
      if (budget) {
        if (left > budget.forRemaining) left = budget.forRemaining;
        budget.forRemaining -= left > 0n ? left : 0n;
      }
      if (left > 0n) remaining.set(line.id, left);
    }
  }
  const reserved = claims.reduce((sum, c) => sum + c.reservedMinor, 0n);
  // The order's balance less pending refunds and what Base holds (BASE0), then the return claims Commerce runs.
  const balance = await refundableOrderBalance(db, d.order) - reserved;
  const lineTotal = [...remaining.values()].reduce((sum, amount) => sum + amount, 0n);
  const shippingFee = received > 0n ? d.ret.returnShippingFeeMinor : 0n;
  const deductions = restockingFee + shippingFee + d.ret.exchangeTotalMinor;
  const netReceived = received > deductions ? received - deductions : 0n;
  const asked = requests.reduce((sum, r) => sum + r.amountMinor, 0n);
  const netLeft = netReceived > asked ? netReceived - asked : 0n;
  const refundableMinor = [balance, lineTotal - deductions, netLeft].reduce((min, cap) => (cap < min ? cap : min));
  return {
    receivedValueMinor: received, exchangeHeldMinor: heldByExchange, restockingFeeMinor: restockingFee, returnShippingFeeMinor: shippingFee, exchangeTotalMinor: d.ret.exchangeTotalMinor,
    netReceivedValueMinor: netReceived, requestedMinor: asked, refundableMinor: refundableMinor > 0n ? refundableMinor : 0n, requests, remaining, fees,
  };
}

export { decimal };
