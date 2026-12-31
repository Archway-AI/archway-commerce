import type { BundleView, ProductDetail, ProductOptionDetail } from "./engine-types.ts";
import { inputToMinor, minorToInput } from "./format.ts";

export const BUNDLE_STATUSES = ["active", "draft", "archived", "unlisted"] as const;
export type BundleStatus = (typeof BUNDLE_STATUSES)[number];
export const MAX_BUNDLE_COMPONENTS = 30;

export type BundleOptionSelectionForm = {
  componentOptionId: string;
  optionName: string;
  name: string;
  values: string[];
  availableValues: string[];
};

export type BundleComponentForm = {
  key: number;
  productId: string;
  variantId: string;
  quantity: string;
  optionSelections: BundleOptionSelectionForm[];
};

export type BundleFormState = {
  title: string;
  handle: string;
  status: BundleStatus;
  /** Major unit price string (e.g. "45.00"), or blank to use the sum of component prices. */
  price: string;
  components: BundleComponentForm[];
};

export type BuiltBundleBody =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; error: string };

export function blankBundleForm(): BundleFormState {
  return {
    title: "",
    handle: "",
    status: "active",
    price: "",
    components: [{ key: 1, productId: "", variantId: "", quantity: "1", optionSelections: [] }],
  };
}

export function optionSelectionsForProduct(
  options: readonly ProductOptionDetail[],
  variant?: { selectedOptions?: { name: string; value: string }[] } | null,
): BundleOptionSelectionForm[] {
  const multi = options.filter((o) => o.values.length > 1);
  return multi.map((opt) => {
    const availableValues = opt.values.map((v) => v.name);
    const picked = variant?.selectedOptions?.find((so) => so.name === opt.name)?.value;
    const values = picked && availableValues.includes(picked) ? [picked] : [...availableValues];
    return {
      componentOptionId: opt.id,
      optionName: opt.name,
      name: opt.name,
      values,
      availableValues,
    };
  });
}

export function bundleFormFrom(
  bundle: BundleView,
  currency: string,
  componentProducts: ReadonlyMap<string, ProductDetail> = new Map(),
): BundleFormState {
  const prices = [...new Set(bundle.variants.map((v) => v.priceMinor))];
  const first = bundle.variants[0];
  const byProduct = new Map<string, { quantity: number; variantIds: Set<string> }>();
  for (const bv of bundle.variants) {
    for (const comp of bv.components) {
      const existing = byProduct.get(comp.productId);
      if (!existing) {
        byProduct.set(comp.productId, { quantity: comp.quantity, variantIds: new Set([comp.productVariantId]) });
      } else {
        existing.variantIds.add(comp.productVariantId);
      }
    }
  }
  const components: BundleComponentForm[] = [];
  let key = 1;
  for (const [productId, info] of byProduct.entries()) {
    const detail = componentProducts.get(productId);
    const chosenVariants = detail?.variants?.filter((v) => info.variantIds.has(v.id)) ?? [];
    const singleVariant = info.variantIds.size === 1 ? [...info.variantIds][0]! : "";
    const optionSelections: BundleOptionSelectionForm[] = [];
    if (detail?.options) {
      for (const opt of detail.options) {
        if (opt.values.length <= 1) continue;
        const availableValues = opt.values.map((v) => v.name);
        const usedValues = [
          ...new Set(
            chosenVariants
              .map((v) => v.selectedOptions?.find((so) => so.name === opt.name)?.value)
              .filter((v): v is string => Boolean(v && availableValues.includes(v))),
          ),
        ];
        optionSelections.push({
          componentOptionId: opt.id,
          optionName: opt.name,
          name: opt.name,
          values: usedValues.length > 0 ? usedValues : [...availableValues],
          availableValues,
        });
      }
    }
    components.push({
      key: key++,
      productId,
      variantId: singleVariant,
      quantity: String(info.quantity),
      optionSelections,
    });
  }
  const status = BUNDLE_STATUSES.includes(bundle.product.status as BundleStatus)
    ? (bundle.product.status as BundleStatus)
    : "active";
  return {
    title: bundle.product.title,
    handle: bundle.product.handle,
    status,
    price: prices.length === 1 && first !== undefined ? minorToInput(first.priceMinor, currency) : "",
    components: components.length > 0 ? components : [{ key: 1, productId: "", variantId: "", quantity: "1", optionSelections: [] }],
  };
}

const HANDLE_RE = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
const DECIMAL_RE = /^\d+(\.\d+)?$/;

