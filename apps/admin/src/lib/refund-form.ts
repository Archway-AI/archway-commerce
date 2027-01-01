// Group refund lines by fulfillment status so partially fulfilled lines expose independent CANCEL and RETURN capacities.
// Both quote previews (POST /orders/:id/refunds/suggest) and submissions (POST /orders/:id/refunds) share buildRefundLineItems.

export type RefundFormLine = {
  id: string;
  productTitle: string;
  variantTitle: string;
  sku: string | null;
  quantity: number;
  fulfilledQuantity: number;
  refundedQuantity: number;
  refundableQuantity?: number;
  cancellableQuantity?: number;
  returnableQuantity?: number;
  unitPriceMinor: string;
  discountMinor: string;
  addedByEdit?: string | null;
  addedByReturn?: string | null;
};

export type CardStatus = "unfulfilled" | "fulfilled";

export type RefundCardLine = RefundFormLine & {
  selectionKey: string;
  max: number;
  restockableMax: number;
  refundableMax: number;
};

export type RefundCard = { status: CardStatus; lines: RefundCardLine[] };

export function refundSelectionKey(status: CardStatus, lineId: string): string {
  return `${status}:${lineId}`;
}

/** Split lines across Unfulfilled (CANCEL) and Fulfilled (RETURN) cards using exact server capacities when provided. */
export function refundCards(lines: RefundFormLine[]): RefundCard[] {
  const unfulfilled: RefundCardLine[] = [];
  const fulfilled: RefundCardLine[] = [];

  for (const l of lines) {
    if (l.addedByReturn || l.addedByEdit) continue;
    const refundable = Math.max(0, l.refundableQuantity ?? (l.quantity - l.refundedQuantity));
    if (refundable <= 0) continue;

    const hasServerCapacities = l.cancellableQuantity !== undefined || l.returnableQuantity !== undefined;
    const cancellable = hasServerCapacities
      ? Math.min(refundable, Math.max(0, l.cancellableQuantity ?? 0))
      : Math.min(refundable, Math.max(0, l.quantity - l.fulfilledQuantity));
    const returnable = hasServerCapacities
      ? Math.min(refundable, Math.max(0, l.returnableQuantity ?? 0))
      : Math.min(refundable, Math.max(0, l.fulfilledQuantity));

    const nonRestockable = Math.max(0, refundable - cancellable - returnable);
    const rawUnfulfilled = Math.max(0, l.quantity - l.fulfilledQuantity);
    const extraUnfulfilled = Math.min(nonRestockable, Math.max(0, rawUnfulfilled - cancellable));
    const extraFulfilled = nonRestockable - extraUnfulfilled;

    const unfulfilledMax = Math.min(refundable, cancellable + extraUnfulfilled);
    const fulfilledMax = Math.min(refundable, returnable + extraFulfilled);

    if (unfulfilledMax > 0) {
      unfulfilled.push({
        ...l,
        selectionKey: refundSelectionKey("unfulfilled", l.id),
        max: unfulfilledMax,
        restockableMax: cancellable,
        refundableMax: refundable,
      });
    }
    if (fulfilledMax > 0) {
      fulfilled.push({
        ...l,
        selectionKey: refundSelectionKey("fulfilled", l.id),
        max: fulfilledMax,
        restockableMax: returnable,
        refundableMax: refundable,
      });
    }
  }

  return (
    [
      { status: "unfulfilled" as const, lines: unfulfilled },
      { status: "fulfilled" as const, lines: fulfilled },
    ] satisfies RefundCard[]
  ).filter((c) => c.lines.length > 0);
}

/** Remaining selectable units for a card row, capped by refundableQuantity and (when restocking) restockableMax. */
export function maxSelectableForCardLine(
  cardLine: Pick<RefundCardLine, "id" | "max" | "restockableMax" | "refundableMax">,
  status: CardStatus,
  quantities: Record<string, number>,
  restockChecked = false,
): number {
  const otherStatus: CardStatus = status === "unfulfilled" ? "fulfilled" : "unfulfilled";
  const otherQty = Math.max(0, quantities[refundSelectionKey(otherStatus, cardLine.id)] ?? 0);
  const cardCap = restockChecked ? Math.min(cardLine.max, cardLine.restockableMax) : cardLine.max;
  return Math.max(0, Math.min(cardCap, cardLine.refundableMax - otherQty));
}

