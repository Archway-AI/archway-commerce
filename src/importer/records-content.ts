import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { allocateLegacyIds, createCollection, lockCollection, requireVersion, updateCollection } from "../admin/catalog.ts";
import { collectionInput, required, WriteError, object } from "../admin/input.ts";
import { queueEvent } from "../admin/events.ts";
import { ruleSetOf, setCollectionRules } from "../catalog/collection-rules.ts";
import {
  createMetaobject, createMetaobjectDefinition, metaobjectDefinitionInput, metaobjectInput, updateMetaobject, updateMetaobjectDefinition,
} from "../content/data.ts";
import { array, bool, handle, int, str } from "../content/input.ts";
import { parseReferenceGid } from "../content/values.ts";
import { createMenu, menuInput, readMenus, updateMenu, type MenuItem } from "../content/menus.ts";
import * as cm from "../db/schema.ts";
import { gid, parseGid } from "../format.ts";
import { findRecord, mappedId, saveRecord, type Handler, type RecordContext } from "./records.ts";
import { LEGACY_METAFIELD_TYPES } from "./records-metafield-types.ts";

export const listOfText = (value: unknown, field: string) => (array(value, field, 100_000) ?? []).map((x) => str(x, field));
const nullableText = (value: unknown, field: string) => value == null ? null : str(value, field, { empty: true });

export async function resolveProducts(c: RecordContext, refs: string[]) {
  const p = cm.products;
  if (!refs.length) return [];
  const aliases = refs.flatMap((ref) => [ref, parseGid(ref)?.id ?? ref]);
  const rows = await c.db.select({ id: p.id, handle: p.handle, shopifyId: p.shopifyId }).from(p)
    .where(and(eq(p.orgId, c.orgId), or(inArray(p.handle, refs), inArray(p.shopifyId, aliases))));
  const matches = new Map(rows.flatMap((r) => [[r.handle, r.id] as const, ...(r.shopifyId ? [[r.shopifyId, r.id] as const] : [])]));
  return refs.flatMap((ref) => matches.get(ref) ?? matches.get(parseGid(ref)?.id ?? ref) ?? []);
}

