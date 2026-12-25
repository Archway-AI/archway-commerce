// Delivers the storefront's Shopify-shaped webhooks from cm__outbox. A write to the catalog queues a row in its own
// transaction; this sends it. Each request carries the headers Shopify sends and an HMAC the storefront's webhook
// route verifies (app/api/webhooks/shopify/route.ts in archway-shop: base64 HMAC-SHA256 of the exact body).
//
// A deliverer claims rows with one statement that picks them FOR UPDATE SKIP LOCKED and pushes next_attempt_at out by a lease,
// then sends outside any transaction. Two deliverers never claim the same row, and a deliverer that dies mid-send
// leaves a row that comes due again when the lease ends. Rows of other topics (orders/create) are never touched.
//
// Two things call the deliverer: an admin write right after it commits (deliverInBackground, so a rename reaches the
// storefront in seconds and Vercel preview deployments, which run no cron, still deliver), and the cron route, which
// stays as the backstop that retries rows an inline send left pending.
import { createHmac } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { waitUntil } from "@vercel/functions";
import { Hono } from "hono";
import { editorialResource, publicEditorialFields } from "../catalog/editorial-notice.ts";
import type { Db } from "../db/client.ts";
import { boundTo } from "../db/org-scope.ts";
import { dbNow } from "../db/clock.ts";
import { outbox } from "../db/schema.ts";
import type { Topic } from "../events/catalogue.ts";
import { pinnedFetch } from "../events/egress.ts";
import { hasBearer } from "../http/bearer.ts";
import { logger } from "../ops/log.ts";
import { drainCoalesced } from "./coalesce.ts";
import { pickDue } from "./claim.ts";
import { settingsFromEnv } from "../shop/settings.ts";

const ARCHWAY_STOREFRONT_TOPICS = [
  "pages/delete",
  "blogs/create", "blogs/update", "blogs/delete",
  "articles/create", "articles/delete",
  "menus/create", "menus/update", "menus/delete",
] as const satisfies readonly Topic[];
const archwayTopics = new Set<string>(ARCHWAY_STOREFRONT_TOPICS);

/** Outbox topics accepted by the storefront delivery job. */
export const STOREFRONT_TOPICS = [
  "products/create", "products/update", "products/delete",
  "collections/create", "collections/update", "collections/delete",
  "metaobjects/create", "metaobjects/update", "metaobjects/delete",
  "shop/update", "pages/create", "pages/update", "articles/update",
  ...ARCHWAY_STOREFRONT_TOPICS,
] as const satisfies readonly Topic[];
export type StorefrontTopic = (typeof STOREFRONT_TOPICS)[number];

export type OutboxConfig = {
  fetch?: typeof fetch;
  /** The storefront's webhook route, e.g. https://shop.example.com/api/webhooks/shopify. */
  url?: string;
  /** The same secret the storefront reads as SHOPIFY_WEBHOOK_SECRET. */
  secret?: string;
  /** Sent as x-shopify-shop-domain. */
  shopDomain: string;
  /** The storefront deployment's Vercel protection-bypass secret, sent as x-vercel-protection-bypass. Keeps it out of the URL and its logs. */
  protectionBypass?: string;
  /** Optional shadow-soak sink base URL (WEBHOOKS_SHADOW_SINK_URL). When set, all outbound deliveries rewrite to this sink and never contact the original URL. */
  shadowSinkUrl?: string;
  /** The shop that owns the destination and signing secret. */
  onlyOrgId?: string;
};

const SHADOW_SCRUBBED_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "x-api-key", "x-vercel-protection-bypass"]);

