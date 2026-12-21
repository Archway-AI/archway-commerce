// LandedCostPort (payments Wave 2 ADR §2): Delivered Duty Paid (DDP) duties, import taxes and customs fees, separate from TaxProviderPort.
// This file holds the port contract and the pure money invariants every caller shares: no double taxation (I-B1), the order total (I-B2),
// landed-cost refund component caps (OD-2) and the frozen-checkout requote rule. Every amount is a bigint of minor units, and every sum or
// difference goes through src/money/. Nothing here touches the database or the network.
import { createHash } from "node:crypto";
import type { CallOptions } from "../checkout/stripe.ts";
import { minMinor, subtractMinor, sumMinor } from "../money/money.ts";
import type { Result, Write } from "../payments/port.ts";

export type LandedCostProviderId = "none" | "zonos";
/** A provider that is actually called. `none` never places a gate hold or reaches a network. */
export type ActiveLandedCostProviderId = Exclude<LandedCostProviderId, "none">;
/** DDU is treated as DAP (Incoterms 2010 retired DDU). */
export type Incoterm = "DDP" | "DAP";
/** The frozen routing decision on `cm__checkouts.landed_cost_mode` / `cm__orders.landed_cost_mode`. NULL (domestic) is `null`. */
export type LandedCostMode = "ddp" | "dap";
export type TaxMode = "none" | "stripe_tax";

export type LandedCostLine = {
  lineId: string; variantId: string | null; quantity: number;
  unitValueMinor: bigint; hsCode: string | null; countryOfOrigin: string | null;
  weightGrams: number | null; description: string;
};
export type LandedCostDestination = { country: string; region: string | null; postalCode: string | null };
export type LandedCostQuoteInput = Write & {
  scope: string; currency: string; shipFromCountry: string;
  destination: LandedCostDestination;
  lines: LandedCostLine[]; shippingMinor: bigint; discountMinor: bigint; incoterm: Incoterm;
};
export type LandedCostQuoteRequest = LandedCostQuoteInput;
export type LandedCostLineDuty = { dutyMinor: bigint; importTaxMinor: bigint };
export type LandedCostQuote = {
  quoteId: string | null; expiresAt: string | null; incoterm: Incoterm; currency: string;
  dutyMinor: bigint; importTaxMinor: bigint; customsFeeMinor: bigint;
  lineDuties: Record<string, LandedCostLineDuty>;
  guaranteed: boolean;
};
/** What `cm__landed_cost_quotes.line_snapshot` holds: item data only (§3.6). No party, address or buyer field exists on this type. */
export type LandedCostLineSnapshot = {
  lineId: string; variantId: string | null; quantity: number; unitValueMinor: string;
  hsCode: string | null; countryOfOrigin: string | null; weightGrams: number | null;
};
/** A quote bound to the exact cart it priced. A changed input or an expired quote needs a requote (§2.2 quote freshness). */
export type BoundLandedCostQuote = LandedCostQuote & { fingerprint: string; lineSnapshot: LandedCostLineSnapshot[] };

export type LandedCostCommitRequest = Write & {
  orderId: string; quoteId: string; snapshotId: string;
  /** The quote's expiry as stored on the quote row. A commit past it is refused before any provider call. */
  quoteExpiresAt: string;
  /** Set by reconciliation after an `unknown` commit: look the order up first and never create it blindly. */
  recovering?: boolean;
};
export type LandedCostReceipt = { orderRef: string | null; guaranteed: boolean };
export type LandedCostCommitResult = LandedCostReceipt;
export type LandedCostCancelRequest = Write & { orderRef: string };
export type LandedCostDrawbackRequest = Write & {
  orderRef: string; refundId: string; currency: string; dutyMinor: bigint; importTaxMinor: bigint;
};
export type LandedCostDrawbackReceipt = { drawbackRef: string; state: "requested" | "confirmed" };
export type LandedCostStatus = { state: "off" | "ready" | "blocked"; reasonCode: string | null };
export type LandedCostResult<T> = Result<T>;

