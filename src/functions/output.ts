// Strict validator for Shopify Discount Function outputs (`cart.lines.discounts.generate.run`,
// `CartLinesDiscountsGenerateRunResult`) and exact BigInt decimal-to-minor-unit conversion.
import { fractionDigits, inboundGid } from "../format.ts";
import type { PaymentPlacement } from "../checkout/payment-methods.ts";
import type { Attribute, FunctionDiscountClass } from "../db/schema.ts";
import { SHOPIFY_IMAGE_ORIGIN } from "../catalog/shopify-images.ts";
import { minorAsNumber, multiplyMinor, sumMinor } from "../money/money.ts";

export type ProductDiscountSelectionStrategy = "FIRST" | "MAXIMUM" | "ALL";
export type OrderDiscountSelectionStrategy = "FIRST" | "MAXIMUM";

export type ProductDiscountValue =
  | { kind: "percentage"; value: number; basisPoints: number }
  | { kind: "fixedAmount"; amount: string; appliesToEachItem: boolean };

export type OrderDiscountValue =
  | { kind: "percentage"; value: number; basisPoints: number }
  | { kind: "fixedAmount"; amount: string };

export type ProductDiscountCandidate = {
  message: string | null;
  targets: { cartLine: { id: string; quantity: number | null } }[];
  value: ProductDiscountValue;
  associatedDiscountCode: { code: string } | null;
};

export type OrderMinimumSubtotalCondition = {
  minimumAmount: string;
  excludedCartLineIds: string[];
};

export type OrderDiscountCandidate = {
  message: string | null;
  targets: { orderSubtotal: { excludedCartLineIds: string[] } }[];
  value: OrderDiscountValue;
  associatedDiscountCode: { code: string } | null;
  conditions: { orderMinimumSubtotal: OrderMinimumSubtotalCondition }[];
};

export type ValidatedCartOperation =
  | { kind: "productDiscountsAdd"; selectionStrategy: ProductDiscountSelectionStrategy; candidates: ProductDiscountCandidate[] }
  | { kind: "orderDiscountsAdd"; selectionStrategy: OrderDiscountSelectionStrategy; candidates: OrderDiscountCandidate[] };

export type ValidatedRunResult = {
  operations: ValidatedCartOperation[];
};

export type ValidateOutputResult =
  | { ok: true; result: ValidatedRunResult; raw: Record<string, unknown> }
  | { ok: false; errorCode: "INVALID_OUTPUT"; message: string };

const NON_NEGATIVE_DECIMAL = /^(?:\d+(?:\.\d+)?|\.\d+)$/;
const MAX_DECIMAL_INTEGER_DIGITS = 15;
const MAX_MESSAGE_LENGTH = 255;

const PRODUCT_STRATEGIES = new Set<string>(["FIRST", "MAXIMUM", "ALL"]);
const ORDER_STRATEGIES = new Set<string>(["FIRST", "MAXIMUM"]);

const ROOT_KEYS = new Set(["operations"]);
const OPERATION_KEYS = new Set(["productDiscountsAdd", "orderDiscountsAdd"]);
const ADD_OP_KEYS = new Set(["selectionStrategy", "candidates"]);
const PRODUCT_CANDIDATE_KEYS = new Set(["message", "targets", "value", "associatedDiscountCode"]);
const ORDER_CANDIDATE_KEYS = new Set(["message", "targets", "value", "associatedDiscountCode", "conditions"]);
const PRODUCT_TARGET_KEYS = new Set(["cartLine"]);
const CART_LINE_KEYS = new Set(["id", "quantity"]);
const ORDER_TARGET_KEYS = new Set(["orderSubtotal"]);
const ORDER_SUBTOTAL_KEYS = new Set(["excludedCartLineIds"]);
const VALUE_KEYS = new Set(["percentage", "fixedAmount"]);
const PERCENTAGE_KEYS = new Set(["value"]);
const PRODUCT_FIXED_AMOUNT_KEYS = new Set(["amount", "appliesToEachItem"]);
const ORDER_FIXED_AMOUNT_KEYS = new Set(["amount"]);
const ASSOCIATED_CODE_KEYS = new Set(["code"]);
const CONDITION_KEYS = new Set(["orderMinimumSubtotal"]);
const ORDER_MIN_SUBTOTAL_KEYS = new Set(["minimumAmount", "targetType", "excludedCartLineIds"]);

/**
 * Converts a non-negative decimal money string into exact minor units as a BigInt,
 * using the engine's currency fraction digits and half-up rounding when extra
 * fractional digits are present. Throws RangeError on negative or invalid inputs.
 */
export function decimalToMinor(amount: string, currency: string): bigint {
  if (typeof amount !== "string" || !NON_NEGATIVE_DECIMAL.test(amount)) {
    throw new RangeError(`Invalid non-negative decimal amount: ${String(amount)}`);
  }
  if (typeof currency !== "string" || !/^[A-Za-z]{3}$/.test(currency)) {
    throw new RangeError(`Invalid currency code: ${String(currency)}`);
  }
  return decimalToUnits(amount, fractionDigits(currency));
}

function decimalToUnits(amount: string, digits: number): bigint {
  const dot = amount.indexOf(".");
  const rawWhole = dot === -1 ? amount : amount.slice(0, dot);
  const rawFrac = dot === -1 ? "" : amount.slice(dot + 1);
  const whole = rawWhole === "" ? "0" : rawWhole;

  if (rawFrac.length <= digits) {
    const padded = rawFrac.padEnd(digits, "0");
    return BigInt(whole + padded);
  }

  const kept = rawFrac.slice(0, digits);
  const nextDigit = rawFrac.charCodeAt(digits) - 48;
  const base = BigInt(whole + kept);
  return nextDigit >= 5 ? base + 1n : base;
}

class OutputValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OutputValidationError";
  }
}

function fail(message: string): never {
  throw new OutputValidationError(message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function expectObject(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(value)) fail(`${path} must be an object`);
  return value;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, path: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      fail(`${path} contains unknown key "${key}"`);
    }
  }
}

export function numberToDecimalString(n: number): string {
  if (n === 0) return "0";
  const str = n.toString();
  if (!str.includes("e") && !str.includes("E")) return str;
  const [mantissa, expStr] = str.toLowerCase().split("e");
  const exp = Number(expStr);
  const [intPart, fracPart = ""] = mantissa.split(".");
  const digits = intPart + fracPart;
  const decimalPos = intPart.length + exp;
  if (decimalPos <= 0) {
    return `0.${"0".repeat(-decimalPos)}${digits}`;
  }
  if (decimalPos >= digits.length) {
    return `${digits}${"0".repeat(decimalPos - digits.length)}`;
  }
  return `${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
}

function assertBoundedDecimal(decimalStr: string, path: string): void {
  const dot = decimalStr.indexOf(".");
  const rawInt = dot === -1 ? decimalStr : decimalStr.slice(0, dot);
  const trimmedInt = rawInt.replace(/^0+/, "");
  if (trimmedInt.length > MAX_DECIMAL_INTEGER_DIGITS) {
    fail(`${path} exceeds maximum supported monetary amount`);
  }
}

function parseNonNegativeDecimal(value: unknown, path: string): string {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) {
      fail(`${path} must be a finite non-negative number or decimal string`);
    }
    const str = numberToDecimalString(value);
    assertBoundedDecimal(str, path);
    return str;
  }
  if (typeof value === "string") {
    if (!NON_NEGATIVE_DECIMAL.test(value)) {
      fail(`${path} must be a non-negative decimal string`);
    }
    assertBoundedDecimal(value, path);
    return value;
  }
  fail(`${path} must be a non-negative number or decimal string`);
}

function parsePercentage(raw: unknown, path: string): { kind: "percentage"; value: number; basisPoints: number } {
  const obj = expectObject(raw, path);
  assertAllowedKeys(obj, PERCENTAGE_KEYS, path);
  if (!("value" in obj) || obj.value === undefined || obj.value === null) {
    fail(`${path}.value is required`);
  }
  let num: number;
  if (typeof obj.value === "number") {
    num = obj.value;
  } else if (typeof obj.value === "string") {
    if (!NON_NEGATIVE_DECIMAL.test(obj.value)) {
      fail(`${path}.value must be a non-negative decimal between 0 and 100`);
    }
    num = Number(obj.value);
  } else {
    fail(`${path}.value must be a number or decimal string`);
  }
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    fail(`${path}.value must be finite and between 0 and 100`);
  }
  const normalized = num === 0 ? 0 : num;
  const basisPoints = Math.min(10_000, Math.max(0, Math.round(normalized * 100)));
  return { kind: "percentage", value: normalized, basisPoints };
}

function parseOptionalMessage(raw: unknown, path: string): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") fail(`${path} must be a string or null`);
  if (raw.length > MAX_MESSAGE_LENGTH) {
    fail(`${path} exceeds maximum length of ${MAX_MESSAGE_LENGTH} characters`);
  }
  return raw;
}

function parseOptionalAssociatedCode(raw: unknown, path: string): { code: string } | null {
  if (raw === undefined || raw === null) return null;
  const obj = expectObject(raw, path);
  assertAllowedKeys(obj, ASSOCIATED_CODE_KEYS, path);
  if (typeof obj.code !== "string" || obj.code.trim().length === 0) {
    fail(`${path}.code must be a non-empty string`);
  }
  return { code: obj.code };
}

function parseNonEmptyStringArray(raw: unknown, path: string): string[] {
  if (!Array.isArray(raw)) fail(`${path} must be an array`);
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (typeof item !== "string" || item.trim().length === 0) {
      fail(`${path}[${i}] must be a non-empty string`);
    }
    out.push(item);
  }
  return out;
}

function parseProductValue(raw: unknown, path: string): ProductDiscountValue {
  const obj = expectObject(raw, path);
  assertAllowedKeys(obj, VALUE_KEYS, path);
  const hasPct = obj.percentage !== undefined && obj.percentage !== null;
  const hasFixed = obj.fixedAmount !== undefined && obj.fixedAmount !== null;
  if (hasPct === hasFixed) {
    fail(`${path} must specify exactly one of "percentage" or "fixedAmount"`);
  }
  if (hasPct) {
    return parsePercentage(obj.percentage, `${path}.percentage`);
  }
  const fixedObj = expectObject(obj.fixedAmount, `${path}.fixedAmount`);
  assertAllowedKeys(fixedObj, PRODUCT_FIXED_AMOUNT_KEYS, `${path}.fixedAmount`);
  const amount = parseNonNegativeDecimal(fixedObj.amount, `${path}.fixedAmount.amount`);
  let appliesToEachItem = false;
  if (fixedObj.appliesToEachItem !== undefined && fixedObj.appliesToEachItem !== null) {
    if (typeof fixedObj.appliesToEachItem !== "boolean") {
      fail(`${path}.fixedAmount.appliesToEachItem must be a boolean or null`);
    }
    appliesToEachItem = fixedObj.appliesToEachItem;
  }
  return { kind: "fixedAmount", amount, appliesToEachItem };
}

function parseOrderValue(raw: unknown, path: string): OrderDiscountValue {
  const obj = expectObject(raw, path);
  assertAllowedKeys(obj, VALUE_KEYS, path);
  const hasPct = obj.percentage !== undefined && obj.percentage !== null;
  const hasFixed = obj.fixedAmount !== undefined && obj.fixedAmount !== null;
  if (hasPct === hasFixed) {
    fail(`${path} must specify exactly one of "percentage" or "fixedAmount"`);
  }
  if (hasPct) {
    return parsePercentage(obj.percentage, `${path}.percentage`);
  }
  const fixedObj = expectObject(obj.fixedAmount, `${path}.fixedAmount`);
  assertAllowedKeys(fixedObj, ORDER_FIXED_AMOUNT_KEYS, `${path}.fixedAmount`);
  const amount = parseNonNegativeDecimal(fixedObj.amount, `${path}.fixedAmount.amount`);
  return { kind: "fixedAmount", amount };
}

function parseProductCandidate(raw: unknown, path: string): ProductDiscountCandidate {
  const obj = expectObject(raw, path);
  assertAllowedKeys(obj, PRODUCT_CANDIDATE_KEYS, path);

  const message = parseOptionalMessage(obj.message, `${path}.message`);
  const associatedDiscountCode = parseOptionalAssociatedCode(
    obj.associatedDiscountCode,
    `${path}.associatedDiscountCode`,
  );

  if (!Array.isArray(obj.targets) || obj.targets.length === 0) {
    fail(`${path}.targets must be a non-empty array`);
  }
  const targets: { cartLine: { id: string; quantity: number | null } }[] = [];
  for (let i = 0; i < obj.targets.length; i++) {
    const tPath = `${path}.targets[${i}]`;
    const targetObj = expectObject(obj.targets[i], tPath);
    assertAllowedKeys(targetObj, PRODUCT_TARGET_KEYS, tPath);
    if (targetObj.cartLine === undefined || targetObj.cartLine === null) {
      fail(`${tPath}.cartLine is required`);
    }
    const clPath = `${tPath}.cartLine`;
    const cl = expectObject(targetObj.cartLine, clPath);
    assertAllowedKeys(cl, CART_LINE_KEYS, clPath);
    if (typeof cl.id !== "string" || cl.id.trim().length === 0) {
      fail(`${clPath}.id must be a non-empty string`);
    }
    let quantity: number | null = null;
    if (cl.quantity !== undefined && cl.quantity !== null) {
      if (typeof cl.quantity !== "number" || !Number.isSafeInteger(cl.quantity) || cl.quantity < 1) {
        fail(`${clPath}.quantity must be a positive safe integer or null`);
      }
      quantity = cl.quantity;
    }
    targets.push({ cartLine: { id: cl.id, quantity } });
  }

  const value = parseProductValue(obj.value, `${path}.value`);
  return { message, targets, value, associatedDiscountCode };
}

function parseOrderConditions(
  raw: unknown,
  path: string,
): { orderMinimumSubtotal: OrderMinimumSubtotalCondition }[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) fail(`${path} must be an array`);
  const conditions: { orderMinimumSubtotal: OrderMinimumSubtotalCondition }[] = [];
  for (let i = 0; i < raw.length; i++) {
    const cPath = `${path}[${i}]`;
    const condObj = expectObject(raw[i], cPath);
    assertAllowedKeys(condObj, CONDITION_KEYS, cPath);
    if (condObj.orderMinimumSubtotal === undefined || condObj.orderMinimumSubtotal === null) {
      fail(`${cPath}.orderMinimumSubtotal is required`);
    }
    const minPath = `${cPath}.orderMinimumSubtotal`;
    const minObj = expectObject(condObj.orderMinimumSubtotal, minPath);
    assertAllowedKeys(minObj, ORDER_MIN_SUBTOTAL_KEYS, minPath);
    const minimumAmount = parseNonNegativeDecimal(minObj.minimumAmount, `${minPath}.minimumAmount`);
    // Shopify's OrderMinimumSubtotal has no targetType. Older fixtures sent "ORDER_SUBTOTAL", so tolerate only that.
    if (minObj.targetType !== undefined && minObj.targetType !== "ORDER_SUBTOTAL") {
      fail(`${minPath}.targetType must be "ORDER_SUBTOTAL" when present`);
    }
    const excludedCartLineIds = parseNonEmptyStringArray(
      minObj.excludedCartLineIds,
      `${minPath}.excludedCartLineIds`,
    );
    conditions.push({
      orderMinimumSubtotal: {
        minimumAmount,
        excludedCartLineIds,
      },
    });
  }
  return conditions;
}

function parseOrderCandidate(raw: unknown, path: string): OrderDiscountCandidate {
  const obj = expectObject(raw, path);
  assertAllowedKeys(obj, ORDER_CANDIDATE_KEYS, path);

  const message = parseOptionalMessage(obj.message, `${path}.message`);
  const associatedDiscountCode = parseOptionalAssociatedCode(
    obj.associatedDiscountCode,
    `${path}.associatedDiscountCode`,
  );

  if (!Array.isArray(obj.targets) || obj.targets.length === 0) {
    fail(`${path}.targets must be a non-empty array`);
  }
  const targets: { orderSubtotal: { excludedCartLineIds: string[] } }[] = [];
  for (let i = 0; i < obj.targets.length; i++) {
    const tPath = `${path}.targets[${i}]`;
    const targetObj = expectObject(obj.targets[i], tPath);
    assertAllowedKeys(targetObj, ORDER_TARGET_KEYS, tPath);
    if (targetObj.orderSubtotal === undefined || targetObj.orderSubtotal === null) {
      fail(`${tPath}.orderSubtotal is required`);
    }
    const subPath = `${tPath}.orderSubtotal`;
    const subObj = expectObject(targetObj.orderSubtotal, subPath);
    assertAllowedKeys(subObj, ORDER_SUBTOTAL_KEYS, subPath);
    const excludedCartLineIds = parseNonEmptyStringArray(
      subObj.excludedCartLineIds,
      `${subPath}.excludedCartLineIds`,
    );
    targets.push({ orderSubtotal: { excludedCartLineIds } });
  }

  const value = parseOrderValue(obj.value, `${path}.value`);
  const conditions = parseOrderConditions(obj.conditions, `${path}.conditions`);
  return { message, targets, value, associatedDiscountCode, conditions };
}

function parseOperation(
  raw: unknown,
  path: string,
  allowed: ReadonlySet<FunctionDiscountClass>,
): ValidatedCartOperation {
  const obj = expectObject(raw, path);
  assertAllowedKeys(obj, OPERATION_KEYS, path);

  const hasProduct = obj.productDiscountsAdd !== undefined && obj.productDiscountsAdd !== null;
  const hasOrder = obj.orderDiscountsAdd !== undefined && obj.orderDiscountsAdd !== null;
  if (hasProduct === hasOrder) {
    fail(`${path} must specify exactly one of "productDiscountsAdd" or "orderDiscountsAdd"`);
  }

  if (hasProduct) {
    if (!allowed.has("PRODUCT")) {
      fail(`${path}.productDiscountsAdd is not permitted for this function's discount classes`);
    }
    const opPath = `${path}.productDiscountsAdd`;
    const op = expectObject(obj.productDiscountsAdd, opPath);
    assertAllowedKeys(op, ADD_OP_KEYS, opPath);
    if (typeof op.selectionStrategy !== "string" || !PRODUCT_STRATEGIES.has(op.selectionStrategy)) {
      fail(`${opPath}.selectionStrategy must be one of FIRST, MAXIMUM, or ALL`);
    }
    if (!Array.isArray(op.candidates)) {
      fail(`${opPath}.candidates must be an array`);
    }
    const candidates = op.candidates.map((c, i) => parseProductCandidate(c, `${opPath}.candidates[${i}]`));
    return {
      kind: "productDiscountsAdd",
      selectionStrategy: op.selectionStrategy as ProductDiscountSelectionStrategy,
      candidates,
    };
  }

  if (!allowed.has("ORDER")) {
    fail(`${path}.orderDiscountsAdd is not permitted for this function's discount classes`);
  }
  const opPath = `${path}.orderDiscountsAdd`;
  const op = expectObject(obj.orderDiscountsAdd, opPath);
  assertAllowedKeys(op, ADD_OP_KEYS, opPath);
  if (typeof op.selectionStrategy !== "string" || !ORDER_STRATEGIES.has(op.selectionStrategy)) {
    fail(`${opPath}.selectionStrategy must be one of FIRST or MAXIMUM`);
  }
  if (!Array.isArray(op.candidates)) {
    fail(`${opPath}.candidates must be an array`);
  }
  const candidates = op.candidates.map((c, i) => parseOrderCandidate(c, `${opPath}.candidates[${i}]`));
  return {
    kind: "orderDiscountsAdd",
    selectionStrategy: op.selectionStrategy as OrderDiscountSelectionStrategy,
    candidates,
  };
}

