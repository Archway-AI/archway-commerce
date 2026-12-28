import type { ReturnPolicyView, ReturnView } from "./engine-types.ts";
import { formatMoney } from "./format.ts";
import { LABEL_STATUS, type LabelView } from "./shipping-labels.ts";

// Pure helpers for the returns and exchanges screens: labels, the money maths shown before a return is made, and the order timeline events.

type Tone = "neutral" | "warning" | "success" | "info" | "critical";

/** Shopify's ReturnReason values with the words a merchant sees. */
export const RETURN_REASON_OPTIONS = [
  { value: "SIZE_TOO_SMALL", label: "Size was too small" },
  { value: "SIZE_TOO_LARGE", label: "Size was too large" },
  { value: "COLOR", label: "Color" },
  { value: "STYLE", label: "Style" },
  { value: "DEFECTIVE", label: "Damaged or defective" },
  { value: "NOT_AS_DESCRIBED", label: "Item not as described" },
  { value: "WRONG_ITEM", label: "Wrong item received" },
  { value: "UNWANTED", label: "Changed mind" },
  { value: "OTHER", label: "Other" },
] as const;

const REASON_LABELS: Record<string, string> = {
  ...Object.fromEntries(RETURN_REASON_OPTIONS.map((r) => [r.value, r.label])),
  UNKNOWN: "Unspecified",
  FINAL_SALE: "Final sale item",
  RETURN_PERIOD_ENDED: "Return window ended",
};

export function humanReason(code: string): string {
  return REASON_LABELS[code] ?? code.replace(/_/g, " ").toLowerCase();
}

export function returnStatusMeta(status: ReturnView["status"]): { label: string; tone: Tone } {
  switch (status) {
    case "REQUESTED":
      return { label: "Return requested", tone: "warning" };
    case "OPEN":
      return { label: "Return in progress", tone: "info" };
    case "DECLINED":
      return { label: "Declined", tone: "critical" };
    case "CLOSED":
      return { label: "Returned", tone: "neutral" };
    case "CANCELED":
      return { label: "Return canceled", tone: "neutral" };
  }
}

/** Hide known conflicts. The engine also checks fulfillment, payments and any labels the viewer cannot see. */
export function canCancelReturn(ret: ReturnView, labels: readonly LabelView[]): boolean {
  return ret.status === "OPEN" && !ret.isExchange
    && ret.returnLineItems.length > 0
    && ret.returnLineItems.every((item) => item.processedQuantity === 0 && item.restockedQuantity === 0)
    && !labels.some((label) => LABEL_STATUS[label.status].active)
    && ret.settlements.length === 0
    && BigInt(ret.refund?.requestedMinor ?? "0") === 0n;
}

/** The short status word used in lists. */
export function returnStatusWord(status: ReturnView["status"]): string {
  return status[0]! + status.slice(1).toLowerCase();
}

/** Net balance of a return in one phrase: "Collect $5.00", "Refund $5.00" or "Even". */
export function formatNetBalance(ret: Pick<ReturnView, "financialSummary" | "status">): string {
  if (ret.status === "CANCELED") return "No balance";
  const net = BigInt(ret.financialSummary.netDifferenceMinor);
  const cur = ret.financialSummary.currency;
  if (net === 0n) return "Even";
  if (net > 0n) return `Collect ${formatMoney(net, cur)}`;
  return `Refund ${formatMoney(-net, cur)}`;
}

/** `amount * percent / 100`, rounded half up. The percent keeps two decimals. */
export function percentOfMinor(amountMinor: bigint, percent: number): bigint {
  if (amountMinor <= 0n || !(percent > 0)) return 0n;
  return (amountMinor * BigInt(Math.round(percent * 100)) * 2n + 10_000n) / 20_000n;
}

export type EstimateInput = {
  /** One entry per selected order line. */
  returns: { unitPriceMinor: string; quantity: number }[];
  /** One entry per exchange item. `discountPercent` is 0 to 100. */
  exchanges: { unitPriceMinor: string; quantity: number; discountPercent: number }[];
  policy: Pick<ReturnPolicyView, "restockingFeePercent" | "freeReturnShipping" | "effectiveReturnShippingFeeMinor"> | null;
};

