// Pure input parsing and money math for line-item refunds and suggestedRefund previews.
// No database or network I/O here: refund.ts feeds loaded rows in and writes results out.
import { assertKnownKeys, defaultErrorCode, fieldPath, WriteError } from "../admin/input.ts";
import type { UserErrorEntry } from "../admin/input.ts";
import type { RefundRestockType } from "../db/schema.ts";
import { inboundGid, fractionDigits } from "../format.ts";
import type { LandedCostComponents } from "../landed-cost/port.ts";
import { allocate } from "../money/allocate.ts";
import { money, minMinor, maxMinor, negateMinor, positiveMinor, subtractMinor, sumMinor } from "../money/money.ts";
import type { PaymentProviderId } from "../payments/port.ts";

export class RefundError extends Error {
  readonly status: 400 | 403 | 404 | 409 | 502;
  /** Set when the refund must resume from its committed work using the same idempotency key (see governance/run.ts). */
  readonly outcomeUnknown: boolean;
  /** Shown once to the caller with the refusal: the code of a replacement gift card the refused request still made. Never stored. */
  once?: Record<string, unknown>;
  readonly userErrors?: UserErrorEntry[];
  constructor(status: RefundError["status"], message: string, outcomeUnknown = false, userErrors?: UserErrorEntry[]) {
    super(message);
    this.status = status;
    this.outcomeUnknown = outcomeUnknown;
    this.userErrors = userErrors;
  }
}

export function refundError(status: RefundError["status"], message: string, field?: string | string[] | null, code?: string): RefundError {
  const path = typeof field === "string" ? fieldPath(field) : (field ?? null);
  return new RefundError(status, message, false, [{ field: path, message, code: code ?? defaultErrorCode(status) }]);
}

export const RESTOCK_TYPES = ["RETURN", "CANCEL", "NO_RESTOCK"] as const;
const MAX_NOTE = 500;
const MAX_LINES = 100;
const MAX_QUANTITY = 100_000;
const MAX_TRANSACTIONS = 20;
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const DECIMAL_RE = /^(\d{1,15})(?:\.(\d{1,15}))?$/;
const ZERO_DECIMAL_RE = /^0+(?:\.0+)?$/;
const CURRENCY_RE = /^[A-Za-z]{3}$/;

export type RefundLineItemInput = {
  lineItemId: string;
  quantity: number;
  restockType: RefundRestockType;
  locationId: string | null;
};

export type RefundShippingInput = {
  fullRefund?: boolean;
  amount?: string;
  amountMinor?: number;
};

export type RefundTransactionInput = {
  orderId?: string;
  amount?: string;
  amountMinor?: number;
  kind?: "REFUND";
  gateway?: string;
  parentId?: string;
};

export const LANDED_FIELDS = ["dutyMinor", "importTaxMinor", "customsFeeMinor"] as const;
export type LandedRefundInput = Partial<Record<keyof LandedCostComponents, number>>;
export type ParsedRefundBody = LandedRefundInput & {
  orderId?: string;
  amountMinor?: number;
  reason?: string;
  note?: string | null;
  notify?: boolean;
  currency?: string;
  refundLineItems?: RefundLineItemInput[];
  shipping?: RefundShippingInput;
  transactions?: RefundTransactionInput[];
};

/** `returnId` is set when the refund pays a return (cm.payment.refund from /returns/:id/refund): the fence treats it as a refund by unit. */
export type RefundInput = { idOrNumber: string; approvedAmountMinor?: number; returnId?: string } & ParsedRefundBody;

export type SuggestRefundInput = {
  refundLineItems?: RefundLineItemInput[];
  shipping?: RefundShippingInput;
};

function checkKnownKeys(input: Record<string, unknown>, allowed: Iterable<string>, prefix?: string): void {
  try {
    assertKnownKeys(input, allowed, prefix);
  } catch (error) {
    if (error instanceof WriteError) throw new RefundError(400, error.message, false, error.userErrors);
    throw error;
  }
}

function asObject(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw refundError(400, field === "body" ? "the body must be a JSON object" : `${field} must be an object`, field === "body" ? null : field);
  }
  return value as Record<string, unknown>;
}

function resourceId(value: unknown, type: "Order" | "LineItem" | "Location", field: string): string {
  if (typeof value === "string") {
    if (UUID_RE.test(value)) return value.toLowerCase();
    const prefix = `gid://shopify/${type}/`;
    const normalized = inboundGid(value);
    if (normalized.startsWith(prefix)) {
      const id = normalized.slice(prefix.length);
      if (UUID_RE.test(id)) return id.toLowerCase();
      if (/^[1-9]\d{0,18}$/.test(id)) return normalized;
    }
  }
  throw refundError(400, `${field} must be a UUID or Shopify ${type} ID`, field);
}

