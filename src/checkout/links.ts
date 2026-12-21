// Named checkout links: a merchant's /buy/<slug> (src/hydrogen/routes.ts) makes a cart of fixed lines, with an optional discount code, note, attributes
// and tags, and sends the shopper to checkout. A campaign link, or a creator's single-use $0 sample (maxUses 1 and a 100%-off code).
//
//   GET    /admin/v1/orgs/:orgId/checkout-links        a page of links, newest first (?enabled=true|false, ?slug=, limit/cursor)
//   GET    /admin/v1/orgs/:orgId/checkout-links/:id    one link
//   POST   /admin/v1/orgs/:orgId/checkout-links        cm.checkout_link.create
//   PATCH  /admin/v1/orgs/:orgId/checkout-links/:id    cm.checkout_link.update (expectedVersion)
//   DELETE /admin/v1/orgs/:orgId/checkout-links/:id    cm.checkout_link.delete
//
// Each GET /buy/<slug> claims one use in a single conditional UPDATE, so concurrent shoppers never take more than maxUses between them; a use whose
// cart cannot be made (a variant sold out or deleted) is given back. HEAD only reads and never spends a use. A GET always claims one, whoever sends it:
// a link preview crawler that fetches with GET (as many chat and social apps do) spends a use, so share a single-use link where no preview is drawn.
// maxUses caps the carts the link starts, not the orders: pair a $0 sample with a discount code that has its own usage limit.
import { randomUUIDv7 } from "node:crypto";
import { and, desc, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { assertKnownKeys, object, UserError, WriteError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { pageArgs, pageOf } from "../admin/paging.ts";
import type { CreateInput } from "../cart/cart.ts";
import type { Write } from "../content/executors.ts";
import { withTx } from "../db/client.ts";
import type { Db, Queryable, Tx } from "../db/client.ts";
import { checkoutLinks } from "../db/schema.ts";
import type { CheckoutLinkLine } from "../db/schema.ts";
import type { Executors } from "../governance/run.ts";
import { pgError } from "./db-errors.ts";

export const SLUG = /^[a-z0-9][a-z0-9-]{1,79}$/;
const MAX_LINES = 50;
/** A cart holds at most 50 attributes; a link keeps two of them for its own name and tags. */
const MAX_CART_ATTRIBUTES = 50;
const LINK_ATTRIBUTE = "_checkout_link";
const TAGS_ATTRIBUTE = "_checkout_link_tags";
const MAX_LINK_ATTRIBUTES = MAX_CART_ATTRIBUTES - 2;
const MAX_TAGS = 50;
const MAX_INT = 2_147_483_647;

type Attribute = { key: string; value: string };
/** What a merchant sets. */
export type LinkSpec = {
  slug: string; title: string; lines: CheckoutLinkLine[]; discountCode: string | null; note: string | null;
  attributes: Attribute[]; tags: string[]; enabled: boolean; maxUses: number | null; expiresAt: Date | null;
};
type Row = typeof checkoutLinks.$inferSelect;
export type CheckoutLinkView = Omit<LinkSpec, "expiresAt"> & {
  id: string; url: string; usesCount: number; expiresAt: string | null; version: number; createdAt: string; updatedAt: string;
};

const viewOf = (row: Row): CheckoutLinkView => ({
  id: row.id, slug: row.slug, url: `/buy/${row.slug}`, title: row.title, lines: row.lines, discountCode: row.discountCode, note: row.note,
  attributes: row.attributes, tags: row.tags, enabled: row.enabled, maxUses: row.maxUses, usesCount: row.usesCount,
  expiresAt: row.expiresAt?.toISOString() ?? null, version: row.version, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
});

// ---- input ---------------------------------------------------------------------------------

const bad = (field: string, message: string) => new UserError(400, message, { field });
const SPEC_FIELDS = ["slug", "title", "lines", "discountCode", "note", "attributes", "tags", "enabled", "maxUses", "expiresAt"] as const;

const string = (raw: unknown, field: string, max: number): string => {
  if (typeof raw !== "string" || !raw.trim() || raw.length > max) throw bad(field, `${field} must be text of 1 to ${max} characters`);
  return raw;
};
const nullableString = (raw: unknown, field: string, max: number): string | null => (raw === null || raw === "" ? null : string(raw, field, max));

function parseLines(raw: unknown): CheckoutLinkLine[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_LINES) throw bad("lines", `lines must hold 1 to ${MAX_LINES} lines`);
  const seen = new Set<string>();
  return raw.map((entry, i) => {
    const line = object(entry, `lines[${i}]`);
    assertKnownKeys(line, ["variantLegacyId", "quantity"], `lines[${i}]`);
    const id = typeof line.variantLegacyId === "number" && Number.isSafeInteger(line.variantLegacyId) ? String(line.variantLegacyId) : line.variantLegacyId;
    if (typeof id !== "string" || !/^[1-9]\d{0,18}$/.test(id)) throw bad(`lines[${i}].variantLegacyId`, "variantLegacyId must be a variant's numeric id");
    if (seen.has(id)) throw bad(`lines[${i}].variantLegacyId`, "Each variant may appear on one line only");
    seen.add(id);
    const quantity = line.quantity;
    if (typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_INT) throw bad(`lines[${i}].quantity`, "quantity must be a whole number of at least 1");
    return { variantLegacyId: id, quantity };
  });
}

function parseAttributes(raw: unknown): Attribute[] {
  if (!Array.isArray(raw) || raw.length > MAX_LINK_ATTRIBUTES) throw bad("attributes", `attributes must be a list of at most ${MAX_LINK_ATTRIBUTES}`);
  const keys = new Set<string>();
  return raw.map((entry, i) => {
    const a = object(entry, `attributes[${i}]`);
    assertKnownKeys(a, ["key", "value"], `attributes[${i}]`);
    const key = string(a.key, `attributes[${i}].key`, 200);
    if (key.startsWith(LINK_ATTRIBUTE)) throw bad(`attributes[${i}].key`, `Keys starting ${LINK_ATTRIBUTE} are the link's own`);
    if (keys.has(key)) throw bad(`attributes[${i}].key`, `Two attributes are named ${key}`);
    keys.add(key);
    if (typeof a.value !== "string" || a.value.length > 1000) throw bad(`attributes[${i}].value`, "value must be text of at most 1000 characters");
    return { key, value: a.value };
  });
}

function parseTags(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > MAX_TAGS) throw bad("tags", `tags must be a list of at most ${MAX_TAGS}`);
  const tags = raw.map((t, i) => {
    const tag = string(t, `tags[${i}]`, 100).trim();
    if (tag.includes(",")) throw bad(`tags[${i}]`, "A tag may not contain a comma");
    return tag;
  });
  return [...new Set(tags)];
}

