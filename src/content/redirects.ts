// URL redirects: an old path and where it goes. Storefront `urlRedirects(query: "path:/old")` is the lookup a storefront runs on a 404.
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, gte, ilike, inArray, lt, ne, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { Queryable, Tx } from "../db/client.ts";
import * as cm from "../db/schema.ts";
import { allocateLegacyIds, requireVersion, summary } from "../admin/catalog.ts";
import type { Actor } from "../governance/port.ts";
import { expectedVersion, object, uuid, WriteError } from "../admin/input.ts";
import { gid, inboundGid } from "../format.ts";
import { str } from "./input.ts";
import { parseRedirectCsv } from "./redirect-csv.ts";
import { shopSettings } from "../shop/settings.ts";
import { queueContentEvent } from "./common.ts";

export type Redirect = { id: string; legacyId: string; path: string; target: string; createdAt: Date };
type Row = typeof cm.urlRedirects.$inferSelect;
const toRedirect = (r: Row): Redirect => ({ id: r.id, legacyId: String(r.legacyId), path: r.path, target: r.target, createdAt: r.createdAt });

const escapeLike = (s: string) => s.replace(/[\\%_]/g, "\\$&");

/**
 * Shopify's search syntax for redirects: `path:/old` and `target:/new` match the whole value (a path is compared without regard to case),
 * `id:123` one redirect, any other word is found inside either. Terms are ANDed.
 */
export async function readRedirects(db: Queryable, orgId: string, query: string | null | undefined): Promise<Redirect[]> {
  const t = cm.urlRedirects;
  const where: (SQL | undefined)[] = [eq(t.orgId, orgId)];
  for (const m of (query ?? "").matchAll(/(?:(\w+):)?("[^"]*"|\S+)/g)) {
    const value = m[2].replace(/^"|"$/g, "");
    if (m[1] === "path") where.push(sql`lower(${t.path}) = lower(${value})`);
    else if (m[1] === "target") where.push(sql`lower(${t.target}) = lower(${value})`);
    else if (m[1] === "id") where.push(sql`${t.legacyId}::text = ${inboundGid(value).replace(/^gid:\/\/shopify\/UrlRedirect\//, "")}`);
    else where.push(or(ilike(t.path, `%${escapeLike(value)}%`), ilike(t.target, `%${escapeLike(value)}%`)));
  }
  const rows = await db.select().from(t).where(and(...where)).orderBy(asc(t.legacyId));
  return rows.map(toRedirect);
}

type RedirectListQuery = { q?: string; id?: string; limit?: string; after?: string; createdFrom?: string; createdTo?: string };

function utcDay(value: string, field: string): Date {
  const date = new Date(value + "T00:00:00.000Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new WriteError(400, `${field} must be a date in YYYY-MM-DD format`);
  }
  return date;
}

export async function listRedirectPage(db: Queryable, orgId: string, query: RedirectListQuery) {
  const t = cm.urlRedirects;
  // m1/v1 capped Number(limit) at 1000, and a negative or non-numeric limit dropped the LIMIT clause, so it listed every redirect.
  // A fraction failed in Postgres there (500); here it is a 400.
  const requested = Math.min(1000, Number(query.limit ?? 250));
  const limit = requested >= 0 ? requested : null;
  if (limit !== null && !Number.isInteger(limit)) throw new WriteError(400, "limit must be a whole number");
  if (query.after && (!/^\d{1,19}$/.test(query.after) || BigInt(query.after) > 9223372036854775807n)) throw new WriteError(400, "Invalid redirect cursor");
  const from = query.createdFrom ? utcDay(query.createdFrom, "createdFrom") : undefined;
  const through = query.createdTo ? utcDay(query.createdTo, "createdTo") : undefined;
  if (from && through && from > through) throw new WriteError(400, "The start date must be on or before the end date");
  const id = query.id ? uuid(query.id, "id") : undefined;
  if (limit === 0) return { redirects: [], nextCursor: null };
  const pattern = query.q && `%${escapeLike(query.q)}%`;
  const select = db.select().from(t).where(and(
    eq(t.orgId, orgId),
    id ? eq(t.id, id) : undefined,
    query.after ? sql`${t.legacyId} > ${query.after}` : undefined,
    pattern ? or(ilike(t.path, pattern), ilike(t.target, pattern)) : undefined,
    from ? gte(t.createdAt, from) : undefined,
    through ? lt(t.createdAt, new Date(through.getTime() + 86_400_000)) : undefined,
  )).orderBy(asc(t.legacyId)).$dynamic();
  const rows = await (limit === null ? select : select.limit(limit + 1));
  const page = limit === null ? rows : rows.slice(0, limit);
  const hosts = storefrontHosts(orgId);
  return {
    redirects: page.map((r) => ({ ...toRedirect(r), gid: gid("UrlRedirect", r.legacyId), version: r.version, warning: redirectWarning(r.path, r.target, hosts) })),
    nextCursor: limit !== null && rows.length > limit ? String(page[limit - 1].legacyId) : null,
  };
}

function storefrontHosts(orgId: string) {
  const urls = shopSettings(orgId).urls;
  const hosts = new Set<string>();
  for (const value of [urls.storefrontOrigin, urls.storefrontUrl, urls.shopDomain]) {
    if (!value) continue;
    const parsed = URL.parse(value.includes("://") ? value : "https://" + value);
    if (parsed) hosts.add(parsed.host.toLowerCase());
  }
  return hosts;
}

const relativeBase = "https://store.invalid";
const LIQUID_TAG = /\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}/;
const LIQUID_TAGS = new RegExp(LIQUID_TAG.source, "g");

