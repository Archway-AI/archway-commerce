/** Server-side port for Content Studio. Use one idempotency key for all retries of one edit. */
type SEO = { title?: string | null; description?: string | null };
export type PageInput = { title: string; handle?: string; body?: string; isPublished?: boolean; templateSuffix?: string | null; seo?: SEO };
export type ArticleInput = Omit<PageInput, "templateSuffix"> & {
  blogId: string; summary?: string; author?: { name: string } | null; tags?: string[];
  publishDate?: string; image?: { url: string; altText?: string | null } | null;
};
export type SectionType = "section_hero" | "section_rich_text" | "section_image_with_text" | "section_featured_collection"
  | "section_product_grid" | "section_testimonials" | "section_faq" | "section_newsletter_signup" | "section_collection_list";
export type SectionFields = { key: string; value: string }[];
export type SectionInput = { type: SectionType; handle: string; fields: SectionFields; capabilities?: { publishable: { status: "ACTIVE" | "DRAFT" } } };

export function createStudioPublisher(options: { origin: string; orgId: string; agentKey: string; fetch?: typeof fetch }) {
  const base = new URL(`/admin/v1/orgs/${encodeURIComponent(options.orgId)}/`, options.origin);
  const send = (method: string, path: string, body: object, key: string) => (options.fetch ?? fetch)(new URL(path, base), {
    method, redirect: "error", headers: { authorization: `Bearer ${options.agentKey}`, "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify(body),
  });
  const update = (resource: string, id: string, expectedVersion: number, input: object, key: string) =>
    send("PATCH", `${resource}/${encodeURIComponent(id)}`, { ...input, expectedVersion }, key);

  return {
    createPage: (input: PageInput, key: string) => send("POST", "pages", input, key),
    updatePage: (id: string, version: number, input: Partial<PageInput>, key: string) => update("pages", id, version, input, key),
    createArticle: (input: ArticleInput, key: string) => send("POST", "articles", input, key),
    updateArticle: (id: string, version: number, input: Partial<ArticleInput>, key: string) => update("articles", id, version, input, key),
    createSection: (input: SectionInput, key: string) => send("POST", "metaobjects", input, key),
    updateSection: (id: string, version: number, input: Partial<Pick<SectionInput, "fields" | "handle">>, key: string) => update("metaobjects", id, version, input, key),
    setSections: (id: string, expectedVersion: number, sections: string[], key: string) =>
      send("PUT", `landing-pages/${encodeURIComponent(id)}/sections`, { sections, expectedVersion }, key),
  };
}
