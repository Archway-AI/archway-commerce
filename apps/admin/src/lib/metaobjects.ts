import type { FieldDefinitionView, MetaobjectDefinitionView } from "./custom-data.ts";

export type MetaobjectEntryView = {
  id: string;
  legacyId?: number;
  definitionId: string;
  type: string;
  handle: string;
  status: "active" | "draft";
  fields: Record<string, string | null>;
  version: number;
  createdAt: string;
  updatedAt: string;
};

export type MetaobjectsSummary = {
  definitionsCount: number;
  totalEntries: number;
  activeEntries: number;
  draftEntries: number;
  storefrontEntries: number;
};

export function summarizeMetaobjects(
  definitions: readonly MetaobjectDefinitionView[],
  entries: readonly MetaobjectEntryView[],
): MetaobjectsSummary {
  const storefrontTypes = new Set(definitions.filter((d) => d.storefrontAccess).map((d) => d.type));
  let activeEntries = 0;
  let draftEntries = 0;
  let storefrontEntries = 0;
  for (const entry of entries) {
    if (entry.status === "active") {
      activeEntries++;
      if (storefrontTypes.has(entry.type)) storefrontEntries++;
    } else {
      draftEntries++;
    }
  }
  return {
    definitionsCount: definitions.length,
    totalEntries: entries.length,
    activeEntries,
    draftEntries,
    storefrontEntries,
  };
}

export function entryDisplayName(
  entry: Pick<MetaobjectEntryView, "handle" | "fields">,
  definition: Pick<MetaobjectDefinitionView, "displayNameKey" | "fieldDefinitions"> | undefined,
): string {
  const key = definition?.displayNameKey ?? definition?.fieldDefinitions[0]?.key ?? null;
  if (key) {
    const raw = entry.fields?.[key];
    if (typeof raw === "string" && raw.trim()) return raw.trim();
  }
  return entry.handle;
}

export function filterMetaobjectEntries(
  entries: readonly MetaobjectEntryView[],
  definitionsByType: ReadonlyMap<string, MetaobjectDefinitionView>,
  opts: { q?: string; type?: string; status?: string },
): MetaobjectEntryView[] {
  const needle = (opts.q ?? "").trim().toLowerCase();
  return entries.filter((entry) => {
    if (opts.type && opts.type !== "all" && entry.type !== opts.type) return false;
    if (opts.status && opts.status !== "all" && entry.status !== opts.status) return false;
    if (!needle) return true;
    const def = definitionsByType.get(entry.type);
    const display = entryDisplayName(entry, def).toLowerCase();
    if (display.includes(needle)) return true;
    if (entry.handle.toLowerCase().includes(needle)) return true;
    if (entry.type.toLowerCase().includes(needle)) return true;
    if (def?.name.toLowerCase().includes(needle)) return true;
    return Object.values(entry.fields ?? {}).some((v) => typeof v === "string" && v.toLowerCase().includes(needle));
  });
}

export type FieldInputKind =
  | "text"
  | "multiline"
  | "integer"
  | "decimal"
  | "boolean"
  | "color"
  | "date"
  | "datetime"
  | "url"
  | "json"
  | "reference"
  | "list";

export const isListFieldType = (type: string): boolean => type.startsWith("list.");

export function fieldBaseType(type: string): string {
  return type.startsWith("list.") ? type.slice(5) : type;
}

export function fieldInputKind(type: string): FieldInputKind {
  if (isListFieldType(type)) return "list";
  switch (type) {
    case "multi_line_text_field":
    case "rich_text_field":
      return "multiline";
    case "number_integer":
      return "integer";
    case "number_decimal":
      return "decimal";
    case "boolean":
      return "boolean";
    case "color":
      return "color";
    case "date":
      return "date";
    case "date_time":
      return "datetime";
    case "url":
      return "url";
    case "json":
    case "money":
    case "weight":
    case "dimension":
    case "volume":
    case "rating":
    case "link":
      return "json";
    case "product_reference":
    case "variant_reference":
    case "collection_reference":
    case "page_reference":
    case "article_reference":
    case "file_reference":
    case "metaobject_reference":
    case "mixed_reference":
      return "reference";
    default:
      return "text";
  }
}

export function referenceKindForType(baseType: string): "products" | "collections" | "pages" | "articles" | "files" | null {
  switch (baseType) {
    case "product_reference":
      return "products";
    case "collection_reference":
      return "collections";
    case "page_reference":
      return "pages";
    case "article_reference":
      return "articles";
    case "file_reference":
      return "files";
    default:
      return null;
  }
}

export function parseListFieldValue(raw: string | null | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map((v) => String(v));
  } catch {
    // Fall back to line-delimited display if stored value was not valid JSON.
  }
  return raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

export function serializeListFieldValue(text: string): string | null {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.length > 0 ? JSON.stringify(lines) : null;
}

export function initialFieldDrafts(
  fieldDefinitions: readonly FieldDefinitionView[],
  stored: Readonly<Record<string, string | null>> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const fd of fieldDefinitions) {
    const val = stored?.[fd.key];
    if (val === null || val === undefined) {
      out[fd.key] = "";
    } else if (isListFieldType(fd.type)) {
      out[fd.key] = parseListFieldValue(val).join("\n");
    } else {
      out[fd.key] = val;
    }
  }
  return out;
}

export function buildMetaobjectFieldsPayload(
  fieldDefinitions: readonly FieldDefinitionView[],
  drafts: Readonly<Record<string, string>>,
): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const fd of fieldDefinitions) {
    const raw = drafts[fd.key] ?? "";
    if (isListFieldType(fd.type)) {
      out[fd.key] = serializeListFieldValue(raw);
    } else if (fd.type === "multi_line_text_field" || fd.type === "rich_text_field") {
      out[fd.key] = raw.length > 0 ? raw : null;
    } else {
      const trimmed = raw.trim();
      out[fd.key] = trimmed.length > 0 ? trimmed : null;
    }
  }
  return out;
}

export type EntryOutcome = "saved" | "failed" | "pending" | "unknown";

export function entryChangeLabel(action: "active" | "draft" | "delete", outcome: EntryOutcome, storefront: boolean) {
  if (outcome === "pending") return "Awaiting approval";
  if (outcome === "unknown") return "Not confirmed";
  const publish = action === "active" && storefront;
  if (outcome === "failed") return "Could not " + (publish ? "publish" : action === "delete" ? "delete" : "set " + action);
  return publish ? "Published" : action === "delete" ? "Deleted" : "Set " + action;
}
