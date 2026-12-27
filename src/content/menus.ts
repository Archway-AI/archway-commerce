// Navigation menus: reads for the Storefront `menu(handle)` field and the admin writes. A menu is a tree of items (three levels, as the
// storefront reads). An item links to a resource, to a fixed page of the shop, or to any URL.
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { Queryable, Tx } from "../db/client.ts";
import * as cm from "../db/schema.ts";
import type { MenuItemType } from "../db/schema.ts";
import { requireVersion, summary } from "../admin/catalog.ts";
import { allocateLegacyIds } from "../admin/catalog.ts";
import { articleBlogJoin, publicArticle, publicBlog, publicPage } from "../catalog/editorial-query.ts";
import { gid, parseGid } from "../format.ts";
import { UserError, WriteError } from "../admin/input.ts";
import { handle as readHandle, items as readItems, object, oneOf, optStr, str, array } from "./input.ts";
import { queueContentEvent, storefrontOrigin } from "./common.ts";
import { isLinkUrl } from "./values.ts";

export const MENU_ITEM_TYPES = ["ARTICLE", "BLOG", "CATALOG", "COLLECTION", "COLLECTIONS", "CUSTOMER_ACCOUNT_PAGE", "FRONTPAGE", "HTTP", "METAOBJECT", "PAGE", "PRODUCT", "SEARCH", "SHOP_POLICY"] as const;
const MAX_DEPTH = 3;
const MAX_ITEMS = 250;

export type MenuItem = { id: string; legacyId: string; title: string; type: MenuItemType; resourceId: string | null; url: string | null; tags: string[]; items: MenuItem[] };
export type Menu = { id: string; legacyId: string; handle: string; title: string; version: number; updatedAt: Date; items: MenuItem[]; itemCount: number };

// ---- reads ----------------------------------------------------------------------------------------

function tree(rows: (typeof cm.menuItems.$inferSelect)[]): MenuItem[] {
  const nodes = new Map<string, MenuItem>(rows.map((r) => [r.id, {
    id: r.id, legacyId: String(r.legacyId), title: r.title, type: r.type, resourceId: r.resourceId, url: r.url, tags: r.tags, items: [],
  }]));
  const roots: MenuItem[] = [];
  for (const r of rows) {
    const node = nodes.get(r.id)!;
    const parent = r.parentId ? nodes.get(r.parentId) : undefined;
    (parent ? parent.items : roots).push(node);
  }
  return roots;
}

/** Menus (with their item trees) by handle or uuid; all of them with no filter. Two statements however many menus there are. */
export async function readMenus(db: Queryable, orgId: string, by: { handle?: string; id?: string } = {}): Promise<Menu[]> {
  const m = cm.menus;
  const menus = await db.select().from(m).where(and(eq(m.orgId, orgId), by.handle != null ? eq(m.handle, by.handle) : undefined, by.id != null ? eq(m.id, by.id) : undefined)).orderBy(asc(m.legacyId));
  return menusWithItems(db, orgId, menus);
}

export async function menusWithItems(db: Queryable, orgId: string, menus: (typeof cm.menus.$inferSelect)[]): Promise<Menu[]> {
  if (!menus.length) return [];
  const i = cm.menuItems;
  const rows = await db.select().from(i).where(and(eq(i.orgId, orgId), inArray(i.menuId, menus.map((x) => x.id)))).orderBy(asc(i.position), asc(i.legacyId));
  const grouped = Map.groupBy(rows, (r) => r.menuId);
  return menus.map((menu) => {
    const own = grouped.get(menu.id) ?? [];
    return { id: menu.id, legacyId: String(menu.legacyId), handle: menu.handle, title: menu.title, version: menu.version, updatedAt: menu.updatedAt, items: tree(own), itemCount: own.length };
  });
}

type Target = { title: string; handle: string; blogHandle?: string; gid: string };
const key = (type: string, id: string) => `${type}:${id}`;

/**
 * What each linked resource gives its item: the handle its URL is built from and its gid. One statement per kind of resource the items
 * link to. A link whose resource is gone has no entry (its URL and resource are null).
 */
