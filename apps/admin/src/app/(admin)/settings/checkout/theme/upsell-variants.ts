import type { ProductSummary } from "../../../../../lib/engine-types.ts";
import { formatMoney } from "../../../../../lib/format.ts";

export const MAX_UPSELL_VARIANTS = 3;

const GID_PREFIX = "gid://shopify/ProductVariant/";
const NUMERIC_ID = /^[1-9]\d{0,18}$/;

export function numericVariantId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const bare = trimmed.startsWith(GID_PREFIX) ? trimmed.slice(GID_PREFIX.length) : trimmed;
  return NUMERIC_ID.test(bare) ? bare : null;
}

export function upsellVariantToken(variant: { legacyId?: number | string | null }): string | null {
  if (variant.legacyId === undefined || variant.legacyId === null) return null;
  return numericVariantId(String(variant.legacyId));
}

export type UpsellVariantOption = {
  id: string;
  token: string | null;
  productTitle: string;
  variantTitle: string;
  sku: string | null;
  priceLabel: string;
  label: string;
};

export function buildUpsellPickerOptions(products: readonly ProductSummary[], fallbackCurrency = "USD"): UpsellVariantOption[] {
  const rows: UpsellVariantOption[] = [];
  for (const product of products) {
    for (const variant of product.variants ?? []) {
      const token = upsellVariantToken(variant);
      const variantTitle = variant.title && variant.title !== "Default Title" ? variant.title : "";
      const priceLabel = variant.priceMinor !== undefined ? formatMoney(variant.priceMinor, variant.currency ?? fallbackCurrency) : "";
      const baseTitle = variantTitle ? `${product.title} — ${variantTitle}` : product.title;
      rows.push({
        id: variant.id,
        token,
        productTitle: product.title,
        variantTitle: variant.title ?? "Default Title",
        sku: variant.sku ?? null,
        priceLabel,
        label: priceLabel ? `${baseTitle} (${priceLabel})` : baseTitle,
      });
    }
  }
  return rows;
}

export function hasUpsellVariant(current: readonly string[], token: string): boolean {
  const target = numericVariantId(token) ?? token.trim();
  if (!target) return false;
  return current.some((entry) => (numericVariantId(entry) ?? entry.trim()) === target);
}

export function addUpsellVariantId(current: readonly string[], token: string): string[] {
  const cleaned = current.map((v) => v.trim()).filter(Boolean);
  const normalized = numericVariantId(token);
  if (!normalized) return cleaned;
  if (hasUpsellVariant(cleaned, normalized)) return cleaned;
  if (cleaned.length >= MAX_UPSELL_VARIANTS) return cleaned;
  return [...cleaned, normalized];
}

export function removeUpsellVariantId(current: readonly string[], target: string): string[] {
  const key = numericVariantId(target) ?? target.trim();
  return current.filter((entry) => {
    const trimmed = entry.trim();
    if (!trimmed) return false;
    return (numericVariantId(trimmed) ?? trimmed) !== key;
  });
}

export function parseManualVariantIds(raw: string): string[] {
  if (!raw.trim()) return [];
  return raw.split(",").map((id) => id.trim());
}