function parseDecimalSyntax(value: unknown, field: string, allowZero: boolean): string {
  if (typeof value !== "string" || value.includes("\0")) {
    throw refundError(400, `${field} must be a decimal amount string`, field);
  }
  const trimmed = value.trim();
  if (!DECIMAL_RE.test(trimmed)) {
    throw refundError(400, `${field} must be a non-negative decimal amount string`, field);
  }
  if (!allowZero && ZERO_DECIMAL_RE.test(trimmed)) {
    throw refundError(400, `${field} must be greater than zero`, field);
  }
  return trimmed;
}

/** Exact decimal string -> currency minor units via BigInt arithmetic. Rejects negative, non-numeric, or excess fractional digits. */
export function parseDecimalMinor(value: unknown, currency: string, field: string, opts: { allowZero: boolean }): bigint {
  const trimmed = parseDecimalSyntax(value, field, opts.allowZero);
  const match = DECIMAL_RE.exec(trimmed)!;
  const digits = fractionDigits(currency);
  const frac = match[2] ?? "";
  if (frac.length > digits) {
    throw refundError(400, `${field} has too many decimal places for ${currency} (at most ${digits})`, field);
  }
  const scale = 10n ** BigInt(digits);
  const minor = BigInt(match[1]) * scale + BigInt(frac.padEnd(digits, "0") || "0");
  if (minor > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw refundError(400, `${field} exceeds the maximum supported amount`, field);
  }
  if (!opts.allowZero && minor < 1n) {
    throw refundError(400, `${field} must be greater than zero`, field);
  }
  return minor;
}

function parseRefundLineItems(raw: unknown, opts: { allowEmpty: boolean }): RefundLineItemInput[] {
  if (!Array.isArray(raw)) throw refundError(400, "refundLineItems must be an array", "refundLineItems");
  const min = opts.allowEmpty ? 0 : 1;
  if (raw.length < min || raw.length > MAX_LINES) {
    throw refundError(400, `refundLineItems must contain ${min} to ${MAX_LINES} items`, "refundLineItems");
  }
  const seen = new Set<string>();
  return raw.map((entry, i) => {
    const prefix = `refundLineItems[${i}]`;
    const item = asObject(entry, prefix);
    checkKnownKeys(item, ["lineItemId", "quantity", "restockType", "locationId"], prefix);
    const lineItemId = resourceId(item.lineItemId, "LineItem", `${prefix}.lineItemId`);
    if (seen.has(lineItemId)) {
      throw refundError(400, `${prefix}.lineItemId is duplicated: combine quantities into one entry`, `${prefix}.lineItemId`);
    }
    seen.add(lineItemId);
    const quantity = item.quantity;
    if (typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
      throw refundError(400, `${prefix}.quantity must be a whole number from 1 to ${MAX_QUANTITY}`, `${prefix}.quantity`);
    }
    let restockType: RefundRestockType = "NO_RESTOCK";
    if (item.restockType !== undefined) {
      if (typeof item.restockType !== "string" || !(RESTOCK_TYPES as readonly string[]).includes(item.restockType)) {
        throw refundError(400, `${prefix}.restockType must be one of ${RESTOCK_TYPES.join(", ")}`, `${prefix}.restockType`);
      }
      restockType = item.restockType as RefundRestockType;
    }
    let locationId: string | null = null;
    if (item.locationId !== undefined && item.locationId !== null) {
      locationId = resourceId(item.locationId, "Location", `${prefix}.locationId`);
    }
    return { lineItemId, quantity, restockType, locationId };
  });
}

function parseShipping(raw: unknown, prefix = "shipping"): RefundShippingInput {
  const input = asObject(raw, prefix);
  checkKnownKeys(input, ["fullRefund", "amount", "amountMinor"], prefix);
  const out: RefundShippingInput = {};
  if (input.fullRefund !== undefined) {
    if (typeof input.fullRefund !== "boolean") throw refundError(400, `${prefix}.fullRefund must be true or false`, `${prefix}.fullRefund`);
    out.fullRefund = input.fullRefund;
  }
  if (input.amount !== undefined) {
    out.amount = parseDecimalSyntax(input.amount, `${prefix}.amount`, true);
  }
  if (input.amountMinor !== undefined) {
    if (typeof input.amountMinor !== "number" || !Number.isSafeInteger(input.amountMinor) || input.amountMinor < 0) {
      throw refundError(400, `${prefix}.amountMinor must be a whole number of at least 0`, `${prefix}.amountMinor`);
    }
    out.amountMinor = input.amountMinor;
  }
  if (out.amount !== undefined && out.amountMinor !== undefined) {
    throw refundError(400, `${prefix} cannot specify both amount and amountMinor`, prefix);
  }
  if (out.fullRefund === true && (out.amount !== undefined || out.amountMinor !== undefined)) {
    throw refundError(400, `${prefix} cannot combine fullRefund: true with amount or amountMinor`, prefix);
  }
  return out;
}