function decodePercentRuns(value: string, decode: (seq: string) => string): string {
  return value.replace(/(?:%[0-9a-f]{2})+/gi, (seq) => {
    const bytes = seq.match(/%[0-9a-f]{2}/gi)!;
    let out = "";
    for (let i = 0; i < bytes.length;) {
      let decoded: string | null = null;
      for (let len = 1; len <= 4 && i + len <= bytes.length; len++) {
        try { decoded = decode(bytes.slice(i, i + len).join("")); i += len; break; }
        catch {}
      }
      out += decoded ?? bytes[i++];
    }
    return out;
  });
}

function localPath(target: string, hosts: Set<string>): string | null {
  const relative = target.startsWith("/") && !target.startsWith("//") && !target.startsWith("/\\");
  const url = URL.parse(target, relativeBase);
  if (!url) return null;
  if (!((relative && url.origin === relativeBase) || hosts.has(url.host.toLowerCase()))) return null;
  return decodePercentRuns(url.pathname + url.search, decodeURI).toLowerCase();
}

function htmlAlias(path: string): string {
  const query = path.indexOf("?");
  const pathname = query === -1 ? path : path.slice(0, query);
  const alias = pathname.endsWith(".html") ? pathname.slice(0, -5) : pathname + ".html";
  return alias + (query === -1 ? "" : path.slice(query));
}

function addTarget(graph: Map<string, string[]>, key: string, target: string) {
  const list = graph.get(key);
  if (list) list.push(target);
  else graph.set(key, [target]);
}

type Level = "error" | "warning";
type Fields = { path: string | undefined; target: string | undefined; hosts: Set<string> };
type Rule = { level: Level; check: (fields: Fields) => string | null };
const onPath = (level: Level, check: (path: string, hosts: Set<string>) => string | null): Rule =>
  ({ level, check: ({ path, hosts }) => path === undefined ? null : check(path, hosts) });
const onTarget = (level: Level, check: (target: string) => string | null): Rule =>
  ({ level, check: ({ target }) => target === undefined ? null : check(target) });

