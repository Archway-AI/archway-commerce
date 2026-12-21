// The writes behind the storefront filter settings: replacing the list, and adding the usual filters that are not set yet.
// Both run as the executor of `cm.filter.configure` (src/content/executors.ts). The route's planner reads the request with `filterRows` first,
// so a request the route would refuse is refused before governance is asked.
import { createHash } from "node:crypto";
import { asc, eq, sql } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { array, bool, nullableStr, object, str } from "../content/input.ts";
import * as cm from "../db/schema.ts";
import { defaultLabel, parseFilterKey } from "./facets.ts";

export const MAX_FILTERS = 25;
/** Metafield types a filter can list values of (Shopify: text, boolean, number; a list of text counts item by item). */
const FILTERABLE = new Set(["single_line_text_field", "boolean", "number_integer", "number_decimal", "list.single_line_text_field"]);
const OPTION_DEFAULT_MAX = 5;
const t = cm.filterSettings;

export type FilterRow = { key: string; label: string; enabled: boolean; position: number };
type ListedFilter = { key: string; label: string | null; position: number; enabled: boolean };

/** The list as GET /filters/settings shows it, in its order. */
export async function listFilters(db: Queryable, orgId: string): Promise<ListedFilter[]> {
  const rows = await db.select().from(t).where(eq(t.orgId, orgId)).orderBy(asc(t.position), asc(t.key));
  return rows.map((r) => ({ key: r.key, label: r.label, position: r.position, enabled: r.enabled }));
}

/**
 * A hash of exactly what GET /filters/settings shows, in its order. The list has no version column, so this is what a caller hands back as
 * `expectedDigest` to say which list it read. An empty list has a digest too. The same list always has the same one.
 */
export const filtersDigest = (rows: readonly ListedFilter[]): string =>
  createHash("sha256").update(JSON.stringify(rows.map((r) => [r.key, r.label, r.position, r.enabled]))).digest("hex");

/** The digest a caller read, or undefined when it sent none. */
export function expectedDigestOf(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw new WriteError(400, "expectedDigest must be the digest you read from GET /filters/settings");
  return value;
}

/**
 * Takes the lock every writer of the list takes, then checks the digest the caller read against the list as it is now. The shop's row is not enough:
 * an empty list has no rows to lock, and Add default filters inserts rows a replace never saw. The lock is held to the end of the transaction.
 */
async function lockAndCheck(tx: Tx, orgId: string, expected: string | undefined) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${orgId}:filter-settings`}, 0))`);
  if (expected === undefined) return;
  if (filtersDigest(await listFilters(tx, orgId)) !== expected) {
    throw new WriteError(409, "Version conflict. The storefront filters changed since this was requested. Reload the list to see the current one");
  }
}

/** Reads a replace request into the rows it would write, or throws the 400 the caller earned. The array order is the display order. */
export async function filterRows(db: Queryable, orgId: string, body: Record<string, unknown>): Promise<FilterRow[]> {
  const list = array(body.filters, "filters", MAX_FILTERS);
  if (!list) throw new WriteError(400, "filters is required: an array of { key, label?, enabled? }");
  const seen = new Set<string>();
  const rows: FilterRow[] = [];
  const defs = await db.select().from(cm.metafieldDefinitions).where(eq(cm.metafieldDefinitions.orgId, orgId));
  for (const [i, raw] of list.entries()) {
    const item = object(raw, `filters[${i}]`);
    const key = str(item.key, `filters[${i}].key`, { max: 300 });
    const parsed = parseFilterKey(key);
    if (!parsed) throw new WriteError(400, `filters[${i}].key "${key}" is not a filter. Use availability, price, product_type, vendor, tag, category, option:<name>, metafield:<namespace>.<key> or variant_metafield:<namespace>.<key>`);
    if (seen.has(key.toLowerCase())) throw new WriteError(400, `filters[${i}].key "${key}" is listed twice`);
    seen.add(key.toLowerCase());
    let label = nullableStr(item.label, `filters[${i}].label`, { max: 100 }) ?? null;
    if (parsed.kind === "metafield" || parsed.kind === "variant_metafield") {
      const owner = parsed.kind === "metafield" ? "PRODUCT" : "PRODUCTVARIANT";
      const def = defs.find((d) => d.ownerType === owner && d.namespace === parsed.namespace && d.key === parsed.key);
      if (!def) throw new WriteError(400, `filters[${i}]: there is no ${owner.toLowerCase()} metafield definition ${parsed.namespace}.${parsed.key}`);
      if (!FILTERABLE.has(def.type)) throw new WriteError(400, `filters[${i}]: a ${def.type} metafield cannot be a filter. Use text, boolean or number types`);
      label ??= def.name;
    }
    rows.push({ key, label: label ?? defaultLabel(parsed), enabled: bool(item.enabled, `filters[${i}].enabled`) ?? true, position: i });
  }
  return rows;
}

/** Replaces the whole list. */
export async function replaceFilters(tx: Tx, orgId: string, body: Record<string, unknown>, expectedDigest?: string) {
  const rows = await filterRows(tx, orgId, body);
  await lockAndCheck(tx, orgId, expectedDigest);
  await tx.delete(t).where(eq(t.orgId, orgId));
  if (rows.length) await tx.insert(t).values(rows.map((r) => ({ orgId, ...r })));
  return { filters: rows, digest: filtersDigest(await listFilters(tx, orgId)) };
}

/** Adds availability, price, type, vendor, tag, and the shop's most used option names, for the ones not set yet. */
export async function addDefaultFilters(tx: Tx, orgId: string, expectedDigest?: string) {
  await lockAndCheck(tx, orgId, expectedDigest);
  const existing = await tx.select({ key: t.key, position: t.position }).from(t).where(eq(t.orgId, orgId));
  const have = new Set(existing.map((r) => r.key.toLowerCase()));
  const options = await tx.execute<{ name: string }>(sql`
    select min(o.name) as name from base.cm__product_options o where o.org_id = ${orgId}
    group by lower(o.name) order by count(*) desc, lower(o.name) limit ${OPTION_DEFAULT_MAX}`);
  const wanted = ["availability", "price", "product_type", "vendor", "tag", ...options.rows.map((r) => `option:${r.name}`)].filter((k) => !have.has(k.toLowerCase()));
  let position = existing.reduce((m, r) => Math.max(m, r.position + 1), 0);
  const room = Math.max(0, MAX_FILTERS - existing.length);
  const rows = wanted.slice(0, room).map((key) => ({ orgId, key, position: position++, label: defaultLabel(parseFilterKey(key)!), enabled: true }));
  if (rows.length) await tx.insert(t).values(rows);
  return { added: rows.map((r) => r.key), digest: filtersDigest(await listFilters(tx, orgId)) };
}
