// Translations of storefront content (db/0887), as Shopify's translatableResource and translationsRegister/translationsRemove shape them.
// Every resource type is one row of RESOURCES: its table, its id, a label, and the fields a merchant may translate. A field's digest is the
// SHA-256 of its source text; a translation stores the digest it was written against, so a changed source shows the translation as outdated.
import { createHash, randomUUIDv7 } from "node:crypto";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { normalizeValue } from "../content/values.ts";
import { UserError, WriteError, object, sanitizeRichText } from "../admin/input.ts";
import type { RichTextProfile } from "../admin/sanitize.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { TRANSLATABLE_RESOURCE_TYPES, translations } from "../db/schema.ts";
import type { TranslatableResourceType } from "../db/schema.ts";
import { readMarkets } from "../markets/store.ts";
import type { Market } from "../markets/store.ts";

export { TRANSLATABLE_RESOURCE_TYPES };
export type { TranslatableResourceType };

/** Shopify's LocalizableContentType, for the fields Archway translates. */
const metafieldTypes = {
  single_line_text_field: "SINGLE_LINE_TEXT_FIELD",
  multi_line_text_field: "MULTI_LINE_TEXT_FIELD",
  "list.single_line_text_field": "LIST_SINGLE_LINE_TEXT_FIELD",
  rich_text_field: "RICH_TEXT_FIELD",
  json: "JSON",
  link: "LINK",
  "list.link": "LIST_LINK",
  url: "URL",
  "list.url": "LIST_URL",
} as const;

type TranslatableMetafieldType = keyof typeof metafieldTypes;
type ContentType = typeof metafieldTypes[TranslatableMetafieldType] | "HTML" | "URI";

export function translatableMetafieldType(type: string): type is TranslatableMetafieldType {
  return Object.hasOwn(metafieldTypes, type);
}

// A translation grant cannot reveal owner-private values. Require an extant public definition
// owned by the merchant and a matching owner in this shop, even for a direct resource ID.
const publicMetafield = sql`
  r.type = any(${sql.param(Object.keys(metafieldTypes))}::text[])
  and r.namespace not like 'app--%' and r.namespace not like '$app%'
  and exists (select 1 from base.cm__metafield_definitions d where d.org_id = r.org_id
    and d.owner_type = r.owner_type and d.namespace = r.namespace and d.key = r.key
    and d.type = r.type and d.app_id is null and d.storefront_access)
  and case r.owner_type
    when 'PRODUCT' then exists (select 1 from base.cm__products o where o.org_id = r.org_id and o.id = r.owner_id)
    when 'PRODUCTVARIANT' then exists (select 1 from base.cm__variants o where o.org_id = r.org_id and o.id = r.owner_id)
    when 'COLLECTION' then exists (select 1 from base.cm__collections o where o.org_id = r.org_id and o.id = r.owner_id)
    when 'PAGE' then exists (select 1 from base.cm__pages o where o.org_id = r.org_id and o.id = r.owner_id)
    when 'BLOG' then exists (select 1 from base.cm__blogs o where o.org_id = r.org_id and o.id = r.owner_id)
    when 'ARTICLE' then exists (select 1 from base.cm__articles o where o.org_id = r.org_id and o.id = r.owner_id)
    when 'SHOP' then r.org_id = r.owner_id
    else false
  end`;

const publicMetafieldType = sql<TranslatableMetafieldType | null>`(select r.type from base.cm__metafields r
  where r.org_id = ${translations.orgId} and r.id = ${translations.resourceId} and ${publicMetafield})`;

type Field = { key: string; column: string; type: ContentType; profile?: RichTextProfile };
type Resource = {
  table: string;
  /** The resource's uuid, as SQL over the row `r`. A shop policy has none of its own, so it is derived from its kind (policyResourceId). */
  id: string;
  /** What the editor shows for the resource, as SQL over `r`. */
  label: string;
  fields: readonly Field[];
  /** SQL over `r` for a jsonb object of more translatable fields by key (a metaobject's text fields). */
  dynamic?: string;
};

const html = (key: string, column: string, profile: RichTextProfile): Field => ({ key, column, type: "HTML", profile });
const line = (key: string, column: string): Field => ({ key, column, type: "SINGLE_LINE_TEXT_FIELD" });
const multi = (key: string, column: string): Field => ({ key, column, type: "MULTI_LINE_TEXT_FIELD" });
const uri = (key: string, column: string): Field => ({ key, column, type: "URI" });
const seoFields = [line("meta_title", "seo_title"), multi("meta_description", "seo_description")];

