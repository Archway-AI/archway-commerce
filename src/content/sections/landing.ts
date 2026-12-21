// Landing pages: a page whose body is an ordered list of section metaobject references (the page's archway.sections metafield).
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Queryable, Tx } from "../../db/client.ts";
import * as cm from "../../db/schema.ts";
import { requireVersion } from "../../admin/catalog.ts";
import { WriteError } from "../../admin/input.ts";
import { gid, parseGid } from "../../format.ts";
import { array } from "../input.ts";
import { deleteMetafields, setMetafields } from "../data.ts";
import { referencedGids } from "../values.ts";
import { isSectionType, SECTION_DEFINITIONS, SECTION_TYPES, MAX_SECTIONS, SECTIONS_KEY, SECTIONS_NAMESPACE, SECTIONS_TYPE } from "./definitions.ts";

/** The `sections` of a set-sections request: metaobject gids in page order. */
export function sectionsInput(body: Record<string, unknown>): string[] {
  const list = array(body.sections, "sections", MAX_SECTIONS);
  if (!list) throw new WriteError(400, "sections is required (an array of metaobject gids; empty clears the page)");
  const seen = new Set<string>();
  return list.map((g, i) => {
    if (typeof g !== "string" || parseGid(g)?.type !== "Metaobject") throw new WriteError(400, `sections[${i}] must be a Metaobject gid`);
    if (seen.has(g)) throw new WriteError(400, `sections[${i}]: ${g} is listed twice`);
    seen.add(g);
    return g;
  });
}

/** Sets the sections of a landing page, in the order given. Every one must be an entry of a section type (a FAQ item or any other metaobject is refused). */
export async function setLandingSections(tx: Tx, orgId: string, pageId: string, expected: number, gids: string[]) {
  const pages = cm.pages;
  const [page] = await tx.select().from(pages).where(and(eq(pages.orgId, orgId), eq(pages.id, pageId))).for("no key update");
  if (!page) throw new WriteError(404, "Page not found");
  requireVersion(expected, page.version);
  if (gids.length) {
    const m = cm.metafieldDefinitions;
    const [definition] = await tx.select({ type: m.type }).from(m).where(and(eq(m.orgId, orgId), eq(m.ownerType, "PAGE"),
      eq(m.namespace, SECTIONS_NAMESPACE), eq(m.key, SECTIONS_KEY))).for("share");
    if (definition?.type !== SECTIONS_TYPE) throw new WriteError(400, `Define the page metafield ${SECTIONS_NAMESPACE}.${SECTIONS_KEY} as ${SECTIONS_TYPE} before assigning sections`);
    const ids = gids.map((g) => parseGid(g)!.id);
    const o = cm.metaobjects, d = cm.metaobjectDefinitions;
    const rows = await tx.select({ id: sql<string>`${o.legacyId}::text`, type: d.type }).from(o).innerJoin(d, and(eq(d.orgId, o.orgId), eq(d.id, o.definitionId)))
      .where(and(eq(o.orgId, orgId), inArray(sql`${o.legacyId}::text`, ids)));
    const typeOf = new Map(rows.map((r) => [r.id, r.type]));
    gids.forEach((g, i) => {
      const type = typeOf.get(parseGid(g)!.id);
      if (!type) throw new WriteError(400, `sections[${i}]: ${g} does not exist`);
      if (!isSectionType(type)) throw new WriteError(400, `sections[${i}]: a ${type} is not a section`);
    });
    await setMetafields(tx, orgId, [{ ownerType: "PAGE", ownerId: pageId, namespace: SECTIONS_NAMESPACE, key: SECTIONS_KEY, type: SECTIONS_TYPE, value: JSON.stringify(gids) }]);
  } else {
    const { deleted } = await deleteMetafields(tx, orgId, [{ ownerType: "PAGE", ownerId: pageId, namespace: SECTIONS_NAMESPACE, key: SECTIONS_KEY }]);
    if (!deleted.length) return { id: page.id, legacyId: Number(page.legacyId), version: page.version, sections: gids };
  }
  // The metafield write queued pages/update; this only moves the page's version on so a stale editor is told.
  const [row] = await tx.update(pages).set({ updatedAt: sql`now()`, version: page.version + 1 }).where(and(eq(pages.orgId, orgId), eq(pages.id, pageId))).returning();
  return { id: row.id, legacyId: Number(row.legacyId), version: row.version, sections: gids };
}