export interface LandedCostPort {
  readonly id: LandedCostProviderId;
  readonly accountRef?: string;
  readonly live?: boolean;
  quote(p: LandedCostQuoteInput, o: CallOptions): LandedCostResult<LandedCostQuote>;
  commit(p: LandedCostCommitRequest, o: CallOptions): LandedCostResult<LandedCostReceipt>;
  cancel(p: LandedCostCancelRequest, o: CallOptions): LandedCostResult<void>;
  requestDrawback?(p: LandedCostDrawbackRequest, o: CallOptions): LandedCostResult<LandedCostDrawbackReceipt>;
  status(o: CallOptions): LandedCostResult<LandedCostStatus>;
}

/** Zero quote, null ids, "off": the landed-cost counterpart of noneTaxProvider (src/tax/port.ts). */
export const noneLandedCost: LandedCostPort = {
  id: "none", live: false, accountRef: "test",
  quote: async p => ({ ok: true, value: {
    quoteId: null, expiresAt: null, incoterm: p.incoterm, currency: p.currency,
    dutyMinor: 0n, importTaxMinor: 0n, customsFeeMinor: 0n, lineDuties: {}, guaranteed: false,
  } }),
  commit: async () => ({ ok: true, value: { orderRef: null, guaranteed: false } }),
  cancel: async () => ({ ok: true, value: undefined }),
  status: async () => ({ ok: true, value: { state: "off", reasonCode: null } }),
};

export const incotermForMode = (mode: LandedCostMode): Incoterm => (mode === "ddp" ? "DDP" : "DAP");

export type LandedCostInvariantCode =
  | "double_taxation" | "tax_mode_not_none" | "landed_cost_without_ddp" | "negative_component" | "negative_total"
  | "refund_exceeds_collected" | "landed_cost_unavailable";

/** A broken landed-cost invariant. `code` is stable for callers and tests; the message never carries an amount or a party field. */
export class LandedCostInvariantError extends Error {
  readonly code: LandedCostInvariantCode;
  readonly field: string | null;
  constructor(code: LandedCostInvariantCode, field: string | null = null) {
    super(field ? `${code}: ${field}` : code);
    this.name = "LandedCostInvariantError";
    this.code = code;
    this.field = field;
  }
}

export type LandedCostComponents = { dutyMinor: bigint; importTaxMinor: bigint; customsFeeMinor: bigint };
const COMPONENTS = ["dutyMinor", "importTaxMinor", "customsFeeMinor"] as const;

function nonNegative(values: Record<string, bigint>) {
  for (const [field, value] of Object.entries(values)) if (value < 0n) throw new LandedCostInvariantError("negative_component", field);
}

/**
 * I-B1, no double taxation. On a checkout (`taxMode` given): `ddp` requires `coalesce(tax_minor, 0) = 0` and `tax_mode = 'none'`. On an order
 * (`taxMode` undefined, since `cm__orders` has no `tax_mode` column): `ddp` requires `tax_minor = 0`. Any other mode carries no landed cost.
 */
export function assertNoDoubleTaxation(input: LandedCostComponents & {
  landedCostMode: LandedCostMode | null; taxMinor: bigint | null; taxMode?: TaxMode | null;
}): void {
  const { landedCostMode, taxMinor, taxMode } = input;
  nonNegative({ dutyMinor: input.dutyMinor, importTaxMinor: input.importTaxMinor, customsFeeMinor: input.customsFeeMinor });
  if (landedCostMode === "ddp") {
    if ((taxMinor ?? 0n) !== 0n) throw new LandedCostInvariantError("double_taxation", "taxMinor");
    if (taxMode !== undefined && taxMode !== "none") throw new LandedCostInvariantError("tax_mode_not_none", "taxMode");
    return;
  }
  for (const field of COMPONENTS) if (input[field] !== 0n) throw new LandedCostInvariantError("landed_cost_without_ddp", field);
}

export type LandedCostTotalInput = LandedCostComponents & {
  subtotalMinor: bigint; discountMinor: bigint; shippingMinor: bigint; taxMinor: bigint;
};

