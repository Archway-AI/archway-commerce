// Search merchandising (db/0891): synonym groups and product boosts for the Storefront `search` and `predictiveSearch` fields.
//
//   GET    /admin/v1/orgs/:orgId/search/synonyms        the groups, oldest first
//   POST   /admin/v1/orgs/:orgId/search/synonyms        cm.search.synonym_create   { name?, terms, enabled? }
//   PATCH  /admin/v1/orgs/:orgId/search/synonyms/:id    cm.search.synonym_update   { name?, terms?, enabled? }
//   DELETE /admin/v1/orgs/:orgId/search/synonyms/:id    cm.search.synonym_delete
//   GET    /admin/v1/orgs/:orgId/search/boosts          the rules, oldest first, with the title and status of each pinned product
//   POST   /admin/v1/orgs/:orgId/search/boosts          cm.search.boost_upsert     { query, productIds, enabled? }: one rule per normalized query
//   DELETE /admin/v1/orgs/:orgId/search/boosts/:id      cm.search.boost_delete
//
// A query is normalized as the Storefront reads it: trimmed, whitespace collapsed, lower-cased. A synonym group applies where one of its terms is the
// run of words (the longest wins) at some place in the query: that run then matches any term of the group. A boost rule applies when its query is the
// whole normalized query of a relevance-sorted search: its products then come first, in its order. Both only choose among products the Storefront
// already shows (active, published), under the filters of the search; a pinned draft is never listed (port.searchConditions, port.listOrder).
import { randomUUIDv7 } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Hono } from "hono";
import { assertKnownKeys, object, UserError, uuid, WriteError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import type { Write } from "../content/executors.ts";
import type { Queryable, Tx } from "../db/client.ts";
import type { Executors } from "../governance/run.ts";
import { searchTokens } from "./port.ts";

export const MAX_SYNONYM_GROUPS = 250;
export const MAX_BOOST_RULES = 250;
export const MIN_TERMS = 2;
export const MAX_TERMS = 20;
export const MAX_TERM_CHARS = 64;
export const MAX_NAME_CHARS = 120;
export const MAX_QUERY_CHARS = 128;
export const MAX_PINS = 20;
/** The most synonym groups one query reads: a bound on how far a search is widened. */
const MAX_APPLIED_GROUPS = 20;

/** Trim, collapse whitespace, lower-case: the form a query, a term and a boost rule's query are compared in. */
export const normalizeQuery = (text: string): string => text.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

// ---- input ------------------------------------------------------------------------------------

const bad = (field: string, message: string) => new UserError(400, message, { field });

function parseTerms(value: unknown): string[] {
  if (!Array.isArray(value)) throw bad("terms", "terms must be an array of words or phrases");
  const terms: string[] = [];
  for (const [i, raw] of value.entries()) {
    if (typeof raw !== "string" || raw.includes("\0")) throw bad(`terms[${i}]`, `terms[${i}] must be text`);
    const term = normalizeQuery(raw);
    if (!term) throw bad(`terms[${i}]`, `terms[${i}] must not be empty`);
    if (term.length > MAX_TERM_CHARS) throw bad(`terms[${i}]`, `terms[${i}] must be at most ${MAX_TERM_CHARS} characters`);
    if (!searchTokens(term).length) throw bad(`terms[${i}]`, `terms[${i}] must hold a letter or a digit`);
    if (!terms.includes(term)) terms.push(term);
  }
  if (terms.length < MIN_TERMS || terms.length > MAX_TERMS) throw bad("terms", `a group needs ${MIN_TERMS} to ${MAX_TERMS} different terms`);
  return terms;
}

function parseName(value: unknown): string {
  if (typeof value !== "string" || value.includes("\0")) throw bad("name", "name must be text");
  const name = value.trim().replace(/\s+/g, " ");
  if (!name || name.length > MAX_NAME_CHARS) throw bad("name", `name must be 1 to ${MAX_NAME_CHARS} characters`);
  return name;
}

function parseEnabled(value: unknown): boolean {
  if (typeof value !== "boolean") throw bad("enabled", "enabled must be true or false");
  return value;
}

export type SynonymInput = { name?: string; terms?: string[]; enabled?: boolean };

/** A group (POST: terms required) or the fields of it that change (PATCH). */
export function synonymInput(body: Record<string, unknown>, whole: boolean): SynonymInput {
  assertKnownKeys(body, ["name", "terms", "enabled"]);
  if (whole && body.terms === undefined) throw bad("terms", "terms is required");
  const out: SynonymInput = {};
  if (body.terms !== undefined) out.terms = parseTerms(body.terms);
  if (body.name !== undefined) out.name = parseName(body.name);
  if (body.enabled !== undefined) out.enabled = parseEnabled(body.enabled);
  if (!whole && !Object.keys(out).length) throw bad("body", "Nothing to change: give name, terms or enabled");
  return out;
}

export type BoostInput = { query: string; productIds: string[]; enabled: boolean };

export function boostInput(body: Record<string, unknown>): BoostInput {
  assertKnownKeys(body, ["query", "productIds", "enabled"]);
  if (typeof body.query !== "string" || body.query.includes("\0")) throw bad("query", "query must be text");
  const query = normalizeQuery(body.query);
  if (!query || query.length > MAX_QUERY_CHARS) throw bad("query", `query must be 1 to ${MAX_QUERY_CHARS} characters`);
  if (!searchTokens(query).length) throw bad("query", "query must hold a letter or a digit");
  if (!Array.isArray(body.productIds)) throw bad("productIds", "productIds must be an array of product ids");
  const productIds: string[] = [];
  for (const [i, raw] of body.productIds.entries()) {
    const id = uuid(raw, `productIds[${i}]`);
    if (!productIds.includes(id)) productIds.push(id);
  }
  if (productIds.length < 1 || productIds.length > MAX_PINS) throw bad("productIds", `a rule pins 1 to ${MAX_PINS} different products`);
  return { query, productIds, enabled: body.enabled === undefined ? true : parseEnabled(body.enabled) };
}

// ---- the rules a search reads ---------------------------------------------------------------------

/** The enabled rules of a shop: each synonym group's normalized terms, and each boost rule's products by its normalized query. */
export type SearchRules = { synonyms: string[][]; boosts: Map<string, string[]> };

/** One statement; a shop with no rules reads no rows, and the search then does exactly what it did before. */
export async function loadSearchRules(db: Queryable, orgId: string): Promise<SearchRules> {
  // Ordered by creation, then id, so the groups kept under MAX_APPLIED_GROUPS never change between requests.
  const { rows } = await db.execute<{ kind: "s" | "b"; terms: string[] | null; query: string | null; product_ids: string[] | null }>(sql`
    select kind, terms, query, product_ids from (
      select 's' as kind, s.terms::text[] as terms, null::text as query, null::text[] as product_ids, s.created_at, s.id
        from base.cm__search_synonyms s where s.org_id = ${orgId} and s.enabled
      union all
      select 'b', null::text[], b.query_normalized, b.product_ids::text[], b.created_at, b.id
        from base.cm__search_boosts b where b.org_id = ${orgId} and b.enabled
    ) r order by created_at, id`);
  const rules: SearchRules = { synonyms: [], boosts: new Map() };
  for (const r of rows) {
    if (r.kind === "s" && r.terms) rules.synonyms.push(r.terms);
    else if (r.query && r.product_ids) rules.boosts.set(r.query, r.product_ids);
  }
  return rules;
}

/** What the rules do to one search: the synonym groups its words fall in, and the products pinned for its query (a relevance-sorted search only). */
export function applyRules(rules: SearchRules, query: string | null | undefined, relevance: boolean): { expansion?: string[][]; pins?: string[] } {
  if (!rules.synonyms.length && !rules.boosts.size) return {};
  const normalized = normalizeQuery(query ?? "");
  const words = searchTokens(normalized);
  if (!words.length) return {};
  const holds = (term: string) => {
    const t = searchTokens(term);
    for (let i = 0; i + t.length <= words.length; i++) if (t.length > 0 && t.every((w, k) => words[i + k] === w)) return true;
    return false;
  };
  const expansion = rules.synonyms.filter((terms) => terms.some(holds)).slice(0, MAX_APPLIED_GROUPS);
  const pins = relevance ? rules.boosts.get(normalized) : undefined;
  return { ...(expansion.length ? { expansion } : {}), ...(pins?.length ? { pins } : {}) };
}

// ---- store ---------------------------------------------------------------------------------------

export type SynonymView = { id: string; name: string; terms: string[]; enabled: boolean; createdAt: string; updatedAt: string };
export type BoostView = { id: string; query: string; productIds: string[]; enabled: boolean; createdAt: string; updatedAt: string };
type SynonymRow = { id: string; name: string; terms: string[]; enabled: boolean; created_at: Date | string; updated_at: Date | string };
type BoostRow = { id: string; query_normalized: string; product_ids: string[]; enabled: boolean; created_at: Date | string; updated_at: Date | string };
const iso = (d: Date | string) => new Date(d).toISOString();
const synonymView = (r: SynonymRow): SynonymView => ({ id: r.id, name: r.name, terms: r.terms, enabled: r.enabled, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at) });
const boostView = (r: BoostRow): BoostView => ({ id: r.id, query: r.query_normalized, productIds: r.product_ids, enabled: r.enabled, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at) });
const textArray = (items: string[]) => sql`${`{${items.map((s) => `"${s.replace(/(["\\])/g, "\\$1")}"`).join(",")}}`}::text[]`;
const uuidArray = (ids: string[]) => sql`${`{${ids.join(",")}}`}::uuid[]`;

