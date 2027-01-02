// Group refund lines by fulfillment status so partially fulfilled lines expose independent CANCEL and RETURN capacities.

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

export function buildMixedLinePicks(
  line: RefundFormLine,
  selection: {
    returnQuantity: number;
    cancelQuantity: number;
    restockReturn?: boolean;
    restockCancel?: boolean;
  },
): RefundPick[] {
  const refundableMax = Math.max(0, line.refundableQuantity ?? (line.quantity - line.refundedQuantity));
  const hasServerCapacities = line.cancellableQuantity !== undefined || line.returnableQuantity !== undefined;
  const cancellableMax = hasServerCapacities
    ? Math.min(refundableMax, Math.max(0, line.cancellableQuantity ?? 0))
    : Math.min(refundableMax, Math.max(0, line.quantity - line.fulfilledQuantity));
  const returnableMax = hasServerCapacities
    ? Math.min(refundableMax, Math.max(0, line.returnableQuantity ?? 0))
    : Math.min(refundableMax, Math.max(0, line.fulfilledQuantity));

  const picks: RefundPick[] = [];
  if (selection.cancelQuantity > 0) {
    picks.push({
      lineId: line.id,
      productTitle: line.productTitle,
      refundableMax,
      restockableMax: cancellableMax,
      quantity: selection.cancelQuantity,
      status: "unfulfilled",
      restock: selection.restockCancel ?? cancellableMax > 0,
    });
  }
  if (selection.returnQuantity > 0) {
    picks.push({
      lineId: line.id,
      productTitle: line.productTitle,
      refundableMax,
      restockableMax: returnableMax,
      quantity: selection.returnQuantity,
      status: "fulfilled",
      restock: selection.restockReturn ?? returnableMax > 0,
    });
  }
  return picks;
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

export type RefundLegKind = "single" | "return" | "cancel";

export type RefundExecutionLeg = {
  id: RefundLegKind;
  label: string;
  keySuffix: "" | ":return" | ":cancel";
  items: RefundLineItemPayload[];
  shippingMinor: number | null;
};

export type RefundExecutionPlan =
  | { ok: true; mode: "single"; legs: [RefundExecutionLeg]; error: null }
  | { ok: true; mode: "coordinated"; legs: [RefundExecutionLeg, RefundExecutionLeg]; error: null }
  | { ok: false; mode: "invalid"; legs: []; error: string };

export function deriveLegIdempotencyKey(baseKey: string, legId: RefundLegKind): string {
  if (legId === "return") return `${baseKey}:return`;
  if (legId === "cancel") return `${baseKey}:cancel`;
  return baseKey;
}

function validateRefundPicks(picks: readonly RefundPick[]): string | null {
  const byLine = new Map<string, RefundPick[]>();
  for (const pick of picks) {
    if (pick.quantity <= 0) continue;
    const bucket = byLine.get(pick.lineId);
    if (bucket) bucket.push(pick);
    else byLine.set(pick.lineId, [pick]);
  }
  for (const group of byLine.values()) {
    const label = group.find((p) => p.productTitle)?.productTitle;
    const itemText = label ? `"${label}"` : "this item";
    const totalQuantity = group.reduce((sum, p) => sum + p.quantity, 0);
    const cap = group.find((p) => p.refundableMax !== undefined)?.refundableMax;
    if (cap !== undefined && totalQuantity > cap) {
      return `Only ${cap} unit(s) of ${itemText} can still be refunded across unfulfilled and fulfilled quantities.`;
    }
    for (const status of ["fulfilled", "unfulfilled"] as const) {
      const side = group.filter((p) => p.status === status);
      if (side.length > 1 && new Set(side.map((p) => p.restock)).size > 1) {
        return `Conflicting restock selections for ${itemText} in the same fulfillment group.`;
      }
      const restockSide = side.filter((p) => p.restock);
      if (restockSide.length > 0) {
        const restockQty = restockSide.reduce((sum, p) => sum + p.quantity, 0);
        const restockCap = restockSide.find((p) => p.restockableMax !== undefined)?.restockableMax;
        if (restockCap !== undefined && restockQty > restockCap) {
          const restockType = status === "fulfilled" ? "RETURN" : "CANCEL";
          return `Only ${restockCap} unit(s) of ${itemText} can be ${restockType}-restocked. Lower the quantity or uncheck Restock items to refund as NO_RESTOCK.`;
        }
      }
    }
  }
  return null;
}

export function buildRefundExecutionPlan(
  picks: readonly RefundPick[],
  restockLocationId?: string,
  shippingMinor: number | null = null,
): RefundExecutionPlan {
  const validationError = validateRefundPicks(picks);
  if (validationError) {
    return { ok: false, mode: "invalid", legs: [], error: validationError };
  }

  const single = buildRefundLineItems(picks, restockLocationId);
  if (single.ok) {
    return {
      ok: true,
      mode: "single",
      legs: [
        {
          id: "single",
          label: "Refund",
          keySuffix: "",
          items: single.items,
          shippingMinor,
        },
      ],
      error: null,
    };
  }

  const fulfilledPicks = picks.filter((p) => p.quantity > 0 && p.status === "fulfilled");
  const unfulfilledPicks = picks.filter((p) => p.quantity > 0 && p.status === "unfulfilled");
  const collapseSide = (sidePicks: readonly RefundPick[], status: CardStatus): RefundLineItemPayload[] => {
    const byLine = new Map<string, { quantity: number; restock: boolean }>();
    for (const pick of sidePicks) {
      const existing = byLine.get(pick.lineId);
      if (existing) {
        existing.quantity += pick.quantity;
        existing.restock = existing.restock || pick.restock;
      } else {
        byLine.set(pick.lineId, { quantity: pick.quantity, restock: pick.restock });
      }
    }
    const items: RefundLineItemPayload[] = [];
    for (const [lineItemId, entry] of byLine) {
      const restockType = !entry.restock ? "NO_RESTOCK" : status === "fulfilled" ? "RETURN" : "CANCEL";
      items.push({
        lineItemId,
        quantity: entry.quantity,
        restockType,
        ...(restockType === "RETURN" && restockLocationId ? { locationId: restockLocationId } : {}),
      });
    }
    return items;
  };

  const returnItems = collapseSide(fulfilledPicks, "fulfilled");
  const cancelItems = collapseSide(unfulfilledPicks, "unfulfilled");

  return {
    ok: true,
    mode: "coordinated",
    legs: [
      {
        id: "return",
        label: "Step 1: Return fulfilled items",
        keySuffix: ":return",
        items: returnItems,
        shippingMinor,
      },
      {
        id: "cancel",
        label: "Step 2: Cancel unfulfilled items",
        keySuffix: ":cancel",
        items: cancelItems,
        shippingMinor: null,
      },
    ],
    error: null,
  };
}

export type SuggestedRefundQuote = {
  amountMinor: string;
  subtotalMinor: string;
  totalTaxMinor: string;
  maximumRefundableMinor: string;
  shipping: { amountMinor: string; maximumRefundableMinor: string };
  suggestedTransactions: { gateway: string; amountMinor: string; maximumRefundableMinor: string }[];
};

function toMinorBigInt(value: string | number | bigint | null | undefined): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return Number.isFinite(value) ? BigInt(Math.trunc(value)) : 0n;
  if (typeof value === "string" && value.trim() !== "") {
    try {
      return BigInt(value.trim());
    } catch {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? BigInt(Math.trunc(parsed)) : 0n;
    }
  }
  return 0n;
}