function parseNote(raw: unknown): string | null {
  if (raw === null || raw === "") return null;
  if (typeof raw !== "string" || raw.length > 5000) throw bad("note", "note must be text of at most 5000 characters, or null");
  return raw;
}

function parseEnabled(raw: unknown): boolean {
  if (typeof raw !== "boolean") throw bad("enabled", "enabled must be true or false");
  return raw;
}

function parseMaxUses(raw: unknown): number | null {
  if (raw === null) return null;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > MAX_INT) throw bad("maxUses", "maxUses must be a whole number of at least 1, or null");
  return raw;
}

function parseExpiresAt(raw: unknown): Date | null {
  if (raw === null) return null;
  const at = typeof raw === "string" && /^\d{4}-\d{2}-\d{2}T/.test(raw) ? new Date(raw) : null;
  if (!at || Number.isNaN(at.getTime())) throw bad("expiresAt", "expiresAt must be an ISO 8601 date and time, or null");
  return at;
}

const DEFAULTS = { discountCode: null, note: null, attributes: [], tags: [], enabled: true, maxUses: null, expiresAt: null } satisfies Partial<LinkSpec>;

/** The fields `body` gives, each parsed: what a PATCH changes, checked whole before it waits for approval. */
export function parseLinkFields(body: Record<string, unknown>, allow: readonly string[] = []): Partial<LinkSpec> {
  assertKnownKeys(body, [...SPEC_FIELDS, ...allow]);
  const has = (k: (typeof SPEC_FIELDS)[number]) => body[k] !== undefined;
  const out: Partial<LinkSpec> = {};
  if (has("slug")) {
    if (typeof body.slug !== "string" || !SLUG.test(body.slug)) throw bad("slug", "slug must be 2 to 80 lower-case letters, digits and hyphens, starting with a letter or digit");
    out.slug = body.slug;
  }
  if (has("title")) out.title = string(body.title, "title", 200);
  if (has("lines")) out.lines = parseLines(body.lines);
  if (has("discountCode")) out.discountCode = nullableString(body.discountCode, "discountCode", 255)?.trim() ?? null;
  if (has("note")) out.note = parseNote(body.note);
  if (has("attributes")) out.attributes = parseAttributes(body.attributes);
  if (has("tags")) out.tags = parseTags(body.tags);
  if (has("enabled")) out.enabled = parseEnabled(body.enabled);
  if (has("maxUses")) out.maxUses = parseMaxUses(body.maxUses);
  if (has("expiresAt")) out.expiresAt = parseExpiresAt(body.expiresAt);
  return out;
}