// CollectionInput: https://shopify.dev/docs/api/admin-graphql/latest/input-objects/CollectionInput
export const importCollection: Handler = async (c, body) => {
  const t = cm.collections, members = cm.collectionProducts;
  const handleKey = handle(body.handle);
  const sorts: Record<string, string> = {
    MANUAL: "manual", BEST_SELLING: "best_selling", ALPHA_ASC: "title", ALPHA_DESC: "title",
    PRICE_ASC: "price", PRICE_DESC: "price", CREATED: "created", CREATED_DESC: "created", MOST_RELEVANT: "manual",
  };
  const sortOrder = typeof body.sortOrder === "string" ? sorts[body.sortOrder] ?? body.sortOrder : "manual";
  // The record also carries what this handler reads itself (members, rules, image, SEO) and the export's envelope (ref, sourceId, status, warnings).
  const patch = collectionInput({ ...body, sortOrder, seo: { title: body.seoTitle, description: body.seoDescription } }, {
    allow: ["ref", "sourceId", "status", "warnings", "productRefs", "items", "ruleSet", "addProductsOnly", "image", "seoTitle", "seoDescription"],
  });
  required(patch.title, "title");
  const existing = await findRecord(c, (where) => c.db.select().from(t).where(and(eq(t.orgId, c.orgId), where)).limit(1), t.id, eq(t.handle, handleKey));
  const addProductsOnly = body.addProductsOnly === true;
  if (addProductsOnly && existing?.ruleSet) return { action: "skip", detail: "An automated collection determines its own members" };
  let rules;
  try { rules = body.ruleSet == null ? null : ruleSetOf(body); } catch (e) {
    if (!(e instanceof WriteError)) throw e;
    return { action: "skip", detail: e.message };
  }
  const refs = listOfText(body.productRefs, "productRefs");
  const ids = rules ? [] : [...new Set(await resolveProducts(c, refs))];
  const current = existing && !rules ? await c.db.select({ id: members.productId, position: members.position }).from(members)
    .where(and(eq(members.orgId, c.orgId), eq(members.collectionId, existing.id))).orderBy(members.position) : [];
  const missing = !rules && ids.length < new Set(refs).size;
  if (missing && c.tx) return { action: "skip", detail: "A collection product was not imported" };
  const image = body.image == null ? null : object(body.image, "image");
  const imagePatch = body.image === undefined ? {} : {
    imageUrl: nullableText(image?.url, "image.url"), imageAlt: nullableText(image?.alt, "image.alt"),
    imageWidth: int(image?.width ?? undefined, "image.width") ?? null, imageHeight: int(image?.height ?? undefined, "image.height") ?? null,
  };
  const mainChanged = !existing || (!addProductsOnly && !valuesMatch(existing, { handle: handleKey, title: patch.title, descriptionHtml: patch.descriptionHtml, sortOrder: patch.sortOrder,
    seoTitle: patch.seoTitle, seoDescription: patch.seoDescription, ...imagePatch }));
  const rulesChanged = !addProductsOnly && !isDeepStrictEqual(existing?.ruleSet ?? null, rules);
  const currentIds = current.map((row) => row.id);
  const present = new Set(currentIds);
  const toInsert = addProductsOnly ? ids.filter((id) => !present.has(id)) : ids;
  const membersChanged = !rules && (missing || (addProductsOnly ? toInsert.length > 0 : !isDeepStrictEqual(currentIds, ids)));
  return saveRecord(c, existing, mainChanged || rulesChanged || membersChanged, async (tx) => {
    let saved = existing ? (mainChanged ? await updateCollection(tx, c.orgId, existing.id, existing.version, patch) : existing)
      : await createCollection(tx, c.orgId, patch);
    if (mainChanged && body.image !== undefined) {
      const [imageLegacyId] = image && !existing?.imageLegacyId ? await allocateLegacyIds(tx, c.orgId) : [];
      const [row] = await tx.update(t).set({ ...imagePatch, imageLegacyId: image ? imageLegacyId ?? existing?.imageLegacyId : null })
        .where(and(eq(t.orgId, c.orgId), eq(t.id, saved.id))).returning();
      await queueEvent(tx, c.orgId, "collections/update", "Collection", row);
    }
    if (rulesChanged) saved = await setCollectionRules(tx, c.orgId, saved.id, saved.version, rules);
    if (membersChanged) {
      const locked = await lockCollection(tx, c.orgId, saved.id);
      requireVersion(saved.version, locked.version);
      if (!addProductsOnly) await tx.delete(members).where(and(eq(members.orgId, c.orgId), eq(members.collectionId, saved.id)));
      const start = addProductsOnly ? (current.at(-1)?.position ?? -1) + 1 : 0;
      if (toInsert.length) await tx.insert(members).values(toInsert.map((productId, i) => ({ orgId: c.orgId, collectionId: saved.id, productId, position: start + i })));
      const [row] = await tx.update(t).set({ updatedAt: new Date(), version: sql`${t.version} + 1` })
        .where(and(eq(t.orgId, c.orgId), eq(t.id, saved.id))).returning();
      await queueEvent(tx, c.orgId, "collections/update", "Collection", row);
    }
    return saved;
  });
};

function valuesMatch<T extends Record<string, unknown>>(existing: T, patch: Partial<T>) {
  return Object.entries(patch).every(([key, value]) => value === undefined || isDeepStrictEqual(existing[key], value));
}

const targetKinds = {
  PRODUCT: [cm.products, "product", "Product"],
  COLLECTION: [cm.collections, "collection", "Collection"],
  PAGE: [cm.pages, "page", "OnlineStorePage"],
  BLOG: [cm.blogs, "blog", "Blog"],
  ARTICLE: [cm.articles, "article", "Article"],
  METAOBJECT: [cm.metaobjects, "metaobject", "Metaobject"],
} as const;
type TargetKind = keyof typeof targetKinds;

