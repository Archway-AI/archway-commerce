export const CONTENT_AREAS = {
  pages: { title: "Pages", singular: "page", resource: "pages" },
  "blog-posts": { title: "Blog posts", singular: "blog post", resource: "articles" },
  "landing-pages": { title: "Landing pages", singular: "landing page", resource: "pages" },
  blogs: { title: "Blogs", singular: "blog", resource: "blogs" },
} as const;
export type ContentArea = keyof typeof CONTENT_AREAS;
export const isContentArea = (value: string): value is ContentArea => Object.hasOwn(CONTENT_AREAS, value);

export interface ContentRecord {
  id: string;
  title: string;
  handle: string;
  version: number;
  updatedAt?: string;
  isPublished?: boolean;
  published?: boolean;
  publishedAt?: string | null;
  body?: string;
  summary?: string;
  seo?: { title: string | null; description: string | null };
  templateSuffix?: string | null;
  blog?: { id: string; title: string };
  author?: { name: string };
  image?: { url: string; altText: string | null } | null;
  tags?: string[];
}
export interface SectionChoice {
  id: string;
  gid: string;
  title: string;
  type: string;
  published: boolean;
  version: number;
  typeKey: string;
  fields: Record<string, string>;
}

export type LandingSection = {
  id: string; gid: string; handle: string; type: string; fields: Record<string, string>; status: string; version: number;
};

export function sectionChoice(section: LandingSection, definitions: SectionDefinition[]): SectionChoice {
  return { id: section.id, gid: section.gid, title: section.fields.heading || section.handle,
    type: definitions.find(d => d.type === section.type)?.name ?? section.type, typeKey: section.type,
    fields: section.fields, published: section.status === "active", version: section.version };
}

export function contentStatus(item: ContentRecord, now: number) {
  if (item.publishedAt && Date.parse(item.publishedAt) > now) return "Scheduled";
  return item.isPublished || item.published ? "Published" : "Draft";
}

export function relativeUpdate(value: string | undefined, now: number): string {
  if (!value) return "—";
  const minutes = Math.max(0, Math.floor((now - Date.parse(value)) / 60_000));
  if (!Number.isFinite(minutes)) return "—";
  if (minutes < 1) return "Just now";
  const duration = minutes < 60 ? [minutes, "minute"] as const
    : minutes < 1440 ? [Math.floor(minutes / 60), "hour"] as const
    : minutes < 43_200 ? [Math.floor(minutes / 1440), "day"] as const
    : minutes < 525_600 ? [Math.floor(minutes / 43_200), "month"] as const
    : [Math.floor(minutes / 525_600), "year"] as const;
  return new Intl.RelativeTimeFormat("en").format(-duration[0], duration[1]);
}

export type SectionDefinition = {
  type: string; name: string; renderable: boolean;
  fieldDefinitions: { key: string; name: string; type: string; required: boolean }[];
};
export type SectionReferences = Record<"files" | "products" | "collections" | "faqItems", { gid: string; title: string }[]>;

export function contentWriteError(status: number, error: string | null, userErrors: unknown) {
  if (status === 409 && error?.startsWith("Version conflict")) {
    return { kind: "conflict" as const, text: "This item changed since you opened it." };
  }
  const detail = Array.isArray(userErrors) ? userErrors.map(entry => entry?.message).filter((msg): msg is string => typeof msg === "string").join(" ") : "";
  const text = /gid:\/\/|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|\bcm\./i.test(detail)
    ? "The selected item is unavailable. Reload and choose it again."
    : detail || "Could not save this change. Check the fields and try again.";
  return { kind: "error" as const, text };
}

export function updatedOn(timestamp: string | undefined, day: string) {
  if (!day) return true;
  if (!timestamp || !Number.isFinite(Date.parse(timestamp))) return false;
  return new Date(timestamp).toISOString().slice(0, 10) === day;
}