/** A whole link (POST), or `current` with the fields `body` gives (PATCH). */
export function parseLinkSpec(body: Record<string, unknown>, current?: LinkSpec, allow: readonly string[] = []): LinkSpec {
  if (!current) for (const k of ["slug", "title", "lines"] as const) if (body[k] === undefined) throw bad(k, `${k} is required`);
  const given = parseLinkFields(body, allow);
  return { ...(current ?? DEFAULTS), ...given } as LinkSpec;
}

function parseExpectedVersion(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > MAX_INT) throw bad("expectedVersion", "expectedVersion must be the version you read");
  return raw;
}

// ---- store ---------------------------------------------------------------------------------

const specOf = (v: CheckoutLinkView): LinkSpec => ({ ...v, expiresAt: v.expiresAt ? new Date(v.expiresAt) : null });
const stored = (s: LinkSpec) => ({
  slug: s.slug, title: s.title, lines: s.lines, discountCode: s.discountCode, note: s.note, attributes: s.attributes, tags: s.tags,
  enabled: s.enabled, maxUses: s.maxUses, expiresAt: s.expiresAt,
});
const UNIQUE_VIOLATION = "23505";
const slugTaken = (slug: string) => new UserError(409, `A checkout link with slug ${slug} already exists`, { field: "slug", code: "TAKEN" });

async function requireFreeSlug(tx: Tx, orgId: string, slug: string, id: string | null) {
  const [clash] = await tx.select({ id: checkoutLinks.id }).from(checkoutLinks).where(and(eq(checkoutLinks.orgId, orgId), eq(checkoutLinks.slug, slug)));
  if (clash && clash.id !== id) throw slugTaken(slug);
}

/** Runs a write whose unique (org_id, slug) may still lose a race to another: that loss is the same 409 as the check before it. */
async function slugSafe<T>(slug: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (pgError(error)?.code === UNIQUE_VIOLATION) throw slugTaken(slug);
    throw error;
  }
}

export async function createLink(tx: Tx, orgId: string, spec: LinkSpec): Promise<CheckoutLinkView> {
  await requireFreeSlug(tx, orgId, spec.slug, null);
  const [row] = await slugSafe(spec.slug, () => tx.insert(checkoutLinks).values({ orgId, id: randomUUIDv7(), ...stored(spec) }).returning());
  return viewOf(row);
}

async function requireLink(tx: Tx, orgId: string, id: string): Promise<Row> {
  const [row] = await tx.select().from(checkoutLinks).where(and(eq(checkoutLinks.orgId, orgId), eq(checkoutLinks.id, id))).for("update");
  if (!row) throw new WriteError(404, "Checkout link not found");
  return row;
}