export function combineSuggestedRefunds(quotes: readonly SuggestedRefundQuote[]): SuggestedRefundQuote {
  if (quotes.length === 0) {
    return {
      amountMinor: "0",
      subtotalMinor: "0",
      totalTaxMinor: "0",
      maximumRefundableMinor: "0",
      shipping: { amountMinor: "0", maximumRefundableMinor: "0" },
      suggestedTransactions: [],
    };
  }
  if (quotes.length === 1) return quotes[0]!;

  let amountMinor = 0n;
  let subtotalMinor = 0n;
  let totalTaxMinor = 0n;
  let shippingAmountMinor = 0n;
  const gatewayOrder: string[] = [];
  const gatewayMax = new Map<string, bigint>();
  const gatewayRawSum = new Map<string, bigint>();

  for (const quote of quotes) {
    amountMinor += toMinorBigInt(quote.amountMinor);
    subtotalMinor += toMinorBigInt(quote.subtotalMinor);
    totalTaxMinor += toMinorBigInt(quote.totalTaxMinor);
    shippingAmountMinor += toMinorBigInt(quote.shipping.amountMinor);
    for (const tx of quote.suggestedTransactions) {
      if (!gatewayMax.has(tx.gateway)) {
        gatewayOrder.push(tx.gateway);
        gatewayMax.set(tx.gateway, toMinorBigInt(tx.maximumRefundableMinor));
      } else {
        const currentMax = gatewayMax.get(tx.gateway)!;
        const candidateMax = toMinorBigInt(tx.maximumRefundableMinor);
        if (candidateMax > currentMax) gatewayMax.set(tx.gateway, candidateMax);
      }
      gatewayRawSum.set(tx.gateway, (gatewayRawSum.get(tx.gateway) ?? 0n) + toMinorBigInt(tx.amountMinor));
    }
  }

  const exceedsAnyGatewayMax = gatewayOrder.some(
    (gw) => (gatewayRawSum.get(gw) ?? 0n) > (gatewayMax.get(gw) ?? 0n),
  );
  const suggestedTransactions: SuggestedRefundQuote["suggestedTransactions"] = [];
  if (!exceedsAnyGatewayMax) {
    for (const gw of gatewayOrder) {
      suggestedTransactions.push({
        gateway: gw,
        amountMinor: (gatewayRawSum.get(gw) ?? 0n).toString(),
        maximumRefundableMinor: (gatewayMax.get(gw) ?? 0n).toString(),
      });
    }
  } else {
    let remaining = amountMinor;
    for (const gw of gatewayOrder) {
      const cap = gatewayMax.get(gw) ?? 0n;
      const take = remaining > cap ? cap : remaining > 0n ? remaining : 0n;
      remaining -= take;
      suggestedTransactions.push({
        gateway: gw,
        amountMinor: take.toString(),
        maximumRefundableMinor: cap.toString(),
      });
    }
  }

  return {
    amountMinor: amountMinor.toString(),
    subtotalMinor: subtotalMinor.toString(),
    totalTaxMinor: totalTaxMinor.toString(),
    maximumRefundableMinor: quotes[0]!.maximumRefundableMinor,
    shipping: {
      amountMinor: shippingAmountMinor.toString(),
      maximumRefundableMinor: quotes[0]!.shipping.maximumRefundableMinor,
    },
    suggestedTransactions,
  };
}

