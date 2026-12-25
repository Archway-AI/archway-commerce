// Back-in-stock waitlist (db/0892). A shopper subscribes with an email to a tracked variant that is out of stock (POST /storefront/v1/back-in-stock);
// when a stock change puts the variant's sellable quantity above zero, `notifyBackInStock` (called from queueLevelEvents, in the stock change's own
// transaction) claims the waiting rows, marks them notified and queues one `back_in_stock/notify` outbox row each, which deliverEmails turns into the
// restock email. A notified row is never claimed again: a later restock only emails shoppers who subscribed again.
import { createHash, randomUUIDv7 } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { Context } from "hono";
import { WriteError } from "../admin/input.ts";
import { isUuid, legacyIdFromString, parseAdminGid } from "../admin-graphql/gids.ts";
import { bindOrg, orgScope } from "../db/org-scope.ts";
import { withTx } from "../db/client.ts";
import type { Db, Queryable, Tx } from "../db/client.ts";
import { backInStockSubscriptions, outbox, products, redactedEmails, variants } from "../db/schema.ts";
import { readBoundedText } from "../http/body.ts";
import { clientRetryAfter, throttled } from "../http/client-limit.ts";
import { respondError } from "../http/errors.ts";
import { makeLimiter } from "../orders/rate-limit.ts";
import type { LimiterFactory } from "../orders/rate-limit.ts";
import { resolveByStorefrontToken } from "../shop/resolve.ts";
import { BACK_IN_STOCK_TOPIC, MAX_NOTIFY_BATCHES, NOTIFY_BATCH, emailHash, eraseWaitlistEmails, normalizeEmail, notifyBackInStock, sellableByVariant } from "./waitlist-notify.ts";
export { BACK_IN_STOCK_TOPIC, MAX_NOTIFY_BATCHES, NOTIFY_BATCH, eraseWaitlistEmails, normalizeEmail, notifyBackInStock };

const MAX_BODY_BYTES = 4096;
const MAX_EMAIL_LENGTH = 254;