/** Shopify's translatable keys per resource type: title, body_html, handle, meta_title, meta_description and the like. */
const RESOURCES: Readonly<Record<TranslatableResourceType, Resource>> = {
  product: { table: "cm__products", id: "r.id", label: "r.title",
    fields: [line("title", "title"), html("body_html", "description_html", "description"), uri("handle", "handle"), line("product_type", "product_type"), ...seoFields] },
  product_variant: { table: "cm__variants", id: "r.id",
    label: "coalesce((select p.title from base.cm__products p where p.org_id = r.org_id and p.id = r.product_id), '') || ' / ' || r.title",
    fields: [line("title", "title")] },
  collection: { table: "cm__collections", id: "r.id", label: "r.title",
    fields: [line("title", "title"), html("body_html", "description_html", "description"), uri("handle", "handle"), ...seoFields] },
  page: { table: "cm__pages", id: "r.id", label: "r.title",
    fields: [line("title", "title"), html("body_html", "body_html", "page"), uri("handle", "handle"), ...seoFields] },
  article: { table: "cm__articles", id: "r.id", label: "r.title",
    fields: [line("title", "title"), html("body_html", "content_html", "page"), html("summary_html", "excerpt", "page"), uri("handle", "handle"), ...seoFields] },
  shop_policy: { table: "cm__shop_policies", id: "md5('shop_policy:' || r.kind)::uuid", label: "r.title",
    fields: [line("title", "title"), html("body", "body_html", "page")] },
  // File references require independent target authorization and are excluded.
  metafield: { table: "cm__metafields", id: "r.id", label: "r.namespace || '.' || r.key", fields: [line("value", "value")] },
  // Only text fields of metaobjects are translatable.
  metaobject: { table: "cm__metaobjects", id: "r.id", label: "r.handle", fields: [],
    dynamic: `(select jsonb_object_agg(fd ->> 'key', r.fields -> (fd ->> 'key')) from base.cm__metaobject_definitions d
      cross join jsonb_array_elements(d.field_definitions) fd
      where d.org_id = r.org_id and d.id = r.definition_id and fd ->> 'type' in ('single_line_text_field', 'multi_line_text_field'))` },
  menu: { table: "cm__menus", id: "r.id", label: "r.title", fields: [line("title", "title")] },
  menu_item: { table: "cm__menu_items", id: "r.id", label: "r.title", fields: [line("title", "title")] },
};

