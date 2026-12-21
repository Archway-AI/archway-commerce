// The pure side of the product editor cards: which variant fields changed, how the metafield rows map to engine writes, and the labels for metafield types.
import type { MetafieldDefinition, MetafieldRow, ProductVariantView } from "./catalog.ts";

export type VariantFlags = Pick<ProductVariantView, "barcode" | "inventoryTracked" | "inventoryPolicy" | "taxable" | "requiresShipping">;
export type VariantDraft = { barcode: string; inventoryTracked: boolean; inventoryPolicy: "deny" | "continue"; taxable: boolean; requiresShipping: boolean };

export function variantDraft(v: VariantFlags): VariantDraft {
  return { barcode: v.barcode ?? "", inventoryTracked: v.inventoryTracked, inventoryPolicy: v.inventoryPolicy, taxable: v.taxable, requiresShipping: v.requiresShipping };
}

/** The fields of a variant PATCH that differ from the saved variant. Never carries a price: a price change is a different, stricter action. An empty barcode clears it. */
export function variantPatch(saved: VariantFlags, draft: VariantDraft): Partial<VariantFlags> {
  const patch: Partial<VariantFlags> = {};
  const barcode = draft.barcode.trim();
  if (barcode !== (saved.barcode ?? "")) patch.barcode = barcode === "" ? null : barcode;
  if (draft.inventoryTracked !== saved.inventoryTracked) patch.inventoryTracked = draft.inventoryTracked;
  if (draft.inventoryPolicy !== saved.inventoryPolicy) patch.inventoryPolicy = draft.inventoryPolicy;
  if (draft.taxable !== saved.taxable) patch.taxable = draft.taxable;
  if (draft.requiresShipping !== saved.requiresShipping) patch.requiresShipping = draft.requiresShipping;
  return patch;
}

// ---- metafields ----------------------------------------------------------------------------------------

/** The types this screen edits as a plain value. Anything else (references, JSON, measurements) is shown read-only and can only be removed. */
export const EDITABLE_TYPES = [
  { value: "single_line_text_field", label: "Single line text" },
  { value: "multi_line_text_field", label: "Multi-line text" },
  { value: "number_integer", label: "Integer" },
  { value: "number_decimal", label: "Decimal" },
  { value: "boolean", label: "True or false" },
  { value: "url", label: "URL" },
  { value: "date", label: "Date" },
] as const;

export const isEditableType = (type: string) => EDITABLE_TYPES.some((t) => t.value === type);

export type MetafieldDraft = {
  /** Stable for the life of the screen; not the engine's id. */
  id: string;
  namespace: string;
  key: string;
  type: string;
  value: string;
  /** The definition's name when there is one, else null (the row is then shown as `namespace.key`). */
  name: string | null;
  /** Rows the merchant added on this screen can still change their namespace and key. */
  isNew: boolean;
};

let counter = 0;
const nextId = () => `mf-${++counter}`;

export function newMetafieldDraft(over: Partial<MetafieldDraft> = {}): MetafieldDraft {
  return { id: nextId(), namespace: "custom", key: "", type: "single_line_text_field", value: "", name: null, isNew: true, ...over };
}

const same = (a: { namespace: string; key: string }, b: { namespace: string; key: string }) => a.namespace === b.namespace && a.key === b.key;

/** Show stored values first, then an empty row for each definition without a value. */
export function metafieldDrafts(rows: readonly MetafieldRow[], definitions: readonly MetafieldDefinition[]): MetafieldDraft[] {
  const out: MetafieldDraft[] = rows.map((r) => ({
    id: nextId(),
    namespace: r.namespace,
    key: r.key,
    type: r.type,
    value: r.value,
    name: definitions.find((d) => same(d, r))?.name ?? null,
    isNew: false,
  }));
  for (const d of definitions) {
    if (!rows.some((r) => same(r, d))) out.push({ id: nextId(), namespace: d.namespace, key: d.key, type: d.type, value: "", name: d.name, isNew: false });
  }
  return out;
}

export type MetafieldChanges = {
  set: { namespace: string; key: string; type: string; value: string }[];
  remove: { namespace: string; key: string }[];
};

/** What to send so the stored metafields match the drafts. A saved value that was cleared or whose row was removed is deleted; an empty new row is ignored. */
export function metafieldChanges(saved: readonly MetafieldRow[], drafts: readonly MetafieldDraft[]): MetafieldChanges {
  const set: MetafieldChanges["set"] = [];
  const remove: MetafieldChanges["remove"] = [];
  for (const d of drafts) {
    const before = saved.find((r) => same(r, d));
    const value = d.type === "multi_line_text_field" ? d.value : d.value.trim();
    if (value === "") {
      if (before) remove.push({ namespace: before.namespace, key: before.key });
      continue;
    }
    if (!before || before.value !== value || before.type !== d.type) set.push({ namespace: d.namespace.trim(), key: d.key.trim(), type: d.type, value });
  }
  for (const r of saved) {
    if (!drafts.some((d) => same(d, r))) remove.push({ namespace: r.namespace, key: r.key });
  }
  return { set, remove };
}

export const hasMetafieldChanges = (c: MetafieldChanges) => c.set.length > 0 || c.remove.length > 0;

/** What is wrong with a new row's namespace and key (the engine wants 2 to 64 letters, digits, hyphens and underscores), or null. */
export function metafieldNameProblem(d: Pick<MetafieldDraft, "namespace" | "key" | "value">): string | null {
  if (d.value.trim() === "" && d.key.trim() === "") return null;
  const ok = (s: string) => /^[A-Za-z0-9_-]{2,64}$/.test(s.trim());
  if (!ok(d.namespace)) return "Use 2 to 64 letters, numbers, hyphens or underscores for the namespace.";
  if (!ok(d.key)) return "Use 2 to 64 letters, numbers, hyphens or underscores for the key.";
  return null;
}

export const metafieldLabel = (d: Pick<MetafieldDraft, "namespace" | "key" | "name">) => d.name ?? `${d.namespace}.${d.key}`;