const EMAIL_SHAPE = /^[^\s@<>(),;:"[\]\\]+@[^\s@<>(),;:"[\]\\]+\.[^\s@<>(),;:"[\]\\.]{2,}$/;
export const isEmailShape = (email: string) => email.length <= MAX_EMAIL_LENGTH && EMAIL_SHAPE.test(email);

export type SubscribeInput = { variantId: string; email: string; locale?: string | null };

/**
 * A shopper joins the waitlist of a variant that is out of stock. Succeeds the same way whether or not the address was already waiting (one `waiting` row
 * per shopper and variant), and for an address that was erased at its owner's request (nothing is stored), so the answer says nothing about who else
 * subscribed. Refused: a bad address (400), a variant that does not exist, is not tracked or is not on sale (404), and one that is in stock (409).
 */
export async function subscribeBackInStock(db: Db, orgId: string, input: SubscribeInput): Promise<{ subscribed: true }> {
  const email = typeof input.email === "string" ? input.email.trim() : "";
  if (!isEmailShape(email)) throw new WriteError(400, "a valid email is required");
  const locale = typeof input.locale === "string" && /^[A-Za-z0-9-]{2,35}$/.test(input.locale) ? input.locale : null;
  const normalized = normalizeEmail(email);
  return withTx(db, async (tx) => {
    const variantId = await resolveVariant(tx, orgId, input.variantId);
    const [row] = await tx.select({ id: variants.id, tracked: variants.inventoryTracked, policy: variants.inventoryPolicy, status: products.status, publishedAt: products.publishedAt })
      .from(variants).innerJoin(products, and(eq(products.orgId, variants.orgId), eq(products.id, variants.productId)))
      .where(and(eq(variants.orgId, orgId), eq(variants.id, variantId)));
    const onSale = row && row.status === "active" && (!row.publishedAt || row.publishedAt <= new Date());
    if (!row || !onSale || !row.tracked) throw new WriteError(404, "variant not found");
    // Lock the variant row before its levels: receivePurchaseOrder takes cm__variants FOR UPDATE and then the levels, so the opposite order could deadlock (40P01).
    await tx.execute(sql`select 1 from base.cm__variants where org_id = ${orgId} and id = ${variantId} for key share`);
    // A restock takes these rows FOR NO KEY UPDATE before it claims the waiting list, so a restock that is racing this request either commits first
    // (and this reads the new stock: 409) or waits for this to commit (and then claims this row).
    await tx.execute(sql`select 1 from base.cm__inventory_levels where org_id = ${orgId} and variant_id = ${variantId} order by location_id for share`);
    const bundle = await tx.execute(sql`select 1 from base.cm__bundle_components where org_id = ${orgId} and bundle_variant_id = ${variantId} limit 1`);
    if (bundle.rows.length) throw new WriteError(404, "variant not found");
    const sellable = (await sellableByVariant(tx, orgId, [variantId])).get(variantId) ?? 0;
    if (sellable > 0 || row.policy === "continue") throw new WriteError(409, "this item is in stock");
    const [erased] = await tx.select({ at: redactedEmails.redactedAt }).from(redactedEmails)
      .where(and(eq(redactedEmails.orgId, orgId), eq(redactedEmails.emailSha256, emailHash(normalized))));
    if (erased) return { subscribed: true as const };
    await tx.insert(backInStockSubscriptions).values({ orgId, id: randomUUIDv7(), variantId, email, emailNormalized: normalized, locale })
      .onConflictDoNothing({ target: [backInStockSubscriptions.orgId, backInStockSubscriptions.variantId, backInStockSubscriptions.emailNormalized], where: sql`status = 'waiting'` });
    return { subscribed: true as const };
  }, { orgId });
}

/** A variant named by its id, its Shopify gid or its numeric id. */
async function resolveVariant(tx: Tx, orgId: string, value: unknown): Promise<string> {
  const text = typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "";
  const parsed = parseAdminGid(text);
  const key = parsed ? (parsed.type === "ProductVariant" ? parsed.id : "") : text;
  if (isUuid(key)) return key.toLowerCase();
  const legacy = legacyIdFromString(key);
  if (legacy === null) throw new WriteError(400, "variantId is required");
  const [row] = await tx.select({ id: variants.id }).from(variants).where(and(eq(variants.orgId, orgId), eq(variants.legacyId, legacy)));
  if (!row) throw new WriteError(404, "variant not found");
  return row.id;
}

// ---- Admin ---------------------------------------------------------------------------------------------------------------------------------

export type WaitlistSubscriber = { id: string; email: string; status: string; locale: string | null; createdAt: string };

/**
 * Demand per variant, most waiting shoppers first. Counts are not personal data. `subscribers` (the waiting rows, oldest first) is read only when the
 * caller asks for it and may read personal data; without the right it is left out, not refused.
 */
export async function readWaitlistDemand(db: Db, orgId: string, opts: { includeSubscribers: boolean; mayReadPii: boolean; limit?: number }) {
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const { rows } = await db.execute<{ variant_id: string; product_id: string; product_title: string; variant_title: string; sku: string | null; waiting: number; notified: number; available: string | null }>(sql`
    with demand as (
      select variant_id, count(*) filter (where status = 'waiting')::int as waiting, count(*) filter (where status = 'notified')::int as notified
      from base.cm__back_in_stock_subscriptions where org_id = ${orgId} group by variant_id
      having count(*) filter (where status in ('waiting', 'notified')) > 0
      order by 2 desc, 1 limit ${limit}
    )
    select d.variant_id, v.product_id, p.title as product_title, v.title as variant_title, v.sku, d.waiting, d.notified,
      (select sum(i.on_hand::bigint - i.committed - i.reserved)::text from base.cm__inventory_levels i
        join base.cm__locations l on l.org_id = i.org_id and l.id = i.location_id and l.active and l.fulfills_online_orders
        where i.org_id = ${orgId} and i.variant_id = d.variant_id) as available
    from demand d
    join base.cm__variants v on v.org_id = ${orgId} and v.id = d.variant_id
    join base.cm__products p on p.org_id = v.org_id and p.id = v.product_id
    order by d.waiting desc, p.title, v.title`);
  const bySubscriber = new Map<string, WaitlistSubscriber[]>();
  if (opts.includeSubscribers && opts.mayReadPii && rows.length) {
    const s = backInStockSubscriptions;
    const found = await db.select({ id: s.id, variantId: s.variantId, email: s.email, status: s.status, locale: s.locale, createdAt: s.createdAt }).from(s)
      .where(and(eq(s.orgId, orgId), inArray(s.variantId, rows.map((r) => r.variant_id)), eq(s.status, "waiting"))).orderBy(asc(s.createdAt), asc(s.id)).limit(5000);
    for (const f of found) {
      const list = bySubscriber.get(f.variantId) ?? [];
      list.push({ id: f.id, email: f.email, status: f.status, locale: f.locale, createdAt: f.createdAt.toISOString() });
      bySubscriber.set(f.variantId, list);
    }
  }
  return {
    waitlist: rows.map((r) => ({
      variantId: r.variant_id, productId: r.product_id, productTitle: r.product_title, variantTitle: r.variant_title, sku: r.sku,
      waitingCount: r.waiting, notifiedCount: r.notified, available: Number(r.available ?? 0),
      ...(opts.includeSubscribers && opts.mayReadPii ? { subscribers: bySubscriber.get(r.variant_id) ?? [] } : {}),
    })),
  };
}

/** `cm.waitlist.remove`: one subscription is deleted (a shopper's request, or a merchant's clean-up). */
export async function removeWaitlistEntry(tx: Tx, orgId: string, id: string) {
  const s = backInStockSubscriptions;
  const gone = await tx.delete(s).where(and(eq(s.orgId, orgId), eq(s.id, id))).returning({ id: s.id });
  if (!gone.length) throw new WriteError(404, "waitlist entry not found");
  return { deleted: true, id };
}

// ---- Storefront ----------------------------------------------------------------------------------------------------------------------------

/**
 * POST /storefront/v1/back-in-stock {variantId, email, locale?}: the shop is named by its storefront access token (header, or `token` in the body),
 * as for /api/collect. Rate limited per client and per address; the address is only ever a hash in the limiter.
 */
export function waitlistStorefrontRoutes(db: Db, limiter: LimiterFactory = makeLimiter): Hono {
  const app = new Hono();
  const perClient = limiter({ name: "back-in-stock-client", max: 30, windowMs: 60_000 });
  const perEmail = limiter({ name: "back-in-stock-email", max: 5, windowMs: 3_600_000 });
  app.use("*", orgScope());
  app.post("/storefront/v1/back-in-stock", async (c: Context) => {
    try {
      const text = await readBoundedText(c.req.raw, MAX_BODY_BYTES);
      if (text === null) throw new WriteError(413, "the body is too large");
      let body: Record<string, unknown>;
      try {
        const parsed = JSON.parse(text);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
        body = parsed as Record<string, unknown>;
      } catch { throw new WriteError(400, "the body must be a JSON object"); }
      const token = c.req.header("X-Shopify-Storefront-Access-Token") ?? c.req.header("Shopify-Storefront-Private-Token") ?? (typeof body.token === "string" ? body.token : undefined);
      const orgId = await resolveByStorefrontToken(db, token);
      if (!orgId) return c.json({ error: "unknown storefront access token" }, 401);
      bindOrg(orgId);
      const wait = await clientRetryAfter(c, perClient, orgId);
      if (wait) return throttled(c, wait);
      const email = typeof body.email === "string" ? normalizeEmail(body.email) : "";
      if (email) {
        const emailWait = await perEmail.consume(`${orgId}:${emailHash(email)}`);
        if (emailWait) return throttled(c, emailWait);
      }
      const result = await subscribeBackInStock(db, orgId, { variantId: body.variantId as string, email: body.email as string, locale: body.locale as string | undefined });
      return c.json(result, 200, { "Cache-Control": "no-store" });
    } catch (error) {
      const refused = respondError(c, error);
      if (refused) return refused;
      throw error;
    }
  });
  return app;
}