/**
 * Whether a card's items may be put back in stock, and why not. A cancelled order's unshipped units went back to stock when it was cancelled, so the engine
 * refuses to CANCEL-restock them again; shipped units can still come back as a return.
 */
export function restockLock(
  status: CardStatus,
  orderCancelled: boolean,
  cardLines?: readonly Pick<RefundCardLine, "restockableMax">[],
): string | null {
  if (orderCancelled && status === "unfulfilled") return "Cancelled orders were already restocked.";
  if (cardLines && cardLines.length > 0 && cardLines.every((l) => l.restockableMax <= 0)) {
    return status === "unfulfilled"
      ? "Unfulfilled stock for these items was already released."
      : "Fulfilled stock for these items was already restocked or is held by a return.";
  }
  return null;
}

export type RefundPick = {
  lineId: string;
  quantity: number;
  status: CardStatus;
  restock: boolean;
  productTitle?: string;
  refundableMax?: number;
  restockableMax?: number;
};

export type RefundLineItemPayload = {
  lineItemId: string;
  quantity: number;
  restockType: "CANCEL" | "RETURN" | "NO_RESTOCK";
  locationId?: string;
};

type BuildRefundLineItemsResult =
  | { ok: true; items: RefundLineItemPayload[]; splitDispositionError: null }
  | { ok: false; items: []; splitDispositionError: string };

/**
 * Build canonical refundLineItems shared by /orders/:id/refunds/suggest and /orders/:id/refunds.
 * Never emits duplicate lineItemId entries: combines dual-card NO_RESTOCK picks into one item,
 * and rejects dual-card picks where either side requests CANCEL or RETURN restocking.
 */
export function buildRefundLineItems(
  picks: readonly RefundPick[],
  restockLocationId?: string,
): BuildRefundLineItemsResult {
  const grouped = new Map<string, RefundPick[]>();
  for (const pick of picks) {
    if (pick.quantity <= 0) continue;
    const bucket = grouped.get(pick.lineId);
    if (bucket) bucket.push(pick);
    else grouped.set(pick.lineId, [pick]);
  }

  const items: RefundLineItemPayload[] = [];
  for (const [lineItemId, group] of grouped) {
    const resolved = group.map((p) => ({
      pick: p,
      restockType: (!p.restock ? "NO_RESTOCK" : p.status === "fulfilled" ? "RETURN" : "CANCEL") as "CANCEL" | "RETURN" | "NO_RESTOCK",
    }));

    const totalQuantity = group.reduce((sum, p) => sum + p.quantity, 0);
    const cap = group.find((p) => p.refundableMax !== undefined)?.refundableMax;
    if (cap !== undefined && totalQuantity > cap) {
      const label = group.find((p) => p.productTitle)?.productTitle;
      const itemText = label ? `"${label}"` : "this item";
      return {
        ok: false,
        items: [],
        splitDispositionError: `Only ${cap} unit(s) of ${itemText} can still be refunded across unfulfilled and fulfilled quantities.`,
      };
    }

    if (resolved.length === 1) {
      const only = resolved[0]!;
      if (
        only.pick.restock &&
        only.pick.restockableMax !== undefined &&
        only.pick.quantity > only.pick.restockableMax
      ) {
        const label = only.pick.productTitle ?? group.find((p) => p.productTitle)?.productTitle;
        const itemText = label ? `"${label}"` : "this item";
        return {
          ok: false,
          items: [],
          splitDispositionError: `Only ${only.pick.restockableMax} unit(s) of ${itemText} can be ${only.restockType}-restocked. Lower the quantity or uncheck Restock items to refund as NO_RESTOCK.`,
        };
      }
      items.push({
        lineItemId,
        quantity: only.pick.quantity,
        restockType: only.restockType,
        ...(only.restockType === "RETURN" && restockLocationId ? { locationId: restockLocationId } : {}),
      });
      continue;
    }

    if (resolved.every((entry) => entry.restockType === "NO_RESTOCK")) {
      items.push({
        lineItemId,
        quantity: totalQuantity,
        restockType: "NO_RESTOCK",
      });
      continue;
    }

    const label = group.find((p) => p.productTitle)?.productTitle;
    const itemText = label ? `"${label}"` : "the same item";
    return {
      ok: false,
      items: [],
      splitDispositionError: `Unshipped (CANCEL) and fulfilled (RETURN) restocks for ${itemText} must be submitted in separate refunds, or uncheck Restock items on both cards to refund them together as NO_RESTOCK.`,
    };
  }

  return { ok: true, items, splitDispositionError: null };
}