/** I-B2: total = subtotal − discount + shipping + tax + duty + import tax + customs fee, exact. Every component is 0 or more, and so is the total. */
export function computeLandedCostOrderTotal(input: LandedCostTotalInput): bigint {
  const { subtotalMinor, discountMinor, shippingMinor, taxMinor, dutyMinor, importTaxMinor, customsFeeMinor } = input;
  nonNegative({ subtotalMinor, discountMinor, shippingMinor, taxMinor, dutyMinor, importTaxMinor, customsFeeMinor });
  const total = subtractMinor(sumMinor([subtotalMinor, shippingMinor, taxMinor, dutyMinor, importTaxMinor, customsFeeMinor]), discountMinor);
  if (total < 0n) throw new LandedCostInvariantError("negative_total", "discountMinor");
  return total;
}

export type LandedCostRefundPolicy = "refund_on_return" | "refund_after_drawback" | "non_refundable";
export type LandedCostRefundSituation = "cancel_before_fulfillment" | "return_after_delivery";
export type LandedCostRefundPlanInput = {
  policy: LandedCostRefundPolicy;
  situation: LandedCostRefundSituation;
  /** A `drawback` operation for the order is `confirmed` (only read under `refund_after_drawback`). */
  drawbackConfirmed: boolean;
  /** The shop opted in to refunding customs or brokerage fees on a return. */
  refundCustomsFeeOnReturn?: boolean;
  collected: LandedCostComponents;
  /** Succeeded plus pending earlier refunds of each component, as refund-calc.ts counts shipping and tax. */
  alreadyRefunded: LandedCostComponents;
  requested: LandedCostComponents;
  /** The rest of the refund's `amount_minor` (merchandise, shipping, domestic tax), already capped by its own planner. */
  otherMinor: bigint;
};
export type LandedCostRefundPlan = LandedCostComponents & {
  /** What each component may still refund under the policy: collected less earlier refunds, or 0 when the policy refuses it. */
  remaining: LandedCostComponents;
  landedCostMinor: bigint;
  /** The refund's `amount_minor`: the landed-cost components are parts of it (OD-2), never additions on top. */
  amountMinor: bigint;
};

function refundable(input: LandedCostRefundPlanInput, component: (typeof COMPONENTS)[number]): boolean {
  if (input.situation === "cancel_before_fulfillment") return true;
  if (component === "customsFeeMinor") return input.policy === "refund_on_return" && input.refundCustomsFeeOnReturn === true;
  if (input.policy === "refund_on_return") return true;
  if (input.policy === "refund_after_drawback") return input.drawbackConfirmed;
  return false;
}

/**
 * OD-2 refund planning for the three landed-cost components. Each is capped by the collected amount less earlier refunds of it, and by the
 * shop's refund policy; the plan's components sum into `amountMinor` with the rest of the refund. Throws when earlier refunds already exceed
 * what was collected (the `landed_cost_refund_within_collected` invariant is broken and no plan is safe).
 */
export function planLandedCostRefund(input: LandedCostRefundPlanInput): LandedCostRefundPlan {
  nonNegative({ otherMinor: input.otherMinor });
  for (const field of COMPONENTS) {
    nonNegative({ [`collected.${field}`]: input.collected[field], [`alreadyRefunded.${field}`]: input.alreadyRefunded[field], [`requested.${field}`]: input.requested[field] });
    if (input.alreadyRefunded[field] > input.collected[field]) throw new LandedCostInvariantError("refund_exceeds_collected", field);
  }
  const remaining = Object.fromEntries(COMPONENTS.map(field => [
    field, refundable(input, field) ? subtractMinor(input.collected[field], input.alreadyRefunded[field]) : 0n,
  ])) as LandedCostComponents;
  const capped = Object.fromEntries(COMPONENTS.map(field => [field, minMinor(input.requested[field], remaining[field])])) as LandedCostComponents;
  const landedCostMinor = sumMinor(COMPONENTS.map(field => capped[field]));
  return { ...capped, remaining, landedCostMinor, amountMinor: sumMinor([input.otherMinor, landedCostMinor]) };
}

