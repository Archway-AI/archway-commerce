// The pricing engine, as TypeScript sees it: crates/pricing built to Wasm (engine.wasm, committed beside this file; rebuild it with
// scripts/build-pricing-wasm.sh, and src/pricing/engine.test.ts fails when the two disagree).
//
// The caller writes a JSON request into Wasm memory (`alloc`), calls `price` or `allocate_refund`,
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
// The request is encoded field by field in the caller's own key order, so the bytes are what a plain recursive snake_case copy gives; keys are
// renamed through a table instead of a regular expression per key. The response is decoded by one function per crate struct
// (crates/pricing/src/model.rs), which reads the fields the crate writes, in the order it writes them. An object whose keys are not exactly
// those (a crate change, an error body) is decoded the generic way, field by field, so an unknown field still arrives in camelCase.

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

function toWire(value: unknown): unknown {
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
      if (v !== undefined) put(out, snakeOf(key), toWire(v));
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
/** A field that is not money: an object or array in it is decoded the generic way. */
const plain = (value: unknown, key: string) => (value && typeof value === "object" ? fromWire(value, key) : value);
const minor = (value: unknown, key: string) => (typeof value === "string" ? BigInt(value) : fromWire(value, key));
const list = <T>(value: unknown, key: string, item: (v: unknown) => T) => {
  if (!Array.isArray(value)) return plain(value, key);
  const out = new Array<T>(value.length);
  for (let i = 0; i < value.length; i++) out[i] = item(value[i]);
  return out;
};
/** A decoder for one crate struct that leaves some fields out: each of `shapes` is its fields in the crate's order; anything else goes the generic way. */
const shaped = <T>(key: string, shapes: readonly (readonly string[])[], typed: (w: Wire) => T) => (value: unknown): T | unknown => {
  for (const fields of shapes) if (exactly(value, fields)) return typed(value);
  return fromWire(value, key);
};
/** A decoder for one crate struct: `fields` in the crate's order; anything else goes the generic way. */
const struct = <T>(fields: readonly string[], key: string, typed: (w: Wire) => T) => shaped(key, [fields], typed);

const allocation = struct(["discount_id", "amount_minor"], "allocations", (w) => ({
  discountId: plain(w.discount_id, "discountId"), amountMinor: minor(w.amount_minor, "amountMinor"),
}));
const lineResult = struct(["id", "quantity", "unit_minor", "list_minor", "compare_at_minor", "sale_applied", "subtotal_minor", "total_minor", "allocations"], "lines", (w) => ({
  id: plain(w.id, "id"), quantity: plain(w.quantity, "quantity"), unitMinor: minor(w.unit_minor, "unitMinor"), listMinor: minor(w.list_minor, "listMinor"),
  compareAtMinor: minor(w.compare_at_minor, "compareAtMinor"), saleApplied: plain(w.sale_applied, "saleApplied"), subtotalMinor: minor(w.subtotal_minor, "subtotalMinor"),
  totalMinor: minor(w.total_minor, "totalMinor"), allocations: list(w.allocations, "allocations", allocation),
}));
const discountResult = struct(["id", "code", "title", "method", "kind", "class", "applicable", "reason", "amount_minor", "shipping_amount_minor", "basis_points", "value_amount_minor"], "discounts", (w) => ({
  id: plain(w.id, "id"), code: plain(w.code, "code"), title: plain(w.title, "title"), method: plain(w.method, "method"), kind: plain(w.kind, "kind"),
  class: plain(w.class, "class"), applicable: plain(w.applicable, "applicable"), reason: plain(w.reason, "reason"), amountMinor: minor(w.amount_minor, "amountMinor"),
  shippingAmountMinor: minor(w.shipping_amount_minor, "shippingAmountMinor"), basisPoints: plain(w.basis_points, "basisPoints"),
  valueAmountMinor: minor(w.value_amount_minor, "valueAmountMinor"),
}));
const giftCardResult = struct(["id", "applied_minor", "balance_after_minor"], "giftCards", (w) => ({
  id: plain(w.id, "id"), appliedMinor: minor(w.applied_minor, "appliedMinor"), balanceAfterMinor: minor(w.balance_after_minor, "balanceAfterMinor"),
}));
const shippingOption = struct(["id", "title", "kind", "amount_minor", "discounted_minor", "free"], "options", (w) => ({
  id: plain(w.id, "id"), title: plain(w.title, "title"), kind: plain(w.kind, "kind"), amountMinor: minor(w.amount_minor, "amountMinor"),
  discountedMinor: minor(w.discounted_minor, "discountedMinor"), free: plain(w.free, "free"),
}));
const shippingResult = struct(["required", "covered", "selected_id", "options"], "shipping", (w) => ({
  required: plain(w.required, "required"), covered: plain(w.covered, "covered"), selectedId: plain(w.selected_id, "selectedId"),
  options: list(w.options, "options", shippingOption),
}));
const taxLine = struct(["title", "amount_minor", "basis_points"], "lines", (w) => ({
  title: plain(w.title, "title"), amountMinor: minor(w.amount_minor, "amountMinor"), basisPoints: plain(w.basis_points, "basisPoints"),
}));
// Tax-inclusive answers carry `inclusive` on the tax and the two net amounts on the response; the crate leaves them out otherwise.
const taxResult = shaped("tax", [["mode", "pending", "lines"], ["mode", "pending", "inclusive", "lines"]], (w) => ({
  mode: plain(w.mode, "mode"), pending: plain(w.pending, "pending"), ...("inclusive" in w ? { inclusive: plain(w.inclusive, "inclusive") } : {}),
  lines: list(w.lines, "lines", taxLine),
}));
const RESPONSE_HEAD = ["engine_version", "currency", "subtotal_minor", "discount_minor", "shipping_minor", "shipping_discount_minor"];
const RESPONSE_TAIL = ["tax_minor", "total_minor", "gift_card_minor", "payable_minor", "gift_cards", "lines", "discounts", "shipping", "tax"];
const response = shaped("", [[...RESPONSE_HEAD, ...RESPONSE_TAIL], [...RESPONSE_HEAD, "subtotal_net_minor", "shipping_net_minor", ...RESPONSE_TAIL]], (w) => ({
  engineVersion: plain(w.engine_version, "engineVersion"), currency: plain(w.currency, "currency"), subtotalMinor: minor(w.subtotal_minor, "subtotalMinor"),
  discountMinor: minor(w.discount_minor, "discountMinor"), shippingMinor: minor(w.shipping_minor, "shippingMinor"),
  shippingDiscountMinor: minor(w.shipping_discount_minor, "shippingDiscountMinor"),
  ...("subtotal_net_minor" in w ? { subtotalNetMinor: minor(w.subtotal_net_minor, "subtotalNetMinor"), shippingNetMinor: minor(w.shipping_net_minor, "shippingNetMinor") } : {}),
  taxMinor: minor(w.tax_minor, "taxMinor"), totalMinor: minor(w.total_minor, "totalMinor"),
  giftCardMinor: minor(w.gift_card_minor, "giftCardMinor"), payableMinor: minor(w.payable_minor, "payableMinor"),
  giftCards: list(w.gift_cards, "giftCards", giftCardResult), lines: list(w.lines, "lines", lineResult), discounts: list(w.discounts, "discounts", discountResult),
  shipping: shippingResult(w.shipping), tax: taxResult(w.tax),
}));

/** The codec priceRequest uses, exported for src/pricing/wire.test.ts, which holds it to the code it replaced. */
export const wire = { encode: toWire, decode: (answer: unknown) => response(answer) };

type Exports = {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): void;
  price(ptr: number, len: number): number;
  allocate_refund(ptr: number, len: number): number;
};

const compiled = new WebAssembly.Module(readFileSync(new URL("./engine.wasm", import.meta.url)));
let instance: Exports | undefined;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function callEngine(operation: "price" | "allocate_refund", payload: unknown): unknown {
  const wasm = (instance ??= new WebAssembly.Instance(compiled, {}).exports as unknown as Exports);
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

/** Runs the engine. Throws PricingError when the engine refuses the request. */
export function priceRequest(request: EngineRequest): EngineResponse {
  return response(callEngine("price", toWire(request))) as EngineResponse;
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