export async function updateLink(tx: Tx, orgId: string, id: string, body: Record<string, unknown>): Promise<CheckoutLinkView & { unchanged?: true }> {
  const expectedVersion = parseExpectedVersion(body.expectedVersion);
  const row = await requireLink(tx, orgId, id);
  if (row.version !== expectedVersion) throw new WriteError(409, `Version conflict. The current version is ${row.version}`);
  const current = viewOf(row);
  const spec = parseLinkSpec(body, specOf(current), ["expectedVersion"]);
  if (spec.maxUses !== null && spec.maxUses < row.usesCount) {
    throw new UserError(422, `maxUses cannot be below the ${row.usesCount} uses already made`, { field: "maxUses" });
  }
  if (JSON.stringify(stored(spec)) === JSON.stringify(stored(specOf(current)))) return { ...current, unchanged: true };
  if (spec.slug !== row.slug) await requireFreeSlug(tx, orgId, spec.slug, id);
  const [saved] = await slugSafe(spec.slug, () => tx.update(checkoutLinks).set({ ...stored(spec), version: row.version + 1, updatedAt: sql`now()` })
    .where(and(eq(checkoutLinks.orgId, orgId), eq(checkoutLinks.id, id))).returning());
  return viewOf(saved);
}

export async function deleteLink(tx: Tx, orgId: string, id: string) {
  const [gone] = await tx.delete(checkoutLinks).where(and(eq(checkoutLinks.orgId, orgId), eq(checkoutLinks.id, id))).returning({ id: checkoutLinks.id });
  if (!gone) throw new WriteError(404, "Checkout link not found");
  return { id, deleted: true };
}

export async function readLink(db: Queryable, orgId: string, id: string): Promise<CheckoutLinkView> {
  const [row] = await db.select().from(checkoutLinks).where(and(eq(checkoutLinks.orgId, orgId), eq(checkoutLinks.id, id)));
  if (!row) throw new WriteError(404, "Checkout link not found");
  return viewOf(row);
}

export async function listLinks(db: Queryable, orgId: string, q: { limit: number; after?: string; enabled?: boolean; slug?: string }) {
  const filters = [eq(checkoutLinks.orgId, orgId)];
  if (q.enabled !== undefined) filters.push(eq(checkoutLinks.enabled, q.enabled));
  if (q.slug !== undefined) filters.push(eq(checkoutLinks.slug, q.slug));
  if (q.after) {
    filters.push(sql`(${checkoutLinks.createdAt}, ${checkoutLinks.id}) < (select c.created_at, c.id from base.cm__checkout_links c where c.org_id = ${orgId} and c.id = ${q.after})`);
  }
  const rows = await db.select().from(checkoutLinks).where(and(...filters))
    .orderBy(desc(checkoutLinks.createdAt), desc(checkoutLinks.id)).limit(q.limit + 1);
  const { items, pageInfo } = pageOf(rows.map(viewOf), q.limit);
  return { checkoutLinks: items, pageInfo };
}

// ---- governed Admin routes -----------------------------------------------------------------

const bodyOf = (p: Record<string, unknown>) => object(p.body ?? {}, "body");

export const checkoutLinkExecutors = (write: Write): Executors => ({
  "cm.checkout_link.create": write(201, (tx, orgId, p) => createLink(tx, orgId, parseLinkSpec(bodyOf(p)))),
  "cm.checkout_link.update": write(200, (tx, orgId, p) => updateLink(tx, orgId, p.id as string, bodyOf(p))),
  "cm.checkout_link.delete": write(200, (tx, orgId, p) => deleteLink(tx, orgId, p.id as string)),
});

