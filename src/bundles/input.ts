// What a bundle write accepts, shaped on Shopify's Admin GraphQL inputs:
//   ProductBundleCreateInput {title, components: [ProductBundleComponentInput]}  (plus the product fields ProductInput has: handle, status, vendor, ...)
//   ProductBundleUpdateInput {productId (the path), title, components}
//   ProductBundleComponentInput {quantity, productId, optionSelections: [ProductBundleComponentOptionSelectionInput {componentOptionId, name, values}]}
// `priceMinor` (Archway's) prices every variant of the bundle; without it a variant costs what its components cost on their own. Shopify's
// `quantityOption` (a bundle option that varies a component's quantity) is not supported and is refused, not ignored.
import { object, productInput, readers, uuid, WriteError } from "../admin/input.ts";

const { fields, optional, list, nonempty, int32, minor } = readers;
type Input = Record<string, unknown>;

export type ComponentInput = { productId: string; quantity: number; optionSelections: { componentOptionId: string; name: string; values: string[] }[] };

const MAX_COMPONENTS = 30;

const positive = (value: unknown, field: string): number => {
  const n = int32(value, field);
  if (n < 1) throw new WriteError(400, `${field} must be at least 1`);
  return n;
};

const component = (value: unknown, field: string): ComponentInput => {
  const input = object(value, field);
  if (input.quantityOption !== undefined && input.quantityOption !== null) throw new WriteError(400, `${field}.quantityOption is not supported`);
  const parsed = fields(input, {
    productId: uuid, quantity: positive,
    optionSelections: optional(list((v, f) => fields(object(v, f), { componentOptionId: uuid, name: nonempty, values: list(nonempty) }, { prefix: f }))),
  }, { prefix: field, allow: ["quantityOption"] });
  const selections = parsed.optionSelections ?? [];
  if (new Set(selections.map((s) => s.componentOptionId)).size !== selections.length) throw new WriteError(400, `${field}.optionSelections may map each component option once`);
  for (const s of selections) if (!s.values.length) throw new WriteError(400, `${field}.optionSelections values must not be empty`);
  return { productId: parsed.productId, quantity: parsed.quantity, optionSelections: selections };
};

const components = (value: unknown, field: string): ComponentInput[] => {
  const parsed = list(component)(value, field);
  if (!parsed.length) throw new WriteError(400, `${field} must not be empty`);
  if (parsed.length > MAX_COMPONENTS) throw new WriteError(400, `${field} may have at most ${MAX_COMPONENTS} entries`);
  return parsed;
};

export function bundleCreateInput(input: Input) {
  const product = productInput(input, { allow: ["components", "priceMinor"] });
  if (!product.title) throw new WriteError(400, "title is required");
  return { product, components: components(input.components, "components"), priceMinor: optional(minor)(input.priceMinor, "priceMinor") };
}

export function bundleUpdateInput(input: Input) {
  return {
    product: productInput(input, { allow: ["components", "priceMinor", "expectedVersion"] }),
    components: input.components === undefined ? undefined : components(input.components, "components"),
    priceMinor: optional(minor)(input.priceMinor, "priceMinor"),
  };
}
