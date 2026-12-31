import type { ResourceScope } from "../../../../src/governance/staff-roles.ts";
import type { Role } from "./session.ts";
import { canWrite } from "./staff-roles.ts";

// The custom data screens share owner types, admin labels, URL slugs,
// metafield type groups and definition shapes.
export type DefinitionOwner = { type: string; slug: string; label: string; plural: string; writeScope: ResourceScope };

/** Resource types that support metafield values, in display order. */
export const DEFINITION_OWNERS: readonly DefinitionOwner[] = [
  { type: "PRODUCT", slug: "products", label: "Product", plural: "Products", writeScope: "write_products" },
  { type: "PRODUCTVARIANT", slug: "variants", label: "Variant", plural: "Variants", writeScope: "write_products" },
  { type: "COLLECTION", slug: "collections", label: "Collection", plural: "Collections", writeScope: "write_products" },
  { type: "CUSTOMER", slug: "customers", label: "Customer", plural: "Customers", writeScope: "write_customers" },
  { type: "ORDER", slug: "orders", label: "Order", plural: "Orders", writeScope: "write_orders" },
  { type: "LOCATION", slug: "locations", label: "Location", plural: "Locations", writeScope: "write_settings" },
  { type: "PAGE", slug: "pages", label: "Page", plural: "Pages", writeScope: "write_content" },
  { type: "BLOG", slug: "blogs", label: "Blog", plural: "Blogs", writeScope: "write_content" },
  { type: "ARTICLE", slug: "blog-posts", label: "Blog post", plural: "Blog posts", writeScope: "write_content" },
  { type: "SHOP", slug: "shop", label: "Shop", plural: "Shop", writeScope: "write_settings" },
];

/** Creates and custom edits send ownerType. Access-only edits, deletes and pin actions use the settings grant. */
export function canWriteOwnerDefinition(role: Role, scopes: readonly string[] | undefined, owner: DefinitionOwner): boolean {
  const canReadSettings = scopes?.includes("read_settings") || canWrite(role, scopes, "write_settings", true);
  return canReadSettings && canWrite(role, scopes, owner.writeScope, true);
}

/** Used in counts resources with a value for the definition. The shop has a single set of values. */
export function usedIn(owner: DefinitionOwner, count: number): string {
  if (owner.type === "SHOP") return count === 1 ? "1 value" : `${count} values`;
  return `${count} ${(count === 1 ? owner.label : owner.plural).toLowerCase()}`;
}

export const ownerBySlug = (slug: string): DefinitionOwner | undefined => DEFINITION_OWNERS.find((o) => o.slug === slug);
export const ownerByType = (type: string): DefinitionOwner | undefined => DEFINITION_OWNERS.find((o) => o.type === type);

export function categoryConstraints(selected: readonly string[], original?: readonly string[]) {
  const gid = (id: string) => `gid://shopify/TaxonomyCategory/${id}`;
  const next = new Set(selected);
  if (!original) return next.size ? { constraints: { key: "category", values: [...next].map(gid) } } : {};

  const before = new Set(original);
  if (before.size && !next.size) return { constraintsUpdates: { key: null, values: null } };
  const values = [
    ...[...before].filter((id) => !next.has(id)).map((id) => ({ delete: gid(id) })),
    ...[...next].filter((id) => !before.has(id)).map((id) => ({ create: gid(id) })),
  ];
  return values.length ? { constraintsUpdates: { key: "category", values } } : {};
}

export function isAppMetafield(field: { namespace: string; appId?: string | null }) {
  return Boolean(field.appId) || field.namespace.startsWith("app--") || field.namespace.startsWith("$app");
}

export type MetafieldDefinitionView = {
  appId?: string | null;
  categoryIds?: string[];
  standardTemplateId?: string | null;
  id: string;
  gid: string;
  version: number;
  ownerType: string;
  namespace: string;
  key: string;
  name: string;
  description: string | null;
  type: string;
  validations: { name: string; value: string }[];
  storefrontAccess: boolean;
  uniqueValues: boolean;
  pinnedPosition: number | null;
  metafieldsCount: number;
  access: { admin: string; storefront: string };
  capabilities: { uniqueValues: { enabled: boolean } };
};

export type StandardMetafieldTemplateView = Pick<MetafieldDefinitionView, "id" | "name" | "description" | "namespace" | "key" | "type" | "validations"> & {
  ownerTypes: readonly string[];
  activated: boolean;
  existingDefinitionId: string | null;
};

export type FieldDefinitionView = { key: string; name: string; type: string; description?: string | null; required?: boolean; validations?: { name: string; value: string }[] };

export type MetaobjectDefinitionView = {
  id: string;
  gid: string;
  version: number;
  type: string;
  name: string;
  description: string | null;
  displayNameKey: string | null;
  fieldDefinitions: FieldDefinitionView[];
  storefrontAccess: boolean;
  publishable: boolean;
  entriesCount: number;
  draftEntriesCount: number;
  access: { admin: string; storefront: string };
  capabilities: { publishable: { enabled: boolean } };
};

