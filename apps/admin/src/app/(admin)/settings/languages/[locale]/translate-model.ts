// What the Translate screen works out from GET /translations: one row per translatable field with its source, its saved translation and its
// status, the filter over them, and the writes a draft needs (PUT for changed values, DELETE for cleared ones). Pure, so a unit test runs all of it.

export const RESOURCE_TABS = [
  { type: "product", label: "Products" },
  { type: "collection", label: "Collections" },
  { type: "page", label: "Pages" },
  { type: "shop_policy", label: "Policies" },
] as const;
export type ResourceType = (typeof RESOURCE_TABS)[number]["type"];

export type ContentField = { key: string; value: string; digest: string; type: "SINGLE_LINE_TEXT_FIELD" | "MULTI_LINE_TEXT_FIELD" | "HTML" | "URI" };
export type Translation = { key: string; value: string; locale: string; marketId: string | null; outdated: boolean; updatedAt: string };
export type TranslatableResource = { resourceType: string; resourceId: string; label: string; content: ContentField[]; translations: Translation[] };
export type TranslationList = { locale: string | null; resourceType: string; resources: TranslatableResource[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };

export type FieldStatus = "untranslated" | "outdated" | "translated";
export type FieldRow = {
  id: string;
  resourceId: string;
  resourceLabel: string;
  key: string;
  label: string;
  type: ContentField["type"];
  source: string;
  digest: string;
  /** The saved locale-wide translation, or "" when there is none. */
  saved: string;
  status: FieldStatus;
};

export const FILTERS = [
  { value: "all", label: "All" },
  { value: "untranslated", label: "Untranslated" },
  { value: "outdated", label: "Outdated" },
] as const;
export type Filter = (typeof FILTERS)[number]["value"];

const FIELD_LABELS: Record<string, string> = {
  title: "Title", body_html: "Description", summary_html: "Summary",
  meta_title: "SEO title", meta_description: "Meta description", body: "Content",
};

export const fieldLabel = (key: string): string => FIELD_LABELS[key] ?? key.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

export const isResourceType = (value: unknown): value is ResourceType => RESOURCE_TABS.some((t) => t.type === value);
export const isFilter = (value: unknown): value is Filter => FILTERS.some((f) => f.value === value);

/** A route's locale ("fr", "pt-br") as the engine's canonical BCP-47 tag ("fr", "pt-BR"), or null when it is not one. */
export function routeLocale(param: string): string | null {
  try {
    const [tag] = Intl.getCanonicalLocales(decodeURIComponent(param).replace(/_/g, "-"));
    return tag && /^[a-z]{2,3}(-[A-Z][a-z]{3})?(-([A-Z]{2}|[0-9]{3}))?$/.test(tag) ? tag : null;
  } catch {
    return null;
  }
}

/** The path of a language's Translate screen. */
export const translatePath = (code: string): string => `/settings/languages/${encodeURIComponent(code.toLowerCase())}`;

/** Fields the API translates but the Storefront overlay does not serve yet: the editor leaves them to the API rather than offer an edit no shopper sees. */
const UNSERVED_FIELDS: ReadonlySet<string> = new Set(["handle", "product_type"]);

/** One row per source field. The editor edits the locale-wide translation; a market's own override is left to the API. */
export function fieldRows(resources: readonly TranslatableResource[]): FieldRow[] {
  return resources.flatMap((r) => r.content.filter((c) => !UNSERVED_FIELDS.has(c.key)).map((c) => {
    const saved = r.translations.find((t) => t.key === c.key && t.marketId === null);
    return {
      id: `${r.resourceId}:${c.key}`, resourceId: r.resourceId, resourceLabel: r.label, key: c.key, label: fieldLabel(c.key), type: c.type,
      source: c.value, digest: c.digest, saved: saved?.value ?? "",
      status: !saved ? "untranslated" : saved.outdated ? "outdated" : "translated",
    } satisfies FieldRow;
  }));
}

export const filterRows = (rows: readonly FieldRow[], filter: Filter): FieldRow[] => (filter === "all" ? [...rows] : rows.filter((r) => r.status === filter));

export function statusCounts(rows: readonly FieldRow[]): Record<Filter, number> {
  return { all: rows.length, untranslated: rows.filter((r) => r.status === "untranslated").length, outdated: rows.filter((r) => r.status === "outdated").length };
}

/** Edited values by row id. A row that is not in the draft keeps its saved value. */
export type Draft = Readonly<Record<string, string>>;

export type ResourceWrite = {
  resourceId: string;
  upsert: { key: string; value: string; translatableContentDigest: string }[];
  remove: string[];
};

/**
 * The writes a draft needs, one per resource: a changed value is upserted against the digest of the source the merchant saw, and a value cleared
 * where a translation was saved is removed. Re-saving an outdated translation unchanged marks it current, so an outdated row counts as changed
 * when it is in the draft.
 */
export function pendingWrites(rows: readonly FieldRow[], draft: Draft): ResourceWrite[] {
  const byResource = new Map<string, ResourceWrite>();
  for (const row of rows) {
    if (!Object.hasOwn(draft, row.id)) continue;
    const value = draft[row.id]!.trim();
    const changed = value !== row.saved || (row.status === "outdated" && value !== "");
    if (!changed) continue;
    let write = byResource.get(row.resourceId);
    if (!write) byResource.set(row.resourceId, (write = { resourceId: row.resourceId, upsert: [], remove: [] }));
    if (value === "") { if (row.saved !== "") write.remove.push(row.key); }
    else write.upsert.push({ key: row.key, value, translatableContentDigest: row.digest });
  }
  return [...byResource.values()].filter((w) => w.upsert.length || w.remove.length);
}
