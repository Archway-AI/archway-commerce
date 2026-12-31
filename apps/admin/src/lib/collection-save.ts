import type { CollectionSortOrder, CollectionView } from "./inv/catalog.ts";
import { describeRow, ruleSetToRows, sameRules, type ConditionRow, type RuleSet } from "./inv/collection-rules.ts";

export type CollectionType = "manual" | "smart";

export type CollectionDraft = {
  title: string;
  description: string;
  handle: string;
  seoTitle: string;
  seoDescription: string;
  imageUrl: string;
  imageAlt: string;
  publishDate: string;
  sortOrder: CollectionSortOrder;
  type: CollectionType;
  rows: ConditionRow[];
  matchAll: boolean;
};

/** Formats an ISO timestamp for the UTC publish field, or "" when published immediately. */
export function toPublishDateInput(publishedAt: string | null | undefined): string {
  if (!publishedAt) return "";
  const d = new Date(publishedAt);
  if (Number.isNaN(d.getTime())) return "";
  return d.toISOString().slice(0, 16);
}

/** Converts a UTC date and time back to an ISO string for PATCH /collections/:id, or null to publish immediately. */
export function fromPublishDateInput(value: string): string | null {
  const trimmed = value.trim().replace(" ", "T");
  if (!/^\d{4}-\d\d-\d\d(T\d\d:\d\d)?$/.test(trimmed)) return null;
  const iso = trimmed.length === 10 ? trimmed + "T00:00" : trimmed;
  const date = new Date(iso + "Z");
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(iso) ? date.toISOString() : null;
}

export function summarizeCollectionRuleSet(
  ruleSet: RuleSet | null | undefined,
): { mode: "manual" | "smart"; summary: string; rules: string[] } {
  if (!ruleSet) return { mode: "manual", summary: "Manual", rules: [] };
  const { rows, matchAll, unknownRules } = ruleSetToRows(ruleSet);
  const described = rows.map(describeRow);
  if (described.length === 0) {
    return {
      mode: "smart",
      summary: unknownRules > 0 ? `${unknownRules} store condition${unknownRules === 1 ? "" : "s"}` : "Automated conditions",
      rules: [],
    };
  }
  const visible = described.slice(0, 2);
  const extra = described.length - visible.length + unknownRules;
  const prefix = described.length > 1 ? (matchAll ? "All: " : "Any: ") : "";
  const suffix = extra > 0 ? ` (+${extra} more)` : "";
  return {
    mode: "smart",
    summary: `${prefix}${visible.join(" · ")}${suffix}`,
    rules: described,
  };
}

export function collectionChannelSummary(
  publishedAt: string | null | undefined,
  now: Date = new Date(),
): { channel: string; status: "published" | "scheduled"; label: string } {
  if (publishedAt) {
    const at = new Date(publishedAt);
    if (!Number.isNaN(at.getTime()) && at.getTime() > now.getTime()) {
      const dateStr = at.toISOString().slice(0, 10);
      return { channel: "Online Store", status: "scheduled", label: `Scheduled (${dateStr} UTC)` };
    }
  }
  return { channel: "Online Store", status: "published", label: "Published" };
}

export function draftFromCollection(c: CollectionView): CollectionDraft {
  const { rows, matchAll } = ruleSetToRows(c.ruleSet);
  return {
    title: c.title,
    description: c.descriptionHtml,
    handle: c.handle,
    seoTitle: c.seo.title ?? "",
    seoDescription: c.seo.description ?? "",
    imageUrl: c.image?.url ?? "",
    imageAlt: c.image?.altText ?? "",
    publishDate: toPublishDateInput(c.publishedAt),
    sortOrder: c.sortOrder,
    type: c.kind,
    rows,
    matchAll,
  };
}

export function diffCollectionDraft(draft: CollectionDraft, saved: CollectionDraft): {
  detailsChanged: boolean;
  rulesChanged: boolean;
  dirty: boolean;
} {
  const detailsChanged =
    draft.title !== saved.title ||
    draft.description !== saved.description ||
    draft.handle !== saved.handle ||
    draft.seoTitle !== saved.seoTitle ||
    draft.seoDescription !== saved.seoDescription ||
    draft.imageUrl !== saved.imageUrl ||
    draft.imageAlt !== saved.imageAlt ||
    draft.publishDate !== saved.publishDate ||
    draft.sortOrder !== saved.sortOrder;
  const rulesChanged =
    draft.type !== saved.type ||
    (draft.type === "smart" && !sameRules(draft.rows, draft.matchAll, saved.rows, saved.matchAll));
  return { detailsChanged, rulesChanged, dirty: detailsChanged || rulesChanged };
}

export function draftsEqual(a: CollectionDraft, b: CollectionDraft): boolean {
  return !diffCollectionDraft(a, b).dirty;
}

/** Advances the committed base with only the metadata fields after PATCH /collections/:id succeeds. */
export function commitDetailsToBase(base: CollectionDraft, draft: CollectionDraft): CollectionDraft {
  return {
    ...base,
    title: draft.title,
    description: draft.description,
    handle: draft.handle,
    seoTitle: draft.seoTitle,
    seoDescription: draft.seoDescription,
    imageUrl: draft.imageUrl,
    imageAlt: draft.imageAlt,
    publishDate: draft.publishDate,
    sortOrder: draft.sortOrder,
  };
}

/** Explicit save-bar scope note explaining immediate vs staged writes and partial-failure Discard scope. */
export function collectionSaveScopeNote({
  savedSmart,
  partialFailure,
}: {
  savedSmart: boolean;
  partialFailure: boolean;
}): string | undefined {
  if (partialFailure) {
    return "Collection details are already saved. Save retries only the conditions; Discard reverts only the unsaved conditions.";
  }
  if (!savedSmart) {
    return "Product additions, removals, and order changes save immediately. Discard only reverts unsaved details and collection type.";
  }
  return undefined;
}
