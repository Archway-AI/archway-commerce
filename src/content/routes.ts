// Admin routes for menus, redirects, metafields, metaobjects, files and the brand, under /admin/v1/orgs/:orgId. Updates and deletes carry the
// version the caller read (`expectedVersion`, in the body or the query). Each write is one governed action (src/governance/actions.ts): the route's planner checks the request and names the action, and the
// executor in executors.ts runs it in one transaction.
import type { Context, Hono } from "hono";
import type { AdminKit } from "../admin/kit.ts";
import { credentialOf } from "../governance/auth.ts";
import { mayReadPersonalData } from "../governance/pii.ts";
import type { ActionName } from "../governance/actions.ts";
import { pageInput, required, WriteError } from "../admin/input.ts";
import {
  OWNER_TYPES, brandInput, fileInput, governedMetafieldParams, listMetafields, metafieldDefinitionInput, metaobjectDefinitionInput, metaobjectInput, readMetaobjectDefinitions, readMetaobjects, restDeleteMetafieldInputs,
} from "./data.ts";
import { carryMetafieldValue, withMetafieldValueScope } from "./order-metafield-values.ts";
import { registerArticleReads } from "./article-reads.ts";
import { articleInput, articlePatch, blogInput, blogPatch, deleteTarget, redirectOptions, updateFields } from "./editorial.ts";
import { policyInput, registerLookupRoutes } from "./blog.ts";
import { readMetafieldDefinitionViews, readMetaobjectDefinitionViews } from "./definition-reads.ts";
import { menuInput, readAdminMenu, readMenus } from "./menus.ts";
import { listRedirectPage, previewRedirectImport, redirectInput } from "./redirects.ts";
import { object, oneOf } from "./input.ts";
import { STANDARD_METAFIELD_TEMPLATES } from "./standard-metafields.ts";
import { registerSectionRoutes } from "./sections/routes.ts";
import { and, eq, or } from "drizzle-orm";
import { isSectionType } from "./sections/definitions.ts";
import * as cm from "../db/schema.ts";