export function allocateTransactionsForLegs(
  tenders: readonly RefundTender[],
  legQuotedAmountsMinor: readonly number[],
): RefundTender[][] {
  const pool = tenders
    .filter((t) => t.amountMinor > 0)
    .map((t) => ({ gateway: t.gateway, remaining: Math.max(0, Math.trunc(t.amountMinor)) }));
  const totalEntered = pool.reduce((sum, entry) => sum + entry.remaining, 0);
  const allocations: RefundTender[][] = [];
  let unallocated = totalEntered;

  for (let i = 0; i < legQuotedAmountsMinor.length; i += 1) {
    const isLast = i === legQuotedAmountsMinor.length - 1;
    const quoted = Math.max(0, Math.trunc(legQuotedAmountsMinor[i] ?? 0));
    let target = isLast ? unallocated : Math.min(unallocated, quoted);
    unallocated -= target;

    const legTenders: RefundTender[] = [];
    for (const entry of pool) {
      if (target <= 0) break;
      if (entry.remaining <= 0) continue;
      const take = Math.min(entry.remaining, target);
      entry.remaining -= take;
      target -= take;
      legTenders.push({ gateway: entry.gateway, amountMinor: take });
    }
    allocations.push(legTenders);
  }
  return allocations;
}

export type CoordinatedRefundLegRequest = {
  legId: "return" | "cancel";
  label: string;
  idempotencyKey: string;
  amountMinor: number;
  body: RefundBody;
};

export function buildCoordinatedRefundRequests(args: {
  baseKey: string;
  plan: Extract<RefundExecutionPlan, { mode: "coordinated" }>;
  legQuotes: readonly SuggestedRefundQuote[];
  transactions: readonly RefundTender[];
  reason: string;
  notify: boolean;
}): CoordinatedRefundLegRequest[] {
  const quotedAmounts = args.plan.legs.map((_, idx) => Number(toMinorBigInt(args.legQuotes[idx]?.amountMinor)));
  const allocated = allocateTransactionsForLegs(args.transactions, quotedAmounts);
  const note = args.reason.trim();

  return args.plan.legs.map((leg, idx) => {
    const legTenders = allocated[idx] ?? [];
    const amountMinor = legTenders.reduce((sum, t) => sum + t.amountMinor, 0);
    const shippingMinor = leg.shippingMinor ?? 0;
    const body: RefundBody = {
      ...(leg.items.length ? { refundLineItems: leg.items } : {}),
      ...(shippingMinor > 0 ? { shipping: { amountMinor: shippingMinor } } : {}),
      transactions: legTenders.map((t) => ({
        kind: "REFUND" as const,
        ...(t.gateway ? { gateway: t.gateway } : {}),
        amountMinor: t.amountMinor,
      })),
      ...(note ? { note } : {}),
      notify: idx === args.plan.legs.length - 1 ? args.notify : false,
    };
    return {
      legId: leg.id as "return" | "cancel",
      label: leg.label,
      idempotencyKey: deriveLegIdempotencyKey(args.baseKey, leg.id),
      amountMinor,
      body,
    };
  });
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
