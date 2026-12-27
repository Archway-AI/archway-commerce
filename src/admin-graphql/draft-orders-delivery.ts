import { and, eq, inArray } from "drizzle-orm";
import { variants } from "../db/schema.ts";
import { money } from "../format.ts";
import { shippingKindOf } from "../fulfillment/local-delivery.ts";
import { resolveDeliveryGroups } from "../fulfillment/multi-profile.ts";
import type { calculateDraft } from "../orders/drafts.ts";
import { priceRequest } from "../pricing/engine.ts";
import { loadPricingInputs } from "../pricing/load.ts";
import type { AdminGraphqlCtx } from "./context.ts";

type Quote = Awaited<ReturnType<typeof calculateDraft>>;

/** Reuse the cart's zone, profile, weight, local delivery and pickup rules without creating a cart. */
export async function draftRates(ctx: AdminGraphqlCtx, quote: Quote, marketCountry?: string | null) {
  if (!quote.lines.some(line => line.requiresShipping)) return [];
  const { currency, shippingAddress, discountMinor } = quote;
  const ids = [...new Set(quote.lines.flatMap(line => line.variantId ? [line.variantId] : []))];
  const now = new Date();
  const countryCode = shippingAddress?.countryCode ?? marketCountry;
  const pricing = await loadPricingInputs(ctx.db, ctx.orgId, {
    buyerEmail: null, buyerCountry: countryCode ?? null, currency,
    deliveryAddress: countryCode ? { countryCode, provinceCode: shippingAddress?.provinceCode, zip: shippingAddress?.zip } : null,
  }, now, ids);
  const weights = ids.length ? await ctx.db.select({ id: variants.id, grams: variants.weightGrams }).from(variants)
    .where(and(eq(variants.orgId, ctx.orgId), inArray(variants.id, ids))) : [];
  const grams = new Map(weights.map(row => [row.id, row.grams]));
  const request = {
    currency, now: Math.floor(now.getTime() / 1000), destination: pricing.destination,
    lines: quote.lines.map((line, i) => ({
      id: String(i), quantity: line.quantity, unitMinor: BigInt(line.unitPriceMinor),
      productId: line.productId ?? undefined, requiresShipping: line.requiresShipping,
      weightGrams: line.variantId ? grams.get(line.variantId) ?? 0 : 0,
    })),
  };
  const { shipping } = resolveDeliveryGroups(request, pricing.shipping);
  const priced = priceRequest({
    ...request, shipping,
    discounts: discountMinor ? [{
      id: "draft-discount", method: "automatic", class: "order", kind: "fixed_amount", amountMinor: discountMinor, currency,
    }] : [],
  });
  return priced.shipping.options.map(option => ({
    kind: shippingKindOf(option), code: option.id, handle: option.id, title: option.title,
    source: "archway", price: money(option.amountMinor, currency),
  }));
}
