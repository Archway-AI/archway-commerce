// Admin routes for filter settings, smart collection rules and the taxonomy (read).
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { WriteError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { taxonomyCategories } from "../db/schema.ts";
import { categoryFullName } from "./taxonomy-path.ts";
import { ruleSetOf } from "./collection-rules.ts";

const MAX_CATEGORIES = 100;

export function registerDiscoveryCatalogRoutes(app: Hono, kit: AdminKit): void {
  const { org } = kit;

  // Sets (or, with null, clears) a collection's rules. One request is one change: the version moves once and one collections/update is queued.
  // `cm.collection.set_rules` runs it (collection-rules.ts); the planner refuses a rule set that does not parse before governance is asked.
  app.put(`${org}/collections/:collectionId/rules`, kit.write("cm.collection.set_rules", async (_orgId, body, c) => {
    const id = kit.id(c, "collectionId");
    const expectedVersion = kit.version(c, body);
    return { id, expectedVersion, ruleSet: ruleSetOf(body) };
  }));

  app.post(`${org}/collections/resync`, kit.write("cm.collection.resync", async () => ({})));

  // Read-only. `query` is a case-insensitive part of the name; `parentId` narrows to one parent (absent or "null" means any).
  app.get(`${org}/taxonomy/categories`, kit.read(async (db, orgId, c) => {
    const limit = c.req.query("limit") === undefined ? MAX_CATEGORIES : Number(c.req.query("limit"));
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CATEGORIES) throw new WriteError(400, `limit must be a whole number from 1 to ${MAX_CATEGORIES}`);
    const query = c.req.query("query")?.trim();
    const parentId = c.req.query("parentId");
    const ids = c.req.query("ids")?.split(",");
    if (ids && (ids.length > MAX_CATEGORIES || ids.some((id) => !/^[a-zA-Z0-9-]+$/.test(id)))) {
      throw new WriteError(400, `ids must contain between 1 and ${MAX_CATEGORIES} category IDs`);
    }
    const { id, name, parentId: parent } = taxonomyCategories;
    const fields = { id, name, parentId: parent };
    const selection = c.req.query("includePath") === "true"
      ? { ...fields, fullName: categoryFullName(sql`${taxonomyCategories}.org_id`, sql`${taxonomyCategories}.id`) }
      : fields;
    // Rank exact matches before truncating the page. "Tea" alone has hundreds of substring matches.
    const exact = query ? [sql`(${id} = lower(${query})) desc`, sql`(lower(${name}) = lower(${query})) desc`] : [];
    const rows = await db.select(selection).from(taxonomyCategories).where(and(
      ids ? inArray(id, ids) : eq(taxonomyCategories.isArchived, false),
      eq(taxonomyCategories.orgId, orgId),
      query ? sql`(${id} = lower(${query}) or strpos(lower(${name}), lower(${query})) > 0)` : undefined,
      parentId && parentId !== "null" ? eq(taxonomyCategories.parentId, parentId) : undefined,
    )).orderBy(...exact, asc(name), asc(id)).limit(limit);
    return { categories: rows };
  }));
}