export async function menuTargets(db: Queryable, orgId: string, flat: MenuItem[], audience: "storefront" | "admin" = "storefront"): Promise<Map<string, Target>> {
  const out = new Map<string, Target>();
  const ids = (type: string) => [...new Set(flat.filter((x) => x.type === type && x.resourceId).map((x) => x.resourceId!))];
  const simple = async (type: MenuItemType, gidType: string, t: typeof cm.products | typeof cm.collections | typeof cm.pages | typeof cm.blogs, visible?: SQL) => {
    const wanted = ids(type);
    if (!wanted.length) return;
    for (const r of await db.select({ id: t.id, handle: t.handle, title: t.title, legacyId: t.legacyId }).from(t).where(and(eq(t.orgId, orgId), inArray(t.id, wanted), audience === "storefront" ? visible : undefined))) out.set(key(type, r.id), { title: r.title, handle: r.handle, gid: gid(gidType, r.legacyId) });
  };
  await Promise.all([
    simple("PRODUCT", "Product", cm.products), simple("COLLECTION", "Collection", cm.collections), simple("PAGE", "Page", cm.pages, publicPage), simple("BLOG", "Blog", cm.blogs, publicBlog),
    (async () => {
      const wanted = ids("ARTICLE");
      if (!wanted.length) return;
      const rows = await db.select({ id: cm.articles.id, handle: cm.articles.handle, title: cm.articles.title, legacyId: cm.articles.legacyId, blogHandle: cm.blogs.handle }).from(cm.articles)
        .innerJoin(cm.blogs, articleBlogJoin).where(and(eq(cm.articles.orgId, orgId), audience === "storefront" ? publicArticle : undefined, inArray(cm.articles.id, wanted)));
      for (const r of rows) out.set(key("ARTICLE", r.id), { title: r.title, handle: r.handle, blogHandle: r.blogHandle, gid: gid("Article", r.legacyId) });
    })(),
    (async () => {
      const wanted = ids("METAOBJECT");
      if (!wanted.length) return;
      for (const r of await db.select({ id: cm.metaobjects.id, handle: cm.metaobjects.handle, legacyId: cm.metaobjects.legacyId }).from(cm.metaobjects).where(and(eq(cm.metaobjects.orgId, orgId), inArray(cm.metaobjects.id, wanted)))) out.set(key("METAOBJECT", r.id), { title: r.handle, handle: r.handle, gid: gid("Metaobject", r.legacyId) });
    })(),
    (async () => {
      const wanted = ids("SHOP_POLICY");
      if (!wanted.length) return;
      for (const r of await db.select({ kind: cm.shopPolicies.kind, handle: cm.shopPolicies.handle, title: cm.shopPolicies.title, legacyId: cm.shopPolicies.legacyId }).from(cm.shopPolicies).where(and(eq(cm.shopPolicies.orgId, orgId), inArray(cm.shopPolicies.kind, wanted as never[])))) out.set(key("SHOP_POLICY", r.kind), { title: r.title, handle: r.handle, gid: gid("ShopPolicy", r.legacyId) });
    })(),
  ]);
  return out;
}

/** The absolute URL Shopify shows for an item: the shop's own address plus the resource's path. */
export function menuItemUrl(item: MenuItem, targets: Map<string, Target>, orgId: string): string | null {
  const origin = storefrontOrigin(orgId).replace(/\/$/, "");
  const target = item.resourceId ? targets.get(key(item.type, item.resourceId)) : undefined;
  switch (item.type) {
    // An item stored before its scheme was checked (P1-15) keeps its title and loses its link.
    case "HTTP": return item.url && isLinkUrl(item.url) ? item.url : null;
    case "FRONTPAGE": return `${origin}/`;
    case "CATALOG": return `${origin}/collections/all`;
    case "COLLECTIONS": return `${origin}/collections`;
    case "SEARCH": return `${origin}/search`;
    case "CUSTOMER_ACCOUNT_PAGE": return `${origin}/account`;
    case "COLLECTION": return target ? `${origin}/collections/${target.handle}${item.tags.length ? `/${item.tags.join("+")}` : ""}` : null;
    case "PRODUCT": return target ? `${origin}/products/${target.handle}` : null;
    case "PAGE": return target ? `${origin}/pages/${target.handle}` : null;
    case "BLOG": return target ? `${origin}/blogs/${target.handle}` : null;
    case "ARTICLE": return target ? `${origin}/blogs/${target.blogHandle}/${target.handle}` : null;
    case "SHOP_POLICY": return target ? `${origin}/policies/${target.handle}` : null;
    default: return null; // METAOBJECT: a metaobject has no page of its own here
  }
}

export const flatten = (items: MenuItem[]): MenuItem[] => items.flatMap((x) => [x, ...flatten(x.items)]);

type AdminMenuItem = Omit<MenuItem, "items"> & { resourceGid: string | null; resourceTitle: string | null; items: AdminMenuItem[] };

export async function readAdminMenu(db: Queryable, orgId: string, id: string) {
  const [menu] = await readMenus(db, orgId, { id });
  if (!menu) throw new WriteError(404, "Menu not found");
  const targets = await menuTargets(db, orgId, flatten(menu.items), "admin");
  function present(item: MenuItem): AdminMenuItem {
    const target = item.resourceId ? targets.get(key(item.type, item.resourceId)) : undefined;
    return { ...item, resourceGid: target?.gid ?? null, resourceTitle: target?.title ?? null, items: item.items.map(present) };
  }
  return { ...menu, items: menu.items.map(present) };
}