/** A shop policy's resource id: its kind made into a uuid the same way the SQL above does it. */
export function policyResourceId(kind: string): string {
  const h = createHash("md5").update(`shop_policy:${kind}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Shopify's translatableContentDigest: the SHA-256 of the source text, in hex. */
export const digestOf = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

const LOCALE = /^[a-z]{2,3}(-[A-Z][a-z]{3})?(-([A-Z]{2}|[0-9]{3}))?$/;

/** A BCP-47 language tag in canonical form ("fr", "pt-BR", "zh-Hans"), from what a caller sends ("FR", "pt_br", Storefront's PT_BR); null when it is not one. */
export function canonicalLocale(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 35) return null;
  try {
    const [tag] = Intl.getCanonicalLocales(raw.trim().replace(/_/g, "-"));
    return tag && LOCALE.test(tag) ? tag : null;
  } catch {
    return null;
  }
}

export const isResourceType = (value: unknown): value is TranslatableResourceType =>
  typeof value === "string" && (TRANSLATABLE_RESOURCE_TYPES as readonly string[]).includes(value);

export type ContentField = { key: string; value: string; digest: string; type: ContentType };
type SourceResource = { metafieldType?: TranslatableMetafieldType; legacyId?: string; resourceType: TranslatableResourceType; resourceId: string; label: string; content: ContentField[] };

type SourceRow = { metafieldType?: TranslatableMetafieldType; legacyId?: string; id: string; label: string | null; fields?: Record<string, unknown> | null } & Record<string, unknown>;

function contentOf(spec: Resource, row: SourceRow): ContentField[] {
  const out: ContentField[] = [];
  for (const f of spec.fields) {
    const value = row[`f_${f.key}`];
    if (typeof value === "string" && value !== "") out.push({ key: f.key, value, digest: digestOf(value), type: row.metafieldType ? metafieldTypes[row.metafieldType] : f.type });
  }
  if (spec.dynamic) {
    for (const [key, value] of Object.entries(row.fields ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
      if (typeof value === "string" && value !== "") out.push({ key, value, digest: digestOf(value), type: "MULTI_LINE_TEXT_FIELD" });
    }
  }
  return out;
}

/** The source rows of one resource type: those with `ids`, or one page in id order after `after`. */
export async function readSources(db: Queryable, orgId: string, type: TranslatableResourceType, by: { ids: string[] } | { legacyIds: string[] } | { after: string | null; limit: number }): Promise<SourceResource[]> {
  const spec = RESOURCES[type];
  const cols = spec.fields.map((f) => `r.${f.column} as "f_${f.key}"`).concat(spec.dynamic ? [`${spec.dynamic} as fields`] : []);
  if (type === "metafield") cols.push('r.type as "metafieldType"');
  if ("legacyIds" in by) cols.push('r.legacy_id::text as "legacyId"');
  const select = sql.raw(`select ${spec.id} as id, ${spec.label} as label${cols.length ? ", " + cols.join(", ") : ""} from base.${spec.table} r`);
  const id = sql.raw(spec.id);
  let where: SQL;
  if ("ids" in by) {
    if (!by.ids.length) return [];
    where = sql`r.org_id = ${orgId} and ${id} = any(${sql.param(by.ids)}::uuid[]) order by 1`;
  } else if ("legacyIds" in by) {
    where = sql`r.org_id = ${orgId} and r.legacy_id = any(${sql.param(by.legacyIds)}::bigint[])`;
  } else {
    where = sql`r.org_id = ${orgId} ${by.after ? sql`and ${id} > ${by.after}::uuid` : sql``} order by 1 limit ${by.limit}`;
  }
  if (type === "metafield") where = sql`${publicMetafield} and ${where}`;
  const result = await db.execute<SourceRow>(sql`${select} where ${where}`);
  return result.rows.map((row) => ({
    ...(row.metafieldType ? { metafieldType: row.metafieldType } : {}),
    ...(row.legacyId ? { legacyId: row.legacyId } : {}),
    resourceType: type, resourceId: row.id, label: row.label ?? "", content: contentOf(spec, row),
  }));
}

/** Shopify's translatableResource(resourceId).translatableContent: every translatable field with its source text and digest. Null when there is no such resource. */
export async function translatableContent(db: Queryable, orgId: string, resourceType: TranslatableResourceType, resourceId: string): Promise<SourceResource | null> {
  return (await readSources(db, orgId, resourceType, { ids: [resourceId] }))[0] ?? null;
}

type TranslationView = { key: string; value: string; locale: string; marketId: string | null; outdated: boolean; updatedAt: string };
type Row = typeof translations.$inferSelect;

const view = (row: Row, current: ReadonlyMap<string, string>): TranslationView => ({
  key: row.key, value: row.value, locale: row.locale, marketId: row.marketId,
  // Outdated when the source changed (or was emptied) since the translation was written, or it was marked so.
  outdated: row.outdated || current.get(row.key) !== row.sourceDigest,
  updatedAt: row.updatedAt.toISOString(),
});

// Recreating a definition can adopt an existing source without changing its digest.
// A saved translation still has to satisfy the new type before it can be returned.
function validMetafieldTranslation(type: TranslatableMetafieldType | null, value: string): boolean {
  if (!type) return false;
  try {
    normalizeValue(type, value);
    return true;
  } catch (cause) {
    if (cause instanceof WriteError) return false;
    throw cause;
  }
}

function translationViews(source: SourceResource, rows: Row[]): TranslationView[] {
  const current = new Map(source.content.map((c) => [c.key, c.digest]));
  const type = source.metafieldType;
  const visible = type ? rows.filter((row) => validMetafieldTranslation(type, row.value)) : rows;
  return visible.map((row) => view(row, current));
}

const sameMarket = (marketId: string | null) => (marketId ? eq(translations.marketId, marketId) : isNull(translations.marketId));

/** The translations of resources in one locale, or in every locale (null): both the locale-wide rows and every market's. */
async function readTranslations(db: Queryable, orgId: string, type: TranslatableResourceType, ids: string[], locale: string | null): Promise<Row[]> {
  if (!ids.length) return [];
  return db.select().from(translations).where(and(
    type === "metafield" ? sql`${publicMetafieldType} is not null` : undefined,
    eq(translations.orgId, orgId), locale ? eq(translations.locale, locale) : undefined, eq(translations.resourceType, type), inArray(translations.resourceId, ids),
  )).orderBy(translations.resourceId, translations.locale, translations.key, translations.marketId);
}

/** One locale read for the entire page, including translations whose source digest is stale. */
export async function translationsByResource(db: Queryable, orgId: string, type: TranslatableResourceType, sources: SourceResource[], locale: string | null) {
  const rows = await readTranslations(db, orgId, type, sources.map((s) => s.resourceId), locale);
  const byId = Map.groupBy(rows, (r) => r.resourceId);
  return new Map(sources.map((source) => [
    source.resourceId, translationViews(source, byId.get(source.resourceId) ?? []),
  ] as const));
}

/** The resources of one type with their source fields and their translations in `locale` (every locale when null), in id order, `limit` at a time. */
export async function listTranslatable(db: Queryable, orgId: string, q: { locale: string | null; resourceType: TranslatableResourceType; limit: number; after: string | null }) {
  const sources = await readSources(db, orgId, q.resourceType, { after: q.after, limit: q.limit + 1 });
  const page = sources.slice(0, q.limit);
  const translations = await translationsByResource(db, orgId, q.resourceType, page, q.locale);
  const resources = page.map((s) => ({ ...s, translations: translations.get(s.resourceId) ?? [] }));
  return { locale: q.locale, resourceType: q.resourceType, resources, pageInfo: { hasNextPage: sources.length > q.limit, endCursor: page.at(-1)?.resourceId ?? null } };
}

// ---- writes -------------------------------------------------------------------------------

const MAX_TRANSLATIONS_PER_WRITE = 250;

type RegisterInput = { locale: string; marketId: string | null; translations: { key: string; value: string; translatableContentDigest: string }[] };
type RemoveInput = { locale: string; marketId: string | null; keys: string[] };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function localeInput(value: unknown): string {
  const locale = canonicalLocale(value);
  if (!locale) throw new UserError(400, "locale must be a BCP-47 language tag such as fr or pt-BR", { field: "locale", code: "INVALID_LOCALE_FOR_SHOP" });
  return locale;
}

function marketInput(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !UUID.test(value)) throw new UserError(400, "marketId must be a market id", { field: "marketId", code: "MARKET_DOES_NOT_EXIST" });
  return value.toLowerCase();
}

function keyInput(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 255) throw new UserError(400, `${field} must be a translatable key`, { field, code: "INVALID_KEY_FOR_MODEL" });
  return value;
}

function listInput(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value) || value.length === 0) throw new UserError(400, `${field} must list at least one entry`, { field, code: "BLANK" });
  if (value.length > MAX_TRANSLATIONS_PER_WRITE) throw new UserError(400, `${field} may list at most ${MAX_TRANSLATIONS_PER_WRITE} entries`, { field, code: "TOO_MANY_KEYS_FOR_RESOURCE" });
  return value;
}

export function registerInput(raw: Record<string, unknown>): RegisterInput {
  const locale = localeInput(raw.locale);
  const marketId = marketInput(raw.marketId);
  const seen = new Set<string>();
  const entries = listInput(raw.translations, "translations").map((item, i) => {
    const field = `translations[${i}]`;
    const t = object(item, field);
    const key = keyInput(t.key, `${field}.key`);
    if (seen.has(key)) throw new UserError(400, `${key} is listed twice`, { field: `${field}.key`, code: "INVALID_KEY_FOR_MODEL" });
    seen.add(key);
    if (typeof t.value !== "string") throw new UserError(400, `${field}.value must be text`, { field: `${field}.value`, code: "INVALID_VALUE_FOR_HANDLE_TRANSLATION" });
    const digest = t.translatableContentDigest;
    if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) {
      throw new UserError(400, `${field}.translatableContentDigest must be the digest of the source text`, { field: `${field}.translatableContentDigest`, code: "INVALID_TRANSLATABLE_CONTENT" });
    }
    return { key, value: t.value, translatableContentDigest: digest };
  });
  return { locale, marketId, translations: entries };
}

export function removeInput(raw: Record<string, unknown>): RemoveInput {
  const locale = localeInput(raw.locale);
  const marketId = marketInput(raw.marketId);
  const keys = [...new Set(listInput(raw.keys, "keys").map((k, i) => keyInput(k, `keys[${i}]`)))];
  return { locale, marketId, keys };
}

/** The shop's default locale, the language its source content is written in: its primary market's default language. */
export function primaryLocale(markets: readonly Market[]): string {
  const primary = markets.find((m) => m.isPrimary) ?? markets[0];
  return canonicalLocale(primary?.defaultLanguage ?? "EN") ?? "en";
}

/** The shop's default locale and the locales each of its markets publishes. */
async function shopLocales(db: Queryable, orgId: string) {
  const markets = await readMarkets(db, orgId);
  return {
    primary: primaryLocale(markets),
    byMarket: new Map(markets.map((m) => [m.id, new Set(m.languages.map(canonicalLocale).filter((l): l is string => l !== null))])),
  };
}

/** A locale a merchant may translate into: not the shop's default, and one of the shop's markets (or the given market) publishes it. */
async function requireLocale(db: Queryable, orgId: string, locale: string, marketId: string | null) {
  const shop = await shopLocales(db, orgId);
  if (marketId && !shop.byMarket.has(marketId)) throw new UserError(404, "Market not found", { field: "marketId", code: "MARKET_DOES_NOT_EXIST" });
  if (locale === shop.primary) throw new UserError(400, `${locale} is the shop's default language: edit the resource itself`, { field: "locale", code: "INVALID_LOCALE_FOR_SHOP" });
  const published = marketId ? shop.byMarket.get(marketId)!.has(locale) : [...shop.byMarket.values()].some((set) => set.has(locale));
  if (!published) {
    throw new UserError(400, `${locale} is not a language of ${marketId ? "this market" : "any of the shop's markets"}: add it in Settings > Languages first`, { field: "locale", code: marketId ? "INVALID_MARKET_LOCALIZABLE_CONTENT" : "INVALID_LOCALE_FOR_SHOP" });
  }
}

async function requireResource(db: Queryable, orgId: string, type: TranslatableResourceType, id: string): Promise<SourceResource> {
  const source = UUID.test(id) ? await translatableContent(db, orgId, type, id.toLowerCase()) : null;
  if (!source) throw new UserError(404, "Resource not found", { field: "resourceId", code: "RESOURCE_NOT_FOUND" });
  return source;
}

async function translationsOf(db: Queryable, orgId: string, source: SourceResource, locale: string, marketId: string | null): Promise<TranslationView[]> {
  const rows = await db.select().from(translations).where(and(
    eq(translations.orgId, orgId), eq(translations.resourceType, source.resourceType), eq(translations.resourceId, source.resourceId),
    eq(translations.locale, locale), sameMarket(marketId),
  )).orderBy(translations.key);
  return translationViews(source, rows);
}

/**
 * translationsRegister for one resource and locale (cm.translation.upsert). Each translation names the digest of the source it translates; a digest
 * that is not the source's current one is refused (INVALID_TRANSLATABLE_CONTENT), so a translation of an older source cannot be saved as current.
 * Writing the same translation again changes nothing but its time.
 */
export async function registerTranslations(tx: Tx, orgId: string, resourceType: TranslatableResourceType, resourceId: string, input: RegisterInput) {
  const source = await requireResource(tx, orgId, resourceType, resourceId);
  await requireLocale(tx, orgId, input.locale, input.marketId);
  const fields = new Map(source.content.map((c) => [c.key, c]));
  const profiles = new Map(RESOURCES[resourceType].fields.filter((f) => f.profile).map((f) => [f.key, f.profile!]));
  const rows = input.translations.map((t, i) => {
    const field = fields.get(t.key);
    if (!field) throw new UserError(400, `${t.key} is not a translatable field of this ${resourceType}`, { field: `translations[${i}].key`, code: "INVALID_KEY_FOR_MODEL" });
    if (field.digest !== t.translatableContentDigest) {
      throw new UserError(409, `The source text of ${t.key} changed since it was read: read it again and translate the current text`, { field: `translations[${i}].translatableContentDigest`, code: "INVALID_TRANSLATABLE_CONTENT" });
    }
    const profile = profiles.get(t.key);
    let value = profile ? sanitizeRichText(t.value, profile, `translations[${i}].value`) : t.value.trim();
    if (source.metafieldType) {
      try { value = normalizeValue(source.metafieldType, value); }
      catch (cause) {
        if (!(cause instanceof WriteError)) throw cause;
        throw new UserError(400, cause.message, { field: `translations[${i}].value`, code: "INVALID" });
      }
    }
    if (value === "") throw new UserError(400, `translations[${i}].value must not be blank: remove the translation instead`, { field: `translations[${i}].value`, code: "BLANK" });
    if (value.length > 524_288) throw new UserError(400, `translations[${i}].value is too long`, { field: `translations[${i}].value`, code: "TOO_LONG" });
    return sql`(${orgId}::uuid, ${randomUUIDv7()}::uuid, ${resourceType}, ${source.resourceId}::uuid, ${input.locale}, ${input.marketId}::uuid, ${t.key}, ${value}, ${field.digest}, false, now())`;
  });
  await tx.execute(sql`
    insert into base.cm__translations as t (org_id, id, resource_type, resource_id, locale, market_id, key, value, source_digest, outdated, updated_at)
    values ${sql.join(rows, sql`, `)}
    on conflict (org_id, resource_type, resource_id, locale, coalesce(market_id, '00000000-0000-0000-0000-000000000000'::uuid), key)
    do update set value = excluded.value, source_digest = excluded.source_digest, outdated = false, updated_at = excluded.updated_at
    where (t.value, t.source_digest, t.outdated) is distinct from (excluded.value, excluded.source_digest, false)`);
  return { resourceType, resourceId: source.resourceId, locale: input.locale, marketId: input.marketId, translations: await translationsOf(tx, orgId, source, input.locale, input.marketId) };
}

/** translationsRemove for one resource, locale and market (cm.translation.delete). Keys with no translation are skipped. */
export async function removeTranslations(tx: Tx, orgId: string, resourceType: TranslatableResourceType, resourceId: string, input: RemoveInput, includeRemoved = false) {
  if (!UUID.test(resourceId)) throw new UserError(404, "Resource not found", { field: "resourceId", code: "RESOURCE_NOT_FOUND" });
  const source = includeRemoved || resourceType === "metafield" ? await requireResource(tx, orgId, resourceType, resourceId) : null;
  const removal = tx.delete(translations).where(and(
    eq(translations.orgId, orgId), eq(translations.resourceType, resourceType), eq(translations.resourceId, resourceId.toLowerCase()),
    eq(translations.locale, input.locale), sameMarket(input.marketId), inArray(translations.key, input.keys),
  ));
  const target = { resourceType, resourceId: resourceId.toLowerCase(), locale: input.locale, marketId: input.marketId };
  if (!source || !includeRemoved) {
    const removed = await removal.returning({ key: translations.key });
    return { ...target, removedKeys: removed.map((r) => r.key).sort() };
  }
  const removed = (await removal.returning()).sort((a, b) => a.key.localeCompare(b.key));
  return { ...target, removedKeys: removed.map((r) => r.key), translations: translationViews(source, removed) };
}

// ---- reads for the Storefront API ----------------------------------------------------------------

/**
 * The translated values of many resources in one locale, one statement: by `type:id`, then key. A row of `marketId` wins over the locale-wide one.
 * Uses cm__translations_locale_ix (org_id, locale, resource_type, resource_id).
 */
export async function readOverlay(db: Queryable, orgId: string, locale: string, marketId: string | null, keys: readonly string[]): Promise<Map<string, Map<string, string>>> {
  const out = new Map<string, Map<string, string>>();
  if (!keys.length) return out;
  const types = [...new Set(keys.map((k) => k.slice(0, k.indexOf(":"))))].filter(isResourceType);
  const ids = [...new Set(keys.map((k) => k.slice(k.indexOf(":") + 1)))];
  const rows = await db.select({
    type: translations.resourceType, id: translations.resourceId, key: translations.key, value: translations.value, marketId: translations.marketId,
    metafieldType: types.includes("metafield") ? publicMetafieldType : sql<null>`null`,
  })
    .from(translations)
    .where(and(
      eq(translations.orgId, orgId), eq(translations.locale, locale), inArray(translations.resourceType, types), inArray(translations.resourceId, ids),
      marketId ? or(isNull(translations.marketId), eq(translations.marketId, marketId)) : isNull(translations.marketId),
    ));
  for (const r of rows) {
    if (r.type === "metafield" && !validMetafieldTranslation(r.metafieldType, r.value)) continue;
    const k = `${r.type}:${r.id}`;
    let fields = out.get(k);
    if (!fields) out.set(k, (fields = new Map()));
    if (r.marketId || !fields.has(r.key)) fields.set(r.key, r.value);
  }
  return out;
}

