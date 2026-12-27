import { and, count, eq, inArray, or, sql } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { UserError, WriteError } from "../admin/input.ts";
import { flatten, menuInput, menuItemUrl, menusWithItems, menuTargets, type MenuItem } from "../content/menus.ts";
import { MAX_REDIRECT_BATCH, redirectInput } from "../content/redirects.ts";
import { menus, urlRedirects } from "../db/schema.ts";
import { gid, iso } from "../format.ts";
import { paramsDigest } from "../governance/canonical.ts";
import { shownBody } from "../governance/run.ts";
import { countResult, type CountArgs, type SearchPageArgs } from "./connections.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { contentTranslations } from "./translations.ts";
import { parseAdminGid, parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned } from "./mutations.ts";
import { catalogSnapshot, completedJob } from "./catalog-lifecycle.ts";
import { savedQuery } from "./saved-searches.ts";
import { checkInputSize, paginateInSql, type PageSort } from "./paging.ts";
import { anyTextMatches, dateMatches, idMatches, searchInSql, textMatches } from "./sql-search.ts";

type MenuRow = typeof menus.$inferSelect;
type RedirectRow = typeof urlRedirects.$inferSelect;
type Kind = "Menu" | "UrlRedirect";

function unsupported(message: string): never {
  throw new GraphQLError(message, { extensions: { code: "BAD_USER_INPUT" } });
}

function findTarget(ctx: AdminGraphqlCtx, kind: Kind, raw: string) {
  const id = parseTypedGid(raw, kind);
  if (!id) return null;
  const t = kind === "Menu" ? menus : urlRedirects;
  const key = id.kind === "legacy" ? eq(t.legacyId, id.legacyId) : eq(t.id, id.id);
  return and(eq(t.orgId, ctx.orgId), key)!;
}

// Read the trees once for a page, and only when the caller requests items.
async function readTrees(ctx: AdminGraphqlCtx, rows: MenuRow[]) {
  const trees = await menusWithItems(ctx.db, ctx.orgId, rows);
  const targets = await menuTargets(ctx.db, ctx.orgId, trees.flatMap((m) => flatten(m.items)), "admin");
  function present(item: MenuItem): Record<string, unknown> {
    const target = item.resourceId ? targets.get(`${item.type}:${item.resourceId}`) : null;
    return {
      id: gid("MenuItem", item.legacyId), type: item.type, title: item.title, tags: item.tags,
      resourceId: target?.gid ?? null, url: menuItemUrl(item, targets, ctx.orgId), items: item.items.map(present),
    };
  }
  return new Map(trees.map((tree) => [tree.id, tree.items.map(present)]));
}

function menuMapper(ctx: AdminGraphqlCtx) {
  const rows: MenuRow[] = [];
  const translated = contentTranslations(ctx);
  let trees: ReturnType<typeof readTrees> | undefined;
  return (row: MenuRow) => {
    rows.push(row);
    const id = gid("Menu", row.legacyId);
    return {
      __typename: "Menu", id, handle: row.handle, title: row.title,
      createdAt: iso(row.createdAt ?? row.updatedAt), isDefault: row.isDefault, translations: translated(id),
      items: async ({ limit }: { limit?: number | null }) => {
        if (limit != null && limit < 0) unsupported("Menu item limit must be non-negative.");
        trees ??= readTrees(ctx, rows);
        const items = (await trees).get(row.id) ?? [];
        return limit == null ? items : items.slice(0, limit);
      },
    };
  };
}

function redirectNode(row: RedirectRow) {
  return { __typename: "UrlRedirect", id: gid("UrlRedirect", row.legacyId), path: row.path, target: row.target, createdAt: iso(row.createdAt) };
}

export async function resolveNavigationNode(ctx: AdminGraphqlCtx, raw: string, kind = parseAdminGid(raw)?.type) {
  if (kind !== "Menu" && kind !== "UrlRedirect") return null;
  const where = findTarget(ctx, kind, raw);
  if (!where) return null;
  if (kind === "Menu") {
    const [row] = await ctx.db.select().from(menus).where(where);
    return row ? menuMapper(ctx)(row) : null;
  }
  const [row] = await ctx.db.select().from(urlRedirects).where(where);
  return row ? redirectNode(row) : null;
}