function parseTransactions(raw: unknown): RefundTransactionInput[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_TRANSACTIONS) {
    throw refundError(400, `transactions must contain 1 to ${MAX_TRANSACTIONS} entries`, "transactions");
  }
  return raw.map((entry, i) => {
    const prefix = `transactions[${i}]`;
    const item = asObject(entry, prefix);
    checkKnownKeys(item, ["amount", "amountMinor", "kind", "gateway", "parentId", "orderId"], prefix);
    const hasAmount = item.amount !== undefined;
    const hasMinor = item.amountMinor !== undefined;
    if (hasAmount === hasMinor) {
      throw refundError(400, `${prefix} must specify exactly one of amount or amountMinor`, prefix);
    }
    const out: RefundTransactionInput = {};
    if (item.orderId !== undefined) out.orderId = resourceId(item.orderId, "Order", `${prefix}.orderId`);
    if (hasAmount) {
      out.amount = parseDecimalSyntax(item.amount, `${prefix}.amount`, false);
    } else {
      if (typeof item.amountMinor !== "number" || !Number.isSafeInteger(item.amountMinor) || item.amountMinor < 1) {
        throw refundError(400, `${prefix}.amountMinor must be a whole number of at least 1`, `${prefix}.amountMinor`);
      }
      out.amountMinor = item.amountMinor;
    }
    if (item.kind !== undefined) {
      if (item.kind !== "REFUND") throw refundError(400, `${prefix}.kind must be REFUND`, `${prefix}.kind`);
      out.kind = "REFUND";
    }
    if (item.gateway !== undefined) {
      if (typeof item.gateway !== "string" || !item.gateway.trim() || item.gateway.length > 100 || item.gateway.includes("\0")) {
        throw refundError(400, `${prefix}.gateway must be non-empty text of at most 100 characters`, `${prefix}.gateway`);
      }
      out.gateway = item.gateway.trim();
    }
    if (item.parentId !== undefined) {
      if (typeof item.parentId !== "string" || !item.parentId.trim() || item.parentId.length > 200 || item.parentId.includes("\0")) {
        throw refundError(400, `${prefix}.parentId must be non-empty text of at most 200 characters`, `${prefix}.parentId`);
      }
      out.parentId = item.parentId.trim();
    }
    return out;
  });
}

function parseReason(value: unknown): string {
  if (typeof value !== "string" || value.includes("\0") || !value.trim()) {
    throw refundError(400, "reason is required: say why the money goes back", "reason");
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_NOTE) throw refundError(400, `reason may be at most ${MAX_NOTE} characters`, "reason");
  return trimmed;
}

function parseNote(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || value.includes("\0")) {
    throw refundError(400, `note must be text of at most ${MAX_NOTE} characters`, "note");
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_NOTE) throw refundError(400, `note may be at most ${MAX_NOTE} characters`, "note");
  return trimmed || null;
}

/** Parses POST /orders/:idOrNumber/refunds JSON body (both legacy amount-only and Shopify RefundInput). */
export function parseRefundBody(body: unknown): ParsedRefundBody {
  const raw = asObject(body, "body");
  checkKnownKeys(raw, [...LANDED_FIELDS, "orderId", "amountMinor", "reason", "refundLineItems", "shipping", "note", "notify", "currency", "transactions"]);

  const hasLegacyAmount = raw.amountMinor !== undefined;
  const hasShopify = raw.refundLineItems !== undefined || raw.shipping !== undefined || raw.transactions !== undefined;
  if (hasLegacyAmount && (raw.shipping !== undefined || raw.transactions !== undefined)) {
    throw refundError(400, "cannot combine amountMinor with shipping or transactions", "amountMinor");
  }
  if (!hasLegacyAmount && !hasShopify) {
    throw refundError(400, "provide amountMinor, refundLineItems, shipping, or transactions");
  }

  const out: ParsedRefundBody = {};
  for (const field of LANDED_FIELDS) {
    const value = raw[field];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw refundError(400, `${field} must be a non-negative integer in minor units`, field);
    }
    out[field] = value;
  }
  if (raw.orderId !== undefined) out.orderId = resourceId(raw.orderId, "Order", "orderId");
  if (raw.reason !== undefined) out.reason = parseReason(raw.reason);
  if (raw.note !== undefined) out.note = parseNote(raw.note);
  if (raw.notify !== undefined) {
    if (typeof raw.notify !== "boolean") throw refundError(400, "notify must be true or false", "notify");
    out.notify = raw.notify;
  }
  if (raw.currency !== undefined) {
    if (typeof raw.currency !== "string" || !CURRENCY_RE.test(raw.currency.trim())) {
      throw refundError(400, "currency must be a 3-letter ISO currency code", "currency");
    }
    out.currency = raw.currency.trim().toUpperCase();
  }

  if (hasLegacyAmount) {
    if (typeof raw.amountMinor !== "number" || !Number.isSafeInteger(raw.amountMinor) || raw.amountMinor < 1) {
      throw refundError(400, "amountMinor must be a whole number of at least 1 (minor units, such as cents)", "amountMinor");
    }
    const lines = raw.refundLineItems === undefined ? [] : parseRefundLineItems(raw.refundLineItems, { allowEmpty: true });
    if (lines.length) {
      out.refundLineItems = lines;
      out.transactions = [{ amountMinor: raw.amountMinor }];
    } else {
      out.amountMinor = raw.amountMinor;
    }
    if (!out.reason && !out.note) {
      throw refundError(400, "reason is required: say why the money goes back", "reason");
    }
    return out;
  }

  if (raw.refundLineItems !== undefined) out.refundLineItems = parseRefundLineItems(raw.refundLineItems, { allowEmpty: false });
  if (raw.shipping !== undefined) out.shipping = parseShipping(raw.shipping);
  if (raw.transactions !== undefined) out.transactions = parseTransactions(raw.transactions);
  return out;
}

