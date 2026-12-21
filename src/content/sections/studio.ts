// Adapter 2: Content Studio (`@archway-ai/cms-core`, github.com/Archway-AI/nextjs-velite-template packages/cms-core). A stub: nothing is installed
// from GitHub and nothing is called over a network. cms-core's `Post` and `Page` are declared here as the structural subset this adapter reads
// (the README names the types, not their fields: slug, title, description, date, draft and body are the frontmatter every Velite document carries),
// and Studio itself sits behind `StudioClient`, which a real adapter would implement with cms-core's content-api and content-gate.
import { WriteError } from "../../admin/input.ts";
import { sanitizeHtml } from "../../admin/sanitize.ts";
import type { Tx } from "../../db/client.ts";
import { escapeHtml } from "../../http/html.ts";
import type { ContentItem, ContentKind, ContentRef, ContentSource, ContentStatus } from "./source.ts";
import { unsupported } from "./source.ts";

type Doc = { slug: string; title: string; description?: string; date: string; draft?: boolean; body: string; image?: { src: string; alt?: string } };
export type StudioPost = Doc & { author?: string; category?: string; tags?: string[] };
export type StudioPage = Doc;

/** Studio's own rule (cms-core studio-status): a document is public when it is not a draft and its date is today or earlier. */
export const studioStatus = (doc: Pick<Doc, "draft" | "date">, now = new Date()): ContentStatus => (doc.draft || Date.parse(doc.date) > now.getTime() ? "draft" : "published");

export interface StudioClient {
  list(kind: "page" | "post"): Promise<(StudioPage | StudioPost)[]>;
  /** Studio's publish gate: returns the document as published, or throws a refusal. */
  publish(kind: "page" | "post", slug: string): Promise<StudioPage | StudioPost>;
  unpublish(kind: "page" | "post", slug: string): Promise<StudioPage | StudioPost>;
}

/**
 * What createPage takes (src/admin/input.ts pageInput). `body` is MDX; a real adapter renders it (cms-core mdx-runtime-render), the stub wraps it.
 * The rendered HTML is sanitized with the page profile here, so a renderer that passes raw HTML through cannot store a script.
 */
export const toArchwayPage = (p: StudioPage, render: (mdx: string) => string = escapeBody) => ({
  handle: p.slug, title: p.title, bodyHtml: sanitizeHtml(render(p.body), "page"), seoTitle: p.title, seoDescription: p.description ?? null,
});

/** What an Archway article holds (cm__articles): a Studio post publishes to the blog the caller names. Body and summary are sanitized like a page body. */
export const toArchwayArticle = (p: StudioPost, render: (mdx: string) => string = escapeBody) => ({
  handle: p.slug, title: p.title, authorName: p.author ?? "", contentHtml: sanitizeHtml(render(p.body), "page"), excerpt: sanitizeHtml(p.description ?? "", "page"),
  imageUrl: p.image?.src ?? null, imageAlt: p.image?.alt ?? null,
  publishedAt: studioStatus(p) === "published" ? new Date(p.date) : null,
});

const escapeBody = (mdx: string) => `<p>${escapeHtml(mdx).split(/\n{2,}/).join("</p><p>")}</p>`;

const studioKind = (kind: ContentKind): "page" | "post" => {
  if (kind === "page") return "page";
  if (kind === "article") return "post";
  throw unsupported("studio", kind);
};

export function studioContentSource(client: StudioClient, now: () => Date = () => new Date()): ContentSource {
  const item = (kind: ContentKind, d: StudioPage | StudioPost): ContentItem => ({
    kind, id: d.slug, handle: d.slug, title: d.title, status: studioStatus(d, now()), version: null, updatedAt: new Date(d.date).toISOString(),
  });
  const guard = (ref: ContentRef) => {
    if (!/^[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)*$/.test(ref.id)) throw new WriteError(400, "a Studio slug is lowercase words joined by hyphens");
    return studioKind(ref.kind);
  };
  return {
    name: "studio",
    kinds: ["page", "article"],
    async list(_db, _org, filter = {}) {
      const kinds: ContentKind[] = filter.kind ? [filter.kind] : ["page", "article"];
      const out: ContentItem[] = [];
      for (const kind of kinds) out.push(...(await client.list(studioKind(kind))).map((d) => item(kind, d)));
      return filter.status ? out.filter((i) => i.status === filter.status) : out;
    },
    // Studio has no versions: `expectedVersion` does not apply (it is ignored, and the items carry version null).
    async publish(_tx: Tx, _org, ref) { return item(ref.kind, await client.publish(guard(ref), ref.id)); },
    async unpublish(_tx: Tx, _org, ref) { return item(ref.kind, await client.unpublish(guard(ref), ref.id)); },
  };
}

/** An in-memory Studio for tests: publish clears `draft` and moves a future date to now, unpublish sets `draft`. */
export function fakeStudio(docs: { pages?: StudioPage[]; posts?: StudioPost[] }, now: () => Date = () => new Date()): StudioClient & { calls: string[] } {
  const store = { page: structuredClone(docs.pages ?? []), post: structuredClone(docs.posts ?? []) };
  const calls: string[] = [];
  const find = (kind: "page" | "post", slug: string) => {
    const d = (store[kind] as Doc[]).find((x) => x.slug === slug);
    if (!d) throw new WriteError(404, `Studio has no ${kind} ${slug}`);
    return d;
  };
  return {
    calls,
    async list(kind) { calls.push(`list ${kind}`); return structuredClone(store[kind]); },
    async publish(kind, slug) {
      calls.push(`publish ${kind} ${slug}`);
      const d = find(kind, slug);
      d.draft = false;
      if (Date.parse(d.date) > now().getTime()) d.date = now().toISOString();
      return structuredClone(d);
    },
    async unpublish(kind, slug) { calls.push(`unpublish ${kind} ${slug}`); const d = find(kind, slug); d.draft = true; return structuredClone(d); },
  };
}