function redirectFilter(ctx: AdminGraphqlCtx, args: CountArgs) {
  if (args.savedSearchId != null) unsupported("Saved redirect searches are unavailable.");
  const t = urlRedirects;
  const filter = searchInSql(args.query, (field, op, value, prefix) => {
    switch (field) {
      case "id": return idMatches(t.legacyId, t.id, value, "UrlRedirect", op);
      case "path": return textMatches(t.path, value, prefix, true);
      case "target": return textMatches(t.target, value, prefix, true);
      case "created_at": return dateMatches(t.createdAt, op, value);
    }
  }, (value, prefix) => anyTextMatches([t.path, t.target], value, prefix));
  return and(eq(t.orgId, ctx.orgId), filter);
}

export const navigationQueryResolvers = {
  menu: (_: unknown, { id }: { id: string }, ctx: AdminGraphqlCtx) => resolveNavigationNode(ctx, id, "Menu"),
  urlRedirect: (_: unknown, { id }: { id: string }, ctx: AdminGraphqlCtx) => resolveNavigationNode(ctx, id, "UrlRedirect"),
  menus: (_: unknown, args: SearchPageArgs, ctx: AdminGraphqlCtx) => {
    const scope = eq(menus.orgId, ctx.orgId);
    const created = sql`coalesce(${menus.createdAt}, ${menus.updatedAt})`;
    const filter = searchInSql(args.query, (field, op, value, prefix) => {
      switch (field) {
        case "id": return idMatches(menus.legacyId, menus.id, value, "Menu", op);
        case "title": return textMatches(menus.title, value, prefix);
        case "handle": return textMatches(menus.handle, value, prefix, true);
        case "updated_at": return dateMatches(menus.updatedAt, op, value);
        case "created_at": return dateMatches(created, op, value);
      }
    }, (value, prefix) => anyTextMatches([menus.title, menus.handle], value, prefix));
    const sort: PageSort = { columns: [menus.legacyId] };
    if (args.sortKey === "TITLE") sort.columns.unshift(menus.title);
    if (args.sortKey === "UPDATED_AT") sort.columns.unshift(menus.updatedAt);
    if (args.sortKey === "CREATED_AT") sort.columns.unshift(created);
    return paginateInSql(ctx.db, menus, "Menu", scope, and(scope, filter), sort, args, menuMapper(ctx));
  },
  urlRedirects: (_: unknown, args: SearchPageArgs & CountArgs, ctx: AdminGraphqlCtx) => {
    const sort: PageSort = { columns: [urlRedirects.legacyId] };
    if (args.sortKey === "PATH") sort.columns.unshift(urlRedirects.path);
    if (args.sortKey === "CREATED_AT") sort.columns.unshift(urlRedirects.createdAt);
    if (args.sortKey === "RELEVANCE") unsupported("Redirect relevance sorting is unavailable.");
    return paginateInSql(ctx.db, urlRedirects, "UrlRedirect", eq(urlRedirects.orgId, ctx.orgId), redirectFilter(ctx, args), sort, args, redirectNode);
  },
  urlRedirectsCount: async (_: unknown, args: CountArgs, ctx: AdminGraphqlCtx) => {
    const [row] = await ctx.db.select({ total: count() }).from(urlRedirects).where(redirectFilter(ctx, args));
    return countResult(row.total, args);
  },
};

type Item = { id?: string; title: string; type: string; resourceId?: string; url?: string; tags?: string[]; items?: Item[] };
type Input = { id?: string; title?: string; handle?: string; items?: Item[]; urlRedirect?: { path?: string; target?: string } };
type Action = `cm.${"menu" | "redirect"}.${"create" | "update" | "delete"}`;

function itemBody(items: Item[], depth = 1): Record<string, unknown>[] {
  if (items.length && depth > 3) throw new UserError(400, "Menus nest at most three levels", { field: "items", code: "NESTING_TOO_DEEP" });
  return items.map((i) => ({
    title: i.title, type: i.type, ...(i.id != null && { itemGid: i.id }), ...(i.resourceId != null && { resourceId: i.resourceId }),
    ...(i.url != null && { url: i.url }), tags: i.tags ?? [], items: itemBody(i.items ?? [], depth + 1),
  }));
}

