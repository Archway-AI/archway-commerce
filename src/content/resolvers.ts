// Storefront resolvers for the content model: menus, URL redirects, metafields, metaobjects and the shop's brand.
// Everything a resource can reference (products, files, metaobjects ...) goes through one batched loader per request, so a list of
// metaobjects whose fields reference files costs a fixed number of statements, not one per field.
import { eq } from "drizzle-orm";
import type { Ctx, ResolverMap } from "../context.ts";
import { shops, variants } from "../db/schema.ts";
import * as cm from "../db/schema.ts";
import { and, inArray, sql } from "drizzle-orm";
import { gid, iso, parseGid } from "../format.ts";
import { tickBatch } from "../catalog/loaders.ts";
import { catalog, listConnection, loadVariantNodes, policyNode } from "../catalog/resolvers.ts";
import * as tr from "../translations/storefront.ts";
import { translatableMetafieldType } from "../translations/store.ts";
import type { PageArgs } from "../catalog/resolvers.ts";
import { definitionKey, displayName, readFiles, readMetafieldDefinitions, readMetafieldRows, readMetaobjects } from "./data.ts";
import type { FileRow, MetafieldDefinition, MetaobjectDefinition, MetaobjectRow } from "./data.ts";
import { flatten, menuItemUrl, menuTargets, readMenus } from "./menus.ts";
import type { MenuItem } from "./menus.ts";
import { readRedirects } from "./redirects.ts";
import { parseType, referencedGids } from "./values.ts";

type Owner = "PRODUCT" | "PRODUCTVARIANT" | "COLLECTION" | "PAGE" | "ARTICLE" | "BLOG" | "SHOP" | "LOCATION";

// ---- per-request state -------------------------------------------------------------------------

type State = {
  defs?: Promise<Map<string, MetafieldDefinition>>;
  rows: (key: string) => Promise<Awaited<ReturnType<typeof readMetafieldRows>> extends Map<string, infer R> ? R | undefined : never>;
  refs: (key: string) => Promise<unknown | undefined>;
  brand?: Promise<typeof shops.$inferSelect | undefined>;
};
const states = new WeakMap<Ctx, State>();
const TRANSLATED_FIELD_TYPES = /^(single_line_text_field|multi_line_text_field)$/;
function state(ctx: Ctx): State {
  let s = states.get(ctx);
  if (!s) {
    s = {
      rows: tickBatch((owners) => readMetafieldRows(ctx.db, ctx.orgId, owners)),
      refs: tickBatch((gids) => loadReferences(ctx, gids)),
    } as State;
    states.set(ctx, s);
  }
  return s;
}
const definitions = (ctx: Ctx) => (state(ctx).defs ??= readMetafieldDefinitions(ctx.db, ctx.orgId));

// ---- files, metaobjects, reference loading -----------------------------------------------------------

export const FILE_TYPE = { image: "MediaImage", generic_file: "GenericFile", video: "Video" } as const;

export function fileNode(f: FileRow) {
  const type = FILE_TYPE[f.kind];
  const base = { __typename: type, id: gid(type, f.legacyId), alt: f.alt };
  if (f.kind === "image") {
    const image = { id: null, url: f.url, altText: f.alt, width: f.width, height: f.height };
    return { ...base, mediaContentType: "IMAGE", presentation: null, image, previewImage: image };
  }
  if (f.kind === "video") {
    return { ...base, mediaContentType: "VIDEO", presentation: null, previewImage: null, sources: [{ url: f.url, mimeType: f.mimeType ?? "video/mp4", format: (f.mimeType ?? "video/mp4").split("/")[1], width: f.width ?? 0, height: f.height ?? 0 }] };
  }
  return { ...base, mimeType: f.mimeType, originalFileSize: f.sizeBytes == null ? null : Number(f.sizeBytes), url: f.url, previewImage: null };
}

export function metaobjectNode(def: MetaobjectDefinition, row: MetaobjectRow) {
  return {
    __typename: "Metaobject", id: gid("Metaobject", row.legacyId), handle: row.handle, type: def.type, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt),
    onlineStoreUrl: null, seo: null, legacyId: String(row.legacyId), displayName: displayName(def, row),
    fields: def.fieldDefinitions.map((f) => ({ key: f.key, type: f.type, value: row.fields[f.key] ?? null, _owner: row.id })),
  };
}

