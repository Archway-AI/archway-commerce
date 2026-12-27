import type { Queryable } from "../db/client.ts";
import { compareAtPrice, loadPresentment, readFixedPrices, unitPrice, type Market } from "../markets/store.ts";
import { tickBatch } from "./loaders.ts";

type Variant = {
  id: string;
  priceMinor: bigint | string;
  compareAtMinor: bigint | string | null;
  currency: string;
};

// One loader per market per request. Admin and Storefront resolve the same variants
// from different row shapes, with the same fallback when a rate is unavailable.
export async function catalogPricing(db: Queryable, orgId: string, market: Market | null, shopCurrency: () => Promise<string>) {
  const presentment = market && !market.isPrimary ? await loadPresentment(db, orgId, market, await shopCurrency()) : null;
  const fixed = presentment && tickBatch(ids => readFixedPrices(db, orgId, presentment.marketId, ids));

  async function prices(v: Variant) {
    const override = fixed && await fixed(v.id);
    if (presentment && override) {
      return { presentment, currency: presentment.currency, price: override.priceMinor, compareAt: override.compareAtMinor, fixed: true };
    }
    const price = BigInt(v.priceMinor);
    const compareAt = v.compareAtMinor == null ? null : BigInt(v.compareAtMinor);
    if (!presentment) return { presentment, currency: v.currency.trim(), price, compareAt, fixed: false };
    return {
      presentment, currency: presentment.currency, fixed: false,
      price: unitPrice(presentment, v.id, price),
      compareAt: compareAtPrice(presentment, v.id, compareAt),
    };
  }
  return { market, presentment, prices };
}

export type CatalogPricing = Awaited<ReturnType<typeof catalogPricing>>;
export type ShownPrices = Awaited<ReturnType<CatalogPricing["prices"]>>;