/** Parses POST /orders/:idOrNumber/refunds/suggest JSON body. */
export function parseSuggestBody(body: unknown): SuggestRefundInput {
  const raw = asObject(body, "body");
  checkKnownKeys(raw, ["refundLineItems", "shipping", "refundShipping", "shippingAmount", "shippingAmountMinor"]);
  const out: SuggestRefundInput = {};
  if (raw.refundLineItems !== undefined) out.refundLineItems = parseRefundLineItems(raw.refundLineItems, { allowEmpty: true });
  const hasFlatShipping = raw.refundShipping !== undefined || raw.shippingAmount !== undefined || raw.shippingAmountMinor !== undefined;
  if (raw.shipping !== undefined && hasFlatShipping) {
    throw refundError(400, "cannot combine shipping with refundShipping, shippingAmount, or shippingAmountMinor", "shipping");
  }
  if (raw.shipping !== undefined) {
    out.shipping = parseShipping(raw.shipping);
  } else if (hasFlatShipping) {
    const shipping: RefundShippingInput = {};
    if (raw.refundShipping !== undefined) {
      if (typeof raw.refundShipping !== "boolean") throw refundError(400, "refundShipping must be true or false", "refundShipping");
      shipping.fullRefund = raw.refundShipping;
    }
    if (raw.shippingAmount !== undefined) {
      shipping.amount = parseDecimalSyntax(raw.shippingAmount, "shippingAmount", true);
    }
    if (raw.shippingAmountMinor !== undefined) {
      if (typeof raw.shippingAmountMinor !== "number" || !Number.isSafeInteger(raw.shippingAmountMinor) || raw.shippingAmountMinor < 0) {
        throw refundError(400, "shippingAmountMinor must be a whole number of at least 0", "shippingAmountMinor");
      }
      shipping.amountMinor = raw.shippingAmountMinor;
    }
    if (shipping.amount !== undefined && shipping.amountMinor !== undefined) {
      throw refundError(400, "cannot specify both shippingAmount and shippingAmountMinor", "shippingAmount");
    }
    if (shipping.fullRefund === true && (shipping.amount !== undefined || shipping.amountMinor !== undefined)) {
      throw refundError(400, "cannot combine refundShipping: true with shippingAmount or shippingAmountMinor", "refundShipping");
    }
    out.shipping = shipping;
  }
  return out;
}

/** Parses GET /orders/:idOrNumber/refunds/suggest query params. */
export function parseSuggestQuery(searchParams: URLSearchParams): SuggestRefundInput {
  const raw: Record<string, string> = {};
  for (const [k, v] of searchParams.entries()) raw[k] = v;
  checkKnownKeys(raw, ["refundShipping", "shippingAmount", "shippingAmountMinor"]);
  const shipping: RefundShippingInput = {};
  let hasAny = false;
  if (raw.refundShipping !== undefined) {
    hasAny = true;
    if (raw.refundShipping === "true") shipping.fullRefund = true;
    else if (raw.refundShipping === "false") shipping.fullRefund = false;
    else throw refundError(400, "refundShipping must be true or false", "refundShipping");
  }
  if (raw.shippingAmount !== undefined) {
    hasAny = true;
    shipping.amount = parseDecimalSyntax(raw.shippingAmount, "shippingAmount", true);
  }
  if (raw.shippingAmountMinor !== undefined) {
    hasAny = true;
    if (!/^\d+$/.test(raw.shippingAmountMinor) || !Number.isSafeInteger(Number(raw.shippingAmountMinor))) {
      throw refundError(400, "shippingAmountMinor must be a whole number of at least 0", "shippingAmountMinor");
    }
    shipping.amountMinor = Number(raw.shippingAmountMinor);
  }
  if (shipping.amount !== undefined && shipping.amountMinor !== undefined) {
    throw refundError(400, "cannot specify both shippingAmount and shippingAmountMinor", "shippingAmount");
  }
  if (shipping.fullRefund === true && (shipping.amount !== undefined || shipping.amountMinor !== undefined)) {
    throw refundError(400, "cannot combine refundShipping=true with shippingAmount or shippingAmountMinor", "refundShipping");
  }
  return hasAny ? { shipping } : {};
}