function parsePriceMinor(raw: string, currency: string): { ok: true; value: number | undefined } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  if (!DECIMAL_RE.test(trimmed)) return { ok: false, error: "Enter a valid bundle price such as 45.00, or leave blank to sum component prices." };
  const minor = inputToMinor(trimmed, currency);
  if (!Number.isSafeInteger(minor) || minor < 0) {
    return { ok: false, error: "Enter a valid non-negative bundle price." };
  }
  return { ok: true, value: minor };
}

function buildComponentsPayload(components: readonly BundleComponentForm[]): { ok: true; items: Record<string, unknown>[] } | { ok: false; error: string } {
  if (components.length === 0) return { ok: false, error: "Add at least one component product." };
  if (components.length > MAX_BUNDLE_COMPONENTS) return { ok: false, error: `A bundle may have at most ${MAX_BUNDLE_COMPONENTS} components.` };
  const items: Record<string, unknown>[] = [];
  for (let i = 0; i < components.length; i++) {
    const comp = components[i]!;
    if (!comp.productId.trim()) return { ok: false, error: `Select a product for component ${i + 1}.` };
    const qtyText = comp.quantity.trim();
    const quantity = /^\d+$/.test(qtyText) ? Number.parseInt(qtyText, 10) : NaN;
    if (!Number.isSafeInteger(quantity) || quantity < 1) {
      return { ok: false, error: `Component ${i + 1} quantity must be a whole number of 1 or more.` };
    }
    const selections: { componentOptionId: string; name: string; values: string[] }[] = [];
    for (const sel of comp.optionSelections) {
      const name = sel.name.trim();
      if (!name) return { ok: false, error: `Enter a bundle option name for component ${i + 1} (${sel.optionName}).` };
      if (sel.values.length === 0) return { ok: false, error: `Select at least one value for ${sel.optionName} on component ${i + 1}.` };
      selections.push({ componentOptionId: sel.componentOptionId, name, values: [...sel.values] });
    }
    items.push({
      productId: comp.productId.trim(),
      quantity,
      ...(selections.length > 0 ? { optionSelections: selections } : {}),
    });
  }
  return { ok: true, items };
}

function buildCore(form: BundleFormState, currency: string): BuiltBundleBody {
  const title = form.title.trim();
  if (!title) return { ok: false, error: "Enter a bundle title." };
  const handle = form.handle.trim();
  if (handle && !HANDLE_RE.test(handle)) {
    return { ok: false, error: "Handle must use lowercase letters, digits, hyphens, or underscores." };
  }
  const price = parsePriceMinor(form.price, currency);
  if (!price.ok) return price;
  return {
    ok: true,
    body: {
      title,
      ...(handle ? { handle } : {}),
      status: form.status,
      ...(price.value !== undefined ? { priceMinor: price.value } : {}),
    },
  };
}

export function buildCreateBundleBody(form: BundleFormState, currency: string): BuiltBundleBody {
  const core = buildCore(form, currency);
  if (!core.ok) return core;
  const comps = buildComponentsPayload(form.components);
  if (!comps.ok) return comps;
  return { ok: true, body: { ...core.body, components: comps.items } };
}

export function buildUpdateBundleBody(
  form: BundleFormState,
  currency: string,
  expectedVersion: number,
  options: { includeComponents?: boolean } = {},
): BuiltBundleBody {
  const core = buildCore(form, currency);
  if (!core.ok) return core;
  const includeComponents = options.includeComponents ?? true;
  if (!includeComponents) {
    return { ok: true, body: { expectedVersion, ...core.body } };
  }
  const comps = buildComponentsPayload(form.components);
  if (!comps.ok) return comps;
  return { ok: true, body: { expectedVersion, ...core.body, components: comps.items } };
}

export function summarizeBundle(bundle: BundleView): {
  variantCount: number;
  componentCount: number;
  minPriceMinor: number | null;
  maxPriceMinor: number | null;
  totalAvailable: number;
} {
  const variantCount = bundle.variants.length;
  const uniqueComponents = new Set(bundle.variants.flatMap((v) => v.components.map((c) => c.productId)));
  const prices = bundle.variants.map((v) => v.priceMinor);
  const totalAvailable = bundle.variants.reduce((sum, v) => sum + v.availableQuantity, 0);
  return {
    variantCount,
    componentCount: uniqueComponents.size,
    minPriceMinor: prices.length > 0 ? Math.min(...prices) : null,
    maxPriceMinor: prices.length > 0 ? Math.max(...prices) : null,
    totalAvailable,
  };
}
