// The content port: where pages and sections are published from. Adapter 1 is Archway's own tables (default, archwayContentSource); adapter 2 is a
// stub for Content Studio (studio.ts). Publishing is a write, so the governed executors pass the adapter their transaction.
import { and, asc, eq } from "drizzle-orm";
import type { Queryable, Tx } from "../../db/client.ts";
import * as cm from "../../db/schema.ts";
import { requireVersion } from "../../admin/catalog.ts";
import { queueEvent } from "../../admin/events.ts";
import { WriteError } from "../../admin/input.ts";
import { updateMetaobject } from "../data.ts";
import { isSectionType } from "./definitions.ts";
import { sql } from "drizzle-orm";

export type ContentKind = "page" | "section" | "article";
export type ContentStatus = "published" | "draft";
export type ContentRef = { kind: ContentKind; id: string };
export type ContentItem = { kind: ContentKind; id: string; handle: string; title: string; status: ContentStatus; version: number | null; updatedAt: string; type?: string };
export type ContentFilter = { kind?: ContentKind; status?: ContentStatus };

export interface ContentSource {
  readonly name: string;
  /** The kinds this adapter can publish. */
  readonly kinds: readonly ContentKind[];
  list(db: Queryable, orgId: string, filter?: ContentFilter): Promise<ContentItem[]>;
  /** Makes the item public. Publishing what is already published changes nothing (no version, no event). `expectedVersion` is the version the caller read. */
  publish(tx: Tx, orgId: string, ref: ContentRef, expectedVersion: number | null): Promise<ContentItem>;
  unpublish(tx: Tx, orgId: string, ref: ContentRef, expectedVersion: number | null): Promise<ContentItem>;
}

export const unsupported = (source: string, kind: string) => new WriteError(400, `${source} does not publish ${kind}s`);

const pageItem = (p: typeof cm.pages.$inferSelect): ContentItem => ({
  kind: "page", id: p.id, handle: p.handle, title: p.title, status: p.published ? "published" : "draft", version: p.version, updatedAt: p.updatedAt.toISOString(),
});

export function archwayContentSource(): ContentSource {
  const kinds = ["page", "section"] as const;

  async function setPage(tx: Tx, orgId: string, id: string, expected: number | null, published: boolean): Promise<ContentItem> {
    const key = and(eq(cm.pages.orgId, orgId), eq(cm.pages.id, id));
    const [current] = await tx.select().from(cm.pages).where(key).for("no key update");
    if (!current) throw new WriteError(404, "Page not found");
    if (expected !== null) requireVersion(expected, current.version);
    if (current.published === published) return pageItem(current);
    const [row] = await tx.update(cm.pages).set({ published, updatedAt: sql`now()`, version: current.version + 1 }).where(key).returning();
    await queueEvent(tx, orgId, "pages/update", "Page", row);
    return pageItem(row);
  }

  async function setSection(tx: Tx, orgId: string, id: string, expected: number | null, published: boolean): Promise<ContentItem> {
    const o = cm.metaobjects, d = cm.metaobjectDefinitions;
    // Read without a lock: updateMetaobject locks the definition and then the entry, the order updateMetaobjectDefinition uses, and checks the version again.
    // Locking the entry here first would put it before the definition and could deadlock with turning publishable off.
    const [found] = await tx.select().from(o).where(and(eq(o.orgId, orgId), eq(o.id, id)));
    if (!found) throw new WriteError(404, "Section not found");
    const [def] = await tx.select({ type: d.type }).from(d).where(and(eq(d.orgId, orgId), eq(d.id, found.definitionId)));
    const hit = { row: found, type: def.type };
    if (!isSectionType(hit.type)) throw new WriteError(400, `a ${hit.type} is not a section`);
    const want = published ? "active" : "draft";
    if (expected !== null) requireVersion(expected, hit.row.version);
    if (hit.row.status === want) return sectionItem(hit.row, hit.type);
    await updateMetaobject(tx, orgId, id, hit.row.version, { type: undefined, handle: undefined, fields: undefined, status: want });
    const [row] = await tx.select().from(o).where(and(eq(o.orgId, orgId), eq(o.id, id)));
    return sectionItem(row, hit.type);
  }

  return {
    name: "archway",
    kinds,
    async list(db, orgId, filter = {}) {
      const items: ContentItem[] = [];
      if (!filter.kind || filter.kind === "page") {
        const rows = await db.select().from(cm.pages).where(eq(cm.pages.orgId, orgId)).orderBy(asc(cm.pages.legacyId));
        items.push(...rows.map(pageItem));
      }
      if (!filter.kind || filter.kind === "section") {
        const o = cm.metaobjects, d = cm.metaobjectDefinitions;
        const rows = await db.select({ row: o, type: d.type }).from(o).innerJoin(d, and(eq(d.orgId, o.orgId), eq(d.id, o.definitionId))).where(eq(o.orgId, orgId)).orderBy(asc(o.legacyId));
        items.push(...rows.filter((r) => isSectionType(r.type)).map((r) => sectionItem(r.row, r.type)));
      }
      return filter.status ? items.filter((i) => i.status === filter.status) : items;
    },
    publish: (tx, orgId, ref, expected) => change(ref, true, tx, orgId, expected),
    unpublish: (tx, orgId, ref, expected) => change(ref, false, tx, orgId, expected),
  };

  async function change(ref: ContentRef, published: boolean, tx: Tx, orgId: string, expected: number | null) {
    if (ref.kind === "page") return setPage(tx, orgId, ref.id, expected, published);
    if (ref.kind === "section") return setSection(tx, orgId, ref.id, expected, published);
    throw unsupported("archway", ref.kind);
  }
}

const sectionItem = (r: typeof cm.metaobjects.$inferSelect, type: string): ContentItem => ({
  kind: "section", id: r.id, handle: r.handle, title: r.fields.heading ?? r.handle, status: r.status === "active" ? "published" : "draft", version: r.version, updatedAt: r.updatedAt.toISOString(), type,
});
