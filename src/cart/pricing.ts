// Cart pricing: the cart's lines, discount codes and shop settings go to the Rust engine (crates/pricing, via src/pricing/engine.ts) and
// the answer comes back in the shape the cart and checkout code reads. The rules (sale prices, discounts, combination classes, shipping
// zones and rates, tax) live in the engine and nowhere else.
import { PROFILES_ZONE_ID, resolveDeliveryGroups } from "../fulfillment/multi-profile.ts";
import type { DeliverySelection } from "../db/schema.ts";
import { priceRequest } from "../pricing/engine.ts";
import type { DiscountRejection, EngineDiscount, EngineRequest, EngineResponse } from "../pricing/engine.ts";

export type PriceLine = {
  id: string;
  quantity: number;
  unitMinor: bigint;
  compareAtMinor?: bigint | null;
  productId?: string;
  collectionIds?: string[];
  requiresShipping?: boolean;
  weightGrams?: number;
  scheduled?: { priceMinor: bigint; startsAt: number; endsAt: number | null }[];
  giftCard?: boolean;
  discountable?: boolean;
};

export type DiscountValue =
  | { kind: "percentage"; basisPoints: number }
  | { kind: "fixed_amount"; amountMinor: bigint; currency: string }
  | { kind: "buy_x_get_y"; basisPoints: number }
  | { kind: "free_shipping" };

type DiscountUnavailable =
  | "DISCOUNT_NOT_FOUND"
  | "DISCOUNT_CURRENTLY_INACTIVE"
  | "DISCOUNT_USAGE_LIMIT_REACHED";

/**
 * A discount code the shopper entered. `definition` is the discount as stored (what the cart loads). The two older forms are kept: a bare
 * value with a minimum, and an `unavailable` answer already decided by the caller.
 */
export type PriceDiscount = { code: string } & (
  | { unavailable: DiscountUnavailable }
  | { value: DiscountValue; minimumMinor: bigint }
  | { definition: EngineDiscount }
);

export type PriceContext = Pick<EngineRequest, "customer" | "destination" | "shipping" | "tax"> & {
  /** Automatic discounts: they apply without a code. */
  automatic?: EngineDiscount[];
  /** Gift cards on the cart, in the order entered. */
  giftCards?: EngineRequest["giftCards"];
  /** The rate picked per delivery group (src/fulfillment/multi-profile.ts); a group with none takes its cheapest. */
  deliverySelection?: DeliverySelection | null;
  /** Delivery customizations remove handles before each shipment and any combined rate are priced. */
  hiddenDeliveryOptionIds?: ReadonlySet<string>;
  /** The merchandise to rate for each transformed bundle, grouped independently of discount targets. */
  shippingParts?: ReadonlyMap<string, PriceLine[]>;
  now?: Date;
};

export type DiscountRejectionReason = DiscountRejection;

/** What the cart reports for a code: exactly this shape, and nothing else, so callers that compare it keep working. */
export type DiscountResult = { code: string } & (
  | { applicable: false; reason: DiscountRejection }
  | { applicable: true; value: DiscountValue; amountMinor: bigint }
);

/** Every discount the engine looked at (codes first, in the order entered, then automatic ones), with what the cart and checkout need. */
export type Application = {
  /** The key this discount's line allocations are filed under. */
  key: string;
  id: string | null;
  functionId?: string | null;
  method: "code" | "automatic" | null;
  /** The code as entered; null for an automatic discount. */
  code: string | null;
  title: string;
  kind: "percentage" | "fixed_amount" | "buy_x_get_y" | "free_shipping" | null;
  /** `order` discounts are shown on the cart only; `product` and `shipping` ones are also shown on the lines they cut. */
  class: "product" | "order" | "shipping" | null;
  applicable: boolean;
  reason: DiscountRejection | null;
  amountMinor: bigint;
  shippingAmountMinor: bigint;
  value: DiscountValue | null;
};

/** The key a line's allocations are filed under: the code as entered, or `automatic:<id>` for a discount with no code. */
export const automaticKey = (id: string) => `automatic:${id}`;

const ALL = { product: true, order: true, shipping: true };

function definitionOf(discount: PriceDiscount, currency: string): EngineDiscount | undefined {
  if ("definition" in discount) return discount.definition;
  const base = { id: `code:${discount.code.toLowerCase()}`, method: "code", code: discount.code.toUpperCase(), class: "order", combinesWith: ALL } as const;
  if ("unavailable" in discount) {
    if (discount.unavailable === "DISCOUNT_NOT_FOUND") return undefined;
    // Only the two reasons the engine decides first; the rest of the definition is never read.
    return {
      ...base, kind: "percentage", basisPoints: 1000,
      ...(discount.unavailable === "DISCOUNT_CURRENTLY_INACTIVE" ? { active: false } : { usageLimit: 1, usedCount: 1 }),
    };
  }
  const { value, minimumMinor } = discount;
  if (value.kind === "percentage") return { ...base, kind: "percentage", basisPoints: value.basisPoints, minimumSubtotalMinor: minimumMinor };
  if (value.kind === "fixed_amount") return { ...base, kind: "fixed_amount", amountMinor: value.amountMinor, currency: value.currency, minimumSubtotalMinor: minimumMinor };
  throw new RangeError(`A bare ${value.kind} value cannot be priced; pass the discount's definition (${currency})`);
}