/** Validates and normalizes WEBHOOKS_SHADOW_SINK_URL (http/https, no embedded credentials, query, or fragment; trailing slashes stripped). Fails closed on malformed non-empty values. */
export function parseWebhookShadowSinkUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("WEBHOOKS_SHADOW_SINK_URL must be a valid http:// or https:// URL");
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("WEBHOOKS_SHADOW_SINK_URL must be an http:// or https:// base URL without credentials, query, or fragment");
  }
  const path = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${path}`;
}

/** Resolves the effective shadow sink base URL from explicit config or process.env.WEBHOOKS_SHADOW_SINK_URL (failing closed if invalid). */
export function resolveWebhookShadowSinkBase(configured: string | undefined): string | undefined {
  return parseWebhookShadowSinkUrl(configured !== undefined ? configured : process.env.WEBHOOKS_SHADOW_SINK_URL);
}

/** Rewrites an outbound webhook delivery target and headers to the shadow sink when active, scrubbing sensitive auth headers. */
export function rewriteForWebhookShadowSink(
  shadowSinkBase: string | undefined,
  originalTarget: string,
  topic: string,
  headers: Record<string, string>,
): { url: string; headers: Record<string, string>; shadowed: boolean } {
  if (!shadowSinkBase) return { url: originalTarget, headers, shadowed: false };
  const scrubbed: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!SHADOW_SCRUBBED_HEADERS.has(k.toLowerCase())) scrubbed[k] = v;
  }
  scrubbed["x-archway-shadow-mode"] = "1";
  scrubbed["x-archway-shadow-original-target"] = printableHeader(originalTarget);
  return {
    url: `${shadowSinkBase}/webhook/commerce/${encodeURIComponent(topic)}`,
    headers: scrubbed,
    shadowed: true,
  };
}

export function outboxConfigFromEnv(env: NodeJS.ProcessEnv, settings = settingsFromEnv(env)): OutboxConfig {
  const { webhooks, urls } = settings;
  return {
    url: webhooks.storefrontUrl || undefined,
    secret: webhooks.storefrontSecret || undefined,
    protectionBypass: webhooks.storefrontProtectionBypass || undefined,
    shadowSinkUrl: parseWebhookShadowSinkUrl(env.WEBHOOKS_SHADOW_SINK_URL),
    shopDomain: urls.shopDomain || new URL(urls.publicUrl ?? "http://127.0.0.1:4318").host,
  };
}

export class OutboxNotConfigured extends Error {
  constructor() {
    super("Set ARCHWAY_STOREFRONT_WEBHOOK_URL and SHOPIFY_WEBHOOK_SECRET");
  }
}

/** The x-shopify-hmac-sha256 value: base64 of HMAC-SHA256 over the exact body bytes. */
export const signBody = (body: string, secret: string) => createHmac("sha256", secret).update(body, "utf8").digest("base64");

const BASE_DELAY_MS = 30_000;
const MAX_DELAY_MS = 60 * 60_000;
const LEASE_MS = 60_000;
/** A storefront webhook is dropped from the queue (the row stays, with its last error) after this many tries or this much age. db/0809 spells it too. */
export const MAX_ATTEMPTS = 12;
const MAX_AGE_MS = 7 * 24 * 3_600_000;
const REQUEST_TIMEOUT_MS = 10_000;
/** Most rows one claim takes. */
const BATCH = 25;
/**
 * What makes a row claimable at all, as literal SQL: the predicate of db/0809's cm__outbox_storefront_claim_ix. A bound parameter here
 * (attempts < $1) would keep a generic plan from proving it, and the claim would fall back to scanning every pending row of every topic.
 * A shop/update is sent only when it carries a policy.
 */
export const CLAIM_PREDICATE = sql.raw(`delivered_at is null and attempts < ${MAX_ATTEMPTS} and topic in (${STOREFRONT_TOPICS.map((t) => `'${t}'`).join(", ")})`
  + ` and (topic <> 'shop/update' or payload ? 'policy')`);

/** Wait after the nth failed attempt: 30 s, 1 min, 2 min ... capped at one hour. */
export const backoffMs = (attempts: number) => Math.min(BASE_DELAY_MS * 2 ** Math.max(0, attempts - 1), MAX_DELAY_MS);

export type DeliverOptions = {
  now?: Date;
  /** Most rows one call claims. */
  limit?: number;
  /** For tests. */
  fetch?: typeof fetch;
};
export type DeliverResult = { claimed: number; delivered: number; failed: number };

type Claimed = { org_id: string; id: string; topic: string; payload: { id?: number | string }; attempts: number };

/** Legacy settings and subscription names may predate header validation. */
export const printableHeader = (value: string) => value.replace(/[^\x20-\x7e]/g, "");

async function send(db: Db, config: Required<Pick<OutboxConfig, "url" | "secret">> & OutboxConfig, row: Claimed, fetcher: typeof fetch, shadowSinkBase: string | undefined): Promise<string | null> {
  try {
    const catalog = row.topic.startsWith("products/") || row.topic.startsWith("collections/");
    const archway = archwayTopics.has(row.topic);
    const editorial = archway ? undefined : editorialResource(row.topic);
    const { id } = row.payload;
    const publicFields = editorial && await publicEditorialFields(db, row.org_id, editorial, id);
    const body = JSON.stringify(catalog ? row.payload : { id, handle: publicFields?.handle });
    const rawHeaders: Record<string, string> = {
      "content-type": "application/json",
      "x-shopify-topic": archway ? `archway/${row.topic}` : row.topic,
      "x-shopify-hmac-sha256": signBody(body, config.secret),
      "x-shopify-shop-domain": printableHeader(config.shopDomain),
      // Stable across retries, so a receiver can drop a repeat.
      "x-shopify-webhook-id": row.id,
      ...(config.protectionBypass ? { "x-vercel-protection-bypass": printableHeader(config.protectionBypass) } : {}),
    };
    const delivery = rewriteForWebhookShadowSink(shadowSinkBase, config.url, row.topic, rawHeaders);
    const res = await fetcher(delivery.url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: delivery.headers,
      body,
    });
    if (res.status >= 200 && res.status < 300) {
      await res.body?.cancel();
      return null;
    }
    await res.body?.cancel();
    return `HTTP ${res.status}`;
  } catch (error) {
    return `${(error as Error).name}: ${(error as Error).message}`.slice(0, 500);
  }
}

/** Bound to `config.onlyOrgId` when the deployment serves one shop (org-scope.ts boundTo). */
export function deliverOutbox(db: Db, config: OutboxConfig, opts: DeliverOptions = {}): Promise<DeliverResult> {
  return boundTo(config.onlyOrgId, () => deliverOutboxOnce(db, config, opts));
}

async function deliverOutboxOnce(db: Db, config: OutboxConfig, opts: DeliverOptions): Promise<DeliverResult> {
  const { url, secret } = config;
  if (!url || !secret) throw new OutboxNotConfigured();
  const shadowSinkBase = resolveWebhookShadowSinkBase(config.shadowSinkUrl);
  const now = opts.now ?? new Date();
  const fetcher = opts.fetch ?? config.fetch ?? pinnedFetch({ allowInsecure: Boolean(shadowSinkBase), timeoutMs: REQUEST_TIMEOUT_MS });

  const dueAt = dbNow(opts.now);
  const eligible = sql`${CLAIM_PREDICATE} and next_attempt_at <= ${dueAt} and created_at > ${new Date(now.getTime() - MAX_AGE_MS)}`;
  const claimed = await db.execute<Claimed>(sql`
    with picked as materialized (${pickDue(outbox, eligible, opts.limit ?? BATCH, config.onlyOrgId)})
    update ${outbox} o set attempts = o.attempts + 1, next_attempt_at = ${new Date(now.getTime() + LEASE_MS)}
    from picked where o.org_id = picked.org_id and o.id = picked.id
    returning o.org_id, o.id, o.topic, o.payload, o.attempts`);

  const result: DeliverResult = { claimed: claimed.rows.length, delivered: 0, failed: 0 };
  await Promise.all(claimed.rows.map(async (row) => {
    const error = await send(db, { ...config, url, secret }, row, fetcher, shadowSinkBase);
    const key = and(eq(outbox.orgId, row.org_id), eq(outbox.id, row.id));
    // One line per delivery attempt. The error text comes from the receiver, so the logger cleans it.
    const line = { orgId: row.org_id, outboxId: row.id, topic: row.topic, attempt: row.attempts };
    if (error === null) {
      await db.update(outbox).set({ deliveredAt: now, lastError: null }).where(key);
      result.delivered++;
      logger.info("outbox.delivery", { ...line, outcome: "delivered" });
    } else {
      await db.update(outbox).set({ nextAttemptAt: new Date(now.getTime() + backoffMs(row.attempts)), lastError: error }).where(key);
      result.failed++;
      logger.warn("outbox.delivery", { ...line, outcome: "failed", error });
    }
  }));
  return result;
}

/**
 * Sends what a write just queued without holding up its response. On Vercel `waitUntil` keeps the function alive until
 * the send ends; elsewhere the promise simply runs on. A failure is logged and leaves its rows pending for the cron
 * route. Not configured is not an error: the rows wait. Asks that arrive while a send runs join it (coalesce.ts), which
 * then claims again until the queue is drained.
 */
export function deliverInBackground(db: Db, config: OutboxConfig, onlyOrgId = config.onlyOrgId): void {
  if (!config.url || !config.secret) return;
  const job = drainCoalesced(db, config, onlyOrgId, async () => {
    const scoped = config.onlyOrgId === onlyOrgId ? config : { ...config, onlyOrgId };
    return (await deliverOutbox(db, scoped)).claimed >= BATCH;
  },
    (error) => logger.error("outbox.inline_delivery_failed", error));
  if (!pending.has(job)) trackBackgroundDelivery(job);
}

/** Register a background send or drain whose caller has already handled failures. */
export function trackBackgroundDelivery(job: Promise<unknown>): void {
  pending.add(job);
  void job.finally(() => pending.delete(job));
  if (process.env.VERCEL) waitUntil(job);
}

const pending = new Set<Promise<unknown>>();

/** Waits for every background delivery started so far. Tests call it so one test's send cannot claim the next test's rows. */
export async function settleBackgroundDeliveries(): Promise<void> {
  while (pending.size) await Promise.allSettled([...pending]);
}

export type OutboxDeps = { cronSecret?: string; config: OutboxConfig };

export const outboxDepsFromEnv = (env: NodeJS.ProcessEnv, settings = settingsFromEnv(env)): OutboxDeps => ({ cronSecret: env.CRON_SECRET || undefined, config: outboxConfigFromEnv(env, settings) });

/** Vercel cron calls its path with GET and an `Authorization: Bearer $CRON_SECRET` header; POST serves other schedulers. */
export function outboxRoutes(db: Db, deps: OutboxDeps): Hono {
  const app = new Hono();
  app.on(["GET", "POST"], "/internal/outbox/deliver", async (c) => {
    if (!hasBearer(c.req.header("authorization"), deps.cronSecret)) return c.json({ error: "unauthorized" }, 401);
    try {
      return c.json(await deliverOutbox(db, deps.config));
    } catch (error) {
      if (error instanceof OutboxNotConfigured) return c.json({ error: error.message }, 503);
      throw error;
    }
  });
  return app;
}
