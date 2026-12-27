// Sales channels and catalog publications (db/0888). The built-in channels exist for every shop without a row; a row is stored the first time one is
// changed or published to. A product with no publication row is published on every channel (see visibility.ts), so nothing here needs a backfill.
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { UserError, assertKnownKeys, object, readers, uuid } from "../admin/input.ts";
import { slugify } from "../content/common.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { channelPublications, channels, collections, products } from "../db/schema.ts";
import type { ChannelKind } from "../db/schema.ts";
import { gid } from "../format.ts";
import { queueEvent } from "../orders/common.ts";
import { excludedFromChannel } from "./visibility.ts";

const { oneOf, bool, nonempty, optional } = readers;

export const BUILT_IN_CHANNELS: readonly { handle: string; name: string; kind: ChannelKind }[] = [
  { handle: "online_store", name: "Online Store", kind: "online_store" },
  { handle: "google", name: "Google & YouTube", kind: "google" },
  { handle: "meta", name: "Meta / Instagram", kind: "meta" },
  { handle: "tiktok", name: "TikTok", kind: "tiktok" },
  { handle: "pinterest", name: "Pinterest", kind: "pinterest" },
  { handle: "acp", name: "Agentic / ACP", kind: "acp" },
];
const FEED_KINDS = new Set<ChannelKind>(["google", "meta", "tiktok", "pinterest", "acp"]);
const builtIn = (handle: string) => BUILT_IN_CHANNELS.find((c) => c.handle === handle);
const MAX_IDS = 250;
const HANDLE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

export type ChannelRow = typeof channels.$inferSelect;
export type ChannelView = {
  id: string | null; handle: string; name: string; kind: ChannelKind; enabled: boolean; autoPublish: boolean; builtIn: boolean;
  settings: Record<string, unknown>; publishedProductCount: number; feed: { csv: string; json: string } | null; createdAt: string | null; updatedAt: string | null;
};

// ---- input ----------------------------------------------------------------------------------

const ONLINE_STORE_GUARD = "Online Store stays auto-published so existing storefront products cannot be hidden in bulk. Unpublish individual products instead.";

export function parseChannelCreate(raw: unknown) {
  const input = object(raw, "body");
  assertKnownKeys(input, ["name", "handle", "kind", "autoPublish", "enabled"]);
  const handleIn = input.handle === undefined ? undefined : nonempty(input.handle, "handle");
  const name = input.name === undefined ? undefined : nonempty(input.name, "name").trim();
  if (name && name.length > 120) throw new UserError(400, "name must be at most 120 characters", { field: "name" });
  const known = handleIn ? builtIn(handleIn) : undefined;
  if (known) {
    const autoPublish = optional(bool)(input.autoPublish, "autoPublish") ?? true;
    const enabled = optional(bool)(input.enabled, "enabled") ?? true;
    if (known.kind === "online_store" && (!autoPublish || !enabled)) throw new UserError(400, ONLINE_STORE_GUARD, { field: !autoPublish ? "autoPublish" : "enabled" });
    return { handle: known.handle, name: name ?? known.name, kind: known.kind, autoPublish, enabled };
  }
  if (!name) throw new UserError(400, "name is required", { field: "name" });
  const kind = optional(oneOf("headless", "custom"))(input.kind, "kind") ?? "headless";
  const handle = handleIn ?? slugify(name).replaceAll("-", "_").slice(0, 63);
  if (!HANDLE.test(handle)) throw new UserError(400, "handle must be lowercase letters, digits, underscores or hyphens", { field: "handle" });
  if (builtIn(handle)) throw new UserError(400, `${handle} is a built-in channel`, { field: "handle" });
  return { handle, name, kind, autoPublish: optional(bool)(input.autoPublish, "autoPublish") ?? true, enabled: optional(bool)(input.enabled, "enabled") ?? true };
}

export function parseChannelUpdate(raw: unknown) {
  const input = object(raw, "body");
  assertKnownKeys(input, ["name", "enabled", "autoPublish", "accountName", "accountId"]);
  const account: Record<string, string> = {};
  for (const field of ["accountName", "accountId"]) {
    if (input[field] === undefined) continue;
    const value = nonempty(input[field], field).trim();
    if (!value || value.length > 255) throw new UserError(400, "Give 1 to 255 characters.", { field });
    account[field] = value;
  }
  const patch = {
    name: input.name === undefined ? undefined : nonempty(input.name, "name").trim(),
    enabled: optional(bool)(input.enabled, "enabled"),
    autoPublish: optional(bool)(input.autoPublish, "autoPublish"),
  };
  if (patch.name !== undefined && patch.name.length > 120) throw new UserError(400, "name must be at most 120 characters", { field: "name" });
  if (!Object.keys(account).length && patch.name === undefined && patch.enabled === undefined && patch.autoPublish === undefined) {
    throw new UserError(400, "Send name, enabled, autoPublish or account details.");
  }
  return { ...patch, account };
}