export type LandingSection = { id: string; gid: string; type: string; handle: string; version: number; status: "active" | "draft"; fields: Record<string, string> };

/** A page with its sections resolved, in order (admin view: drafts are included and say so). A reference to a deleted entry is skipped. */
export async function readLanding(db: Queryable, orgId: string, pageId: string, includeReferences = false) {
  const [page] = await db.select().from(cm.pages).where(and(eq(cm.pages.orgId, orgId), eq(cm.pages.id, pageId)));
  if (!page) throw new WriteError(404, "Page not found");
  const [mf] = await db.select().from(cm.metafields).where(and(
    eq(cm.metafields.orgId, orgId), eq(cm.metafields.ownerType, "PAGE"), eq(cm.metafields.ownerId, pageId), eq(cm.metafields.namespace, SECTIONS_NAMESPACE), eq(cm.metafields.key, SECTIONS_KEY)));
  const gids: string[] = mf ? JSON.parse(mf.value) : [];
  const ids = gids.map((g) => parseGid(g)?.id).filter((v): v is string => !!v);
  const sections: LandingSection[] = [];
  if (ids.length) {
    const o = cm.metaobjects, d = cm.metaobjectDefinitions;
    const rows = await db.select({ row: o, type: d.type }).from(o).innerJoin(d, and(eq(d.orgId, o.orgId), eq(d.id, o.definitionId)))
      .where(and(eq(o.orgId, orgId), inArray(sql`${o.legacyId}::text`, ids)));
    const byId = new Map(rows.map((r) => [String(r.row.legacyId), r]));
    for (const g of gids) {
      const hit = byId.get(parseGid(g)!.id);
      if (hit) sections.push({ id: hit.row.id, gid: gid("Metaobject", hit.row.legacyId), type: hit.type, handle: hit.row.handle, version: hit.row.version, status: hit.row.status, fields: hit.row.fields });
    }
  }
  const editor = includeReferences ? await Promise.all([
    selectedReferences(db, orgId, sections),
    listLandingPages(db, orgId, { page, direction: "previous" }),
    listLandingPages(db, orgId, { page, direction: "next" }),
  ] as const) : null;
  return { id: page.id, handle: page.handle, title: page.title, body: page.bodyHtml, seo: { title: page.seoTitle, description: page.seoDescription }, templateSuffix: page.templateSuffix, published: page.published, version: page.version, sections, ...(editor ? { references: editor[0], previous: editor[1][0]?.id ?? null, next: editor[2][0]?.id ?? null } : {}) };
}

export async function listLandingPages(db: Queryable, orgId: string, neighbor?: {
  page: { title: string; id: string }; direction: "previous" | "next";
}) {
  const p = cm.pages, m = cm.metafields;
  const before = neighbor?.direction === "previous";
  const position = neighbor ? sql`(${p.title}, ${p.id}) ${before ? sql`<` : sql`>`} (${neighbor.page.title}, ${neighbor.page.id})` : undefined;
  const query = db.select({ id: p.id, handle: p.handle, title: p.title, published: p.published, updatedAt: p.updatedAt, version: p.version, templateSuffix: p.templateSuffix })
    .from(p).leftJoin(m, and(eq(m.orgId, p.orgId), eq(m.ownerType, "PAGE"), eq(m.ownerId, p.id), eq(m.namespace, SECTIONS_NAMESPACE), eq(m.key, SECTIONS_KEY)))
    .where(and(eq(p.orgId, orgId), sql`(${p.templateSuffix} = 'landing' or ${m.id} is not null)`, position))
    .orderBy(...(before ? [desc(p.title), desc(p.id)] : [p.title, p.id]));
  return neighbor ? query.limit(1) : query;
}

export const sectionFieldKinds = ["files", "products", "collections", "faqItems"] as const;
export const referenceKinds = [...sectionFieldKinds, "sections", "pages", "blogs", "articles", "policies"] as const;
type ReferenceKind = typeof referenceKinds[number];
const gidType = { files: "MediaImage", products: "Product", collections: "Collection", faqItems: "Metaobject", sections: "Metaobject",
  pages: "Page", blogs: "Blog", articles: "Article", policies: "ShopPolicy" } as const;
