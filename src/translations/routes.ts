// Admin REST for translations: list resources with their source fields, digests and translations in a locale; batch upsert and remove one
// resource's translations in a locale (governed: cm.translation.upsert and cm.translation.delete).
import type { Context, Hono } from "hono";
import { UserError, object } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import type { Write } from "../content/executors.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { canonicalLocale, isResourceType, listTranslatable, registerInput, registerTranslations, removeInput, removeTranslations, TRANSLATABLE_RESOURCE_TYPES } from "./store.ts";
import type { TranslatableResourceType } from "./store.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function resourceType(value: unknown): TranslatableResourceType {
  if (!isResourceType(value)) {
    throw new UserError(400, `resourceType must be one of ${TRANSLATABLE_RESOURCE_TYPES.join(", ")}`, { field: "resourceType", code: "INVALID" });
  }
  return value;
}

function resourceId(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new UserError(404, "Resource not found", { field: "resourceId", code: "RESOURCE_NOT_FOUND" });
  return value.toLowerCase();
}

const target = (c: Context) => ({ resourceType: resourceType(c.req.param("resourceType")), resourceId: resourceId(c.req.param("resourceId")) });
const targetOf = (p: Params) => ({ resourceType: resourceType(p.resourceType), resourceId: resourceId(p.resourceId) });

export const translationExecutors = (write: Write): Executors => ({
  "cm.translation.upsert": write(200, (tx, orgId, p) => {
    const t = targetOf(p);
    return registerTranslations(tx, orgId, t.resourceType, t.resourceId, registerInput(object(p.body ?? {}, "body")));
  }),
  "cm.translation.delete": write(200, (tx, orgId, p) => {
    const t = targetOf(p);
    return removeTranslations(tx, orgId, t.resourceType, t.resourceId, removeInput(object(p.body ?? {}, "body")), p.includeRemoved === true);
  }),
});

export function registerTranslationRoutes(app: Hono, kit: AdminKit): void {
  const { org, read, write } = kit;
  app.get(`${org}/translations`, read(async (db, orgId, c) => {
    const asked = c.req.query("locale");
    const locale = asked === undefined ? null : canonicalLocale(asked);
    if (asked !== undefined && !locale) throw new UserError(400, "locale must be a BCP-47 language tag such as fr or pt-BR", { field: "locale", code: "INVALID_LOCALE_FOR_SHOP" });
    const limit = Number(c.req.query("limit") ?? 50);
    if (!Number.isInteger(limit) || limit < 1 || limit > 250) throw new UserError(400, "limit must be 1 to 250", { field: "limit" });
    const after = c.req.query("after") ?? null;
    if (after !== null && !UUID.test(after)) throw new UserError(400, "after must be the endCursor of the previous page", { field: "after" });
    return listTranslatable(db, orgId, { locale, resourceType: resourceType(c.req.query("resourceType") ?? "product"), limit, after: after?.toLowerCase() ?? null });
  }));
  app.put(`${org}/translations/:resourceType/:resourceId`, write("cm.translation.upsert", async (_orgId, body, c) => {
    registerInput(body);
    return { ...target(c), body };
  }));
  app.delete(`${org}/translations/:resourceType/:resourceId`, write("cm.translation.delete", async (_orgId, body, c) => {
    removeInput(body);
    return { ...target(c), body };
  }));
}