function uuidList(raw: unknown, field: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_IDS) throw new UserError(400, `${field} must be a list of at most ${MAX_IDS} IDs`, { field });
  return [...new Set(raw.map((v, i) => uuid(v, `${field}[${i}]`)))];
}

export type PublicationInput = { resourceType: "product" | "collection"; publish: string[]; unpublish: string[] };
export function parsePublicationInput(raw: unknown): PublicationInput {
  const input = object(raw, "body");
  assertKnownKeys(input, ["resourceType", "publish", "unpublish"]);
  const resourceType = oneOf("product", "collection")(input.resourceType, "resourceType");
  const publish = uuidList(input.publish, "publish");
  const unpublish = uuidList(input.unpublish, "unpublish");
  if (!publish.length && !unpublish.length) throw new UserError(400, "Provide publish or unpublish IDs", { field: "publish" });
  if (publish.length + unpublish.length > MAX_IDS) throw new UserError(400, `Update at most ${MAX_IDS} items per request`);
  const both = publish.find((id) => unpublish.includes(id));
  if (both) throw new UserError(400, "An item cannot be both published and unpublished in one request", { field: "unpublish" });
  return { resourceType, publish, unpublish };
}

/** The per-product matrix: `{ channels: [{ channel: handle or id, published }] }`. */
export function parseProductChannels(raw: unknown): { channel: string; published: boolean }[] {
  const input = object(raw, "body");
  assertKnownKeys(input, ["channels"]);
  if (!Array.isArray(input.channels) || !input.channels.length || input.channels.length > 50) throw new UserError(400, "channels must be a list of 1 to 50 entries", { field: "channels" });
  return input.channels.map((entry, i) => {
    const e = object(entry, `channels[${i}]`);
    assertKnownKeys(e, ["channel", "published"], `channels[${i}]`);
    return { channel: channelRef(e.channel, `channels[${i}].channel`), published: bool(e.published, `channels[${i}].published`) };
  });
}

export function channelRef(value: unknown, field: string): string {
  const text = nonempty(value, field).trim();
  if (!HANDLE.test(text) && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(text)) throw new UserError(400, `${field} must be a channel handle or id`, { field });
  return text.toLowerCase();
}

// ---- reads ----------------------------------------------------------------------------------

const iso = (d: Date | null) => (d ? d.toISOString() : null);

async function publishedCount(db: Queryable, orgId: string, handle: string): Promise<number> {
  const { rows } = await db.execute<{ n: number }>(sql`
    select count(*)::int as n from base.cm__products p
    where p.org_id = ${orgId} and p.status = 'active' and not p.is_gift_card
      and not ${excludedFromChannel(handle, { orgId: sql.raw("p.org_id") as never, id: sql.raw("p.id") as never }, true)}`);
  return rows[0]?.n ?? 0;
}

export async function readChannelRows(db: Queryable, orgId: string): Promise<ChannelRow[]> {
  return db.select().from(channels).where(eq(channels.orgId, orgId)).orderBy(asc(channels.createdAt), asc(channels.handle));
}

async function present(db: Queryable, orgId: string, row: ChannelRow | null, fallback?: { handle: string; name: string; kind: ChannelKind }): Promise<ChannelView> {
  const base = row ?? { ...fallback!, id: null, enabled: true, autoPublish: true, settings: {}, createdAt: null, updatedAt: null };
  return {
    id: row?.id ?? null, handle: base.handle, name: base.name, kind: base.kind, enabled: base.enabled, autoPublish: base.autoPublish,
    builtIn: !!builtIn(base.handle), settings: base.settings, publishedProductCount: await publishedCount(db, orgId, base.handle),
    // The feed is fetched with the storefront access token (header or `token` query parameter), so only the path is stored here.
    feed: FEED_KINDS.has(base.kind) ? { csv: `/feeds/${base.handle}/products.csv`, json: `/feeds/${base.handle}/products.${base.kind === "acp" ? "jsonl" : "json"}` } : null,
    createdAt: iso(row?.createdAt ?? null), updatedAt: iso(row?.updatedAt ?? null),
  };
}