export const isShopifyRefundInput = (input: Pick<ParsedRefundBody, "refundLineItems" | "shipping" | "transactions">): boolean =>
  input.refundLineItems !== undefined || input.shipping !== undefined || input.transactions !== undefined;

export const effectiveNoteOf = (input: Pick<ParsedRefundBody, "reason" | "note">): string | null =>
  input.note !== undefined ? (input.note ?? input.reason ?? null) : (input.reason ?? null);

// ---- pure math ------------------------------------------------------------------------------------------------------

/** `units` of the `left` units of a line worth `whole`, of which `given` is already refunded: their share of what is left (all of it for the last units). */
function leftShare(whole: bigint, given: bigint, units: number, left: bigint): bigint {
  const rest = positiveMinor(subtractMinor(whole, given));
  return left > 0n ? share(rest, BigInt(units) < left ? BigInt(units) : left, left) : 0n;
}

/** Half-up integer ratio: floor((total * n / denom) + 0.5). Used cumulatively so partial refunds have zero cent drift. */
export function share(total: bigint, n: bigint, denom: bigint): bigint {
  if (denom <= 0n || n <= 0n) return 0n;
  return (total * n * 2n + denom) / (2n * denom);
}

export type LineCalcInput = {
  lineItemId: string;
  quantity: number;
  restockType: RefundRestockType;
  locationId: string | null;
  restockable: boolean;
  placedQuantity: number;
  unitPriceMinor: bigint;
  discountMinor: bigint;
  taxMinor: bigint;
  alreadyRefundedQty: number;
  /**
   * An imported order's line only (src/orders/refund.ts): the merchandise (as its refunds stated it) and the tax its refunds already gave back.
   * Its units left then share what is left of each, so its last units take exactly the rest; without it a line's units share its value and its
   * tax by quantity, cumulatively.
   */
  alreadyRefunded?: { amount: bigint; tax: bigint };
};

export type CalculatedLine = {
  lineItemId: string;
  quantity: number;
  restockType: RefundRestockType;
  locationId: string | null;
  subtotalMinor: bigint;
  taxMinor: bigint;
  restockable: boolean;
};

export type RefundMathInput = {
  currency: string;
  subtotalMinor: bigint;
  discountMinor: bigint;
  shippingMinor: bigint;
  taxMinor: bigint;
  shippingTaxMinor?: bigint | null;
  capturedMinor: bigint;
  refundedMinor: bigint;
  pendingRefundsMinor: bigint;
  alreadyRefundedShippingMinor: bigint;
  alreadyRefundedTaxMinor: bigint;
  alreadyRefundedLineSubtotalsMinor: bigint;
  sumOrderLinesTaxMinor: bigint;
  lines: LineCalcInput[];
  shipping?: RefundShippingInput;
  transactions?: RefundTransactionInput[];
  /** After this refund no unit of any line is left to refund: it takes the merchandise tax no earlier refund gave back, whichever way each was shared. */
  completesMerchandise?: boolean;
};

export type RefundMathResult = {
  lines: CalculatedLine[];
  subtotalMinor: bigint;
  shippingMinor: bigint;
  shippingTaxMinor: bigint;
  maxShippingMinor: bigint;
  totalTaxMinor: bigint;
  calculatedTotalMinor: bigint;
  payableMinor: bigint;
  explicitTransactionsTotalMinor: bigint | null;
  maximumRefundableMinor: bigint;
};