/** The path before its query, lowercased. Shopify cannot check Liquid, so `literal` stops at the first tag, and `whole` says whether it did not. */
function literalPath(path: string) {
  const pathname = path.split("?", 1)[0].toLowerCase();
  const liquid = LIQUID_TAG.exec(pathname);
  return liquid ? { literal: pathname.slice(0, liquid.index), whole: false } : { literal: pathname.replace(/\/+$/, "") || "/", whole: true };
}
const outsideLiquid = (value: string) => value.replace(LIQUID_TAGS, "");
// `{{ 'java' }}` and `{{ 'ja' | append: 'va' }}` print java.
const extractLiquidOutputLiterals = (value: string) => value.replace(LIQUID_TAGS, (tag) => tag.startsWith("{{") ? [...tag.matchAll(/'([^']*)'|"([^"]*)"/g)].map((m) => m[1] ?? m[2]).join("") : "");
// The texts a browser could start at: the target with tags taken out, the target and each branch between `{% %}` tags as rendered, and every piece between tags.
const scriptTarget = (target: string) => [outsideLiquid(target), extractLiquidOutputLiterals(target), ...target.split(/\{%[\s\S]*?%\}/).map(extractLiquidOutputLiterals), ...target.split(LIQUID_TAGS)]
  .some((literal) => /^(javascript|data|vbscript):/i.test(literal.replace(/[\s\p{Cc}]/gu, "")));
const RESERVED = "Redirect from is a reserved Shopify path";

function selfLoop(path: string, target: string, hosts: Set<string>): string | null {
  const source = localPath(path, hosts);
  const destination = localPath(target, hosts);
  const same = path.toLowerCase() === target.toLowerCase()
    || (source !== null && destination !== null && (destination === source
      // Shopify forbids only this direction: a path ending in .html to the same URL without it. m1/v1 accepted /y -> /y.html.
      || (source.split("?", 1)[0].endsWith(".html") && destination === htmlAlias(source))));
  return same ? "This redirect would loop back to the same URL" : null;
}

function dotSegments(path: string): string | null {
  if (!/\/(?:\.|%2e){1,2}(?:\/|$)/i.test(path.split("?", 1)[0])) return null;
  const url = URL.parse(path, relativeBase);
  const opens = url && decodePercentRuns(url.pathname + url.search, decodeURI);
  return `Redirect from contains dot segments.${opens ? ` Browsers open ${opens} instead.` : ""}`;
}

/**
 * Every check on a redirect's two fields. An error refuses the write (400). Errors are only what m1/v1 refused and what Shopify's Help Center
 * forbids (HELP below). A warning is written and shown beside the redirect in the list and in the CSV preview: m1/v1 accepted each of those
 * inputs and Shopify documents nothing against them, but a browser may never send a request that matches. Errors come first; the first match
 * of each level is reported. The reserved-path checks read the path as stored, not decoded, so `/a%2Fb` is not under `/a/`.
 * HELP: https://help.shopify.com/en/manual/online-store/menus-and-links/url-redirect
 */
const RULES: Rule[] = [
  // m1/v1 refused these three.
  onPath("error", (path) => path.startsWith("/") ? null : "Redirect from must be a relative path starting with /"),
  onPath("error", (path) => path.includes("#") ? "Redirect from must not contain a fragment" : null),
  // A target that starts with Liquid is taken unless literal text a browser could start at names a script scheme: any branch, or the whole
  // text with the tags taken out (P2-22).
  onTarget("error", (target) => /^\/|^https?:\/\//i.test(target) || (LIQUID_TAG.exec(target)?.index === 0 && !scriptTarget(target)) ? null
    : "Redirect to must be a relative path starting with / or an HTTP(S) URL"),
  // A line break would split the Location header the target is sent in (P2-22). A tab stays a warning below: m1/v1 took it and a header may hold it.
  onTarget("error", (target) => /[\0-\x08\n-\x1f\x7f-\x9f]/.test(target) ? "Redirect to must not contain a line break or control character" : null),
  // HELP, Considerations: "You can't redirect URLs that begin with the following prefixes: /apps, /application, /cart, /carts, /orders, /services, or /shop."
  onPath("error", (path) => /^\/(apps|application|cart|orders|services|shop)/.test(literalPath(path).literal) ? RESERVED : null),
  // HELP, Reserved URL paths: "/apps/, /a/, /community/, /tools/".
  onPath("error", (path) => {
    const { literal, whole } = literalPath(path);
    return (whole ? /^\/(a|community|tools)(?:\/|$)/ : /^\/(a|community|tools)\//).test(literal) ? RESERVED : null;
  }),
  // HELP, Considerations: "You can't redirect URLs that use fixed Shopify paths: /products, /collections, /collections/all."
  // HELP, Reserved URL paths: "/collections/vendors, /collections/types, /collections/all".
  onPath("error", (path) => {
    const { literal, whole } = literalPath(path);
    return whole && /^\/(products|collections(?:\/(?:all|types|vendors))?)$/.test(literal) ? RESERVED : null;
  }),
  // HELP, Reserved URL paths: "MyShopify domain paths ending in /shop or /services".
  onPath("error", (path, hosts) => {
    const { literal, whole } = literalPath(path);
    return whole && [...hosts].some((host) => host.endsWith(".myshopify.com")) && /\/(shop|services)$/.test(literal) ? RESERVED : null;
  }),
  // HELP, Collection tag filtering: "You cannot create redirects for URLs that use collection tag filtering".
  onPath("error", (path) => {
    const { literal, whole } = literalPath(path);
    return whole && /^\/collections\/[^/]+\/[^/]+$/.test(literal) ? "Redirect from uses a collection tag filter" : null;
  }),
  // HELP, HTML file extensions: "URLs ending in .html cannot be redirected to the same URL without .html." m1/v1 refused a path equal to its target.
  { level: "error", check: ({ path, target, hosts }) => path === undefined || target === undefined ? null : selfLoop(path, target, hosts) },

  onPath("warning", (path) => path.startsWith("//") ? "Redirect from starts with //. Browsers read that as another domain, so it may never match." : null),
  onPath("warning", (path) => outsideLiquid(path).includes("\\") ? "Redirect from contains a backslash. Browsers send it as /, so it may never match." : null),
  onPath("warning", (path) => /\p{Cc}/u.test(outsideLiquid(path)) ? "Redirect from contains a control character. Browsers drop it, so it may never match." : null),
  onPath("warning", (path) => /\s/.test(outsideLiquid(path)) ? "Redirect from contains a space. Browsers send it as %20, so it may never match." : null),
  onPath("warning", (path) => {
    try { decodeURIComponent(outsideLiquid(path)); return null; }
    catch { return "Redirect from contains a % that is not a UTF-8 escape. It matches only a request spelled exactly this way."; }
  }),
  onPath("warning", dotSegments),
  onTarget("warning", (target) => /^https?:\/\//i.test(target) && !LIQUID_TAG.test(target) && !URL.canParse(target) ? "Redirect to is not a valid URL." : null),
  // HELP, Create a URL redirect: "To redirect outside your primary domain, use a full URL."
  onTarget("warning", (target) => target.startsWith("//") ? "Redirect to starts with //. Use a full URL to send visitors to another domain." : null),
  onTarget("warning", (target) => /[\\\s\p{Cc}]/u.test(outsideLiquid(target))
    ? "Redirect to contains a space, backslash or control character. Browsers may open a different URL." : null),
];

function redirectFindings(path: string | undefined, target: string | undefined, hosts: Set<string>) {
  const found: Record<Level, string | null> = { error: null, warning: null };
  for (const rule of RULES) found[rule.level] ??= rule.check({ path, target, hosts });
  return found;
}

/** What the list and the CSV preview show beside a redirect: its error (a row stored before a rule existed), else its first warning. */
function redirectWarning(path: string, target: string, hosts: Set<string>): string | null {
  const { error, warning } = redirectFindings(path, target, hosts);
  return error ?? warning;
}

export function redirectInput(body: Record<string, unknown>, hosts = new Set<string>()) {
  const path = body.path === undefined ? undefined : str(body.path, "path", { max: 2048 });
  const target = body.target === undefined ? undefined : str(body.target, "target", { max: 2048 });
  const { error } = redirectFindings(path, target, hosts);
  if (error) throw new WriteError(400, error);
  return { path, target };
}

const event = (topic: string, tx: Tx, orgId: string, r: Row) =>
  queueContentEvent(tx, orgId, topic, { id: Number(r.legacyId), path: r.path, target: r.target, admin_graphql_api_id: gid("UrlRedirect", r.legacyId) });

/** Follows `target` through the redirects there already are, and refuses a path that would end up back at itself. */
async function refuseLoop(path: string, target: string, hosts: Set<string>, lookup: (key: string, alias: string) => string[] | Promise<string[]>) {
  const source = localPath(path, hosts) ?? path.toLowerCase();
  // A request for /x.html is the same URL as /x (Shopify's HTML file extensions rule), not the other way round.
  const starts = new Set(source.split("?", 1)[0].endsWith(".html") ? [source, htmlAlias(source)] : [source]);
  const done = new Set<string>();
  const stack: { target: string; trail: Set<string> }[] = [{ target, trail: starts }];
  while (stack.length > 0) {
    const step = stack.pop()!;
    const key = localPath(step.target, hosts);
    if (key === null) continue;
    if (step.trail.has(key)) throw new WriteError(400, `A redirect from ${path} to ${target} would loop`);
    if (done.has(key)) continue;
    const alias = htmlAlias(key);
    done.add(key);
    const nextTargets = await lookup(key, alias);
    if (nextTargets.length === 0) continue;
    const nextTrail = nextTargets.length === 1 ? step.trail : new Set(step.trail);
    nextTrail.add(key);
    nextTrail.add(alias);
    for (const next of nextTargets) stack.push({ target: next, trail: nextTargets.length === 1 ? nextTrail : new Set(nextTrail) });
  }
}

async function checkStoredChain(tx: Tx, orgId: string, path: string, target: string, exceptId?: string) {
  const hosts = storefrontHosts(orgId);
  const { error } = redirectFindings(path, target, hosts);
  if (error) throw new WriteError(400, error);
  const t = cm.urlRedirects;
  let special: Map<string, string[]> | undefined;
  const loadSpecial = async () => {
    if (special) return special;
    special = new Map();
    // The paths whose lower(path) is not their loop-check spelling. The predicate is cm__url_redirects_spelling_ix's (db/0628), word for word.
    const rows = await tx.select({ path: t.path, target: t.target }).from(t).where(and(
      eq(t.orgId, orgId),
      exceptId ? ne(t.id, exceptId) : undefined,
      sql`(position('%' in ${t.path}) > 0 or position('/.' in ${t.path}) > 0 or position('\\' in ${t.path}) > 0 or ${t.path} ~ '[^ -~]' or ${t.path} <> btrim(${t.path}) or right(${t.path}, 1) = '?')`,
    ));
    for (const r of rows) addTarget(special, localPath(r.path, hosts) ?? r.path.toLowerCase(), r.target);
    return special;
  };
  await refuseLoop(path, target, hosts, async (key, alias) => {
    const normalized = await loadSpecial();
    const rows = await tx.select({ path: t.path, target: t.target }).from(t).where(and(
      eq(t.orgId, orgId),
      exceptId ? ne(t.id, exceptId) : undefined,
      sql`lower(${t.path}) in (${key}, ${alias})`,
    ));
    const exact = new Set<string>(normalized.get(key));
    const fallback = new Set<string>(normalized.get(alias));
    for (const r of rows) {
      if (r.path.toLowerCase() === key) exact.add(r.target);
      else fallback.add(r.target);
    }
    return exact.size > 0 ? [...exact] : [...fallback];
  });
}

export async function previewRedirectImport(db: Queryable, orgId: string, csv: string) {
  const rows = parseRedirectCsv(csv);
  const t = cm.urlRedirects;
  const stored = await db.select({ path: t.path, target: t.target }).from(t).where(eq(t.orgId, orgId));
  const hosts = storefrontHosts(orgId);
  const seenPaths = new Set(stored.map((r) => r.path.toLowerCase()));
  const graph = new Map<string, string[]>();
  for (const r of stored) addTarget(graph, localPath(r.path, hosts) ?? r.path.toLowerCase(), r.target);
  const previewed = rows.map((row) => ({ ...row, warning: null as string | null }));
  for (const row of previewed) {
    if (row.error) continue;
    try {
      const { path, target } = redirectInput(row, hosts);
      if (!path || !target) throw new WriteError(400, "Redirect from and Redirect to are required");
      const rawKey = path.toLowerCase();
      if (seenPaths.has(rawKey)) throw new WriteError(409, "Duplicate redirect path in the store or an earlier row");
      await refuseLoop(path, target, hosts, (at, alias) => graph.get(at) ?? graph.get(alias) ?? []);
      seenPaths.add(rawKey);
      addTarget(graph, localPath(path, hosts) ?? rawKey, target);
      row.warning = redirectWarning(path, target, hosts);
    } catch (error) {
      if (!(error instanceof WriteError)) throw error;
      row.error = error.message;
    }
  }
  return { rows: previewed };
}

export async function createRedirect(tx: Tx, orgId: string, input: ReturnType<typeof redirectInput>) {
  if (!input.path || !input.target) throw new WriteError(400, "path and target are required");
  // All creates and edits hold this shop row before checking the graph. Two concurrent edges cannot close a cycle.
  const [legacyId] = await allocateLegacyIds(tx, orgId);
  await checkStoredChain(tx, orgId, input.path, input.target);
  const [row] = await tx.insert(cm.urlRedirects).values({ orgId, id: randomUUIDv7(), legacyId, path: input.path, target: input.target }).returning();
  await event("redirects/create", tx, orgId, row);
  return summary(row);
}

export async function updateRedirect(tx: Tx, orgId: string, id: string, expected: number, input: ReturnType<typeof redirectInput>) {
  const t = cm.urlRedirects;
  await tx.select({ id: cm.shops.orgId }).from(cm.shops).where(eq(cm.shops.orgId, orgId)).for("no key update");
  const [current] = await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.id, id))).for("no key update");
  if (!current) throw new WriteError(404, "Redirect not found");
  requireVersion(expected, current.version);
  await checkStoredChain(tx, orgId, input.path ?? current.path, input.target ?? current.target, id);
  const [row] = await tx.update(t).set({ path: input.path, target: input.target, version: current.version + 1 }).where(and(eq(t.orgId, orgId), eq(t.id, id))).returning();
  await event("redirects/update", tx, orgId, row);
  return summary(row);
}

