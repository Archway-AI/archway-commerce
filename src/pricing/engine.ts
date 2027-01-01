// The pricing engine, as TypeScript sees it: crates/pricing built to Wasm (engine.wasm, committed beside this file; rebuild it with
// scripts/build-pricing-wasm.sh, and src/pricing/engine.test.ts fails when the two disagree).
//
// The caller writes a JSON request into Wasm memory (`alloc`), calls `price_cart` or `allocate_refund`,
// and reads back a 4-byte little-endian length and that many bytes of JSON (`dealloc` frees both). Money crosses as decimal strings;
// this file turns bigint into those strings and back, and snake_case into camelCase and back, so the rest of the code sees plain
// camelCase objects with bigint money. Every field that ends in `Minor` is money.
import { readFileSync } from "node:fs";

export type RateKind = "flat" | "weight" | "price" | "pickup";
export type DiscountKind = "percentage" | "fixed_amount" | "buy_x_get_y" | "free_shipping";
export type DiscountClass = "product" | "order" | "shipping";
export type DiscountScope = "all" | "products" | "collections";
export type TaxMode = "none" | "stripe";

export type EngineLine = {
  id: string;
  quantity: number;
  unitMinor: bigint;
  compareAtMinor?: bigint | null;
  productId?: string;
  collectionIds?: string[];
  requiresShipping?: boolean;
  weightGrams?: number;
  scheduled?: { priceMinor: bigint; startsAt: number; endsAt: number | null }[];
  /** The line sells a gift card: no discount applies to it and no gift card pays for it (the crate's rule). */
  giftCard?: boolean;
  /** When false, built-in order-level and line-level discounts exclude this line (defaults to true). */
  discountable?: boolean;
};

export type EngineDiscount = {
  id: string;
  title?: string;
  method: "code" | "automatic";
  code?: string | null;
  kind: DiscountKind;
  class: DiscountClass;
  combinesWith?: { product?: boolean; order?: boolean; shipping?: boolean };
  basisPoints?: number;
  amountMinor?: bigint | null;
  currency?: string | null;
  appliesTo?: DiscountScope;
  productIds?: string[];
  collectionIds?: string[];
  customerIds?: string[];
  minimumSubtotalMinor?: bigint | null;
  minimumQuantity?: number;
  oncePerCustomer?: boolean;
  usageLimit?: number | null;
  usedCount?: number;
  active?: boolean;
  startsAt?: number | null;
  endsAt?: number | null;
  buyQuantity?: number;
  getQuantity?: number;
  getAppliesTo?: DiscountScope;
  getProductIds?: string[];
  getCollectionIds?: string[];
  maxShippingMinor?: bigint | null;
  /** Free shipping only: the destination countries it covers (ISO 3166 alpha-2); empty is every country. Elsewhere it is DISCOUNT_CURRENTLY_INACTIVE. */
  countries?: string[];
};

export type EngineRate = {
  id: string;
  /** Original carrier name retained for delivery option renames. */
  carrierName?: string;
  name: string;
  kind: RateKind;
  amountMinor: bigint;
  position?: number;
  minWeightGrams?: number | null;
  maxWeightGrams?: number | null;
  minSubtotalMinor?: bigint | null;
  maxSubtotalMinor?: bigint | null;
  freeOverMinor?: bigint | null;
};

export type EngineZone = {
  id: string; name?: string; position?: number; countries: string[]; regions?: string[]; rates: EngineRate[];
  /** db/0831: the custom shipping profile this zone prices; absent for the general profile. Read by src/fulfillment/multi-profile.ts, never sent to the engine. */
  profileId?: string;
};

