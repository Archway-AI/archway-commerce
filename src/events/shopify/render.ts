// From an outbox row to the body Shopify would send. The outbox keeps Archway's own payload (the storefront's revalidation, the e-mails and the
// server-side events read it); a webhook subscriber gets Shopify's REST resource JSON for the topic. A renderer reads the resource the row names
// and writes it in Shopify's shape; a topic without one (Archway's own topics) is sent as the outbox payload.
//
// A renderer reads the resource at delivery time. Deliveries keep the rendered body for retry.
import { and, eq, inArray, or } from "drizzle-orm";
import type { Db } from "../../db/client.ts";
import { metafields, type WebhookMetafield } from "../../db/schema.ts";
import { gid } from "../../format.ts";
import type { Topic } from "../catalogue.ts";

export type RenderContext = {
  db: Db;
  orgId: string;
  /** The catalogue topic of the row. */
  topic: Topic | string;
  /** The shop's address as its apps know it (`example.myshopify.com`). */
  shopDomain: string;
  /** The subscription's `metafieldNamespaces`: the namespaces whose metafields go in a `metafields` array on the payload. */
  metafieldNamespaces: string[];
  metafields?: WebhookMetafield[];
  /** When the event was queued. */
  at: Date;
  /** What renderers read in one delivery run (deliverWebhooks), by org and resource: see `once`. None: every render reads afresh. */
  memo?: Map<string, Promise<unknown>>;
};

/**
 * `read` once per delivery run for `key` in the org: a resource that several deliveries of one run render (an order's three subscribers, or its
 * orders/create and orders/paid) is read once. What is kept must depend only on the org and the resource, never on the topic, the subscription
 * or the time, and nothing may change it. A failed read is not kept.
 */
export function once<T>(ctx: RenderContext, key: string, read: () => Promise<T>): Promise<T> {
  if (!ctx.memo) return read();
  const k = `${ctx.orgId}:${key}`;
  let kept = ctx.memo.get(k) as Promise<T> | undefined;
  if (!kept) {
    kept = read();
    ctx.memo.set(k, kept);
    kept.catch(() => ctx.memo!.delete(k));
  }
  return kept;
}

/** Writes the resource a row names as Shopify's REST payload. `payload` is the outbox row's. */
/** A renderer throws this when the resource its event names is gone (deleted before the first try). The delivery is dropped, not retried: the delete event follows. */
export class ResourceGone extends Error {}

export type Renderer = (ctx: RenderContext, payload: Record<string, unknown>) => Promise<unknown>;

const registry = new Map<string, Renderer>();
/** Registers the renderers of a family of topics (one call per file in src/events/shopify/). */
export function registerRenderers(renderers: Record<string, Renderer>): void {
  for (const [topic, renderer] of Object.entries(renderers)) {
    if (registry.has(topic)) throw new Error(`two renderers for ${topic}`);
    registry.set(topic, renderer);
  }
}
export const hasRenderer = (topic: string) => registry.has(topic);

/** The body for one outbox row, before `includeFields`. Topics with no renderer are sent as the outbox payload. */
export async function renderPayload(ctx: RenderContext, payload: Record<string, unknown>): Promise<unknown> {
  const renderer = registry.get(ctx.topic);
  return renderer ? renderer(ctx, payload) : payload;
}

// ---- metafields -------------------------------------------------------------------------------

/** A metafield as a REST payload carries it. */
export type MetafieldPayload = {
  id: number; namespace: string; key: string; value: string; type: string; description: null; owner_id: number; owner_resource: string;
  created_at: string; updated_at: string; admin_graphql_api_id: string;
};

/**
 * Adds `metafields` (the subscription's namespaces and exact keys) to a rendered resource. `ownerType` is the name the table stores, `ownerResource`
 * Shopify's (`product`), `ownerUuid` the row's id and `ownerLegacyId` its numeric id. Omit the array if no selector was supplied.
 */
export async function withMetafields<T extends object>(
  ctx: RenderContext, rendered: T, owner: { type: string; resource: string; uuid: string; legacyId: number },
): Promise<T | (T & { metafields: MetafieldPayload[] })> {
  const selected = ctx.metafields ?? [];
  if (!ctx.metafieldNamespaces.length && !selected.length) return rendered;
  const matches = or(
    ctx.metafieldNamespaces.length ? inArray(metafields.namespace, ctx.metafieldNamespaces) : undefined,
    ...selected.map(({ namespace, key }) => and(eq(metafields.namespace, namespace), eq(metafields.key, key))),
  );
  const rows = await ctx.db.select().from(metafields).where(and(
    eq(metafields.orgId, ctx.orgId), eq(metafields.ownerType, owner.type as never), eq(metafields.ownerId, owner.uuid), matches,
  )).orderBy(metafields.namespace, metafields.key);
  return {
    ...rendered,
    metafields: rows.map((m) => ({
      id: Number(m.legacyId), namespace: m.namespace, key: m.key, value: m.value, type: m.type, description: null, owner_id: owner.legacyId,
      owner_resource: owner.resource, created_at: m.createdAt.toISOString(), updated_at: m.updatedAt.toISOString(), admin_graphql_api_id: gid("Metafield", m.legacyId),
    })),
  };
}