/** Built-in channels (persisted or not) first in their fixed order, then the shop's own. */
export async function readChannels(db: Queryable, orgId: string): Promise<ChannelView[]> {
  const rows = await readChannelRows(db, orgId);
  const byHandle = new Map(rows.map((r) => [r.handle, r]));
  const out = await Promise.all(BUILT_IN_CHANNELS.map((b) => present(db, orgId, byHandle.get(b.handle) ?? null, b)));
  const custom = await Promise.all(rows.filter((r) => !builtIn(r.handle)).map((r) => present(db, orgId, r)));
  return [...out, ...custom];
}

export async function readChannel(db: Queryable, orgId: string, ref: string): Promise<ChannelView> {
  const row = await findChannel(db, orgId, ref);
  const known = builtIn(row?.handle ?? ref);
  if (!row && !known) throw new UserError(404, "Channel not found", { field: ["id"] });
  return present(db, orgId, row, known);
}

async function findChannel(db: Queryable, orgId: string, ref: string, lock = false): Promise<ChannelRow | null> {
  const isId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(ref);
  const query = db.select().from(channels).where(and(eq(channels.orgId, orgId), isId ? eq(channels.id, ref) : eq(channels.handle, ref)));
  const [row] = await (lock ? query.for("update") : query);
  return row ?? null;
}

export async function readPublications(db: Queryable, orgId: string, ref: string, resourceType: "product" | "collection") {
  const channel = await readChannel(db, orgId, ref);
  const rows = channel.id
    ? await db.select({ resourceId: channelPublications.resourceId, published: channelPublications.published, publishedAt: channelPublications.publishedAt })
      .from(channelPublications)
      .where(and(eq(channelPublications.orgId, orgId), eq(channelPublications.channelId, channel.id), eq(channelPublications.resourceType, resourceType)))
    : [];
  return {
    channel: { id: channel.id, handle: channel.handle, autoPublish: channel.autoPublish },
    resourceType,
    publications: rows.map((r) => ({ resourceId: r.resourceId, published: r.published, publishedAt: iso(r.publishedAt) })),
  };
}

// Built-ins have a stable handle before the first publication write materializes a row.
export async function channelDirectory(db: Queryable, orgId: string) {
  const rows = await readChannelRows(db, orgId);
  const byHandle = new Map(rows.map(row => [row.handle, row]));
  return [
    ...BUILT_IN_CHANNELS.map(b => byHandle.get(b.handle) ?? { ...b, id: null, enabled: true, autoPublish: true }),
    ...rows.filter(row => !builtIn(row.handle)),
  ];
}

/** Where a product is published, across every channel (the Product editor's Publishing card). */
export async function readProductChannels(db: Queryable, orgId: string, productId: string) {
  const [product] = await db.select({ id: products.id }).from(products).where(and(eq(products.orgId, orgId), eq(products.id, productId)));
  if (!product) throw new UserError(404, "Product not found", { field: ["id"] });
  const states = await publicationStates(db, orgId, "product", [productId], await channelDirectory(db, orgId));
  return { productId, channels: states(productId) };
}

export async function publicationStates(db: Queryable, orgId: string, type: PublicationInput["resourceType"], ids: string[],
  directory: Awaited<ReturnType<typeof channelDirectory>>) {
  const rows = await db.select().from(channelPublications)
    .where(and(eq(channelPublications.orgId, orgId), eq(channelPublications.resourceType, type), inArray(channelPublications.resourceId, ids)));
  const overrides = new Map(rows.map(row => [row.resourceId + ":" + row.channelId, row.published]));
  return (resourceId: string) => directory.map(({ id, handle, name, kind, enabled, autoPublish }) => ({
    id, handle, name, kind, enabled, autoPublish, published: overrides.get(resourceId + ":" + id) ?? autoPublish,
  }));
}

// ---- writes ---------------------------------------------------------------------------------

/** The channel row for a handle or id, stored on first use when it is a built-in. */
async function ensureChannel(tx: Tx, orgId: string, ref: string): Promise<ChannelRow> {
  const found = await findChannel(tx, orgId, ref, true);
  if (found) return found;
  const known = builtIn(ref);
  if (!known) throw new UserError(404, "Channel not found", { field: ["id"] });
  await tx.insert(channels).values({ orgId, id: randomUUIDv7(), handle: known.handle, name: known.name, kind: known.kind }).onConflictDoNothing();
  return (await findChannel(tx, orgId, ref, true))!;
}

export async function createChannel(tx: Tx, orgId: string, input: ReturnType<typeof parseChannelCreate>) {
  if (await findChannel(tx, orgId, input.handle, true)) throw new UserError(409, `A channel with handle ${input.handle} already exists`, { field: "handle", code: "TAKEN" });
  const [row] = await tx.insert(channels).values({ orgId, id: randomUUIDv7(), ...input }).returning();
  return { channel: await readChannel(tx, orgId, row.id), userErrors: [] };
}