/** Resolves gids of any referenceable type to Storefront objects, by type, one lookup each. A gid that no longer resolves is absent. */
async function loadReferences(ctx: Ctx, gids: string[]): Promise<Map<string, unknown>> {
  const out = new Map<string, unknown>();
  const byType = new Map<string, { gid: string; id: string }[]>();
  for (const g of gids) {
    const p = parseGid(g);
    if (!p) continue;
    const type = p.type === "OnlineStorePage" ? "Page" : p.type;
    byType.set(type, [...(byType.get(type) ?? []), { gid: g, id: p.id }]);
  }
  const port = catalog(ctx);
  await Promise.all([...byType].map(async ([type, list]) => {
    const ids = [...new Set(list.map((x) => x.id))];
    const give = (resolve: (id: string) => unknown) => { for (const x of list) { const v = resolve(x.id); if (v) out.set(x.gid, v); } };
    switch (type) {
      case "Product": {
        const found = await port.products({ legacyIds: ids });
        const byId = new Map(found.filter((p) => p).map((p) => [p!.legacyId, { __typename: "Product", ...p! }]));
        return give((id) => byId.get(id));
      }
      case "ProductVariant": {
        const rows = await ctx.db.select({ id: variants.id, legacyId: variants.legacyId }).from(variants).where(and(eq(variants.orgId, ctx.orgId), inArray(sql`${variants.legacyId}::text`, ids)));
        const nodes = await loadVariantNodes(ctx, rows.map((r) => r.id));
        const byLegacy = new Map(rows.map((r, i) => [String(r.legacyId), nodes[i]]));
        return give((id) => byLegacy.get(id));
      }
      case "Collection": { const all = await port.collections(); return give((id) => { const c = all.find((x) => x.legacyId === id); return c && { __typename: "Collection", ...c }; }); }
      case "Page": { const all = await port.pages(); return give((id) => { const c = all.find((x) => x.legacyId === id); return c && { __typename: "Page", ...c }; }); }
      case "Blog": { const all = await port.blogs(); return give((id) => { const c = all.find((x) => x.legacyId === id); return c && { __typename: "Blog", ...c }; }); }
      case "Article": { const all = await port.articles(); return give((id) => { const c = all.find((x) => x.legacyId === id); return c && { __typename: "Article", ...c }; }); }
      case "Metaobject": {
        const found = await readMetaobjects(ctx.db, ctx.orgId, { legacyIds: ids });
        const byLegacy = new Map(found.map((f) => [String(f.row.legacyId), metaobjectNode(f.definition, f.row)]));
        return give((id) => byLegacy.get(id));
      }
      case "MediaImage": case "GenericFile": case "Video": {
        const files = (await readFiles(ctx.db, ctx.orgId, ids)).filter((f) => FILE_TYPE[f.kind] === type);
        const byLegacy = new Map(files.map((f) => [String(f.legacyId), fileNode(f)]));
        return give((id) => byLegacy.get(id));
      }
      default: return undefined;
    }
  }));
  return out;
}

const reference = (ctx: Ctx, g: string) => state(ctx).refs(g).then((v) => v ?? null);

// reference / references on both Metafield and MetaobjectField
const ReferenceFields = {
  reference: async (f: { type: string; value: string | null }, _a: unknown, ctx: Ctx) => {
    const parsed = parseType(f.type);
    if (!f.value || !parsed || parsed.list || !parsed.base.endsWith("_reference")) return null;
    return reference(ctx, f.value);
  },
  references: async (f: { type: string; value: string | null }, a: PageArgs, ctx: Ctx) => {
    const parsed = parseType(f.type);
    if (!f.value || !parsed?.list || !parsed.base.endsWith("_reference")) return null;
    const nodes = (await Promise.all(referencedGids(f.type, f.value).map((g) => reference(ctx, g)))).filter((x) => x != null);
    return listConnection("MetafieldReference", nodes.map((node, i) => ({ legacyId: String(i + 1), node })), a, (x) => x.node);
  },
};