/** Rows carry bigint ids; JSON has none. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? Number(v) : v)));

export function registerContentRoutes(app: Hono, kit: AdminKit): void {
  const { org, write, writeFor, read, id, version } = kit;

  // The three shapes most writes take. A planner checks the request (the id, then the version, then the body) and hands the action what it
  // needs; the executor reads the same parameters again, so what is stored is what runs.
  const create = (action: ActionName, parse: (body: Record<string, unknown>) => unknown) => write(action, async (_o, body) => { parse(body); return { body }; });
  const update = (action: ActionName, param: string, parse: (body: Record<string, unknown>) => unknown) => write(action, async (_o, body, c) => {
    const params = { id: id(c, param), expectedVersion: version(c, body), body };
    parse(body);
    return params;
  });
  const remove = (action: ActionName, param: string) => write(action, async (_o, body, c) => ({ id: id(c, param), expectedVersion: version(c, body) }));

  // Blogs, articles, shop policies
  registerLookupRoutes(app, kit);
  registerArticleReads(app, kit);
  app.post(`${org}/blogs`, create("cm.blog.create", blogInput));
  app.post(`${org}/articles`, create("cm.article.create", articleInput));
  app.post(`${org}/pages`, create("cm.page.create", (body) => required(pageInput(body).title, "title")));
  app.patch(`${org}/pages/:pageId`, writeFor(["cm.page.update", "cm.content.publish", "cm.content.unpublish"], async (_o, body, c) => {
    const patch = pageInput(body, { allow: ["expectedVersion"] });
    const action = patch.published === undefined ? "cm.page.update" : patch.published ? "cm.content.publish" : "cm.content.unpublish";
    return { action, params: { kind: "page", id: id(c, "pageId"), expectedVersion: version(c, body), body } };
  }));

  for (const kind of ["blog", "article"] as const) {
    const path = `${org}/${kind}s/:id`;
    const parse = kind === "blog" ? blogPatch : articlePatch;
    app.patch(path, writeFor([`cm.${kind}.update`, `cm.${kind}.publish`, `cm.${kind}.unpublish`], async (_o, body, c) => {
      updateFields(kind, body);
      const patch = parse(body);
      redirectOptions(body);
      // Moving a live item into the future also removes it from the storefront.
      const hiding = patch.publishedAt === null || (patch.publishedAt && patch.publishedAt > new Date());
      const verb = hiding ? "unpublish" : patch.publishedAt ? "publish" : "update";
      return { action: `cm.${kind}.${verb}`, params: { id: id(c, "id"), expectedVersion: version(c, body), body } };
    }));
    for (const verb of ["publish", "unpublish"] as const) {
      const actions = verb === "publish" ? [`cm.${kind}.publish`, `cm.${kind}.unpublish`] as const : [`cm.${kind}.unpublish`] as const;
      app.post(`${path}/${verb}`, writeFor(actions, async (_o, body, c) => {
        const fields = { isPublished: verb === "publish", publishDate: body.publishDate };
        const patch = parse(fields);
        const action = patch.publishedAt && patch.publishedAt > new Date() ? `cm.${kind}.unpublish` as const : `cm.${kind}.${verb}` as const;
        return { action, params: { id: id(c, "id"), expectedVersion: version(c, body), body: fields } };
      }));
    }
  }
  for (const kind of ["blog", "article", "page"] as const) {
    app.delete(`${org}/${kind}s/:id`, write(`cm.${kind}.delete`, async (_o, body, c) => {
      deleteTarget(body);
      return { id: id(c, "id"), expectedVersion: version(c, body), body };
    }));
  }
  app.put(`${org}/policies`, create("cm.policy.set", policyInput));

  // Menus
  app.get(`${org}/menus`, read(async (db, orgId) => plain({ menus: await readMenus(db, orgId) })));
  app.get(`${org}/menus/:menuId`, read(async (db, orgId, c) => plain(await readAdminMenu(db, orgId, id(c, "menuId")))));
  app.post(`${org}/menus`, create("cm.menu.create", menuInput));
  app.patch(`${org}/menus/:menuId`, update("cm.menu.update", "menuId", menuInput));
  app.delete(`${org}/menus/:menuId`, remove("cm.menu.delete", "menuId"));

  // Redirects
  app.get(`${org}/redirects`, read((db, orgId, c) => listRedirectPage(db, orgId, c.req.query())));
  app.post(`${org}/redirects/preview`, read(async (db, orgId, c) => {
    const { csv } = await kit.readBody(c);
    if (typeof csv !== "string") throw new WriteError(400, "csv must be text");
    return previewRedirectImport(db, orgId, csv);
  }));
  app.post(`${org}/redirects`, create("cm.redirect.create", redirectInput));
  app.patch(`${org}/redirects/:redirectId`, update("cm.redirect.update", "redirectId", redirectInput));
  app.delete(`${org}/redirects/:redirectId`, remove("cm.redirect.delete", "redirectId"));

  // Metafield definitions
  app.get(`${org}/standard-metafield-definition-templates`, read(async (db, orgId, c) => {
    const ownerType = oneOf(c.req.query("ownerType"), "ownerType", OWNER_TYPES);
    const available = STANDARD_METAFIELD_TEMPLATES.filter(t => t.ownerTypes.includes(ownerType));
    if (!available.length) return { templates: [] };
    const d = cm.metafieldDefinitions;
    const rows = await db.select({ id: d.id, namespace: d.namespace, key: d.key, standardTemplateId: d.standardTemplateId })
      .from(d).where(and(eq(d.orgId, orgId), eq(d.ownerType, ownerType),
        or(...available.map(t => and(eq(d.namespace, t.namespace), eq(d.key, t.key))))));
    const templates = available.map(template => {
      const existing = rows.find(r => r.namespace === template.namespace && r.key === template.key);
      return { ...template, activated: existing?.standardTemplateId === template.id, existingDefinitionId: existing?.id ?? null };
    });
    return { templates };
  }));
  app.get(`${org}/metafield-definitions`, read(async (db, orgId, c) => plain({ definitions: await readMetafieldDefinitionViews(db, orgId, { ownerType: c.req.query("ownerType") }) })));
  app.get(`${org}/metafield-definitions/:definitionId`, read(async (db, orgId, c) => {
    const [definition] = await readMetafieldDefinitionViews(db, orgId, { id: id(c, "definitionId") });
    if (!definition) throw new WriteError(404, "Metafield definition not found");
    return plain(definition);
  }));
  app.post(`${org}/metafield-definitions/:definitionId/pin`, write("cm.metafield_definition.pin", async (_o, body, c) => ({ id: id(c, "definitionId"), expectedVersion: version(c, body) })));
  app.post(`${org}/metafield-definitions/:definitionId/unpin`, write("cm.metafield_definition.unpin", async (_o, body, c) => ({ id: id(c, "definitionId"), expectedVersion: version(c, body) })));
  // Rebuild these parameters on retries so access grants and deleteValues in the query are
  // checked again. Governance replays identical parameters and rejects changed ones.
  const recheck = (action: ActionName) => ({ action, matches: () => false });
  function checkDefinitionWrite(c: Context, body: Record<string, unknown>) {
    const { customerAccountAccess } = metafieldDefinitionInput(body);
    if (customerAccountAccess && customerAccountAccess !== "NONE" && !mayReadPersonalData(credentialOf(c))) {
      throw new WriteError(403, "customer_pii scope is required to grant customer account access");
    }
  }
  app.post(`${org}/metafield-definitions`, write("cm.metafield_definition.create", async (_o, body, c) => {
    checkDefinitionWrite(c, body);
    return { body };
  }, recheck("cm.metafield_definition.create")));
  app.patch(`${org}/metafield-definitions/:definitionId`, write("cm.metafield_definition.update", async (_o, body, c) => {
    const params = { id: id(c, "definitionId"), expectedVersion: version(c, body), body };
    checkDefinitionWrite(c, body);
    return params;
  }, recheck("cm.metafield_definition.update")));
  app.delete(`${org}/metafield-definitions/:definitionId`, write("cm.metafield_definition.delete", async (orgId, body, c) => {
    const definitionId = id(c, "definitionId");
    const deleteValues = body.deleteValues === true || c.req.query("deleteValues") === "true";
    if (deleteValues && !mayReadPersonalData(credentialOf(c))) {
      const d = cm.metafieldDefinitions;
      const [row] = await kit.db.select({ owner: d.ownerType }).from(d).where(and(eq(d.orgId, orgId), eq(d.id, definitionId)));
      if (row?.owner === "CUSTOMER" || row?.owner === "ORDER") {
        throw new WriteError(403, "customer_pii scope is required to delete private metafield values");
      }
    }
    return { id: definitionId, expectedVersion: version(c, body), deleteValues };
  }, recheck("cm.metafield_definition.delete")));

  // Metafield values (CUSTOMER values are stubbed in governance history and require personal data permission)
  app.get(`${org}/metafields`, read(async (db, orgId, c) => plain({ metafields: await listMetafields(db, orgId, mayReadPersonalData(credentialOf(c)), { ownerType: c.req.query("ownerType"), ownerId: c.req.query("ownerId"), namespace: c.req.query("namespace") }) })));
  const putMetafields = write("cm.metafield.set", async (orgId, body, c) => {
    const { body: paramsBody, orderValues } = governedMetafieldParams(orgId, body, { allowOrder: false });
    if (paramsBody.metafields.some((m) => m.ownerType === "CUSTOMER") && !mayReadPersonalData(credentialOf(c))) {
      throw new WriteError(403, "customer_pii scope is required to write customer metafields");
    }
    for (const v of orderValues) carryMetafieldValue(orgId, v);
    return { body: paramsBody };
  });
  app.put(`${org}/metafields`, (c, next) => withMetafieldValueScope(c.req.param("orgId") ?? "", next), putMetafields);
  app.delete(`${org}/metafields`, write("cm.metafield.delete", async (_o, body, c) => {
    const parsed = restDeleteMetafieldInputs(body);
    if (parsed.some((m) => m.ownerType === "CUSTOMER") && !mayReadPersonalData(credentialOf(c))) {
      throw new WriteError(403, "customer_pii scope is required to delete customer metafields");
    }
    return { body };
  }));

  // Metaobject definitions and entries
  app.get(`${org}/metaobject-definitions`, read(async (db, orgId) => plain({ definitions: await readMetaobjectDefinitionViews(db, orgId) })));
  app.post(`${org}/metaobject-definitions`, create("cm.metaobject_definition.create", metaobjectDefinitionInput));
  app.patch(`${org}/metaobject-definitions/:definitionId`, update("cm.metaobject_definition.update", "definitionId", metaobjectDefinitionInput));
  app.delete(`${org}/metaobject-definitions/:definitionId`, remove("cm.metaobject_definition.delete", "definitionId"));
  app.get(`${org}/metaobjects`, read(async (db, orgId, c) => plain({
    metaobjects: (await readMetaobjects(db, orgId, { type: c.req.query("type"), all: true })).map((f) => ({ ...f.row, type: f.definition.type })),
  })));
  app.post(`${org}/metaobjects`, create("cm.metaobject.create", metaobjectInput));
  app.put(`${org}/metaobjects`, writeFor(["cm.metaobject.upsert", "cm.content.unpublish"], async (_org, body) => {
    const input = metaobjectInput(body);
    if (input.status === "draft" && input.type && isSectionType(input.type)) {
      return { action: "cm.content.unpublish", params: { kind: "section", operation: "upsert", body } };
    }
    return { action: "cm.metaobject.upsert", params: { body } };
  }));
  app.patch(`${org}/metaobjects/:metaobjectId`, writeFor(["cm.metaobject.update", "cm.content.unpublish"], async (orgId, body, c) => {
    const params = { id: id(c, "metaobjectId"), expectedVersion: version(c, body), body };
    if (metaobjectInput(body).status === "draft") {
      const o = cm.metaobjects, d = cm.metaobjectDefinitions;
      const [entry] = await kit.db.select({ type: d.type }).from(o).innerJoin(d, and(eq(o.orgId, d.orgId), eq(o.definitionId, d.id)))
        .where(and(eq(o.orgId, orgId), eq(o.id, params.id)));
      if (entry && isSectionType(entry.type)) return { action: "cm.content.unpublish", params: { ...params, kind: "section" } };
    }
    return { action: "cm.metaobject.update", params };
  }));
  app.delete(`${org}/metaobjects/:metaobjectId`, remove("cm.metaobject.delete", "metaobjectId"));

  registerSectionRoutes(app, kit);

  // Files that references point at, and the brand
  app.post(`${org}/files`, create("cm.file.create", fileInput));
  app.delete(`${org}/files/:fileId`, write("cm.file.delete", async (_o, _body, c) => ({ id: id(c, "fileId") })));
  app.put(`${org}/brand`, create("cm.brand.set", (body) => brandInput(object(body, "body"))));
}