/** Serializes the writes that count a shop's rules, so two at the cap cannot both pass it. */
const lockRules = (tx: Tx, orgId: string, kind: "synonyms" | "boosts") =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`search_${kind}:${orgId}`}, 0))`);

export async function listSynonyms(db: Queryable, orgId: string) {
  const { rows } = await db.execute<SynonymRow>(sql`
    select id, name, terms::text[] as terms, enabled, created_at, updated_at from base.cm__search_synonyms
    where org_id = ${orgId} order by created_at, id`);
  return { synonyms: rows.map(synonymView), limit: MAX_SYNONYM_GROUPS };
}

export async function createSynonym(tx: Tx, orgId: string, input: SynonymInput): Promise<SynonymView> {
  await lockRules(tx, orgId, "synonyms");
  const [{ n }] = (await tx.execute<{ n: string }>(sql`select count(*) as n from base.cm__search_synonyms where org_id = ${orgId}`)).rows;
  if (Number(n) >= MAX_SYNONYM_GROUPS) throw new UserError(422, `A shop has at most ${MAX_SYNONYM_GROUPS} synonym groups`, { field: "terms", code: "LIMIT_REACHED" });
  const terms = input.terms!;
  const { rows } = await tx.execute<SynonymRow>(sql`
    insert into base.cm__search_synonyms (org_id, id, name, terms, enabled)
    values (${orgId}, ${randomUUIDv7()}, ${input.name ?? terms.slice(0, 3).join(" / ").slice(0, MAX_NAME_CHARS)}, ${textArray(terms)}, ${input.enabled ?? true})
    returning id, name, terms::text[] as terms, enabled, created_at, updated_at`);
  return synonymView(rows[0]);
}

export async function updateSynonym(tx: Tx, orgId: string, id: string, input: SynonymInput): Promise<SynonymView> {
  const { rows } = await tx.execute<SynonymRow>(sql`
    update base.cm__search_synonyms set
      name = coalesce(${input.name ?? null}::text, name),
      terms = coalesce(${input.terms ? textArray(input.terms) : sql`null::text[]`}, terms),
      enabled = coalesce(${input.enabled ?? null}::boolean, enabled),
      updated_at = now()
    where org_id = ${orgId} and id = ${id}
    returning id, name, terms::text[] as terms, enabled, created_at, updated_at`);
  if (!rows[0]) throw new WriteError(404, "Synonym group not found");
  return synonymView(rows[0]);
}

export async function deleteSynonym(tx: Tx, orgId: string, id: string) {
  const { rows } = await tx.execute<{ id: string }>(sql`delete from base.cm__search_synonyms where org_id = ${orgId} and id = ${id} returning id`);
  if (!rows[0]) throw new WriteError(404, "Synonym group not found");
  return { id, deleted: true };
}

export async function listBoosts(db: Queryable, orgId: string) {
  const { rows } = await db.execute<BoostRow>(sql`
    select id, query_normalized, product_ids::text[] as product_ids, enabled, created_at, updated_at from base.cm__search_boosts
    where org_id = ${orgId} order by created_at, id`);
  const ids = [...new Set(rows.flatMap((r) => r.product_ids))];
  const found = ids.length
    ? (await db.execute<{ id: string; title: string; handle: string; status: string }>(sql`
        select id, title, handle, status from base.cm__products where org_id = ${orgId} and id = any (${uuidArray(ids)})`)).rows
    : [];
  const byId = new Map(found.map((p) => [p.id, p]));
  return {
    boosts: rows.map((r) => ({ ...boostView(r), products: r.product_ids.map((id) => byId.get(id) ?? { id, title: null, handle: null, status: "deleted" }) })),
    limit: MAX_BOOST_RULES,
  };
}

/** One rule per normalized query: a second write for the same query replaces its products and switch. Every product must be this shop's. */
export async function upsertBoost(tx: Tx, orgId: string, input: BoostInput): Promise<BoostView> {
  await lockRules(tx, orgId, "boosts");
  const owned = (await tx.execute<{ id: string }>(sql`select id from base.cm__products where org_id = ${orgId} and id = any (${uuidArray(input.productIds)})`)).rows;
  const missing = input.productIds.filter((id) => !owned.some((p) => p.id === id));
  if (missing.length) throw new UserError(422, `Not products of this shop: ${missing.join(", ")}`, { field: "productIds", code: "NOT_FOUND" });
  const [{ taken, n }] = (await tx.execute<{ taken: boolean; n: string }>(sql`
    select exists (select 1 from base.cm__search_boosts where org_id = ${orgId} and query_normalized = ${input.query}) as taken,
      (select count(*) from base.cm__search_boosts where org_id = ${orgId}) as n`)).rows;
  if (!taken && Number(n) >= MAX_BOOST_RULES) throw new UserError(422, `A shop has at most ${MAX_BOOST_RULES} boost rules`, { field: "query", code: "LIMIT_REACHED" });
  const { rows } = await tx.execute<BoostRow>(sql`
    insert into base.cm__search_boosts (org_id, id, query_normalized, product_ids, enabled)
    values (${orgId}, ${randomUUIDv7()}, ${input.query}, ${uuidArray(input.productIds)}, ${input.enabled})
    on conflict (org_id, query_normalized) do update set product_ids = excluded.product_ids, enabled = excluded.enabled, updated_at = now()
    returning id, query_normalized, product_ids::text[] as product_ids, enabled, created_at, updated_at`);
  return boostView(rows[0]);
}

export async function deleteBoost(tx: Tx, orgId: string, id: string) {
  const { rows } = await tx.execute<{ id: string }>(sql`delete from base.cm__search_boosts where org_id = ${orgId} and id = ${id} returning id`);
  if (!rows[0]) throw new WriteError(404, "Boost rule not found");
  return { id, deleted: true };
}

// ---- governed Admin routes ---------------------------------------------------------------------------

const bodyOf = (p: Record<string, unknown>) => object(p.body ?? {}, "body");

export const searchMerchandisingExecutors = (write: Write): Executors => ({
  "cm.search.synonym_create": write(201, (tx, orgId, p) => createSynonym(tx, orgId, synonymInput(bodyOf(p), true))),
  "cm.search.synonym_update": write(200, (tx, orgId, p) => updateSynonym(tx, orgId, p.id as string, synonymInput(bodyOf(p), false))),
  "cm.search.synonym_delete": write(200, (tx, orgId, p) => deleteSynonym(tx, orgId, p.id as string)),
  "cm.search.boost_upsert": write(200, (tx, orgId, p) => upsertBoost(tx, orgId, boostInput(bodyOf(p)))),
  "cm.search.boost_delete": write(200, (tx, orgId, p) => deleteBoost(tx, orgId, p.id as string)),
});

export function registerSearchMerchandisingRoutes(app: Hono, kit: AdminKit): void {
  const { org, read, write, id } = kit;
  const synonyms = `${org}/search/synonyms`, boosts = `${org}/search/boosts`;
  // Each planner parses the body first, so a mistake is a 400 before anything is stored or waits for approval.
  app.get(synonyms, read((db, orgId) => listSynonyms(db, orgId)));
  app.post(synonyms, write("cm.search.synonym_create", async (_o, body) => { synonymInput(body, true); return { body }; }));
  app.patch(`${synonyms}/:id`, write("cm.search.synonym_update", async (_o, body, c) => { synonymInput(body, false); return { id: id(c, "id"), body }; }));
  app.delete(`${synonyms}/:id`, write("cm.search.synonym_delete", async (_o, _b, c) => ({ id: id(c, "id") })));
  app.get(boosts, read((db, orgId) => listBoosts(db, orgId)));
  app.post(boosts, write("cm.search.boost_upsert", async (_o, body) => { boostInput(body); return { body }; }));
  app.delete(`${boosts}/:id`, write("cm.search.boost_delete", async (_o, _b, c) => ({ id: id(c, "id") })));
}