// ---- metafields --------------------------------------------------------------------------------------------

async function metafieldOf(ctx: Ctx, owner: Owner, ownerId: string, parent: object, namespace: string | null | undefined, key: string) {
  if (!namespace) return null; // without a namespace Shopify reads the calling app's reserved one, and a storefront is no app
  const defs = await definitions(ctx);
  const def = defs.get(definitionKey(owner, namespace, key));
  if (!def?.storefrontAccess) return null;
  const row = (await state(ctx).rows(`${owner}|${ownerId}`))?.find((r) => r.namespace === namespace && r.key === key);
  if (!row) return null;
  const value = ctx.language && translatableMetafieldType(row.type) && def.appId === null && def.type === row.type
    ? await tr.text(ctx, "metafield", row.id, "value", row.value)
    : row.value;
  return {
    __typename: "Metafield", id: gid("Metafield", row.legacyId), namespace: row.namespace, key: row.key, type: row.type, value, description: def.description,
    list: row.type.startsWith("list."), createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt), parentResource: parent,
  };
}

function metafieldResolvers(owner: Owner, ownerId: (parent: any, ctx: Ctx) => string, asParent: (parent: any) => object) {
  return {
    metafield: (p: any, a: { namespace?: string | null; key: string }, ctx: Ctx) => metafieldOf(ctx, owner, ownerId(p, ctx), asParent(p), a.namespace, a.key),
    metafields: (p: any, a: { identifiers: { namespace?: string | null; key: string }[] }, ctx: Ctx) =>
      Promise.all(a.identifiers.map((i) => metafieldOf(ctx, owner, ownerId(p, ctx), asParent(p), i.namespace, i.key))),
  };
}
const typed = (type: string) => (p: object) => ({ __typename: type, ...p });
const same = (p: object) => p;

// ---- menus ----------------------------------------------------------------------------------------------------

export async function menuNode(ctx: Ctx, menu: Awaited<ReturnType<typeof readMenus>>[number]) {
  const flat = flatten(menu.items);
  const targets = await menuTargets(ctx.db, ctx.orgId, flat);
  const build = (item: MenuItem): object => {
    const resourceGid = item.resourceId ? (targets.get(`${item.type}:${item.resourceId}`)?.gid ?? null) : null;
    return {
      __typename: "MenuItem", id: gid("MenuItem", item.legacyId), title: tr.text(ctx, "menu_item", item.id, "title", item.title), type: item.type, tags: item.tags, resourceId: resourceGid, url: menuItemUrl(item, targets, ctx.orgId),
      items: item.items.map(build), _resource: () => menuResource(ctx, item, resourceGid),
    };
  };
  return { __typename: "Menu", id: gid("Menu", menu.legacyId), handle: menu.handle, title: tr.text(ctx, "menu", menu.id, "title", menu.title), items: menu.items.map(build), itemsCount: menu.items.length };
}

async function menuResource(ctx: Ctx, item: MenuItem, resourceGid: string | null) {
  if (!resourceGid) return null;
  if (item.type === "SHOP_POLICY") {
    const policy = (await catalog(ctx).policies()).find((p) => p.kind === item.resourceId);
    return policy && policyNode(policy, ctx);
  }
  return reference(ctx, resourceGid);
}

// ---- brand ---------------------------------------------------------------------------------------------------------

async function brand(ctx: Ctx) {
  const row = await (state(ctx).brand ??= ctx.db.select().from(shops).where(eq(shops.orgId, ctx.orgId)).then(([r]) => r));
  const image = (slot: string, url: string | null | undefined) => {
    if (!url) return null;
    const img = { id: null, url, altText: null, width: null, height: null };
    return { __typename: "MediaImage", id: gid("MediaImage", slot), alt: null, mediaContentType: "IMAGE", presentation: null, image: img, previewImage: img };
  };
  return {
    colors: { primary: [], secondary: [] }, slogan: row?.brandSlogan ?? null, shortDescription: row?.brandShortDescription ?? null,
    logo: image("brand-logo", row?.brandLogoUrl), squareLogo: image("brand-square-logo", row?.brandSquareLogoUrl), coverImage: image("brand-cover", row?.brandCoverUrl),
  };
}