// ---- admin input ------------------------------------------------------------------------------------

type ItemInput = { itemGid?: string; title: string; type: MenuItemType; resourceId?: string; url?: string; tags: string[]; items: ItemInput[] };

function itemInput(input: Record<string, unknown>, at: string, depth: number): ItemInput {
  if (depth > MAX_DEPTH) throw new WriteError(400, `${at}: menus nest at most ${MAX_DEPTH} levels`);
  const type = oneOf(input.type, `${at}.type`, MENU_ITEM_TYPES);
  const resourceId = optStr(input.resourceId, `${at}.resourceId`);
  const url = optStr(input.url, `${at}.url`, { max: 2048 });
  const needsResource = !["CATALOG", "COLLECTIONS", "CUSTOMER_ACCOUNT_PAGE", "FRONTPAGE", "HTTP", "SEARCH"].includes(type);
  if (needsResource && !resourceId) throw new WriteError(400, `${at}.resourceId is required for ${type}`);
  if (!needsResource && resourceId) throw new WriteError(400, `${at}.resourceId does not apply to ${type}`);
  if (type === "HTTP" && !url) throw new WriteError(400, `${at}.url is required for HTTP`);
  if (type === "HTTP" && !isLinkUrl(url!)) throw new WriteError(400, `${at}.url must be an absolute http, https, mailto, sms or tel URL`);
  if (type !== "HTTP" && url) throw new WriteError(400, `${at}.url applies to HTTP items only`);
  const tags = (array(input.tags, `${at}.tags`, 50) ?? []).map((t, i) => str(t, `${at}.tags[${i}]`, { max: 255 }));
  if (tags.length && type !== "COLLECTION") throw new WriteError(400, `${at}.tags apply to COLLECTION items only`);
  return {
    itemGid: optStr(input.itemGid, `${at}.itemGid`),
    title: str(input.title, `${at}.title`, { max: 255 }), type, resourceId, url, tags,
    items: readItems(input.items, `${at}.items`, (i, p) => itemInput(i, p, depth + 1)) ?? [],
  };
}

export function menuInput(body: Record<string, unknown>) {
  const items = readItems(body.items, "items", (i, p) => itemInput(i, p, 1));
  if (items && flatten(items as unknown as MenuItem[]).length > MAX_ITEMS) throw new WriteError(400, `A menu holds at most ${MAX_ITEMS} items`);
  return {
    handle: body.handle === undefined ? undefined : readHandle(body.handle),
    title: optStr(body.title, "title", { max: 255 }),
    items,
  };
}

// ---- admin writes -----------------------------------------------------------------------------------

/** A resource gid (or policy kind) to what the item stores: the resource's uuid as text, or the policy kind. Throws 400 when it does not exist. */
async function resolveResource(tx: Tx, orgId: string, type: MenuItemType, resourceId: string, at: string): Promise<string> {
  const g = parseGid(resourceId);
  if (g && (g.id.length > 19 || BigInt(g.id) > 9223372036854775807n)) throw new WriteError(400, `${at} is out of range`);
  if (type === "SHOP_POLICY") {
    if (g && g.type !== "ShopPolicy") throw new WriteError(400, `${at} must be a ShopPolicy gid`);
    const [row] = await tx.select({ kind: cm.shopPolicies.kind }).from(cm.shopPolicies)
      .where(and(eq(cm.shopPolicies.orgId, orgId), g ? sql`${cm.shopPolicies.legacyId} = ${g.id}` : eq(cm.shopPolicies.kind, resourceId as never)));
    if (!row) throw new WriteError(400, `${at}: no such shop policy`);
    return row.kind;
  }
  const gidType = ({ PRODUCT: "Product", COLLECTION: "Collection", PAGE: "OnlineStorePage", BLOG: "Blog", ARTICLE: "Article", METAOBJECT: "Metaobject" } as Record<string, string>)[type];
  const table = ({ PRODUCT: cm.products, COLLECTION: cm.collections, PAGE: cm.pages, BLOG: cm.blogs, ARTICLE: cm.articles, METAOBJECT: cm.metaobjects } as unknown as Record<string, typeof cm.products>)[type];
  if (!g || (g.type !== gidType && !(type === "PAGE" && g.type === "Page"))) throw new WriteError(400, `${at} must be a ${gidType} gid`);
  const [row] = await tx.select({ id: table.id }).from(table).where(and(eq(table.orgId, orgId), sql`${table.legacyId} = ${g.id}`));
  if (!row) throw new WriteError(400, `${at}: no such ${gidType}`);
  return row.id;
}