async function localTarget(c: RecordContext, type: TargetKind | "PRODUCTVARIANT", ref: string) {
  const alias = parseGid(ref)?.id ?? ref;
  if (type === "PRODUCTVARIANT") {
    const v = cm.variants;
    const [row] = await c.db.select({ id: v.id, legacyId: v.legacyId }).from(v)
      .where(and(eq(v.orgId, c.orgId), inArray(v.shopifyId, [ref, alias]))).limit(1);
    return row ? { ...row, gid: gid("ProductVariant", row.legacyId) } : undefined;
  }
  const [table, kind, gidType] = targetKinds[type];
  const mapped = kind === "product" ? undefined : await mappedId(c.db, c.orgId, kind, ref);
  const [row] = await c.db.select({ id: table.id, legacyId: table.legacyId }).from(table)
    .where(and(eq(table.orgId, c.orgId), mapped ? eq(table.id, mapped)
      : kind === "product" ? or(inArray(cm.products.shopifyId, [ref, alias]), eq(table.handle, ref)) : eq(table.handle, ref))).limit(1);
  return row ? { ...row, gid: gid(gidType, row.legacyId) } : undefined;
}

async function convertMenuItems(c: RecordContext, raw: unknown, depth = 1): Promise<Record<string, unknown>[]> {
  const items = array(raw, "items") ?? [];
  if (items.length && depth > 3) throw new WriteError(400, "Menus nest at most 3 levels");
  const converted = [];
  for (const value of items) {
    const item = object(value, "items");
    const type = str(item.type, "items.type");
    const ref = item.resourceId == null ? undefined : str(item.resourceId, "items.resourceId");
    const target = ref && Object.hasOwn(targetKinds, type) ? await localTarget(c, type as TargetKind, ref) : undefined;
    const items = await convertMenuItems(c, item.items, depth + 1);
    if (target) converted.push({ ...item, items, resourceId: target.gid, url: undefined, localId: target.id });
    else if (type === "HTTP" || ref) {
      const url = typeof item.url === "string" && /^https?:\/\//i.test(item.url) ? item.url : undefined;
      if (!url && c.tx) throw new WriteError(400, "A menu item target was not imported and has no usable URL");
      converted.push({ ...item, type: "HTTP", items, tags: [], url: url ?? "https://unresolved.invalid/", resourceId: undefined, localId: null });
    } else {
      converted.push({ ...item, items, url: undefined, resourceId: undefined, localId: null });
    }
  }
  return converted;
}

function menuShape(items: MenuItem[]): unknown[] {
  return items.map(({ title, type, resourceId, url, tags, items }) => ({ title, type, localId: resourceId, url: url ?? undefined, tags, items: menuShape(items) }));
}
function importedMenuShape(items: Record<string, unknown>[]): unknown[] {
  return items.map(({ title, type, localId, url, tags, items }) => ({ title, type, localId, url, tags: tags ?? [],
    items: importedMenuShape(items as Record<string, unknown>[]) }));
}

export const importMenu: Handler = async (c, body) => {
  const t = cm.menus;
  const handleKey = handle(body.handle);
  const items = await convertMenuItems(c, body.items);
  const createdAt = body.createdAt == null ? undefined : new Date(str(body.createdAt, "createdAt"));
  if (createdAt && !Number.isFinite(createdAt.getTime())) throw new WriteError(400, "Invalid menu createdAt");
  const isDefault = bool(body.isDefault, "isDefault");
  const patch = { ...menuInput({ ...body, items }), createdAt, isDefault };
  required(patch.title, "title");
  const existing = await findRecord(c, (where) => c.db.select().from(t).where(and(eq(t.orgId, c.orgId), where)).limit(1), t.id, eq(t.handle, handleKey));
  if (!existing) return saveRecord(c, existing, true, (tx) => createMenu(tx, c.orgId, patch));
  const [menu] = await readMenus(c.db, c.orgId, { id: existing.id });
  const itemsChanged = !isDeepStrictEqual(menuShape(menu.items), importedMenuShape(items));
  const changed = itemsChanged || (isDefault === true && !existing.isDefault)
    || (createdAt !== undefined && existing.createdAt?.getTime() !== createdAt.getTime())
    || menu.title !== patch.title || menu.handle !== patch.handle;
  // Imported items have no local IDs. Replacing an unchanged tree would detach its translations.
  if (!itemsChanged) patch.items = undefined;
  return saveRecord(c, existing, changed, (tx) => updateMenu(tx, c.orgId, existing.id, existing.version, patch));
};

