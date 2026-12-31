import type { DiscountView } from "../../../lib/engine-types.ts";
import { formatMoney } from "../../../lib/format.ts";

/** Labels for the four options in the discount type picker. */
export type DiscountType = "product" | "bxgy" | "order" | "shipping";

export const DISCOUNT_TYPES: readonly { type: DiscountType; label: string; hint: string }[] = [
  { type: "product", label: "Amount off products", hint: "Discount specific products or collections of products" },
  { type: "bxgy", label: "Buy one and get one", hint: "Discount products based on a customer's purchase" },
  { type: "order", label: "Amount off the order", hint: "Discount the total order amount" },
  { type: "shipping", label: "Free shipping", hint: "Offer free shipping on an order" },
];

export const typeLabel = (t: DiscountType): string => DISCOUNT_TYPES.find((x) => x.type === t)?.label ?? "Discount";

export function typeOf(d: Pick<DiscountView, "kind" | "class">): DiscountType {
  if (d.kind === "buy_x_get_y") return "bxgy";
  if (d.kind === "free_shipping" || d.class === "shipping") return "shipping";
  return d.class === "order" ? "order" : "product";
}

export function parseType(raw: string | undefined): DiscountType {
  return raw === "bxgy" || raw === "order" || raw === "shipping" ? raw : "product";
}

export type DiscountStatus = "active" | "scheduled" | "expired";

export function statusOf(d: Pick<DiscountView, "active" | "startsAt" | "endsAt">, now: Date = new Date()): DiscountStatus {
  if (!d.active) return "expired";
  if (d.startsAt && new Date(d.startsAt) > now) return "scheduled";
  if (d.endsAt && new Date(d.endsAt) <= now) return "expired";
  return "active";
}

const pct = (v: string | null) => `${Number(v ?? 0)}%`;

/** The line under a discount's title: "15% off all products • Minimum quantity of 2". */
export function summaryOf(d: DiscountView, fallbackCurrency: string): string {
  const currency = d.currency ?? fallbackCurrency;
  const scope = d.class === "order" ? "entire order" : d.appliesTo === "collections" ? "selected collections" : d.appliesTo === "products" ? "selected products" : "all products";
  const parts: string[] = [];
  switch (d.kind) {
    case "percentage": parts.push(`${pct(d.percentOff)} off ${scope}`); break;
    case "fixed_amount": parts.push(`${formatMoney(d.amountOffMinor ?? "0", currency)} off ${scope}`); break;
    case "free_shipping": parts.push("Free shipping"); break;
    default: parts.push(Number(d.percentOff) >= 100 ? "Buy X get Y free" : `Buy X get Y at ${pct(d.percentOff)} off`);
  }
  if (Number(d.minSubtotalMinor) > 0) parts.push(`Minimum purchase of ${formatMoney(d.minSubtotalMinor, currency)}`);
  if (d.minQuantity > 0) parts.push(`Minimum quantity of ${d.minQuantity}`);
  parts.push(d.customerIds.length > 0 ? "For specific customers" : "For all customers");
  if (d.oncePerCustomer) parts.push("One use per customer");
  return parts.join(" • ");
}