async function writeItems(tx: Tx, orgId: string, menuId: string, items: ItemInput[], path: string, previous = new Map<string, string>()) {
  const flat: { id: string; parentId: string | null; position: number; item: ItemInput; at: string }[] = [];
  const walk = (list: ItemInput[], parentId: string | null, at: string) => list.forEach((item, position) => {
    const here = `${at}[${position}]`;
    const id = item.itemGid ? previous.get(item.itemGid) : randomUUIDv7();
    if (!id) throw new WriteError(404, `${here}.id is repeated or does not belong to this menu`);
    if (item.itemGid) previous.delete(item.itemGid);
    flat.push({ id, parentId, position, item, at: here });
    walk(item.items, id, `${here}.items`);
  });
  walk(items, null, path);
  if (!flat.length) return;
  const added = flat.filter((f) => !f.item.itemGid).length;
  const legacy = added ? await allocateLegacyIds(tx, orgId, added) : [];
  let next = 0;
  const resourceIds: (string | null)[] = [];
  for (const { item, at } of flat) {
    resourceIds.push(item.resourceId ? await resolveResource(tx, orgId, item.type, item.resourceId, `${at}.resourceId`) : null);
  }
  await tx.insert(cm.menuItems).values(flat.map((f, i) => ({
    orgId, id: f.id, legacyId: f.item.itemGid ? BigInt(parseGid(f.item.itemGid)!.id) : legacy[next++], menuId, parentId: f.parentId, position: f.position, title: f.item.title, type: f.item.type,
    resourceId: resourceIds[i], url: f.item.url ?? null, tags: f.item.tags,
  })));
}

const event = (topic: string, tx: Tx, orgId: string, menu: { legacyId: bigint; handle: string; title: string }) =>
  queueContentEvent(tx, orgId, topic, { id: Number(menu.legacyId), handle: menu.handle, title: menu.title, admin_graphql_api_id: gid("Menu", menu.legacyId) });

type MenuWrite = ReturnType<typeof menuInput> & { createdAt?: Date; isDefault?: boolean };

export async function createMenu(tx: Tx, orgId: string, input: MenuWrite) {
  if (!input.handle) throw new WriteError(400, "handle is required");
  if (!input.title) throw new WriteError(400, "title is required");
  const [legacyId] = await allocateLegacyIds(tx, orgId);
  const [row] = await tx.insert(cm.menus).values({ orgId, id: randomUUIDv7(), legacyId, handle: input.handle, title: input.title, createdAt: input.createdAt, isDefault: input.isDefault }).returning();
  await writeItems(tx, orgId, row.id, input.items ?? [], "items");
  await event("menus/create", tx, orgId, row);
  return summary(row);
}

export async function updateMenu(tx: Tx, orgId: string, id: string, expected: number, input: MenuWrite) {
  const [current] = await tx.select().from(cm.menus).where(and(eq(cm.menus.orgId, orgId), eq(cm.menus.id, id))).for("no key update");
  if (!current) throw new WriteError(404, "Menu not found");
  requireVersion(expected, current.version);
  if (current.isDefault && input.handle !== undefined && current.handle !== input.handle) {
    throw new UserError(400, "A default menu's handle cannot be changed", { field: "handle" });
  }
  const [row] = await tx.update(cm.menus).set({
    handle: input.handle, title: input.title, updatedAt: sql`now()`, version: current.version + 1,
    createdAt: input.createdAt ?? sql`coalesce(${cm.menus.createdAt}, ${cm.menus.updatedAt})`,
    isDefault: current.isDefault || input.isDefault,
  })
    .where(and(eq(cm.menus.orgId, orgId), eq(cm.menus.id, id))).returning();
  if (input.items) {
    const previous = await tx.delete(cm.menuItems).where(and(eq(cm.menuItems.orgId, orgId), eq(cm.menuItems.menuId, id)))
      .returning({ id: cm.menuItems.id, legacyId: cm.menuItems.legacyId });
    await writeItems(tx, orgId, id, input.items, "items", new Map(previous.map((r) => [gid("MenuItem", r.legacyId), r.id])));
  }
  await event("menus/update", tx, orgId, row);
  return summary(row);
}

export async function deleteMenu(tx: Tx, orgId: string, id: string, expected: number) {
  const [current] = await tx.select().from(cm.menus).where(and(eq(cm.menus.orgId, orgId), eq(cm.menus.id, id))).for("no key update");
  if (!current) throw new WriteError(404, "Menu not found");
  requireVersion(expected, current.version);
  if (current.isDefault) throw new UserError(400, "A default menu cannot be deleted", { field: "id", code: "UNABLE_TO_DELETE_DEFAULT_MENU" });
  await tx.delete(cm.menus).where(and(eq(cm.menus.orgId, orgId), eq(cm.menus.id, id)));
  await event("menus/delete", tx, orgId, current);
  return summary(current);
}

export { object };