/** Computes line subtotals, shipping refund, tax (line-level or order-level cumulative proration), and totals. */
export function calculateRefundMath(args: RefundMathInput): RefundMathResult {
  const maxRefundableRaw = args.capturedMinor - args.refundedMinor - args.pendingRefundsMinor;
  const maximumRefundableMinor = maxRefundableRaw > 0n ? maxRefundableRaw : 0n;
  const maxShippingMinor = args.shippingMinor > args.alreadyRefundedShippingMinor
    ? args.shippingMinor - args.alreadyRefundedShippingMinor
    : 0n;

  let shippingMinor = 0n;
  if (args.shipping) {
    if (args.shipping.fullRefund === true) {
      shippingMinor = maxShippingMinor;
    } else if (args.shipping.amount !== undefined) {
      shippingMinor = parseDecimalMinor(args.shipping.amount, args.currency, "shipping.amount", { allowZero: true });
    } else if (args.shipping.amountMinor !== undefined) {
      shippingMinor = BigInt(args.shipping.amountMinor);
    }
  }
  if (shippingMinor > maxShippingMinor) {
    throw refundError(409, `only ${maxShippingMinor} (minor units) of shipping is left to refund, not ${shippingMinor}`, "shipping");
  }

  const explicitTransactionsTotalMinor = args.transactions
    ? args.transactions.reduce((sum, tx, i) => sum + transactionMinor(tx, args.currency, i), 0n)
    : null;

  const calculatedLines: CalculatedLine[] = args.lines.map((l) => {
    const prevQty = BigInt(l.alreadyRefundedQty);
    const nextQty = prevQty + BigInt(l.quantity);
    const placedQty = BigInt(l.placedQuantity);
    const lineNet = l.unitPriceMinor * placedQty - l.discountMinor;
    const subtotalMinor = l.alreadyRefunded ? leftShare(lineNet, l.alreadyRefunded.amount, l.quantity, subtractMinor(placedQty, prevQty))
      : share(lineNet, nextQty, placedQty) - share(lineNet, prevQty, placedQty);
    return {
      lineItemId: l.lineItemId,
      quantity: l.quantity,
      restockType: l.restockType,
      locationId: l.locationId,
      subtotalMinor: subtotalMinor > 0n ? subtotalMinor : 0n,
      taxMinor: 0n,
      restockable: l.restockable,
    };
  });

  let shippingTaxMinor = 0n;
  const remainingOrderTax = args.taxMinor > args.alreadyRefundedTaxMinor ? args.taxMinor - args.alreadyRefundedTaxMinor : 0n;

  if (args.sumOrderLinesTaxMinor > 0n) {
    for (let i = 0; i < args.lines.length; i++) {
      const l = args.lines[i];
      const placedQty = BigInt(l.placedQuantity);
      const prevQty = BigInt(l.alreadyRefundedQty) < placedQty ? BigInt(l.alreadyRefundedQty) : placedQty;
      const nextRaw = BigInt(l.alreadyRefundedQty) + BigInt(l.quantity);
      const nextQty = nextRaw < placedQty ? nextRaw : placedQty;
      calculatedLines[i].taxMinor = l.alreadyRefunded ? leftShare(l.taxMinor, l.alreadyRefunded.tax, l.quantity, subtractMinor(placedQty, prevQty))
        : share(l.taxMinor, nextQty, placedQty) - share(l.taxMinor, prevQty, placedQty);
    }
  } else if (args.taxMinor > 0n) {
    // A checkout can supply the tax on all merchandise without itemizing it.
    const merchandiseTax = args.taxMinor - (args.shippingTaxMinor ?? 0n);
    const netItems = args.subtotalMinor - args.discountMinor;
    let runningBase = args.alreadyRefundedLineSubtotalsMinor;
    for (const line of calculatedLines) {
      const nextBase = runningBase + line.subtotalMinor;
      const prev = runningBase < netItems ? runningBase : netItems;
      const next = nextBase < netItems ? nextBase : netItems;
      line.taxMinor = share(merchandiseTax, next, netItems) - share(merchandiseTax, prev, netItems);
      runningBase = nextBase;
    }
  }

  // Older itemized orders record shipping tax as the remainder after line tax.
  // An old order with only aggregate tax cannot establish a shipping tax charge.
  const shippingTaxTotal = args.shippingTaxMinor ??
    (args.sumOrderLinesTaxMinor > 0n ? args.taxMinor - args.sumOrderLinesTaxMinor : 0n);
  if (shippingTaxTotal > 0n && shippingMinor > 0n) {
    const prev = args.alreadyRefundedShippingMinor;
    shippingTaxMinor = share(shippingTaxTotal, prev + shippingMinor, args.shippingMinor)
      - share(shippingTaxTotal, prev, args.shippingMinor);
  }

  // The refund that takes the last units gives back the rest of the merchandise tax: an earlier refund may have shared the order's tax by value
  // (line tax not known yet) and a later one each line's own, so the two methods together can leave tax behind or take too much. What is left is
  // the order's tax not yet refunded, less the shipping tax that stays with the shipping not refunded after this one.
  // An imported order's lines that know their own tax left (alreadyRefunded) already take exactly it: the order's tax a refund left on no line
  // stays where it is (Codex IMPREV4 #3: an untaxed 3.00 product quoted 3.01).
  const linesKnowTheirTax = args.sumOrderLinesTaxMinor > 0n && args.lines.every((l) => l.alreadyRefunded);
  if (args.completesMerchandise && calculatedLines.length && !linesKnowTheirTax) {
    const shippingTaxLeft = args.shippingMinor > 0n && shippingTaxTotal > 0n
      ? subtractMinor(shippingTaxTotal, share(shippingTaxTotal, sumMinor([args.alreadyRefundedShippingMinor, shippingMinor]), args.shippingMinor)) : 0n;
    const target = positiveMinor(subtractMinor(remainingOrderTax, shippingTaxMinor, shippingTaxLeft));
    let delta = subtractMinor(target, sumMinor(calculatedLines.map(l => l.taxMinor)));
    for (let i = calculatedLines.length - 1; i >= 0 && delta !== 0n; i--) {
      const line = calculatedLines[i];
      const change = delta > 0n ? delta : maxMinor(delta, negateMinor(line.taxMinor));
      line.taxMinor = sumMinor([line.taxMinor, change]);
      delta = subtractMinor(delta, change);
    }
  }

  // Cap total tax at remainingOrderTax (handles any prior unattributed tax refunds safely)
  let sumTax = shippingTaxMinor + calculatedLines.reduce((s, l) => s + l.taxMinor, 0n);
  if (sumTax > remainingOrderTax) {
    let excess = sumTax - remainingOrderTax;
    const trimShip = excess < shippingTaxMinor ? excess : shippingTaxMinor;
    shippingTaxMinor -= trimShip;
    excess -= trimShip;
    for (let i = calculatedLines.length - 1; i >= 0 && excess > 0n; i--) {
      const trim = excess < calculatedLines[i].taxMinor ? excess : calculatedLines[i].taxMinor;
      calculatedLines[i].taxMinor -= trim;
      excess -= trim;
    }
    sumTax = remainingOrderTax;
  }

  const subtotalMinor = calculatedLines.reduce((s, l) => s + l.subtotalMinor, 0n);
  const totalTaxMinor = sumTax;
  const calculatedTotalMinor = subtotalMinor + shippingMinor + totalTaxMinor;

  return {
    lines: calculatedLines,
    subtotalMinor,
    shippingMinor,
    shippingTaxMinor,
    maxShippingMinor,
    totalTaxMinor,
    calculatedTotalMinor,
    payableMinor: calculatedTotalMinor < maximumRefundableMinor ? calculatedTotalMinor : maximumRefundableMinor,
    explicitTransactionsTotalMinor,
    maximumRefundableMinor,
  };
}

