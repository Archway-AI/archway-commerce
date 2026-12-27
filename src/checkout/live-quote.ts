// Live carrier rates for a checkout start, quoted before the checkout's transaction opens (src/checkout/start.ts prepareCheckout).
//
// A carrier can take up to shipping.liveRateTimeoutMs (3 s at most) to answer. Asked inside the transaction, every checkout of a live-rate shop
// would hold a pooled connection, the cart's row lock and its buyer's lock idle in transaction for that long. So:
//   1. outside any transaction (single statements under the shop's org), read the cart, its lines, its prices and the shop's own shipping;
//   2. price the cart on the shop's own shipping (its profiles and zones). A cart they do not ship to the address is never quoted live: a product
//      in a "domestic only" profile must not ship abroad because a carrier would carry it. The carrier is not even asked;
//   3. ask the carrier, with nothing open;
//   4. hand the zone to the transaction with a fingerprint of the cart it was quoted for. The transaction uses it only when the locked cart has the
//      same lines, currency and delivery address and the shop's own shipping still covers it; else it prices the shop's own rates.
// A shop with no live-rate provider (the default) makes none of these reads.
import type { Db } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { liveCheckoutShipping } from "../fulfillment/live-rates.ts";
import { shippingKindOf } from "../fulfillment/local-delivery.ts";
import type { RateOptions } from "../fulfillment/shop-ports.ts";
import { ratePortFromSettings } from "../fulfillment/shop-ports.ts";
import type { EngineResponse, EngineZone } from "../pricing/engine.ts";
import { loadPricingInputs } from "../pricing/load.ts";
import { currentShopSettings, type ShopSettings } from "../shop/settings.ts";
import { logger } from "../ops/log.ts";
import type { TipSettings } from "./tip.ts";
import { loadPlans, planIdsOf } from "../subscriptions/plans.ts";
import { priceSnapshot, type CartSnapshot } from "../cart/cart.ts";
import { transformSnapshot } from "../cart/transforms.ts";
import { loadCart, loadCartItems } from "../cart/store.ts";

/** Live rates quoted for one state of a cart (`fingerprint`, cartFingerprint), as a zone to price in place of the shop's own. */
export type LiveQuote = { zone: EngineZone; fingerprint: string };

/**
 * The cart state a live quote is good for: its currency and market, its lines (variant, quantity, plan) and its delivery address. Not
 * `carts.version`, which a hold or a release also bumps: reopening a cart's checkout releases the open one first (src/checkout/release.ts).
 */
export function cartFingerprint(
  cart: { currency: string; marketId: string | null; deliveryAddress: unknown },
  lines: readonly { variantId: string; quantity: number; sellingPlanId?: string | null }[],
): string {
  const items = lines.map((l) => `${l.variantId}:${l.quantity}:${l.sellingPlanId ?? ""}`).sort();
  return JSON.stringify([cart.currency, cart.marketId, items, cart.deliveryAddress ?? null]);
}

/** A changed transformation can change parcel weight or value without changing any saved line. */
export function quoteFingerprint({ cart, entries, pricing }: Pick<ReturnType<typeof priceSnapshot>, "cart" | "entries" | "pricing">) {
  const key = cartFingerprint(cart, entries.map(e => e.line));
  if (!entries.some(e => e.line.transform)) return key;
  return JSON.stringify([key, entries.map(({ line, variant }, i) => [
    line.id, pricing.lines[i].unitMinor.toString(), variant.requiresShipping, variant.weightGrams,
    line.transform?.components?.map(p => [p.variantId, p.quantity]),
  ])]);
}

/** Whether the shop's own shipping (every profile in the cart) ships it to its address: a shipped rate, not only pickup or local delivery. */
export function ownShippingCovers(shipping: EngineResponse["shipping"]): boolean {
  return shipping.required && shipping.covered && shipping.options.some((o) => shippingKindOf(o) === "shipping");
}

/** Read both policies once before locking the cart. A failed read keeps local rates and disables tipping. */
export async function checkoutQuoteInputs(
  db: Db, orgId: string | null | undefined, options: RateOptions | undefined, token: string, keyHash: string, now: Date,
): Promise<{ liveQuote: LiveQuote | null; tipping?: TipSettings }> {
  if (!orgId) return { liveQuote: null };
  let settings;
  try {
    settings = await currentShopSettings(db, orgId, "shipping");
  } catch (error) {
    logger.error("shipping.live_rates_settings_unavailable", error, { orgId });
    return { liveQuote: null };
  }
  const liveQuote = await quoteLiveRates(db, orgId, settings, options, token, keyHash, now);
  const { tippingEnabled, tippingPresets, tippingCustomEnabled, tippingMaxBps, tippingLabel } = settings.checkout;
  return { liveQuote, tipping: { tippingEnabled, tippingPresets, tippingCustomEnabled, tippingMaxBps, tippingLabel } };
}

/**
 * Live rates for the cart `token` names in shop `orgId`, asked with no transaction open (see the top of the file), or null to price the shop's own.
 * Null with no statement when the shop has no live-rate provider.
 */
export async function quoteLiveRates(
  db: Db, orgId: string, settings: ShopSettings, rateOptions: RateOptions | undefined, token: string, keyHash: string, now: Date,
): Promise<LiveQuote | null> {
  if (!ratePortFromSettings(settings, rateOptions)) return null;
  return withOrg(orgId, async () => {
    const cart = await loadCart(db, orgId, token, keyHash, false);
    if (!cart || cart.status === "completed" || !cart.deliveryAddress?.countryCode) return null;
    const { lines, variants } = await loadCartItems(db, orgId, cart.id, []);
    if (!lines.length) return null;
    const byId = new Map(variants.map((v) => [v.id, v]));
    const inputs = await loadPricingInputs(db, orgId, cart, now, variants.map((v) => v.id), now);
    const plans = await loadPlans(db, orgId, planIdsOf(lines));
    const snapshot = await transformSnapshot(db, orgId, priceSnapshot(cart, lines, byId, [], inputs, now, plans));
    if (snapshot.transformBlocked) return null;
    return quoteSnapshotRates(db, orgId, settings, rateOptions, snapshot);
  });
}

export async function quoteSnapshotRates(db: Db, orgId: string, settings: ShopSettings, rateOptions: RateOptions | undefined,
  { cart, entries, pricing, inputs }: Pick<CartSnapshot, "cart" | "entries" | "pricing" | "inputs">): Promise<LiveQuote | null> {
  // A parent SKU has neither its components' dimensions nor their customs codes.
  // Retain the component-rated shop zones when a carrier parcel cannot represent it.
  if (entries.some(e => e.line.transform?.components)) return null;
  const lines = entries.map(e => e.line).reverse();
  const byId = new Map(entries.map(e => [e.variant.id, e.variant]));
  if (!ownShippingCovers(pricing.engine.shipping)) return null;
  const unitOf = new Map(pricing.lines.map((l) => [l.id, l.unitMinor]));
  const priced = lines.map((l) => ({ variantId: l.variantId, quantity: l.quantity, unitMinor: unitOf.get(l.id) }));
  const zone = await liveCheckoutShipping(db, orgId, settings, rateOptions, cart, priced, byId, inputs.shopCurrency, cart.currency);
  return zone && { zone, fingerprint: quoteFingerprint({ cart, entries, pricing }) };
}