/**
 * Strictly validates raw stdout from a Shopify Discount Function (`cart.lines.discounts.generate.run`).
 * Rejects malformed JSON, unknown keys, out-of-range values, and operations outside `allowedClasses`.
 */
export function validateDiscountFunctionOutput(
  stdout: string,
  allowedClasses: readonly FunctionDiscountClass[],
): ValidateOutputResult {
  return validateOutput(stdout, (root) => {
    const allowed = new Set<FunctionDiscountClass>(allowedClasses);
    const operations = root.operations.map((op, i) => parseOperation(op, `output.operations[${i}]`, allowed));
    const seen = new Set<string>();
    operations.forEach((op, i) => {
      if (seen.has(op.kind)) fail(`output.operations[${i}] repeats "${op.kind}"; each operation kind may appear once`);
      seen.add(op.kind);
    });
    return { operations };
  });
}

type Validated<T> =
  | { ok: true; result: T; raw: Record<string, unknown> }
  | { ok: false; errorCode: "INVALID_OUTPUT"; message: string };

/** Parses stdout as `{ operations: [...] }` and hands the root to `parse`; any failure is INVALID_OUTPUT. */
function validateOutput<T>(stdout: string, parse: (root: { operations: unknown[] }) => T): Validated<T> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    return {
      ok: false,
      errorCode: "INVALID_OUTPUT",
      message: `Output is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  try {
    const root = expectObject(parsed, "output");
    assertAllowedKeys(root, ROOT_KEYS, "output");
    if (!Array.isArray(root.operations)) fail("output.operations must be an array");
    return { ok: true, result: parse(root as { operations: unknown[] }), raw: root };
  } catch (error) {
    return { ok: false, errorCode: "INVALID_OUTPUT", message: error instanceof Error ? error.message : String(error) };
  }
}

// ---- cart.validations.generate.run (CartValidationsGenerateRunResult) ----

export type CartValidationError = { message: string; target: string };

const VALIDATION_OP_KEYS = new Set(["validationAdd"]);
const VALIDATION_ADD_KEYS = new Set(["errors"]);
const VALIDATION_ERROR_KEYS = new Set(["message", "target"]);

// Shopify 2026-10 accepts checkout field targets, not arbitrary JSONPath expressions.
const VALIDATION_ADDRESS_FIELDS = [
  "address1", "address2", "city", "company", "countryCode", "firstName", "lastName", "phone", "provinceCode", "zip",
];
const LOCALIZED_FIELD_KEYS = [
  "SHIPPING_CREDENTIAL_BR", "SHIPPING_CREDENTIAL_CL", "SHIPPING_CREDENTIAL_CN", "SHIPPING_CREDENTIAL_CO",
  "SHIPPING_CREDENTIAL_CR", "SHIPPING_CREDENTIAL_EC", "SHIPPING_CREDENTIAL_ES", "SHIPPING_CREDENTIAL_GT",
  "SHIPPING_CREDENTIAL_ID", "SHIPPING_CREDENTIAL_KR", "SHIPPING_CREDENTIAL_MX", "SHIPPING_CREDENTIAL_MY",
  "SHIPPING_CREDENTIAL_PE", "SHIPPING_CREDENTIAL_PT", "SHIPPING_CREDENTIAL_PY", "SHIPPING_CREDENTIAL_TR",
  "SHIPPING_CREDENTIAL_TW", "SHIPPING_CREDENTIAL_TYPE_CO", "TAX_CREDENTIAL_BR", "TAX_CREDENTIAL_CL",
  "TAX_CREDENTIAL_CO", "TAX_CREDENTIAL_CR", "TAX_CREDENTIAL_EC", "TAX_CREDENTIAL_ES", "TAX_CREDENTIAL_GT",
  "TAX_CREDENTIAL_ID", "TAX_CREDENTIAL_IT", "TAX_CREDENTIAL_MX", "TAX_CREDENTIAL_MY", "TAX_CREDENTIAL_PE",
  "TAX_CREDENTIAL_PT", "TAX_CREDENTIAL_PY", "TAX_CREDENTIAL_TR", "TAX_CREDENTIAL_TYPE_CO",
  "TAX_CREDENTIAL_TYPE_MX", "TAX_CREDENTIAL_USE_MX", "TAX_EMAIL_IT",
];
const VALIDATION_TARGETS = new Set([
  "$.cart", "$.cart.buyerIdentity.email", "$.cart.buyerIdentity.phone", "$.cart.poNumber",
  ...VALIDATION_ADDRESS_FIELDS.map((key) => `$.cart.billingAddress.${key}`),
  ...VALIDATION_ADDRESS_FIELDS.map((key) => `$.cart.deliveryGroups[0].deliveryAddress.${key}`),
  ...LOCALIZED_FIELD_KEYS.map((key) => `$.cart.localizedField.${key}`),
]);

export function validateCartValidationOutput(stdout: string): Validated<CartValidationError[]> {
  return validateOutput(stdout, (root) => {
    const errors: CartValidationError[] = [];
    for (const [index, raw] of root.operations.entries()) {
      const path = `output.operations[${index}]`;
      const operation = expectObject(raw, path);
      assertAllowedKeys(operation, VALIDATION_OP_KEYS, path);
      const add = expectObject(operation.validationAdd, `${path}.validationAdd`);
      assertAllowedKeys(add, VALIDATION_ADD_KEYS, `${path}.validationAdd`);
      const list = add.errors;
      if (!Array.isArray(list)) fail(`${path}.validationAdd.errors must be an array`);
      for (const [i, entry] of list.entries()) {
        const field = `${path}.validationAdd.errors[${i}]`;
        const error = expectObject(entry, field);
        assertAllowedKeys(error, VALIDATION_ERROR_KEYS, field);
        const message = nonEmptyString(error.message, `${field}.message`);
        if (!message.isWellFormed() || message.includes("\0")) fail(`${field}.message contains invalid characters`);
        const target = nonEmptyString(error.target, `${field}.target`);
        if (!VALIDATION_TARGETS.has(target)) fail(`${field}.target is not a supported checkout field`);
        errors.push({ message, target });
      }
    }
    return errors;
  });
}

// ---- cart.delivery-options.discounts.generate.run (CartDeliveryOptionsDiscountsGenerateRunResult) ----

export type DeliveryDiscountTarget = { deliveryOption: { handle: string } } | { deliveryGroup: { id: string } };

export type DeliveryDiscountCandidate = {
  message: string | null;
  targets: DeliveryDiscountTarget[];
  value: OrderDiscountValue;
  associatedDiscountCode: { code: string } | null;
};

export type DeliveryDiscountSelectionStrategy = "ALL" | "FIRST" | "MAXIMUM";

export type ValidatedDeliveryDiscountResult = {
  operations: { selectionStrategy: DeliveryDiscountSelectionStrategy; candidates: DeliveryDiscountCandidate[] }[];
};

const DELIVERY_OPERATION_KEYS = new Set(["deliveryDiscountsAdd"]);
const DELIVERY_STRATEGIES = new Set<string>(["ALL", "FIRST", "MAXIMUM"]);
const DELIVERY_TARGET_KEYS = new Set(["deliveryOption", "deliveryGroup"]);

function nonEmptyString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim().length === 0) fail(`${path} must be a non-empty string`);
  return value;
}

function parseDeliveryTarget(raw: unknown, path: string): DeliveryDiscountTarget {
  const obj = expectObject(raw, path);
  assertAllowedKeys(obj, DELIVERY_TARGET_KEYS, path);
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined && obj[k] !== null);
  if (keys.length !== 1) fail(`${path} must specify exactly one of "deliveryOption" or "deliveryGroup"`);
  if (keys[0] === "deliveryOption") {
    const option = expectObject(obj.deliveryOption, `${path}.deliveryOption`);
    assertAllowedKeys(option, new Set(["handle"]), `${path}.deliveryOption`);
    return { deliveryOption: { handle: nonEmptyString(option.handle, `${path}.deliveryOption.handle`) } };
  }
  const group = expectObject(obj.deliveryGroup, `${path}.deliveryGroup`);
  assertAllowedKeys(group, new Set(["id"]), `${path}.deliveryGroup`);
  return { deliveryGroup: { id: nonEmptyString(group.id, `${path}.deliveryGroup.id`) } };
}

function parseDeliveryCandidate(raw: unknown, path: string): DeliveryDiscountCandidate {
  const obj = expectObject(raw, path);
  assertAllowedKeys(obj, PRODUCT_CANDIDATE_KEYS, path);
  if (!Array.isArray(obj.targets) || obj.targets.length === 0) fail(`${path}.targets must be a non-empty array`);
  return {
    message: parseOptionalMessage(obj.message, `${path}.message`),
    targets: obj.targets.map((t, i) => parseDeliveryTarget(t, `${path}.targets[${i}]`)),
    value: parseOrderValue(obj.value, `${path}.value`),
    associatedDiscountCode: parseOptionalAssociatedCode(obj.associatedDiscountCode, `${path}.associatedDiscountCode`),
  };
}

/** Strictly validates stdout of a `cart.delivery-options.discounts.generate.run` function: `deliveryDiscountsAdd` operations only. */
export function validateDeliveryDiscountOutput(stdout: string): Validated<ValidatedDeliveryDiscountResult> {
  return validateOutput(stdout, (root) => {
    if (root.operations.length > 1) fail("output.operations may hold one deliveryDiscountsAdd operation");
    return {
      operations: root.operations.map((raw, i) => {
        const path = `output.operations[${i}]`;
        const obj = expectObject(raw, path);
        assertAllowedKeys(obj, DELIVERY_OPERATION_KEYS, path);
        const opPath = `${path}.deliveryDiscountsAdd`;
        const op = expectObject(obj.deliveryDiscountsAdd, opPath);
        assertAllowedKeys(op, ADD_OP_KEYS, opPath);
        if (typeof op.selectionStrategy !== "string" || !DELIVERY_STRATEGIES.has(op.selectionStrategy)) {
          fail(`${opPath}.selectionStrategy must be one of ALL, FIRST, or MAXIMUM`);
        }
        if (!Array.isArray(op.candidates)) fail(`${opPath}.candidates must be an array`);
        return {
          selectionStrategy: op.selectionStrategy as DeliveryDiscountSelectionStrategy,
          candidates: op.candidates.map((c, j) => parseDeliveryCandidate(c, `${opPath}.candidates[${j}]`)),
        };
      }),
    };
  });
}

// ---- Delivery and payment method customizations ----

/** One customization operation on the item named by `ref` (a delivery option handle, or a payment method id). */
export type CustomizationOperation =
  | { kind: "hide"; ref: string; placements?: PaymentPlacement[] }
  | { kind: "rename"; ref: string; title: string }
  | { kind: "move"; ref: string; index: number };

type CustomizationShape = {
  ref: string;
  title: string;
  placements?: true;
  offered?: ReadonlySet<string>;
};

const PAYMENT_OPERATIONS = new Map<string, CustomizationOperation["kind"]>([
  ["paymentMethodHide", "hide"], ["paymentMethodRename", "rename"], ["paymentMethodMove", "move"],
]);
const DELIVERY_OPERATIONS = new Map<string, CustomizationOperation["kind"]>([
  ["deliveryOptionHide", "hide"], ["deliveryOptionRename", "rename"], ["deliveryOptionMove", "move"],
]);
const CUSTOMIZATION_KEYS = new Set(["hide", "rename", "move"]);

const MAX_TITLE_LENGTH = 255;

function parseCustomizationOutput(stdout: string, shape: CustomizationShape): Validated<CustomizationOperation[]> {
  const hideKeys = new Set([shape.ref, ...(shape.placements ? ["placements"] : [])]);
  return validateOutput(stdout, (root) =>
    root.operations.map((raw, i): CustomizationOperation => {
      const path = `output.operations[${i}]`;
      const obj = expectObject(raw, path);
      let key: string;
      let kind: CustomizationOperation["kind"];
      if (shape.offered) {
        const keys = Object.keys(obj);
        const payment = shape.ref === "paymentMethodId";
        const api = payment ? "payment" : "delivery";
        if (keys.length !== 1) fail(`${path} must specify exactly one ${api} operation`);
        key = keys[0];
        const operation = (payment ? PAYMENT_OPERATIONS : DELIVERY_OPERATIONS).get(key);
        if (!operation) fail(`${path} contains unsupported ${api} operation "${key}"`);
        kind = operation;
      } else {
        assertAllowedKeys(obj, CUSTOMIZATION_KEYS, path);
        const keys = Object.keys(obj).filter((k) => obj[k] != null);
        if (keys.length !== 1) fail(`${path} must specify exactly one of "hide", "rename" or "move"`);
        key = keys[0];
        kind = key as CustomizationOperation["kind"];
      }
      const opPath = `${path}.${key}`;
      const op = expectObject(obj[key], opPath);
      assertAllowedKeys(op, kind === "hide" ? hideKeys : new Set([shape.ref, kind === "rename" ? shape.title : "index"]), opPath);
      const ref = nonEmptyString(op[shape.ref], `${opPath}.${shape.ref}`);
      if (shape.offered && !shape.offered.has(ref)) fail(`${opPath}.${shape.ref} is not offered`);
      if (kind === "hide") {
        if (op.placements == null) return { kind, ref };
        const values = parseNonEmptyStringArray(op.placements, `${opPath}.placements`);
        if (!shape.offered) return { kind, ref };
        const placements = values.map((value): PaymentPlacement => {
          if (value !== "PAYMENT_METHOD" && value !== "ACCELERATED_CHECKOUT") fail(`${opPath}.placements contains an unknown placement`);
          return value;
        });
        return { kind, ref, placements };
      }
      if (kind === "rename") {
        const title = nonEmptyString(op[shape.title], `${opPath}.${shape.title}`);
        if (!title.isWellFormed() || title.includes("\0")) fail(`${opPath}.${shape.title} contains invalid characters`);
        if (title.length > MAX_TITLE_LENGTH) fail(`${opPath}.${shape.title} exceeds maximum length of ${MAX_TITLE_LENGTH} characters`);
        return { kind, ref, title };
      }
      const index = op.index;
      if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) fail(`${opPath}.index must be a non-negative integer`);
      if (shape.offered && index > 2147483647) fail(`${opPath}.index exceeds GraphQL Int range`);
      return { kind, ref, index };
    }));
}

/** `{ operations: [{ hide: { deliveryOptionHandle } } | { rename: { deliveryOptionHandle, title } } | { move: { deliveryOptionHandle, index } }] }` */
export const validateDeliveryCustomizationOutput = (stdout: string) =>
  parseCustomizationOutput(stdout, { ref: "deliveryOptionHandle", title: "title" });

export const validateDeliveryOptionsTransformOutput = (stdout: string, offered: ReadonlySet<string>) =>
  parseCustomizationOutput(stdout, { ref: "deliveryOptionHandle", title: "title", offered });

/** Only accept operations that the checkout can enforce. Terms and order review require distinct durable workflows. */
export const validatePaymentMethodsTransformOutput = (stdout: string, offeredPaymentIds: ReadonlySet<string>) =>
  parseCustomizationOutput(stdout, { ref: "paymentMethodId", title: "name", placements: true, offered: offeredPaymentIds });

/** `{ operations: [{ hide: { paymentMethodId, placements? } } | { rename: { paymentMethodId, name } } | { move: { paymentMethodId, index } }] }` */
export const validatePaymentCustomizationOutput = (stdout: string) =>
  parseCustomizationOutput(stdout, { ref: "paymentMethodId", title: "name", placements: true });

/**
 * Applies customization operations to `items` in Shopify's order: every hide, then every rename, then every move in the order given.
 * An operation naming an item that is not offered is ignored. Never adds an item, so a function cannot invent a rate or a method.
 */
export function applyCustomizations<T>(
  items: readonly T[],
  ops: readonly CustomizationOperation[],
  refOf: (item: T) => string,
  rename: (item: T, title: string) => T,
): T[] {
  const hidden = new Set(ops.flatMap((op) => (op.kind === "hide" ? [op.ref] : [])));
  let out = items.filter((item) => !hidden.has(refOf(item)));
  for (const op of ops) {
    if (op.kind === "rename") out = out.map((item) => (refOf(item) === op.ref ? rename(item, op.title) : item));
  }
  for (const op of ops) {
    if (op.kind !== "move") continue;
    const from = out.findIndex((item) => refOf(item) === op.ref);
    if (from < 0) continue;
    const [item] = out.splice(from, 1);
    out.splice(Math.min(op.index, out.length), 0, item);
  }
  return out;
}

// ---- cart.transform.run (CartTransformRunResult) ----

type TransformLine = { id: string; quantity: number; sellingPlanId: string | null };
type TransformScope = {
  functionId: string;
  blockOnFailure: boolean;
  currency: string;
  shopDomain?: string | null;
  lines: ReadonlyMap<string, TransformLine>;
};

export type CartTransformOperation = Pick<TransformScope, "functionId" | "blockOnFailure"> & {
  title?: string;
  imageUrl?: string;
} & (
  | { kind: "lineUpdate"; lineId: string; unitMinor?: bigint }
  | {
      kind: "linesMerge";
      parentVariantId: string;
      lines: { lineId: string; quantity: number }[];
      attributes: Attribute[];
      percentageDecreaseBps?: number;
    }
  | {
      kind: "lineExpand";
      lineId: string;
      items: { variantId: string; quantity: number; attributes: Attribute[]; unitMinor?: bigint }[];
      percentageDecreaseBps?: number;
    }
);

const MAX_MINOR = 9_223_372_036_854_775_807n;

function fields(raw: unknown, path: string, ...keys: string[]) {
  const value = expectObject(raw, path);
  assertAllowedKeys(value, new Set(keys), path);
  return value;
}

function transformAttributes(raw: unknown): Attribute[] {
  if (raw == null) return [];
  if (!Array.isArray(raw) || raw.length > 250) fail("Invalid cart line attributes");
  return raw.map((item) => {
    const { key, value } = fields(item, "attribute", "key", "value");
    if (typeof key !== "string" || !key.trim() || key.includes("\0") || typeof value !== "string" || value.includes("\0")) fail("Invalid cart line attribute");
    return { key, value };
  });
}

function variantId(raw: unknown): string {
  const id = typeof raw === "string" && /^gid:\/\/shopify\/ProductVariant\/([1-9]\d{0,18})$/.exec(inboundGid(raw))?.[1];
  if (!id || BigInt(id) > 9_223_372_036_854_775_807n) fail("Invalid ProductVariant ID");
  return id;
}

function componentQuantity(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 2000) fail("Invalid component quantity");
  return raw;
}

function transformPrice(raw: unknown, currency: string): { unitMinor?: bigint } {
  if (raw == null) return {};
  const { adjustment } = fields(raw, "price", "adjustment");
  const { fixedPricePerUnit } = fields(adjustment, "price.adjustment", "fixedPricePerUnit");
  const { amount } = fields(fixedPricePerUnit, "fixedPricePerUnit", "amount");
  return { unitMinor: decimalToMinor(parseNonNegativeDecimal(amount, "fixedPricePerUnit.amount"), currency) };
}

function transformDecrease(raw: unknown): { percentageDecreaseBps?: number } {
  if (raw == null) return {};
  const { percentageDecrease } = fields(raw, "price", "percentageDecrease");
  const { value } = fields(percentageDecrease, "percentageDecrease", "value");
  const amount = parseNonNegativeDecimal(value, "percentageDecrease.value");
  const [whole, fraction] = amount.split(".");
  if (Number(whole) > 100 || (Number(whole) === 100 && /[1-9]/.test(fraction ?? ""))) {
    fail("Percentage decrease cannot exceed 100");
  }
  return { percentageDecreaseBps: minorAsNumber(decimalToUnits(amount, 2)) };
}

function presentation(op: Record<string, unknown>, shopDomain?: string | null): { title?: string; imageUrl?: string } {
  const result: { title?: string; imageUrl?: string } = {};
  if (op.title != null) {
    if (typeof op.title !== "string" || !op.title.trim() || op.title.includes("\0")) fail("Invalid title");
    result.title = op.title;
  }
  if (op.image != null) {
    const { url } = fields(op.image, "image", "url");
    const image = typeof url === "string" ? URL.parse(url) : null;
    if (!image || image.protocol !== "https:" || image.username || image.password || image.port) fail("Invalid image URL");
    const hosted = image.origin === SHOPIFY_IMAGE_ORIGIN || image.hostname === "cdn.shopifycdn.net";
    const shop = image.hostname === shopDomain?.toLowerCase() && image.pathname.startsWith("/cdn/");
    if (!hosted && !shop) fail("Invalid image URL");
    result.imageUrl = image.href;
  }
  return result;
}

/** Validate a single app's whole output before admitting any operation. Selling plans exclude the targeted operation only. */
export function validateCartTransformOutput(stdout: string, scope: TransformScope): Validated<CartTransformOperation[]> {
  const lineFor = (id: unknown) => {
    const line = typeof id === "string" && scope.lines.get(inboundGid(id));
    if (!line) fail("Invalid cart line ID");
    return line;
  };
  const source = { functionId: scope.functionId, blockOnFailure: scope.blockOnFailure };
  return validateOutput(stdout, ({ operations }) => {
    const valid: CartTransformOperation[] = [];
    for (const raw of operations) {
      const operation = fields(raw, "operation", "lineUpdate", "linesMerge", "lineExpand");
      if (Object.keys(operation).length !== 1) fail("Expected exactly one cart transform operation");
      const common = ["image", "title", "price"];
      if ("lineUpdate" in operation) {
        const op = fields(operation.lineUpdate, "lineUpdate", ...common, "cartLineId");
        const line = lineFor(op.cartLineId);
        if (line.sellingPlanId) continue;
        const price = transformPrice(op.price, scope.currency);
        if (price.unitMinor !== undefined && multiplyMinor(price.unitMinor, BigInt(line.quantity)) > MAX_MINOR) fail("Line price overflows");
        if (op.title == null && op.image == null && op.price == null) fail("Empty line update");
        valid.push({ ...source, kind: "lineUpdate", lineId: line.id, ...price, ...presentation(op, scope.shopDomain) });
      } else if ("linesMerge" in operation) {
        const op = fields(operation.linesMerge, "linesMerge", ...common, "cartLines", "parentVariantId", "attributes");
        if (!Array.isArray(op.cartLines) || !op.cartLines.length || op.cartLines.length > 150) fail("Invalid number of merged items");
        const seen = new Set<string>();
        const lines = op.cartLines.map((rawLine) => {
          const item = fields(rawLine, "cartLines", "cartLineId", "quantity");
          const line = lineFor(item.cartLineId);
          const quantity = componentQuantity(item.quantity);
          if (seen.has(line.id) || quantity > line.quantity) fail("Duplicate line or insufficient quantity to merge");
          seen.add(line.id);
          return { line, quantity };
        });
        if (lines.some(({ line }) => line.sellingPlanId)) continue;
        valid.push({
          ...source, kind: "linesMerge", parentVariantId: variantId(op.parentVariantId),
          lines: lines.map(({ line, quantity }) => ({ lineId: line.id, quantity })),
          attributes: transformAttributes(op.attributes), ...transformDecrease(op.price), ...presentation(op, scope.shopDomain),
        });
      } else {
        const op = fields(operation.lineExpand, "lineExpand", ...common, "cartLineId", "expandedCartItems");
        const line = lineFor(op.cartLineId);
        if (line.sellingPlanId) continue;
        if (!Array.isArray(op.expandedCartItems) || !op.expandedCartItems.length || op.expandedCartItems.length > 150) {
          fail("Expected 1 to 150 expanded items");
        }
        let units = 0;
        const items = op.expandedCartItems.map((rawItem) => {
          const item = fields(rawItem, "expandedCartItems", "merchandiseId", "quantity", "attributes", "price");
          const quantity = componentQuantity(item.quantity);
          const price = transformPrice(item.price, scope.currency);
          units += quantity;
          return { variantId: variantId(item.merchandiseId), quantity, attributes: transformAttributes(item.attributes), ...price };
        });
        const total = sumMinor(items.map((item) => multiplyMinor(item.unitMinor ?? 0n, BigInt(item.quantity))));
        if (units * line.quantity > 2_147_483_647 || multiplyMinor(total, BigInt(line.quantity)) > MAX_MINOR) fail("Expanded cart line overflows");
        if (items.some((item) => item.unitMinor !== undefined)) {
          if (items.some((item) => item.unitMinor === undefined)) fail("All expanded items must have prices or none can");
          if (op.price != null) fail("Cannot combine component pricing and a bundle price adjustment");
        }
        valid.push({
          ...source, kind: "lineExpand", lineId: line.id, items,
          ...transformDecrease(op.price), ...presentation(op, scope.shopDomain),
        });
      }
    }
    return valid;
  });
}

/** Every app sees the same cart. Expansion wins over merge and both win over updates. Ties follow activation and output order. */
export function resolveCartTransforms(operations: readonly CartTransformOperation[]): CartTransformOperation[] {
  const taken = new Set<string>();
  const accepted = new Set<CartTransformOperation>();
  for (const kind of ["lineExpand", "linesMerge", "lineUpdate"]) {
    for (const op of operations) {
      if (op.kind !== kind) continue;
      const ids = op.kind === "linesMerge" ? op.lines.map((line) => line.lineId) : [op.lineId];
      if (ids.some((id) => taken.has(id))) continue;
      accepted.add(op);
      for (const id of ids) taken.add(id);
    }
  }
  return operations.filter((op) => accepted.has(op));
}