/** Group supported metafield types for the Type picker. The engine accepts each `value`. */
export const TYPE_GROUPS: readonly { group: string; types: readonly { value: string; label: string }[] }[] = [
  { group: "Text", types: [
    { value: "single_line_text_field", label: "Single line text" },
    { value: "multi_line_text_field", label: "Text, many lines" },
    { value: "rich_text_field", label: "Rich text" },
  ] },
  { group: "Number", types: [
    { value: "number_integer", label: "Integer" },
    { value: "number_decimal", label: "Decimal" },
    { value: "rating", label: "Rating" },
  ] },
  { group: "Measurement and money", types: [
    { value: "money", label: "Money" },
    { value: "weight", label: "Weight" },
    { value: "dimension", label: "Dimension" },
    { value: "volume", label: "Volume" },
  ] },
  { group: "Date and time", types: [
    { value: "date", label: "Date" },
    { value: "date_time", label: "Date and time" },
  ] },
  { group: "Reference", types: [
    { value: "product_reference", label: "Product" },
    { value: "variant_reference", label: "Variant" },
    { value: "collection_reference", label: "Collection" },
    { value: "page_reference", label: "Page" },
    { value: "article_reference", label: "Blog post" },
    { value: "file_reference", label: "File" },
    { value: "metaobject_reference", label: "Content type" },
    { value: "mixed_reference", label: "Mixed reference" },
  ] },
  { group: "Other", types: [
    { value: "boolean", label: "True or false" },
    { value: "color", label: "Color" },
    { value: "url", label: "URL" },
    { value: "link", label: "Link" },
    { value: "json", label: "JSON" },
  ] },
];

const LISTABLE_BASES = new Set([
  "single_line_text_field", "number_integer", "number_decimal", "date", "date_time", "url", "color", "weight", "dimension", "volume", "rating", "link",
  "product_reference", "variant_reference", "collection_reference", "page_reference", "file_reference", "metaobject_reference", "article_reference", "mixed_reference",
]);

/** Whether "One value / List of values" applies to a base type (the engine's own rule, mirrored for the form). */
export const canBeList = (base: string): boolean => LISTABLE_BASES.has(base);
export const splitType = (type: string): { list: boolean; base: string } => (type.startsWith("list.") ? { list: true, base: type.slice(5) } : { list: false, base: type });

export function typeLabel(type: string): string {
  const { list, base } = splitType(type);
  const hit = TYPE_GROUPS.flatMap((g) => g.types).find((t) => t.value === base);
  const label = hit?.label ?? base.replace(/_/g, " ");
  return list ? `List of ${label.toLowerCase()}` : label;
}

export type ValidationField = { name: string; label: string; hint?: string; /** "lines": one entry per line in the form, stored as a JSON list of strings. */ lines?: boolean };

/** The validations the form lets a person set, by base type, with the label the form shows. Mirrors the engine's registry (src/content/validations.ts); names the form does not show are kept as they are. */
export const VALIDATION_FIELDS: Readonly<Record<string, readonly ValidationField[]>> = {
  single_line_text_field: [
    { name: "min", label: "Minimum length" },
    { name: "max", label: "Maximum length" },
    { name: "regex", label: "Regular expression", hint: "For example ^[A-Z]{2}-\\d{4}$. Patterns that could run for a very long time are refused." },
    { name: "choices", label: "Allowed values", hint: "One value per line. Leave empty to allow any text.", lines: true },
  ],
  multi_line_text_field: [{ name: "min", label: "Minimum length" }, { name: "max", label: "Maximum length" }, { name: "regex", label: "Regular expression" }],
  number_integer: [{ name: "min", label: "Minimum" }, { name: "max", label: "Maximum" }],
  number_decimal: [{ name: "min", label: "Minimum" }, { name: "max", label: "Maximum" }, { name: "max_precision", label: "Maximum decimal places" }],
  date: [{ name: "min", label: "Earliest date", hint: "YYYY-MM-DD" }, { name: "max", label: "Latest date", hint: "YYYY-MM-DD" }],
  date_time: [{ name: "min", label: "Earliest", hint: "2026-01-31T09:00:00Z" }, { name: "max", label: "Latest", hint: "2026-01-31T09:00:00Z" }],
  money: [{ name: "min", label: "Minimum amount" }, { name: "max", label: "Maximum amount" }],
  url: [{ name: "allowed_domains", label: "Allowed domains", hint: "One domain per line, such as example.com.", lines: true }],
  rating: [{ name: "scale_min", label: "Scale minimum" }, { name: "scale_max", label: "Scale maximum" }],
};

export const LIST_VALIDATION_FIELDS: readonly ValidationField[] = [
  { name: "list.min", label: "Minimum items" },
  { name: "list.max", label: "Maximum items" },
];

/** What the form shows in a box for a stored validation value. */
export function validationToText(field: ValidationField, value: string): string {
  if (!field.lines) return value;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String).join("\n") : value;
  } catch {
    return value;
  }
}

/** The inverse: what is sent to the engine for what was typed. Empty means "no rule". */
export function validationFromText(field: ValidationField, text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (!field.lines) return trimmed;
  return JSON.stringify(trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
}

/**
 * The validations to send: the typed ones for the fields the form shows for this type, plus any stored validation the form does not show (kept as it was).
 * A rule the person emptied is left out.
 */
export function buildValidations(
  type: string,
  typed: Readonly<Record<string, string>>,
  stored: readonly { name: string; value: string }[],
): { name: string; value: string }[] {
  const { list, base } = splitType(type);
  const shown = [...(VALIDATION_FIELDS[base] ?? []), ...(list ? LIST_VALIDATION_FIELDS : [])];
  const names = new Set(shown.map((f) => f.name));
  const kept = stored.filter((v) => !names.has(v.name));
  const set = shown.flatMap((f) => {
    const value = validationFromText(f, typed[f.name] ?? "");
    return value === null ? [] : [{ name: f.name, value }];
  });
  return [...set, ...kept];
}

export const fieldWriteAction = (editing: boolean) => editing ? "cm.metafield_definition.update" : "cm.metafield_definition.create";