async function prepare(ctx: AdminGraphqlCtx, kind: Kind, args: Input) {
  const target: { id?: string; expectedVersion?: number } = {};
  if (args.id != null) {
    const where = findTarget(ctx, kind, args.id);
    const t = kind === "Menu" ? menus : urlRedirects;
    const [row] = where ? await ctx.db.select({ id: t.id, version: t.version }).from(t).where(where) : [];
    if (!row) throw new UserError(404, kind + " not found", { field: "id", code: "NOT_FOUND" });
    target.id = row.id;
    target.expectedVersion = row.version;
  }
  if (args.items) {
    const body = { title: args.title!, ...(args.handle != null && { handle: args.handle }), items: itemBody(args.items) };
    menuInput(body);
    return { ...target, body };
  }
  if (args.urlRedirect) {
    const body = args.urlRedirect;
    const input = redirectInput(body);
    if (!input.path && !input.target) throw new WriteError(400, "Supply a path or target");
    if (!args.id && (!input.path || !input.target)) throw new WriteError(400, "path and target are required");
    return { ...target, body };
  }
  return target;
}

function write(action: Action) {
  const menu = action.startsWith("cm.menu.");
  const kind = menu ? "Menu" : "UrlRedirect";
  const deleting = action.endsWith(".delete");
  const key = deleting ? "deleted" + kind + "Id" : menu ? "menu" : "urlRedirect";
  const field = deleting ? ["id"] : menu ? [] : ["urlRedirect"];
  const codes = new Set(["GOVERNANCE_DENIED", "PENDING_APPROVAL", "NESTING_TOO_DEEP", "NOT_FOUND", "UNABLE_TO_DELETE_DEFAULT_MENU"]);
  const failed = action.endsWith(".create") ? "CREATE_FAILED" : deleting ? "DELETE_FAILED" : "UPDATE_FAILED";
  function failure(errors: { field: string[] | null; message: string; code?: string }[]) {
    return { [key]: null, userErrors: errors.map((e) => {
      if (e.code === "NOT_FOUND") return { ...e, code: !menu ? "DOES_NOT_EXIST" : deleting ? "MENU_DOES_NOT_EXIST" : "NOT_FOUND" };
      if (!e.code || e.code === "INVALID") return { ...e, code: menu ? null : failed };
      return e;
    }) };
  }
  return async (_: unknown, args: Input, ctx: AdminGraphqlCtx) => {
    try {
      const graphqlDigest = paramsDigest(args);
      const prior = await findPriorGovRequest(ctx, action);
      const params = prior?.graphqlDigest === graphqlDigest ? prior : { graphqlDigest, ...await prepare(ctx, kind, args) };
      const ran = await runGoverned(ctx, action, params, { field, allowedCodes: codes });
      if (!ran.ok) return failure(ran.userErrors);
      const saved = shownBody(ran.result) as { id: string; legacyId: number };
      const result = deleting ? gid(kind, saved.legacyId) : await resolveNavigationNode(ctx, gid(kind, saved.id));
      return { [key]: result, userErrors: [] };
    } catch (error) {
      const errors = mapWriteError(error, field, codes);
      if (!errors) throw error;
      return failure(errors);
    }
  };
}

type RedirectSelection = { ids?: string[]; savedSearchId?: string; search?: string };
type Mode = "ids" | "search" | "savedSearchId" | "all";