type SuggestRefundBody = {
  refundLineItems: RefundLineItemPayload[];
  shipping?: { amountMinor: number };
};

export function buildSuggestBody(args: {
  items: RefundLineItemPayload[];
  shippingMinor: number | null;
}): SuggestRefundBody {
  return {
    refundLineItems: args.items,
    ...(args.shippingMinor !== null ? { shipping: { amountMinor: args.shippingMinor } } : {}),
  };
}

export type RefundTender = { gateway: string; amountMinor: number };
export type RefundBody = {
  refundLineItems?: RefundLineItemPayload[];
  shipping?: { amountMinor: number };
  transactions: { kind: "REFUND"; gateway?: string; amountMinor: number }[];
  note?: string;
  notify: boolean;
};

/**
 * The POST /orders/:id/refunds body. Uses buildRefundLineItems so submission matches the quote exactly.
 * A refund of money alone (no item, no shipping) must say why, as the engine requires.
 */
export function refundBody(f: {
  picks: RefundPick[];
  restockLocationId?: string;
  shippingMinor: number;
  reason: string;
  notify: boolean;
  transactions: RefundTender[];
}): RefundBody {
  const built = buildRefundLineItems(f.picks, f.restockLocationId);
  if (!built.ok) throw new Error(built.splitDispositionError);
  const items = built.items;
  const note = f.reason.trim();
  if (!items.length && f.shippingMinor <= 0 && !note) throw new Error("Give a reason for a refund with no items or shipping.");
  return {
    ...(items.length ? { refundLineItems: items } : {}),
    ...(f.shippingMinor > 0 ? { shipping: { amountMinor: f.shippingMinor } } : {}),
    transactions: f.transactions.filter((t) => t.amountMinor > 0).map((t) => ({ kind: "REFUND" as const, ...(t.gateway ? { gateway: t.gateway } : {}), amountMinor: t.amountMinor })),
    ...(note ? { note } : {}),
    notify: f.notify,
  };
}

const GATEWAY_LABELS: Record<string, string> = {
  stripe: "Original payment (card)",
  braintree: "Braintree",
  paypal: "PayPal",
  store_credit: "Store credit",
  gift_card: "Gift card",
  replacement_gift_card: "New gift card",
};

/** Label each refund amount with its payment method. */
export function gatewayLabel(gateway: string): string {
  const trimmed = gateway.trim();
  if (!trimmed) return "Original payment";
  const key = trimmed.toLowerCase();
  const known = GATEWAY_LABELS[key];
  if (known) return known;
  const words = key.replace(/[_-]+/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Explicit freshness state for the suggested refund quote, keyed by the serialized selection and a monotonic nonce. */
export type RefundQuoteState =
  | { status: "loading"; key: string; nonce: number }
  | { status: "ready"; key: string; nonce: number }
  | { status: "error"; key: string; nonce: number; message: string };

/** True only when a completed quote matches the current item/shipping/restock selection. */
export function isQuoteFresh(quote: RefundQuoteState, currentKey: string): boolean {
  return quote.status === "ready" && quote.key === currentKey;
}

/** Resolves an arriving quote response against the active monotonic nonce; stale out-of-order responses are ignored. */
export function applyQuoteResponse(
  current: RefundQuoteState,
  response: {
    activeNonce: number;
    responseNonce: number;
    key: string;
    ok: boolean;
    error?: string | null | undefined;
  },
): RefundQuoteState {
  if (response.responseNonce !== response.activeNonce) return current;
  if (!response.ok) {
    return {
      status: "error",
      key: response.key,
      nonce: response.responseNonce,
      message: response.error ?? "The refund could not be calculated.",
    };
  }
  return { status: "ready", key: response.key, nonce: response.responseNonce };
}

/** Guards both the primary Refund CTA and Confirm dialog against stale, in-flight, conflicted, or failed quotes. */
export function canConfirmRefund(args: {
  busy: boolean;
  totalMinor: number;
  over: boolean;
  unsettled: boolean;
  quote: RefundQuoteState;
  currentKey: string;
  splitDispositionError?: string | null;
}): boolean {
  if (args.busy || args.totalMinor <= 0 || args.splitDispositionError) return false;
  if (args.over && !args.unsettled) return false;
  return isQuoteFresh(args.quote, args.currentKey);
}