export type Estimate = {
  returnTotalMinor: bigint;
  restockingFeeMinor: bigint;
  shippingFeeMinor: bigint;
  exchangeTotalMinor: bigint;
  /** What the customer gets back for the returned items, after fees. Never below zero. */
  creditMinor: bigint;
  /** Exchange total minus credit. Above zero the customer pays; below zero the shop refunds. */
  netMinor: bigint;
};

/** The money a return or exchange comes to, from the policy's fees. The engine computes the real figures when the return is made. */
export function estimateReturn({ returns, exchanges, policy }: EstimateInput): Estimate {
  const returnTotalMinor = returns.reduce((sum, l) => sum + BigInt(l.unitPriceMinor) * BigInt(l.quantity), 0n);
  const restockingFeeMinor = policy ? percentOfMinor(returnTotalMinor, policy.restockingFeePercent) : 0n;
  const shippingFeeMinor = policy && !policy.freeReturnShipping && returnTotalMinor > 0n ? BigInt(policy.effectiveReturnShippingFeeMinor) : 0n;
  const exchangeTotalMinor = exchanges.reduce((sum, e) => {
    const gross = BigInt(e.unitPriceMinor) * BigInt(e.quantity);
    return sum + gross - percentOfMinor(gross, e.discountPercent);
  }, 0n);
  const fees = restockingFeeMinor + shippingFeeMinor;
  const creditMinor = returnTotalMinor > fees ? returnTotalMinor - fees : 0n;
  return { returnTotalMinor, restockingFeeMinor, shippingFeeMinor, exchangeTotalMinor, creditMinor, netMinor: exchangeTotalMinor - creditMinor };
}

/** "1 × Blue tee, 2 × Cap" for an exchange; empty for a plain return. */
export function exchangeSummary(ret: Pick<ReturnView, "exchangeLineItems">): string {
  return ret.exchangeLineItems.map((e) => `${e.quantity} × ${e.title}`).join(", ");
}

export type ReturnEvent = { at: string; label: string; detail: string };

/** Events of the returns on an order, for the order timeline. */
export function returnTimelineEvents(returns: readonly ReturnView[]): ReturnEvent[] {
  const events: ReturnEvent[] = [];
  for (const ret of returns) {
    const kind = ret.isExchange ? "Exchange" : "Return";
    events.push({
      at: ret.requestedAt,
      label: `${kind} ${ret.name} requested`,
      detail: `${ret.totalQuantity} ${ret.totalQuantity === 1 ? "item" : "items"}${ret.isExchange ? `, exchange for ${exchangeSummary(ret)}` : ""}`,
    });
    if (ret.requestApprovedAt) {
      events.push({
        at: ret.requestApprovedAt,
        label: `${kind} ${ret.name} approved`,
        detail: ret.isExchange ? "Exchange stock reserved and a new fulfillment opened" : "Return authorized",
      });
    }
    if (ret.declinedAt) {
      events.push({
        at: ret.declinedAt,
        label: `${kind} ${ret.name} declined`,
        detail: `${humanReason(ret.decline?.reason ?? "OTHER")}${ret.decline?.note ? `: ${ret.decline.note}` : ""}`,
      });
    }
    for (const s of ret.settlements) {
      events.push({
        at: s.updatedAt,
        label: s.direction === "charge" ? `Exchange payment ${s.status}` : `Return refund ${s.status}`,
        detail: `${formatMoney(s.amountMinor, s.currency)} for ${ret.name}`,
      });
    }
    if (ret.closedAt) events.push({ at: ret.closedAt, label: `${kind} ${ret.name} closed`, detail: "Completed" });
    if (ret.status === "CANCELED") events.push({ at: ret.updatedAt, label: `${kind} ${ret.name} canceled`, detail: "Items remain fulfilled" });
  }
  return events;
}

export function matchesReturn(item: ReturnView, query: string): boolean {
  const term = query.trim().toLowerCase();
  return [item.name, item.order?.name, item.order?.number, returnStatusWord(item.status), item.isExchange ? "Exchange" : "Return"]
    .some(value => value != null && String(value).toLowerCase().includes(term));
}