export async function updateChannel(tx: Tx, orgId: string, ref: string, patch: ReturnType<typeof parseChannelUpdate>) {
  const row = await ensureChannel(tx, orgId, ref);
  if (row.kind === "online_store" && patch.autoPublish === false) {
    throw new UserError(400, ONLINE_STORE_GUARD, { field: "autoPublish" });
  }
  const { account, ...values } = patch;
  const set = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined));
  await tx.update(channels).set({ ...set, ...(Object.keys(account).length && { settings: { ...row.settings, ...account } }), updatedAt: new Date() }).where(and(eq(channels.orgId, orgId), eq(channels.id, row.id)));
  return { channel: await readChannel(tx, orgId, row.id), userErrors: [] };
}

async function requireResources(tx: Tx, orgId: string, type: "product" | "collection", ids: string[]) {
  if (!ids.length) return new Map<string, string>();
  const table = type === "product" ? products : collections;
  const found = await tx.select({ id: table.id, legacyId: table.legacyId }).from(table).where(and(eq(table.orgId, orgId), inArray(table.id, ids)));
  const map = new Map(found.map((r) => [r.id, r.legacyId.toString()]));
  const missing = ids.find((id) => !map.has(id));
  if (missing) throw new UserError(404, `${type === "product" ? "Product" : "Collection"} ${missing} was not found`, { code: "NOT_FOUND" });
  return map;
}

/** Publishes and unpublishes products or collections on one channel; queues `product_publications/update` or `collection_publications/update` for each. */
export async function setPublications(tx: Tx, orgId: string, ref: string, input: PublicationInput) {
  const ids = [...input.publish, ...input.unpublish];
  const legacy = await requireResources(tx, orgId, input.resourceType, ids);
  const channel = await ensureChannel(tx, orgId, ref);
  const now = new Date();
  const write = async (list: string[], published: boolean) => {
    if (!list.length) return;
    await tx.insert(channelPublications)
      .values(list.map((resourceId) => ({ orgId, channelId: channel.id, resourceType: input.resourceType, resourceId, published, publishedAt: published ? now : null })))
      .onConflictDoUpdate({ target: [channelPublications.orgId, channelPublications.channelId, channelPublications.resourceType, channelPublications.resourceId], set: { published, publishedAt: published ? now : null } });
  };
  await write(input.publish, true);
  await write(input.unpublish, false);
  const topic = input.resourceType === "product" ? "product_publications/update" : "collection_publications/update";
  const kind = input.resourceType === "product" ? "Product" : "Collection";
  for (const [list, published] of [[input.publish, true], [input.unpublish, false]] as const) {
    for (const id of list) await queueEvent(tx, orgId, topic, publicationPayload(input.resourceType, legacy.get(id)!, channel.handle, published, kind));
  }
  return { ...(await readPublications(tx, orgId, channel.id, input.resourceType)), userErrors: [] };
}

const publicationPayload = (type: string, legacyId: string, channel: string, published: boolean, kind: string) => ({
  [`${type}_id`]: Number(legacyId), admin_graphql_api_id: gid(kind, legacyId), channel, published,
});

/** The Product editor's matrix: sets one product's publication on several channels at once. */
export async function setProductChannels(tx: Tx, orgId: string, productId: string, entries: { channel: string; published: boolean }[]) {
  await setResourceChannels(tx, orgId, "product", productId, entries);
  return { ...(await readProductChannels(tx, orgId, productId)), userErrors: [] };
}

export async function setResourceChannels(tx: Tx, orgId: string, type: PublicationInput["resourceType"], resourceId: string,
  entries: { channel: string; published: boolean }[]) {
  const legacy = await requireResources(tx, orgId, type, [resourceId]);
  const latest = new Map(entries.map(e => [e.channel, e.published]));
  const topic = type === "product" ? "product_publications/update" : "collection_publications/update";
  const kind = type === "product" ? "Product" : "Collection";
  // Lock in the same order when two requests name overlapping sets of channels.
  for (const ref of [...latest.keys()].sort()) {
    const published = latest.get(ref)!;
    const channel = await ensureChannel(tx, orgId, ref);
    const publishedAt = published ? new Date() : null;
    await tx.insert(channelPublications).values({ orgId, channelId: channel.id, resourceType: type, resourceId, published, publishedAt })
      .onConflictDoUpdate({ target: [channelPublications.orgId, channelPublications.channelId, channelPublications.resourceType, channelPublications.resourceId], set: { published, publishedAt } });
    await queueEvent(tx, orgId, topic, publicationPayload(type, legacy.get(resourceId)!, channel.handle, published, kind));
  }
  return { resourceType: type, resourceId, userErrors: [] };
}