export const MAX_REDIRECT_BATCH = 250;

export async function bulkDeleteRedirects(tx: Tx, orgId: string, raw: unknown, actor: Actor) {
  if (actor.kind !== "person" && !actor.app?.userKeyId) throw new WriteError(403, "An active user is required.");
  if (!Array.isArray(raw) || raw.length > MAX_REDIRECT_BATCH) throw new WriteError(400, "Invalid redirect batch.");
  const targets = new Map<string, number>();
  for (const item of raw) {
    const target = object(item, "target");
    const id = uuid(target.id, "id");
    if (targets.has(id)) throw new WriteError(400, "Duplicate redirect target.");
    targets.set(id, expectedVersion(target, undefined));
  }
  if (!targets.size) return { deletedCount: 0 };
  const t = cm.urlRedirects;
  const selected = and(eq(t.orgId, orgId), inArray(t.id, [...targets.keys()]));
  const rows = await tx.select().from(t).where(selected).orderBy(t.id).for("update");
  if (rows.length !== targets.size) throw new WriteError(409, "A selected redirect no longer exists.");
  for (const row of rows) requireVersion(targets.get(row.id)!, row.version);
  await tx.delete(t).where(selected);
  for (const row of rows) await event("redirects/delete", tx, orgId, row);
  return { deletedCount: rows.length };
}

export async function deleteRedirect(tx: Tx, orgId: string, id: string, expected: number) {
  const t = cm.urlRedirects;
  const [current] = await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.id, id))).for("no key update");
  if (!current) throw new WriteError(404, "Redirect not found");
  requireVersion(expected, current.version);
  await tx.delete(t).where(and(eq(t.orgId, orgId), eq(t.id, id)));
  await event("redirects/delete", tx, orgId, current);
  return summary(current);
}
