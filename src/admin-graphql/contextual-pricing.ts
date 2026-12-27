import { catalogPricing, type ShownPrices } from "../catalog/market-pricing.ts";
import type { products, variants } from "../db/schema.ts";
import { decimal, money } from "../format.ts";
import { convertMinor, exponentsOf } from "../markets/convert.ts";
import { marketOfCountry, readMarkets } from "../markets/store.ts";
import { subtractMinor } from "../money/money.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { paginate, type PageArgs } from "./paging.ts";
import { loadProductById, loadShopRow, variantNode } from "./queries.ts";

type Product = typeof products.$inferSelect;
type Variant = typeof variants.$inferSelect;
type Args = { context: { country?: string | null } };

async function pricing(ctx: AdminGraphqlCtx, { context }: Args) {
  const country = context.country;
  const markets = country && await once(ctx, "markets", () => readMarkets(ctx.db, ctx.orgId));
  const market = markets ? await marketOfCountry(ctx.db, ctx.orgId, country, markets) : null;
  return once(ctx, "catalog-pricing:" + (market?.id ?? "shop"), () =>
    catalogPricing(ctx.db, ctx.orgId, market, async () => {
      const shop = await loadShopRow(ctx);
      if (!shop) throw new Error("Shop not found");
      return shop.currency.trim();
    }));
}

// The native catalog has the same unrestricted single-unit rule as Storefront.
// A fixed price changes the amount, never the allowed quantity.
export function quantityRule(productVariant: () => unknown) {
  return { productVariant, increment: 1, minimum: 1, maximum: null, isDefault: true, originType: "RELATIVE" };
}

export function quantityPriceBreaks(args: PageArgs) {
  return paginate("QuantityPriceBreak", [], () => "", args);
}

function adjustments(v: Variant, shown: ShownPrices) {
  const { presentment: p, currency, price, fixed } = shown;
  const base = money(v.priceMinor, v.currency.trim());
  const steps = [{ label: "Base price", type: "REPLACEMENT", value: base.amount, price: base }];
  if (!p) return steps;
  if (fixed) {
    steps.push({ label: "Fixed price", type: "REPLACEMENT", value: decimal(price, currency), price: money(price, currency) });
    return steps;
  }
  const units = exponentsOf(p.shopCurrency, currency);
  let converted = v.priceMinor;
  if (p.shopCurrency !== currency) {
    converted = convertMinor(v.priceMinor, p.rate, 0, units);
    steps.push({ label: "Currency conversion", type: "MULTIPLICATION", value: p.rateText, price: money(converted, currency) });
  }
  if (p.adjustmentBp) {
    // The engine applies rate and adjustment together, without rounding the intermediate FX amount.
    converted = convertMinor(v.priceMinor, p.rate, p.adjustmentBp, units);
    const factor = String((10000 + p.adjustmentBp) / 10000);
    steps.push({ label: "Market adjustment", type: "MULTIPLICATION", value: factor, price: money(converted, currency) });
  }
  if (price !== converted) {
    steps.push({ label: "Rounding", type: "ADDITION", value: decimal(subtractMinor(price, converted), currency), price: money(price, currency) });
  }
  return steps;
}

function projection(ctx: AdminGraphqlCtx, product: Product, v: Variant, shown: ShownPrices) {
  return {
    price: money(shown.price, shown.currency),
    compareAtPrice: shown.compareAt === null ? null : money(shown.compareAt, shown.currency),
    unitPrice: null,
    auditTrail: () => ({ priceAdjustments: adjustments(v, shown) }),
    quantityPriceBreaks,
    quantityRule: () => quantityRule(async () => {
      const owner = product.id === v.productId ? product : await loadProductById(ctx, v.productId);
      return owner && variantNode(ctx, v, owner);
    }),
  };
}

export function variantPricing(ctx: AdminGraphqlCtx, product: Product, variant: Variant) {
  return async (args: Args) => {
    const view = await pricing(ctx, args);
    return projection(ctx, product, variant, await view.prices(variant));
  };
}

export function productPricing(ctx: AdminGraphqlCtx, product: Product, loadVariants: () => Promise<Variant[]>) {
  return async (args: Args) => {
    const [view, rows] = await Promise.all([pricing(ctx, args), loadVariants()]);
    const prices = await Promise.all(rows.map(view.prices));
    let min = 0;
    let max = 0;
    for (let i = 1; i < prices.length; i++) {
      if (prices[i].price < prices[min].price) min = i;
      if (prices[i].price > prices[max].price) max = i;
    }
    const low = rows.length ? projection(ctx, product, rows[min], prices[min]) : null;
    const high = rows.length ? projection(ctx, product, rows[max], prices[max]) : null;
    const currency = view.presentment?.currency ?? prices[0]?.currency ?? (await loadShopRow(ctx))!.currency.trim();
    return {
      fixedQuantityRulesCount: 0,
      minVariantPricing: low,
      maxVariantPricing: high,
      priceRange: { minVariantPrice: low?.price ?? money(0n, currency), maxVariantPrice: high?.price ?? money(0n, currency) },
    };
  };
}