async function redirectTargets(ctx: AdminGraphqlCtx, mode: Mode, args: RedirectSelection) {
  const t = urlRedirects;
  const scope = eq(t.orgId, ctx.orgId);
  let filter = scope;
  const field = mode === "all" ? null : [mode];
  const keys = new Set<string>();
  if (mode === "ids") {
    if (!args.ids?.length) throw new UserError(400, "Select at least one redirect.", { field: "ids", code: "IDS_EMPTY" });
    const ids: string[] = [];
    const legacy: bigint[] = [];
    for (const id of args.ids) {
      const key = parseTypedGid(id, "UrlRedirect");
      if (!key) throw new UserError(400, "Invalid redirect ID.", { field });
      if (key.kind === "uuid") ids.push(key.id);
      else legacy.push(key.legacyId);
      keys.add(key.kind === "uuid" ? key.id : String(key.legacyId));
    }
    filter = and(scope, or(inArray(t.id, ids), inArray(t.legacyId, legacy)))!;
  } else if (mode !== "all") {
    const query = mode === "search" ? args.search : await savedQuery(ctx, args.savedSearchId!, "URL_REDIRECT");
    if (query == null) throw new UserError(404, "Saved redirect search not found.", { field, code: "SAVED_SEARCH_NOT_FOUND" });
    // Never pass a partial expression through the permissive read parser for deletion.
    if (!/^(?:path|target):(?:"[^"\\*\r\n]+"|'[^'\\*\r\n]+'|[\p{L}\p{N}_./%-]+)$/u.test(query.trim())) {
      throw new UserError(400, "Select one exact path or target.", {
        field, code: mode === "search" ? "INVALID_SEARCH_ARGUMENT" : "INVALID_SAVED_SEARCH_QUERY",
      });
    }
    filter = redirectFilter(ctx, { query })!;
  }
  const rows = await ctx.db.select({ id: t.id, legacyId: t.legacyId, expectedVersion: t.version })
    .from(t).where(filter).orderBy(t.id).limit(MAX_REDIRECT_BATCH + 1);
  if (rows.length > MAX_REDIRECT_BATCH) throw new UserError(400, `Select at most ${MAX_REDIRECT_BATCH} redirects.`, { field });
  const targets = rows.map(({ id, legacyId, expectedVersion }) => {
    keys.delete(id);
    keys.delete(String(legacyId));
    return { id, expectedVersion };
  });
  if (keys.size) throw new UserError(404, "Redirect not found.", { field });
  return { body: { targets } };
}

const redirectErrorCodes = new Set(["IDS_EMPTY", "SAVED_SEARCH_NOT_FOUND", "INVALID_SAVED_SEARCH_QUERY", "INVALID_SEARCH_ARGUMENT"]);

function bulkDelete(mode: Mode) {
  return async (_parent: unknown, args: RedirectSelection, ctx: AdminGraphqlCtx) => {
    const action = "cm.redirect.bulk_delete";
    const field = mode === "all" ? null : [mode];
    const failure = (errors: { message: string; field: string[] | null; code: string }[]) => ({
      job: null, userErrors: errors.map(error => ({ ...error, code: redirectErrorCodes.has(error.code) ? error.code : null })),
    });
    if (args.ids) checkInputSize("ids", args.ids.length);
    const actor = ctx.credential.actor;
    if (actor.kind !== "person" && !actor.app?.userKeyId) {
      throw new GraphQLError("An active user is required.", { extensions: { code: "ACCESS_DENIED" } });
    }
    try {
      const params = await catalogSnapshot(ctx, action, { mode, ...args }, () => redirectTargets(ctx, mode, args));
      const ran = await runGoverned(ctx, action, params, { field });
      if (!ran.ok) return failure(ran.userErrors);
      ctx.memo.clear();
      return { job: completedJob(ran.request.id), userErrors: [] };
    } catch (e) {
      const errors = mapWriteError(e, field);
      if (!errors) throw e;
      return failure(errors);
    }
  };
}

export const navigationMutationResolvers = {
  urlRedirectBulkDeleteByIds: bulkDelete("ids"), urlRedirectBulkDeleteBySavedSearch: bulkDelete("savedSearchId"),
  urlRedirectBulkDeleteBySearch: bulkDelete("search"), urlRedirectBulkDeleteAll: bulkDelete("all"),
  menuCreate: write("cm.menu.create"), menuUpdate: write("cm.menu.update"), menuDelete: write("cm.menu.delete"),
  urlRedirectCreate: write("cm.redirect.create"), urlRedirectUpdate: write("cm.redirect.update"), urlRedirectDelete: write("cm.redirect.delete"),
};