const objects = sql`${cm.metaobjects} r join ${cm.metaobjectDefinitions} d on d.org_id = r.org_id and d.id = r.definition_id`;
const pickers = {
  pages: { from: sql`${cm.pages} r`, title: sql`r.title`, where: sql`true` },
  blogs: { from: sql`${cm.blogs} r`, title: sql`r.title`, where: sql`true` },
  articles: { from: sql`${cm.articles} r`, title: sql`r.title`, where: sql`true` },
  policies: { from: sql`${cm.shopPolicies} r`, title: sql`r.title`, where: sql`true` },
  products: { from: sql`${cm.products} r`, title: sql`r.title`, where: sql`true` },
  collections: { from: sql`${cm.collections} r`, title: sql`r.title`, where: sql`true` },
  files: { from: sql`${cm.files} r`, title: sql`coalesce(nullif(r.alt, ''), r.url)`, where: sql`r.kind = 'image'` },
  faqItems: { from: objects, title: sql`coalesce(nullif(r.fields->>'question', ''), r.handle)`, where: sql`d.type = 'faq_item'` },
  sections: { from: objects, title: sql`coalesce(nullif(r.fields->>'heading', ''), r.handle)`, where: inArray(sql`d.type`, SECTION_TYPES.slice()) },
};

type Reference = { gid: string; title: string; section?: LandingSection };

export async function sectionReferences(db: Queryable, orgId: string, kind: ReferenceKind, opts: { limit?: number; after?: string; q?: string; ids?: string[] }) {
  if (opts.ids && !opts.ids.length) return { items: [], next: null };
  const p = pickers[kind];
  const legacyOrder = kind === "faqItems" ? sql`r.handle` : kind === "files" ? sql`r.legacy_id` : p.title;
  const { rows } = await db.execute<{ legacyId: string; title: string; section?: Omit<LandingSection, "gid"> }>(sql`
    select r.legacy_id::text as "legacyId", ${p.title} as title
      ${kind === "sections" ? sql`, jsonb_build_object('id', r.id, 'handle', r.handle, 'status', r.status, 'type', d.type, 'version', r.version, 'fields', r.fields) as section` : sql``}
    from ${p.from}
    where r.org_id = ${orgId} and ${p.where}
      ${opts.ids ? sql`and r.legacy_id = any(${sql.param(opts.ids)}::bigint[])` : sql``}
      ${opts.after ? sql`and r.legacy_id > ${opts.after}` : sql``}
      ${opts.q ? sql`and strpos(lower(${p.title}), lower(${opts.q})) > 0` : sql``}
    order by ${opts.limit === undefined ? sql`${legacyOrder},` : sql``} r.legacy_id
    ${opts.limit === undefined ? sql`` : sql`limit ${opts.limit + 1}`}`);
  const page = opts.limit === undefined ? rows : rows.slice(0, opts.limit);
  const items: Reference[] = page.map(row => {
    const id = gid(gidType[kind], row.legacyId);
    return { gid: id, title: row.title, ...(row.section ? { section: { ...row.section, gid: id } } : {}) };
  });
  const next = opts.limit !== undefined && rows.length > opts.limit ? rows[opts.limit - 1].legacyId : null;
  return { items, next };
}

export async function selectedReferences(db: Queryable, orgId: string, sections: LandingSection[]) {
  const idsByType = new Map<string, Set<string>>();
  for (const section of sections) {
    const fields = SECTION_DEFINITIONS.find(d => d.type === section.type)?.fieldDefinitions ?? [];
    for (const field of fields) {
      for (const ref of referencedGids(field.type, section.fields[field.key] ?? "")) {
        const parsed = parseGid(ref);
        if (parsed) {
          const ids = idsByType.get(parsed.type) ?? new Set<string>();
          ids.add(parsed.id);
          idsByType.set(parsed.type, ids);
        }
      }
    }
  }
  return Object.fromEntries(await Promise.all(sectionFieldKinds.map(async kind => {
    const ids = [...(idsByType.get(gidType[kind]) ?? [])];
    return [kind, (await sectionReferences(db, orgId, kind, { ids, limit: ids.length })).items];
  })));
}