export type EngineRequest = {
  currency: string;
  /** Unix seconds. */
  now: number;
  lines: EngineLine[];
  codes?: string[];
  discounts?: EngineDiscount[];
  customer?: { id?: string | null; usedDiscountIds?: string[] };
  destination?: { country: string; region?: string | null } | null;
  shipping?: {
    zones?: EngineZone[]; pickup?: EngineRate[]; fallbackFlatMinor?: bigint;
    /** Honor the buyer's choice only if it still qualifies after pricing. */
    selectedId?: string;
    hiddenIds?: readonly string[];
    /** db/0831: product id -> custom shipping profile id, for the cart's products in one; absent when none is. Read by src/fulfillment/multi-profile.ts, never sent to the engine. */
    productProfiles?: Record<string, string>;
  } | null;
  tax?: {
    mode: TaxMode;
    stripe?: {
      amountMinor: bigint; lines?: { title: string; amountMinor: bigint; basisPoints?: number | null }[];
      /** The part of `amountMinor` charged on shipping; the rest is the items'. */
      shippingAmountMinor?: bigint;
    } | null;
    /** The unit prices and shipping rates hold the tax (a tax-inclusive market): the tax is reported inside the total, not added to it. */
    inclusive?: boolean;
  };
  /** Gift cards in the order entered. Each pays what it can of the total, after tax and shipping (a payment, not a discount). */
  giftCards?: { id: string; balanceMinor: bigint }[];
};

export type DiscountRejection =
  | "DISCOUNT_NOT_FOUND" | "DISCOUNT_CURRENTLY_INACTIVE" | "DISCOUNT_USAGE_LIMIT_REACHED" | "DISCOUNT_PURCHASE_NOT_IN_RANGE"
  | "DISCOUNT_QUANTITY_NOT_IN_RANGE" | "DISCOUNT_CODE_NOT_HONOURED" | "DISCOUNT_NO_ENTITLED_LINE_ITEMS" | "DISCOUNT_NO_ENTITLED_SHIPPING_LINES"
  | "DISCOUNT_ELIGIBLE_CUSTOMER_MISSING" | "DISCOUNT_CUSTOMER_NOT_ELIGIBLE" | "DISCOUNT_CUSTOMER_USAGE_LIMIT_REACHED";

export type EngineDiscountResult = {
  id: string | null;
  code: string | null;
  title: string;
  method: "code" | "automatic" | null;
  kind: DiscountKind | null;
  class: DiscountClass | null;
  applicable: boolean;
  reason: DiscountRejection | null;
  amountMinor: bigint;
  shippingAmountMinor: bigint;
  basisPoints: number | null;
  valueAmountMinor: bigint | null;
};

export type EngineResponse = {
  engineVersion: string;
  currency: string;
  subtotalMinor: bigint;
  /** Taken off items. */
  discountMinor: bigint;
  shippingMinor: bigint;
  shippingDiscountMinor: bigint;
  /** Tax-inclusive only: the subtotal without the tax inside the items; `subtotalNetMinor - discountMinor + shippingNetMinor + taxMinor` is the total. */
  subtotalNetMinor?: bigint;
  /** Tax-inclusive only: shipping without the tax inside it. */
  shippingNetMinor?: bigint;
  /** Added to the items and shipping, or, when `tax.inclusive`, the part of them that is tax. */
  taxMinor: bigint;
  /** Items, shipping and tax after discounts, before gift cards. Tax-inclusive: items and shipping, which hold the tax. */
  totalMinor: bigint;
  /** What the gift cards pay of `totalMinor`, never more than it. */
  giftCardMinor: bigint;
  /** What is left to pay after the gift cards, never below zero. */
  payableMinor: bigint;
  giftCards: { id: string; appliedMinor: bigint; balanceAfterMinor: bigint }[];
  lines: {
    id: string;
    quantity: number;
    unitMinor: bigint;
    listMinor: bigint;
    compareAtMinor: bigint | null;
    saleApplied: boolean;
    subtotalMinor: bigint;
    totalMinor: bigint;
    allocations: { discountId: string; amountMinor: bigint }[];
  }[];
  discounts: EngineDiscountResult[];
  shipping: {
    required: boolean;
    covered: boolean;
    selectedId: string | null;
    options: { id: string; title: string; kind: RateKind; amountMinor: bigint; discountedMinor: bigint; free: boolean }[];
  };
  tax: { mode: TaxMode; pending: boolean; inclusive?: true; lines: { title: string; amountMinor: bigint; basisPoints: number | null }[] };
};