function valueOf(result: EngineResponse["discounts"][number], currency: string): DiscountValue {
  switch (result.kind) {
    case "fixed_amount": return { kind: "fixed_amount", amountMinor: result.valueAmountMinor ?? 0n, currency };
    case "buy_x_get_y": return { kind: "buy_x_get_y", basisPoints: result.basisPoints ?? 0 };
    case "free_shipping": return { kind: "free_shipping" };
    default: return { kind: "percentage", basisPoints: result.basisPoints ?? 0 };
  }
}

export function priceCart(lines: readonly PriceLine[], discounts: readonly PriceDiscount[], currency: string, context: PriceContext = {}) {
  const definitions = discounts.flatMap((discount) => definitionOf(discount, currency) ?? []);
  const now = Math.floor((context.now ?? new Date()).getTime() / 1000);
  const engineLines = lines.map((line) => ({ ...line }));
  // Shipping profiles (db/0831): the zones each profile in the cart is priced by, as one set the engine reads, and the cart's delivery groups
  // when it ships in two or more (db/0893). Untouched for a shop with none.
  const parts = context.shippingParts;
  const shippingLines = parts?.size ? engineLines.flatMap(line => parts.get(line.id) ?? [line]) : engineLines;
  const selectedId = context.deliverySelection?.shipping;
  const hidden = context.hiddenDeliveryOptionIds;
  const requested = context.shipping && (selectedId || hidden?.size)
    ? { ...context.shipping, ...(selectedId && { selectedId }), ...(hidden?.size && { hiddenIds: [...hidden] }) }
    : context.shipping;
  const { shipping, groups } = resolveDeliveryGroups({ lines: shippingLines, destination: context.destination, currency, now }, requested, context.deliverySelection);
  const response = priceRequest({
    currency,
    now,
    lines: engineLines,
    codes: discounts.map((discount) => discount.code),
    discounts: [...definitions, ...(context.automatic ?? [])],
    customer: context.customer,
    destination: context.destination,
    shipping,
    tax: context.tax,
    giftCards: context.giftCards,
  });

  response.lines = costsInCartOrder(lines, response.lines);
  const keys = response.discounts.map((d) => (d.method === "automatic" ? automaticKey(d.id!) : d.code!));
  const idToKey = new Map(response.discounts.flatMap((d, i) => (d.id ? [[d.id, keys[i]] as const] : [])));

  const orderKeys = new Set(response.discounts.flatMap((d, i) => (d.class === "order" ? [keys[i]] : [])));
  const lineCosts = response.lines.map((line) => {
    const allocations = new Map(line.allocations.map((a) => [idToKey.get(a.discountId)!, a.amountMinor] as const));
    // What Shopify shows as the line's total: the line less the discounts on that line. An order discount is not on the line.
    let lineLevelMinor = line.subtotalMinor;
    for (const [key, amount] of allocations) if (!orderKeys.has(key)) lineLevelMinor -= amount;
    return { line, allocations, lineLevelMinor };
  }).map(({ line, allocations, lineLevelMinor }) => ({
    id: line.id,
    subtotalMinor: line.subtotalMinor,
    totalMinor: line.totalMinor,
    /** The line's total as the Storefront API shows it (order-level discounts left out). */
    lineLevelTotalMinor: lineLevelMinor,
    unitMinor: line.unitMinor,
    listMinor: line.listMinor,
    compareAtMinor: line.compareAtMinor,
    saleApplied: line.saleApplied,
    allocations,
  }));

  const applications: Application[] = response.discounts.map((d, i) => ({
    key: keys[i], id: d.id, method: d.method, code: d.code, title: d.title, kind: d.kind, class: d.class, applicable: d.applicable, reason: d.reason,
    amountMinor: d.amountMinor, shippingAmountMinor: d.shippingAmountMinor, value: d.applicable ? valueOf(d, currency) : null,
  }));
  const discountCodes: DiscountResult[] = applications.flatMap((a) =>
    a.method === "automatic" ? [] : [a.applicable
      ? { code: a.code ?? "", applicable: true as const, value: a.value!, amountMinor: a.amountMinor }
      : { code: a.code ?? "", applicable: false as const, reason: a.reason! }]);

  return {
    subtotalMinor: response.subtotalMinor,
    discountMinor: response.discountMinor,
    /** Items after discounts: what the cart shows as its total. Shipping and tax are in `engine`. */
    totalMinor: response.subtotalMinor - response.discountMinor,
    checkoutChargeMinor: response.subtotalMinor,
    /** The sum of the lines' line-level totals: Shopify's `cost.subtotalAmount`. */
    lineLevelSubtotalMinor: lineCosts.reduce((sum, l) => sum + l.lineLevelTotalMinor, 0n),
    /** Gift cards: what they pay of the cart's total (items, shipping and tax after discounts) and what is left to pay. */
    giftCardMinor: response.giftCardMinor,
    payableMinor: response.payableMinor,
    giftCards: response.giftCards,
    lines: lineCosts,
    discountCodes,
    applications,
    engine: response,
    /** The shipping the engine priced, when shipping profiles changed it from the context's: the zone of a chosen rate is looked up here. */
    ...(shipping !== context.shipping ? { resolvedShipping: shipping } : {}),
    /** The cart's shipments when it ships in two or more, each with all of its rates and the one charged. */
    ...(groups && response.shipping.options.some((o) => o.id.startsWith(`${PROFILES_ZONE_ID}:`)) ? { deliveryGroups: groups } : {}),
  };
}

export type CartPricing = ReturnType<typeof priceCart>;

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
