// Admin routes for sections and landing pages, under /admin/v1/orgs/:orgId. Creating and editing a section is the metaobject API (POST /metaobjects
// with a section type); these add what it lacks: publishing, a landing page's ordered sections, and the content list.
import type { Hono } from "hono";
import type { AdminKit } from "../../admin/kit.ts";
import { WriteError } from "../../admin/input.ts";
import { oneOf } from "../input.ts";
import { SECTION_DEFINITIONS } from "./definitions.ts";
import { previewInput } from "./preview.ts";
import { listLandingPages, readLanding, referenceKinds, sectionFieldKinds, sectionReferences, sectionsInput, selectedReferences } from "./landing.ts";
import { archwayContentSource } from "./source.ts";

export function registerSectionRoutes(app: Hono, kit: AdminKit): void {
  const { org, write, read, id, version } = kit;
  const source = archwayContentSource();

  app.get(`${org}/section-references`, read(async (db, orgId, c) => {
    const requestedKind = c.req.query("kind");
    if (!requestedKind) {
      return Object.fromEntries(await Promise.all(sectionFieldKinds.map(async kind =>
        [kind, (await sectionReferences(db, orgId, kind, {})).items])));
    }
    const kind = oneOf(requestedKind, "kind", referenceKinds);
    const limit = Number(c.req.query("limit") ?? 20);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new WriteError(400, "limit must be from 1 to 50");
    const after = c.req.query("after");
    if (after && (!/^\d{1,19}$/.test(after) || BigInt(after) > 9223372036854775807n)) throw new WriteError(400, "Invalid picker cursor");
    const page = await sectionReferences(db, orgId, kind, { limit, after, q: c.req.query("q") });
    if (kind !== "sections") return page;
    const sections = page.items.flatMap(item => item.section ? [item.section] : []);
    return { ...page, references: await selectedReferences(db, orgId, sections) };
  }));
  app.get(`${org}/section-types`, read(async () => ({ definitions: SECTION_DEFINITIONS.filter(d => d.renderable) })));
  app.get(`${org}/landing-pages`, read(async (db, orgId) => ({ pages: await listLandingPages(db, orgId) })));
  app.post(`${org}/content/preview`, write("cm.content.preview", async (_org, body, c) => {
    c.header("Cache-Control", "private, no-store");
    return previewInput(body);
  }));

  app.get(`${org}/content`, read(async (db, orgId, c) => ({
    items: await source.list(db, orgId, {
      kind: c.req.query("kind") ? oneOf(c.req.query("kind"), "kind", source.kinds) : undefined,
      status: c.req.query("status") ? oneOf(c.req.query("status"), "status", ["published", "draft"] as const) : undefined,
    }),
  })));

  const change = (action: "cm.content.publish" | "cm.content.unpublish", kind: "page" | "section", param: string) =>
    write(action, async (_o, body, c) => ({ kind, id: id(c, param), expectedVersion: version(c, body) }));
  app.post(`${org}/pages/:pageId/publish`, change("cm.content.publish", "page", "pageId"));
  app.post(`${org}/pages/:pageId/unpublish`, change("cm.content.unpublish", "page", "pageId"));
  app.post(`${org}/sections/:sectionId/publish`, change("cm.content.publish", "section", "sectionId"));
  app.post(`${org}/sections/:sectionId/unpublish`, change("cm.content.unpublish", "section", "sectionId"));

  app.get(`${org}/landing-pages/:pageId`, read(async (db, orgId, c) => readLanding(db, orgId, id(c, "pageId"), c.req.query("references") === "selected")));
  app.put(`${org}/landing-pages/:pageId/sections`, write("cm.landing_page.set_sections", async (_o, body, c) => {
    sectionsInput(body);
    if (body.sections === undefined) throw new WriteError(400, "sections is required");
    return { id: id(c, "pageId"), expectedVersion: version(c, body), body };
  }));
}