/** The engine refused the request. Extends RangeError because the refusals that matter most (negative or oversized money, a percentage over 100) are range errors. */
export class PricingError extends RangeError {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "PricingError";
    this.code = code;
  }
}

// ---- wire codec --------------------------------------------------------------------------------------------------------------------------
// Named JSON keeps caller key order and the public price ABI. The cart and refund paths can also
// send complete structs as ordered arrays. Money uses decimal strings in both formats.

const snake = (key: string) => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const camel = (key: string) => key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
/** Renamed keys, by original key. Keys are field names from code, a few dozen; the bound only keeps a surprise from growing it. */
const renamed = (rename: (key: string) => string) => {
  const table = new Map<string, string>();
  return (key: string) => {
    let out = table.get(key);
    if (out === undefined) {
      out = rename(key);
      if (table.size < 1024) table.set(key, out);
    }
    return out;
  };
};
const snakeOf = renamed(snake);
const camelOf = renamed(camel);

/** An own data property, as Object.fromEntries makes it: a key named `__proto__` must not set the prototype. */
function put(target: Record<string, unknown>, key: string, value: unknown) {
  if (key === "__proto__") Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
  else target[key] = value;
}

// Serde reads complete lines and stored discounts in declaration order (crates/pricing/src/model.rs).
// Keep partial and extended rows named so Rust applies defaults and sees every field.
const lineFields = [
  "id", "quantity", "unitMinor", "compareAtMinor", "productId", "collectionIds", "requiresShipping",
  "weightGrams", "scheduled", "giftCard", "discountable",
] satisfies (keyof EngineLine)[];
const discountFields = [
  "id", "title", "method", "code", "kind", "class", "combinesWith", "basisPoints", "amountMinor", "currency",
  "appliesTo", "productIds", "collectionIds", "customerIds", "minimumSubtotalMinor", "minimumQuantity", "oncePerCustomer",
  "usageLimit", "usedCount", "active", "startsAt", "endsAt", "buyQuantity", "getQuantity", "getAppliesTo",
  "getProductIds", "getCollectionIds", "maxShippingMinor", "countries",
] satisfies (keyof EngineDiscount)[];

function cartRowWire(row: unknown, fields: readonly string[]) {
  if (!row || Object.getPrototypeOf(row) !== Object.prototype || !exactly(row, fields)) return toWire(row);
  // A hidden discount field and an extra key can pass the key count while changing eligibility.
  if (fields === discountFields && fields.some(key => !Object.prototype.propertyIsEnumerable.call(row, key))) return toWire(row);
  return fields.map(key => toWire(row[key]));
}

function toWire(value: unknown, compactCart = false): unknown {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i++) out[i] = toWire(value[i]);
    return out;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const v = (value as Record<string, unknown>)[key];
      if (v === undefined) continue;
      if (compactCart && (key === "lines" || key === "discounts") && Array.isArray(v)) {
        const fields = key === "lines" ? lineFields : discountFields;
        out[key] = v.map(row => cartRowWire(row, fields));
      } else {
        put(out, snakeOf(key), toWire(v));
      }
    }
    return out;
  }
  return value;
}

/** Any wire value to its camelCase form: a string under a key that ends in `Minor` becomes a bigint. */
function fromWire(value: unknown, key = ""): unknown {
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i++) out[i] = fromWire(value[i], key);
    return out;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value)) {
      const name = camelOf(k);
      put(out, name, fromWire((value as Record<string, unknown>)[k], name));
    }
    return out;
  }
  return key.endsWith("Minor") && typeof value === "string" ? BigInt(value) : value;
}

type Wire = Record<string, unknown>;
/** True when `value` is a plain object with exactly `fields`: as many keys, and every one of them present. JSON gives no undefined values. */
function exactly(value: unknown, fields: readonly string[]): value is Wire {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  let keys = 0;
  for (const _ in value) keys++;
  if (keys !== fields.length) return false;
  for (const f of fields) if ((value as Wire)[f] === undefined) return false;
  return true;
}

export const wire = { encode: (value: unknown) => toWire(value), decode: (answer: unknown) => fromWire(answer) };

