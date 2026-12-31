// Group refund lines by fulfillment status. Staff can refund shipping, add a private reason and set an amount per
// payment. The engine takes Shopify's RefundInput: refundLineItems (with a restock type), shipping, transactions and a note.

export type RefundFormLine = {
  id: string; productTitle: string; variantTitle: string; sku: string | null; quantity: number; fulfilledQuantity: number; refundedQuantity: number;
  unitPriceMinor: string; discountMinor: string; addedByReturn?: string | null;
};
export type CardStatus = "unfulfilled" | "fulfilled";
export type RefundCard = { status: CardStatus; lines: (RefundFormLine & { max: number })[] };

/** Group lines by fulfillment status, unfulfilled first. Any shipped unit puts the line in the fulfilled group. */
export function refundCards(lines: RefundFormLine[]): RefundCard[] {
  const open = lines.filter((l) => !l.addedByReturn).map((l) => ({ ...l, max: Math.max(0, l.quantity - l.refundedQuantity) })).filter((l) => l.max > 0);
  return (["unfulfilled", "fulfilled"] as const)
    .map((status) => ({ status, lines: open.filter((l) => (l.fulfilledQuantity > 0 ? "fulfilled" : "unfulfilled") === status) }))
    .filter((c) => c.lines.length > 0);
}

/**
 * Whether a card's items may be put back in stock, and why not. A cancelled order's unshipped units went back to stock when it was cancelled, so the engine
 * refuses to CANCEL-restock them again; shipped units can still come back as a return.
 */
export function restockLock(status: CardStatus, orderCancelled: boolean): string | null {
  return orderCancelled && status === "unfulfilled" ? "Cancelled orders were already restocked." : null;
}

export type RefundPick = { lineId: string; quantity: number; status: CardStatus; restock: boolean };
export type RefundTender = { gateway: string; amountMinor: number };
export type RefundBody = {
  refundLineItems?: { lineItemId: string; quantity: number; restockType: "CANCEL" | "RETURN" | "NO_RESTOCK"; locationId?: string }[];
  shipping?: { amountMinor: number };
  transactions: { kind: "REFUND"; gateway?: string; amountMinor: number }[];
  note?: string;
  notify: boolean;
};

/**
 * The POST /orders/:id/refunds body. An unshipped unit put back is a cancel; a shipped one is a return. Lines at 0 and tenders at 0 are left out.
 * A refund of money alone (no item, no shipping) must say why, as the engine requires.
 */
export function refundBody(f: { picks: RefundPick[]; restockLocationId?: string; shippingMinor: number; reason: string; notify: boolean; transactions: RefundTender[] }): RefundBody {
  const items = f.picks.filter((p) => p.quantity > 0).map((p) => {
    const restockType = !p.restock ? "NO_RESTOCK" : p.status === "fulfilled" ? "RETURN" : "CANCEL";
    return {
      lineItemId: p.lineId, quantity: p.quantity, restockType,
      ...(restockType === "RETURN" && f.restockLocationId ? { locationId: f.restockLocationId } : {}),
    } as const;
  });
  const note = f.reason.trim();
  if (!items.length && f.shippingMinor <= 0 && !note) throw new Error("Give a reason for a refund with no items or shipping.");
  return {
    ...(items.length ? { refundLineItems: items } : {}),
    ...(f.shippingMinor > 0 ? { shipping: { amountMinor: f.shippingMinor } } : {}),
    // A tender with no gateway (a refund of money alone, before the engine has split it) lets the engine pay back in its own order.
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

/** True only when a completed quote matches the current item/shipping selection. */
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

/** Guards both the primary Refund CTA and Confirm dialog against stale, in-flight, or failed quotes. */
export function canConfirmRefund(args: {
  busy: boolean;
  totalMinor: number;
  over: boolean;
  unsettled: boolean;
  quote: RefundQuoteState;
  currentKey: string;
}): boolean {
  if (args.busy || args.totalMinor <= 0) return false;
  if (args.over && !args.unsettled) return false;
  return isQuoteFresh(args.quote, args.currentKey);
}
