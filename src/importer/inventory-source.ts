import { parseGid } from "../format.ts";
import type { Drafts, ExtraDraft, VariantDraft } from "./model.ts";

export function variantSourceId(ref: string): string | null {
  if (!ref.startsWith("gid:")) return ref;
  const parsed = parseGid(ref);
  return parsed?.type === "ProductVariant" ? parsed.id : null;
}

export function sameInventoryOptions(wanted: VariantDraft["options"], actual: VariantDraft["options"]): boolean {
  return wanted.length === actual.length && actual.every(({ name, value }, i) =>
    (wanted.find(option => option.name === name) ?? (!wanted[i].name ? wanted[i] : undefined))?.value === value);
}

/** Match location rows to variants supplied by this import, before those variants exist in the shop. */
export function inventoryDraftMatches(drafts: Drafts) {
  const variants = drafts.products.flatMap(product => product.variants.map(variant => ({ handle: product.handle, variant })));
  const bySource = Map.groupBy(variants, ({ variant }) => variant.sourceId && variantSourceId(variant.sourceId));
  const byHandle = Map.groupBy(variants, ({ handle }) => handle);
  const matches = new Map<ExtraDraft, VariantDraft>();
  for (const entry of drafts.extra ?? []) {
    if (entry.kind !== "inventory") continue;
    const row = entry.data;
    const id = row.variantRef && variantSourceId(row.variantRef);
    if (row.variantRef && !id) continue;
    const exact = id ? bySource.get(id) : undefined;
    if (exact) {
      if (exact.length === 1 && (!row.productHandle || exact[0].handle === row.productHandle)) matches.set(entry, exact[0].variant);
      continue;
    }
    if (!row.productHandle) continue;
    const candidates = byHandle.get(row.productHandle)?.filter(({ variant }) =>
      (!id || !variant.sourceId) && (!row.sku || row.sku === variant.sku) &&
      (!row.options.length || sameInventoryOptions(row.options, variant.options)));
    if (candidates?.length === 1) matches.set(entry, candidates[0].variant);
  }
  return matches;
}