type Exports = {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): void;
  price_cart(ptr: number, len: number): number;
  allocate_refund(ptr: number, len: number): number;
};

let compiled: WebAssembly.Module | undefined;
let instance: Exports | undefined;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function getCompiled(): WebAssembly.Module {
  return (compiled ??= new WebAssembly.Module(readFileSync(new URL("./engine.wasm", import.meta.url))));
}

function callEngine(operation: "price_cart" | "allocate_refund", payload: unknown): unknown {
  const wasm = (instance ??= new WebAssembly.Instance(getCompiled(), {}).exports as unknown as Exports);
  let answer: unknown;
  try {
    const input = encoder.encode(JSON.stringify(payload));
    const ptr = wasm.alloc(input.length);
    new Uint8Array(wasm.memory.buffer, ptr, input.length).set(input);
    const out = wasm[operation](ptr, input.length);
    // The memory may have grown during the call: read through a fresh view.
    const length = new DataView(wasm.memory.buffer).getUint32(out, true);
    answer = JSON.parse(decoder.decode(new Uint8Array(wasm.memory.buffer, out + 4, length)));
    wasm.dealloc(out, 4 + length);
  } catch (error) {
    // A trap leaves the module's memory in an unknown state: start from a fresh instance next time.
    instance = undefined;
    throw error;
  }
  const refused = (answer as { error?: { code: string; message: string } }).error;
  if (refused) throw new PricingError(refused.code, refused.message);
  return answer;
}

// Paired with cart() in crates/pricing/src/lib.rs.
type CartLine = [
  id: string, quantity: number, unit: string, list: string, compare: string | null, saleApplied: boolean,
  subtotal: string, total: string, allocations: [discountId: string, amount: string][],
];
type CartDiscount = [
  id: string | null, code: string | null, title: string, method: EngineDiscountResult["method"],
  kind: DiscountKind | null, discountClass: DiscountClass | null, applicable: boolean, reason: DiscountRejection | null,
  amount: string, shippingAmount: string, basisPoints: number | null, valueAmount: string | null,
];
type CartTotals = [
  subtotal: string, discount: string, shipping: string, shippingDiscount: string, net: string | null,
  shippingNet: string | null, tax: string, total: string, giftCard: string, payable: string,
];
type CartAnswer = [
  engineVersion: string, currency: string, totals: CartTotals, giftCards: unknown[], lines: CartLine[],
  discounts: CartDiscount[], shipping: unknown, tax: unknown,
];

function cartAnswer(request: EngineRequest): CartAnswer {
  try {
    return callEngine("price_cart", toWire(request, true)) as CartAnswer;
  } catch (error) {
    if (!(error instanceof PricingError) || error.code !== "INVALID_REQUEST") throw error;
    // Serde includes a byte offset in parse errors. Diagnose malformed inputs against the public JSON layout.
    return callEngine("price_cart", toWire(request)) as CartAnswer;
  }
}

// Every consumer, including transforms and quotes, pairs prices with the input lines.
// Reuse an ordered result, or restore the order by ID before any amounts are used.
export function costsInCartOrder<T extends { id: string }>(lines: readonly { id: string }[], costs: T[]): T[] {
  if (lines.length !== costs.length) throw new Error("Pricing returned a different number of cart lines");
  const seen = new Set<string>();
  let ordered = true;
  for (let i = 0; i < lines.length; i++) {
    const id = lines[i].id;
    if (seen.has(id)) throw new Error("Pricing results do not match the cart lines");
    seen.add(id);
    if (costs[i].id !== id) ordered = false;
  }
  if (ordered) return costs;

  const byId = new Map(costs.map(cost => [cost.id, cost]));
  return lines.map(({ id }) => {
    const cost = byId.get(id);
    if (!cost) throw new Error("Pricing results do not match the cart lines");
    return cost;
  });
}