// ---- root fields ---------------------------------------------------------------------------------------------------

const METAOBJECT_SORT: Record<string, (a: { def: MetaobjectDefinition; row: MetaobjectRow }, b: { def: MetaobjectDefinition; row: MetaobjectRow }) => number> = {
  id: (a, b) => Number(a.row.legacyId - b.row.legacyId),
  display_name: (a, b) => displayName(a.def, a.row).localeCompare(displayName(b.def, b.row)),
  type: (a, b) => a.def.type.localeCompare(b.def.type),
  updated_at: (a, b) => a.row.updatedAt.getTime() - b.row.updatedAt.getTime(),
};

const QueryRoot = {
  menu: async (_r: unknown, a: { handle: string }, ctx: Ctx) => {
    const [menu] = await readMenus(ctx.db, ctx.orgId, { handle: a.handle });
    return menu ? menuNode(ctx, menu) : null;
  },
  urlRedirects: async (_r: unknown, a: PageArgs & { query?: string | null }, ctx: Ctx) =>
    listConnection("UrlRedirect", await readRedirects(ctx.db, ctx.orgId, a.query), a, (r) => ({ id: gid("UrlRedirect", r.legacyId), path: r.path, target: r.target, createdAt: iso(r.createdAt) })),
  metaobject: async (_r: unknown, a: { id?: string | null; handle?: { handle: string; type: string } | null }, ctx: Ctx) => {
    let found: Awaited<ReturnType<typeof readMetaobjects>> = [];
    if (a.id) { const g = parseGid(a.id); if (g?.type === "Metaobject") found = await readMetaobjects(ctx.db, ctx.orgId, { legacyIds: [g.id] }); }
    else if (a.handle) found = await readMetaobjects(ctx.db, ctx.orgId, { type: a.handle.type, handle: a.handle.handle });
    return found[0] ? metaobjectNode(found[0].definition, found[0].row) : null;
  },
  metaobjects: async (_r: unknown, a: PageArgs & { type: string; sortKey?: string | null }, ctx: Ctx) => {
    const found = (await readMetaobjects(ctx.db, ctx.orgId, { type: a.type })).map((f) => ({ def: f.definition, row: f.row, legacyId: String(f.row.legacyId) }));
    found.sort(METAOBJECT_SORT[a.sortKey ?? "id"] ?? METAOBJECT_SORT.id);
    return listConnection("Metaobject", found, { ...a, reverse: a.reverse }, (f) => metaobjectNode(f.def, f.row));
  },
};

export const contentResolvers: ResolverMap = {
  QueryRoot,
  Shop: { ...metafieldResolvers("SHOP", (_p, ctx) => ctx.orgId, () => ({ __typename: "Shop" })), brand: (_s, _a, ctx) => brand(ctx) },
  Location: metafieldResolvers("LOCATION", (store) => store.id, same),
  Product: metafieldResolvers("PRODUCT", (p) => p.id, typed("Product")),
  ProductVariant: metafieldResolvers("PRODUCTVARIANT", (v) => v.id, same),
  Collection: metafieldResolvers("COLLECTION", (c) => c.id, typed("Collection")),
  Page: metafieldResolvers("PAGE", (p) => p.id, typed("Page")),
  Article: metafieldResolvers("ARTICLE", (a) => a.id, typed("Article")),
  Blog: metafieldResolvers("BLOG", (b) => b.id, typed("Blog")),
  Metafield: ReferenceFields,
  MetaobjectField: {
    ...ReferenceFields,
    // Text fields answer the request's language (src/translations); references and other values are never translated.
    value: (f: { key: string; type: string; value: string | null; _owner: string }, _a: unknown, ctx: Ctx) =>
      TRANSLATED_FIELD_TYPES.test(f.type) ? tr.text(ctx, "metaobject", f._owner, f.key, f.value) : f.value,
  },
  Metaobject: { field: (m: { fields: { key: string }[] }, a: { key: string }) => m.fields.find((f) => f.key === a.key) ?? null },
  MenuItem: { resource: (item: { _resource: () => Promise<unknown> }) => item._resource() },
};