export const importMetaobjectDefinition: Handler = async (c, body) => {
  const t = cm.metaobjectDefinitions;
  const patch = metaobjectDefinitionInput(body);
  const type = required(patch.type, "type");
  required(patch.name, "name");
  const existing = await findRecord(c, (where) => c.db.select().from(t).where(and(eq(t.orgId, c.orgId), where)).limit(1), t.id, eq(t.type, type));
  return saveRecord(c, existing, !existing || !valuesMatch(existing, patch), (tx) => existing
    ? updateMetaobjectDefinition(tx, c.orgId, existing.id, existing.version, { ...patch, type: undefined })
    : createMetaobjectDefinition(tx, c.orgId, patch));
};

const refTypes: Record<string, TargetKind | "PRODUCTVARIANT"> = { Product: "PRODUCT", ProductVariant: "PRODUCTVARIANT", Collection: "COLLECTION", Page: "PAGE", OnlineStorePage: "PAGE", Blog: "BLOG", Article: "ARTICLE", Metaobject: "METAOBJECT" };

async function resolveReference(c: RecordContext, type: string, value: string): Promise<string | null> {
  const list = type.startsWith("list.");
  const base = list ? type.slice(5) : type;
  let values: unknown = [value];
  if (list) {
    try { values = JSON.parse(value); } catch { throw new WriteError(400, "A metafield reference list must contain JSON"); }
  }
  if (!Array.isArray(values)) throw new WriteError(400, "A metafield reference list must contain an array");
  const mapped: string[] = [];
  if (base === "product_taxonomy_value_reference") {
    for (const ref of values) {
      const parsed = typeof ref === "string" ? parseReferenceGid(ref) : null;
      if (!parsed || parsed.type !== "TaxonomyValue") return null;
      mapped.push(parsed.gid);
    }
    return list ? JSON.stringify(mapped) : mapped[0];
  }
  for (const ref of values) {
    const parsed = typeof ref === "string" ? parseGid(ref) : null;
    const targetType = parsed && refTypes[parsed.type];
    const target = typeof ref === "string" && targetType ? await localTarget(c, targetType, ref) : undefined;
    if (!target) return null;
    mapped.push(target.gid);
  }
  return list ? JSON.stringify(mapped) : mapped[0];
}

export async function resolveMetafields(c: RecordContext, raw: unknown) {
  const fields = [];
  const skipped = [];
  for (const input of array(raw, "fields", 500) ?? []) {
    const { namespace, key, type, value } = object(input, "field");
    if (typeof namespace !== "string" || typeof key !== "string" || typeof type !== "string" || typeof value !== "string") {
      throw new WriteError(400, "Each metafield needs a namespace, key, type and value");
    }
    const resolved = type.endsWith("_reference") ? await resolveReference(c, type, value) : value;
    if (resolved === null) skipped.push(`${namespace}.${key} refers to a record that was not imported`);
    else fields.push({ namespace, key, type: LEGACY_METAFIELD_TYPES.get(type, resolved) ?? type, value: resolved });
  }
  return { fields, skipped };
}

export const importMetaobject: Handler = async (c, body) => {
  const t = cm.metaobjects, defs = cm.metaobjectDefinitions;
  const patch = metaobjectInput(body);
  const type = required(patch.type, "type");
  const handleKey = required(patch.handle, "handle");
  const [def] = await c.db.select().from(defs).where(and(eq(defs.orgId, c.orgId), eq(defs.type, type)));
  if (!def) return c.tx ? { action: "skip", detail: "The metaobject definition was not imported" } : { action: "create" };
  for (const { key, type } of def.fieldDefinitions) {
    const field = patch.fields?.[key];
    if (field == null || !type.endsWith("_reference")) continue;
    const resolved = await resolveReference(c, type, field);
    if (resolved === null && c.tx) return { action: "skip", detail: `The target of fields.${key} was not imported` };
    if (resolved !== null) patch.fields![key] = resolved;
  }
  const existing = await findRecord(c, (where) => c.db.select().from(t).where(and(eq(t.orgId, c.orgId), eq(t.definitionId, def.id), where)).limit(1),
    t.id, eq(t.handle, handleKey));
  const changed = !existing || existing.handle !== patch.handle || existing.status !== patch.status ||
    !isDeepStrictEqual(existing.fields, { ...existing.fields, ...patch.fields });
  return saveRecord(c, existing, changed, (tx) => existing
    ? updateMetaobject(tx, c.orgId, existing.id, existing.version, patch)
    : createMetaobject(tx, c.orgId, patch));
};