/** Runs the engine. Throws PricingError when the engine refuses the request. */
export function priceRequest(request: EngineRequest): EngineResponse {
  const [engineVersion, currency, totals, giftCards, lines, discounts, shipping, tax] = cartAnswer(request);
  const [subtotal, discount, delivery, deliveryDiscount, net, deliveryNet, taxDue, total, giftCard, payable] = totals;
  return {
    engineVersion, currency, subtotalMinor: BigInt(subtotal), discountMinor: BigInt(discount), shippingMinor: BigInt(delivery),
    shippingDiscountMinor: BigInt(deliveryDiscount),
    ...(net === null || deliveryNet === null ? {} : { subtotalNetMinor: BigInt(net), shippingNetMinor: BigInt(deliveryNet) }),
    taxMinor: BigInt(taxDue), totalMinor: BigInt(total), giftCardMinor: BigInt(giftCard), payableMinor: BigInt(payable),
    giftCards: fromWire(giftCards) as EngineResponse["giftCards"],
    lines: costsInCartOrder(request.lines, lines.map(([id, quantity, unit, list, compare, saleApplied, subtotal, total, allocations]) => ({
      id, quantity, unitMinor: BigInt(unit), listMinor: BigInt(list), compareAtMinor: compare === null ? null : BigInt(compare),
      saleApplied, subtotalMinor: BigInt(subtotal), totalMinor: BigInt(total),
      allocations: allocations.map(([discountId, amount]) => ({ discountId, amountMinor: BigInt(amount) })),
    }))),
    discounts: discounts.map(([id, code, title, method, kind, discountClass, applicable, reason, amount, shippingAmount, basisPoints, valueAmount]) => ({
      id, code, title, method, kind, class: discountClass, applicable, reason, amountMinor: BigInt(amount),
      shippingAmountMinor: BigInt(shippingAmount), basisPoints, valueAmountMinor: valueAmount === null ? null : BigInt(valueAmount),
    })),
    shipping: fromWire(shipping) as EngineResponse["shipping"],
    tax: fromWire(tax) as EngineResponse["tax"],
  };
}

export type RefundRequest = {
  amountMinor: bigint;
  preferredMinor: bigint;
  payments: {
    paymentIntent: string;
    own: boolean;
    roomMinor: bigint;
    edits: [editId: string, amountMinor: string][];
  }[];
  credits: { id: string; sourceEditId: string | null; amountMinor: string; taxMinor: string }[];
  prior: { creditId?: string; paymentIntent?: string | null; sourceEditId?: string | null; amountMinor: string }[];
};

type RefundPlan = { legs: { index: number; amountMinor: bigint }[]; restMinor: bigint };

// Serde accepts the fields in crates/pricing/src/refund.rs declaration order.
// Only compact fixed shapes. Prior reversals have optional fields and stay named.
// Keep unknown fields intact for Rust's deny_unknown_fields checks.
const requestFields = ["amountMinor", "preferredMinor", "payments", "credits", "prior"];
const paymentFields = ["paymentIntent", "own", "roomMinor", "edits"];
const creditFields = ["id", "sourceEditId", "amountMinor", "taxMinor"];
function refundWire(request: RefundRequest) {
  if (!exactly(request, requestFields) || !Array.isArray(request.payments) || !Array.isArray(request.credits)) return toWire(request);
  return [
    toWire(request.amountMinor), toWire(request.preferredMinor),
    request.payments.map(p => exactly(p, paymentFields) ? [p.paymentIntent, p.own, toWire(p.roomMinor), toWire(p.edits)] : toWire(p)),
    request.credits.map(c => exactly(c, creditFields) ? [c.id, c.sourceEditId, toWire(c.amountMinor), toWire(c.taxMinor)] : toWire(c)),
    toWire(request.prior),
  ];
}

/** The index identifies a payment in the supplied, ordered list. */
export function allocateRefund(request: RefundRequest): RefundPlan {
  const answer = callEngine("allocate_refund", refundWire(request)) as {
    legs: { index: number; amount_minor: string }[]; rest_minor: string;
  };
  return {
    legs: answer.legs.map(leg => ({ index: leg.index, amountMinor: BigInt(leg.amount_minor) })),
    restMinor: BigInt(answer.rest_minor),
  };
}

/** Unix seconds for a Date, the way the engine counts time. */
export const toEngineTime = (date: Date) => Math.floor(date.getTime() / 1000);