export function registerCheckoutLinkRoutes(app: Hono, kit: AdminKit): void {
  const { org, read, write, id } = kit;
  const base = `${org}/checkout-links`;
  app.get(base, read((db, orgId, c) => {
    const enabled = c.req.query("enabled");
    if (enabled !== undefined && enabled !== "true" && enabled !== "false") throw new WriteError(400, "enabled must be true or false");
    const slug = c.req.query("slug");
    return listLinks(db, orgId, { ...pageArgs(c), ...(enabled !== undefined ? { enabled: enabled === "true" } : {}), ...(slug !== undefined ? { slug } : {}) });
  }));
  app.get(`${base}/:id`, read((db, orgId, c) => readLink(db, orgId, id(c, "id"))));
  // Each planner parses the body first, so a mistake is a 400 before anything is stored or waits for approval.
  app.post(base, write("cm.checkout_link.create", async (_orgId, b) => { parseLinkSpec(b); return { body: b }; }));
  app.patch(`${base}/:id`, write("cm.checkout_link.update", async (_orgId, b, c) => {
    parseExpectedVersion(b.expectedVersion);
    parseLinkFields(b, ["expectedVersion"]);
    return { id: id(c, "id"), body: b };
  }));
  app.delete(`${base}/:id`, write("cm.checkout_link.delete", async (_orgId, _b, c) => ({ id: id(c, "id") })));
}

// ---- the public /buy/<slug> ----------------------------------------------------------------

export type Unavailable = "disabled" | "expired" | "exhausted";
export type LinkState = { kind: "missing" } | { kind: "unavailable"; reason: Unavailable } | { kind: "active" };

/** Where a link stands now, read only: what HEAD answers, and why a GET's claim took nothing. */
export async function linkState(db: Db, orgId: string, slug: string): Promise<LinkState> {
  const [row] = await withTx(db, (tx) => tx.select({
    reason: sql<Unavailable | null>`case when not ${checkoutLinks.enabled} then 'disabled'
      when ${checkoutLinks.expiresAt} is not null and ${checkoutLinks.expiresAt} <= now() then 'expired'
      when ${checkoutLinks.maxUses} is not null and ${checkoutLinks.usesCount} >= ${checkoutLinks.maxUses} then 'exhausted' end`,
  }).from(checkoutLinks).where(and(eq(checkoutLinks.orgId, orgId), eq(checkoutLinks.slug, slug))), { orgId });
  if (!row) return { kind: "missing" };
  return row.reason ? { kind: "unavailable", reason: row.reason } : { kind: "active" };
}

/** Takes one use of an active link, or nothing: one statement, so concurrent claims never pass maxUses between them. */
export async function claimLink(db: Db, orgId: string, slug: string): Promise<Row | null> {
  const [row] = await withTx(db, (tx) => tx.update(checkoutLinks).set({ usesCount: sql`${checkoutLinks.usesCount} + 1`, updatedAt: sql`now()` })
    .where(and(
      eq(checkoutLinks.orgId, orgId), eq(checkoutLinks.slug, slug), eq(checkoutLinks.enabled, true),
      or(isNull(checkoutLinks.expiresAt), gt(checkoutLinks.expiresAt, sql`now()`)),
      or(isNull(checkoutLinks.maxUses), lt(checkoutLinks.usesCount, checkoutLinks.maxUses)),
    )).returning(), { orgId });
  return row ?? null;
}

/** Gives back a use whose cart could not be made. */
export async function releaseLink(db: Db, orgId: string, id: string): Promise<void> {
  await withTx(db, (tx) => tx.update(checkoutLinks).set({ usesCount: sql`greatest(${checkoutLinks.usesCount} - 1, 0)`, updatedAt: sql`now()` })
    .where(and(eq(checkoutLinks.orgId, orgId), eq(checkoutLinks.id, id))), { orgId });
}

/** The cart a claimed link makes. The query may add only the buyer's email and country; the lines and the discount are the link's. */
export function linkCartInput(link: Row, buyerIdentity: CreateInput["buyerIdentity"]): CreateInput {
  const own = [{ key: LINK_ATTRIBUTE, value: link.slug }, ...(link.tags.length ? [{ key: TAGS_ATTRIBUTE, value: link.tags.join(",") }] : [])];
  const attributes = [...link.attributes.slice(0, MAX_CART_ATTRIBUTES - own.length), ...own];
  return {
    lines: link.lines.map((l) => ({ merchandiseId: `gid://shopify/ProductVariant/${l.variantLegacyId}`, quantity: l.quantity })),
    ...(link.discountCode ? { discountCodes: [link.discountCode] } : {}),
    ...(link.note ? { note: link.note } : {}),
    attributes,
    ...(buyerIdentity ? { buyerIdentity } : {}),
  };
}