export type TenderGiftSale = {
  transactionId: string;
  giftCardId: string;
  availableMinor: bigint;
  usable: boolean;
};

export type SuggestedTransaction = {
  kind: "REFUND";
  gateway: "gift_card" | "store_credit" | PaymentProviderId | "replacement_gift_card";
  parentTransactionId: string | null;
  giftCardId?: string;
  amountMinor: string;
  maximumRefundableMinor: string;
};

/** One requested transaction's amount in minor units. */
export const transactionMinor = (tx: RefundTransactionInput, currency: string, index: number): bigint => tx.amount !== undefined
  ? parseDecimalMinor(tx.amount, currency, `transactions[${index}].amount`, { allowZero: false })
  : BigInt(tx.amountMinor!);

const GATEWAYS = new Set<string>([
  "gift_card", "store_credit", "stripe", "braintree", "paypal", "adyen", "nmi", "authorizenet", "replacement_gift_card",
]);

/**
 * Checks the transactions that name a tender (Shopify OrderTransactionInput `gateway`, `parentId`) against `plan`, the allocation the refund will
 * make (computeSuggestedTransactions). The engine pays back in one fixed order, so a transaction it cannot honour is refused: an unknown gateway or a
 * parent that is not a payment this refund can go back to is a 400, a tender or amount that differs from the allocation a 409. A transaction that
 * names neither is not checked.
 */