export type LandedCostFailMode = "fail_closed" | "fallback_dap";
export type RequoteOutcome = "not_needed" | "ok" | "failed" | "timeout";

/**
 * The frozen-checkout requote rule (§2.2). `fallback_dap` applies only at prepareCheckout, before `landed_cost_mode` is written. Once a checkout
 * froze `ddp`, a failed or timed-out requote, or any attempt to move it off DDP, refuses the checkout with `landed_cost_unavailable` whatever
 * `failMode` says. A buyer who accepted a DDP total is never silently moved to "payable on delivery".
 */
export function assertRequoteAllowedOnFrozenCheckout(checkout: {
  frozenMode: LandedCostMode | null; requote: RequoteOutcome; failMode: LandedCostFailMode; proposedMode?: LandedCostMode | null;
}): void {
  if (checkout.frozenMode !== "ddp") return;
  if (checkout.requote === "failed" || checkout.requote === "timeout") throw new LandedCostInvariantError("landed_cost_unavailable", "requote");
  if (checkout.proposedMode !== undefined && checkout.proposedMode !== "ddp") throw new LandedCostInvariantError("landed_cost_unavailable", "landedCostMode");
}

/**
 * The routing decision at prepareCheckout for an international, DDP-allowed destination with a provider set: `ddp` on a good quote; on a failed
 * or timed-out quote, `dap` under `fallback_dap` and a refusal under `fail_closed` (the default). This is the only place `fallback_dap` applies.
 */
export function landedCostModeAtPrepare(quote: "ok" | "failed" | "timeout", failMode: LandedCostFailMode): LandedCostMode | "refuse" {
  if (quote === "ok") return "ddp";
  return failMode === "fallback_dap" ? "dap" : "refuse";
}

/** Item data for `line_snapshot`: HS code, origin, value, weight and quantity. Never a party or address field (§3.6). */
export function landedCostLineSnapshot(lines: readonly LandedCostLine[]): LandedCostLineSnapshot[] {
  return lines.map(l => ({
    lineId: l.lineId, variantId: l.variantId, quantity: l.quantity, unitValueMinor: l.unitValueMinor.toString(),
    hsCode: l.hsCode, countryOfOrigin: l.countryOfOrigin, weightGrams: l.weightGrams,
  })).sort((a, b) => (a.lineId < b.lineId ? -1 : a.lineId > b.lineId ? 1 : 0));
}

/**
 * The cart fingerprint a quote is bound to: currency, ship-from, destination, every line's customs data and quantity, shipping, discount and
 * incoterm. A SHA-256 digest, so the destination postal code it covers is never stored in clear.
 */
export function landedCostFingerprint(p: Omit<LandedCostQuoteInput, "key" | "scope">): string {
  const body = JSON.stringify([
    "landed-cost:v1", p.currency.toUpperCase(), p.shipFromCountry.toUpperCase(),
    [p.destination.country.toUpperCase(), p.destination.region, p.destination.postalCode],
    landedCostLineSnapshot(p.lines), p.shippingMinor.toString(), p.discountMinor.toString(), p.incoterm,
  ]);
  return "lc1:" + createHash("sha256").update(body).digest("hex");
}

export type QuoteUsability = { usable: true } | { usable: false; reason: "expired" | "fingerprint_mismatch" | "unpriced" };

/** Whether a stored quote can still back a confirm or a commit: priced, unexpired at `now`, and bound to the same cart fingerprint. */
export function landedCostQuoteUsable(
  quote: { quoteId: string | null; expiresAt: string | null; fingerprint: string },
  current: { fingerprint: string; now: number },
): QuoteUsability {
  if (!quote.quoteId) return { usable: false, reason: "unpriced" };
  if (quote.expiresAt !== null) {
    const expires = Date.parse(quote.expiresAt);
    if (!Number.isFinite(expires) || expires <= current.now) return { usable: false, reason: "expired" };
  }
  if (quote.fingerprint !== current.fingerprint) return { usable: false, reason: "fingerprint_mismatch" };
  return { usable: true };
}