export function checkRequestedTenders(transactions: RefundTransactionInput[], plan: SuggestedTransaction[], currency: string): void {
  const taken = new Set<number>();
  const offered = plan.map((p) => `${p.amountMinor} to ${p.gateway}${p.parentTransactionId ? ` (parentId ${p.parentTransactionId})` : ""}`).join(", ") || "nothing";
  // Reserve named payments before gateway-only requests can take an equal-valued leg.
  const indexed = transactions.map((tx, i) => ({ tx, i }));
  indexed.sort((a, b) => Number(b.tx.parentId !== undefined) - Number(a.tx.parentId !== undefined));
  indexed.forEach(({ tx, i }) => {
    if (tx.gateway === undefined && tx.parentId === undefined) return;
    const prefix = `transactions[${i}]`;
    if (tx.gateway !== undefined && !GATEWAYS.has(tx.gateway)) {
      throw refundError(400, `${prefix}.gateway must be one of ${[...GATEWAYS].join(", ")}`, `${prefix}.gateway`);
    }
    const parent = tx.parentId === undefined ? undefined : inboundGid(tx.parentId).replace(/^gid:\/\/shopify\/OrderTransaction\//, "").toLowerCase();
    if (parent !== undefined && !plan.some((p) => p.parentTransactionId === parent)) {
      throw refundError(400, `${prefix}.parentId is not a payment this refund can go back to (this refund goes back as: ${offered})`, `${prefix}.parentId`);
    }
    const amount = transactionMinor(tx, currency, i);
    const match = plan.findIndex((p, k) => !taken.has(k) && (tx.gateway === undefined || p.gateway === tx.gateway)
      && (parent === undefined || p.parentTransactionId === parent) && BigInt(p.amountMinor) === amount);
    if (match < 0) {
      throw refundError(409, `${prefix} does not match how this refund is paid back: ${offered}. Send those transactions, or leave gateway and parentId out`,
        tx.gateway !== undefined ? `${prefix}.gateway` : `${prefix}.parentId`);
    }
    taken.add(match);
  });
}

/** Computes suggested refund transactions in exact tender allocation order: active gift cards -> store credit -> payment legs -> replacement gift card. */
export async function computeSuggestedTransactions(
  amountMinor: bigint,
  giftSales: TenderGiftSale[],
  allocatePayments: (amount: bigint) => Promise<readonly { transactionId: string | null; gateway: PaymentProviderId; amountMinor: bigint; roomMinor: bigint }[]>,
  storeCredit: { transactionId: string | null; availableMinor: bigint; usable: boolean } | null = null,
): Promise<SuggestedTransaction[]> {
  if (amountMinor <= 0n) return [];
  let remaining = amountMinor;
  const out: SuggestedTransaction[] = [];
  const unusable: TenderGiftSale[] = [];

  for (const sale of giftSales) {
    if (sale.availableMinor <= 0n) continue;
    if (!sale.usable) {
      unusable.push(sale);
      continue;
    }
    const take = remaining < sale.availableMinor ? remaining : sale.availableMinor;
    if (take <= 0n) continue;
    remaining = subtractMinor(remaining, take);
    out.push({
      kind: "REFUND",
      gateway: "gift_card",
      parentTransactionId: sale.transactionId,
      giftCardId: sale.giftCardId,
      amountMinor: String(take),
      maximumRefundableMinor: String(sale.availableMinor),
    });
  }

  if (remaining > 0n && storeCredit?.usable && storeCredit.availableMinor > 0n) {
    const take = remaining < storeCredit.availableMinor ? remaining : storeCredit.availableMinor;
    if (take > 0n) {
      remaining = subtractMinor(remaining, take);
      out.push({
        kind: "REFUND",
        gateway: "store_credit",
        parentTransactionId: storeCredit.transactionId,
        amountMinor: String(take),
        maximumRefundableMinor: String(storeCredit.availableMinor),
      });
    }
  }

  if (remaining > 0n) {
    for (const leg of await allocatePayments(remaining)) {
      out.push({
        kind: "REFUND",
        gateway: leg.gateway,
        parentTransactionId: leg.transactionId,
        amountMinor: String(leg.amountMinor),
        maximumRefundableMinor: String(leg.roomMinor),
      });
      remaining = subtractMinor(remaining, leg.amountMinor);
    }
    if (remaining > 0n && unusable.length > 0) {
      const unusableMax = unusable.reduce((s, u) => s + u.availableMinor, 0n);
      const take = remaining < unusableMax ? remaining : unusableMax;
      if (take > 0n) {
        out.push({
          kind: "REFUND",
          gateway: "replacement_gift_card",
          parentTransactionId: unusable[0].transactionId,
          amountMinor: String(take),
          maximumRefundableMinor: String(unusableMax),
        });
      }
    }
  }

  return out;
}

/**
 * Distributes shippingMinor and taxMinor across the cm__refunds rows created for one request so every row satisfies
 * `shippingMinor + taxMinor <= amountMinor` and the sums equal the request's capped shippingMinor and taxMinor.
 */
export function distributeShippingAndTax(
  rowAmounts: bigint[],
  shippingMinor: bigint,
  taxMinor: bigint,
): { shippingMinor: bigint; taxMinor: bigint }[] {
  const totalAmount = rowAmounts.reduce((s, a) => s + a, 0n);
  let remShip = shippingMinor < totalAmount ? shippingMinor : totalAmount;
  const capForTax = totalAmount - remShip;
  let remTax = taxMinor < capForTax ? taxMinor : capForTax;
  return rowAmounts.map((amount) => {
    let cap = amount;
    const s = remShip < cap ? remShip : cap;
    remShip -= s;
    cap -= s;
    const t = remTax < cap ? remTax : cap;
    remTax -= t;
    return { shippingMinor: s, taxMinor: t };
  });
}

export function returnedLineShare(currency: string, amount: bigint, line: LineCalcInput) {
  const through = (units: number) => allocate(money(amount, currency), [BigInt(units), BigInt(line.placedQuantity - units)])[0];
  return subtractMinor(through(line.alreadyRefundedQty + line.quantity), through(line.alreadyRefundedQty));
}

export function splitRefundRows(amounts: bigint[], shipping: bigint, tax: bigint, landed: LandedCostComponents) {
  const left = { dutyMinor: landed.dutyMinor, importTaxMinor: landed.importTaxMinor, customsFeeMinor: landed.customsFeeMinor };
  const rows = distributeShippingAndTax(amounts, shipping, tax).map((row, i) => {
    let room = subtractMinor(amounts[i], row.shippingMinor, row.taxMinor);
    const split = { ...row, ...left };
    for (const field of LANDED_FIELDS) {
      split[field] = minMinor(room, left[field]);
      left[field] = subtractMinor(left[field], split[field]);
      room = subtractMinor(room, split[field]);
    }
    return split;
  });
  if (LANDED_FIELDS.some(field => left[field] > 0n)) throw refundError(409, "Refund components exceed the refund amount", "amountMinor");
  return rows;
}
