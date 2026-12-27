import { and, asc, eq, gt, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { allocateLegacyIds } from "../admin/catalog.ts";
import type { AdminKit } from "../admin/kit.ts";
import { listCollections } from "../admin/reads.ts";
import { assertKnownKeys, object, richTextInput, sanitizeRichText, UserError, WriteError } from "../admin/input.ts";
import { pageArgs, pageOf } from "../admin/paging.ts";
import type { Db, Tx } from "../db/client.ts";
import * as cm from "../db/schema.ts";
import { gid } from "../format.ts";
import { queueContentEvent } from "./common.ts";
import { oneOf } from "./input.ts";

/** Shopify's ShopPolicyType, and the title and handle each policy has on the storefront. */
export const POLICY_TYPES = {
  CONTACT_INFORMATION: { kind: "contact", title: "Contact information", handle: "contact-information" },
  LEGAL_NOTICE: { kind: "legal_notice", title: "Legal notice", handle: "legal-notice" },
  PRIVACY_POLICY: { kind: "privacy", title: "Privacy policy", handle: "privacy-policy" },
  REFUND_POLICY: { kind: "refund", title: "Refund policy", handle: "refund-policy" },
  SHIPPING_POLICY: { kind: "shipping", title: "Shipping policy", handle: "shipping-policy" },
  SUBSCRIPTION_POLICY: { kind: "subscription", title: "Subscription policy", handle: "subscription-policy" },
  TERMS_OF_SALE: { kind: "terms_of_sale", title: "Terms of sale", handle: "terms-of-sale" },
  TERMS_OF_SERVICE: { kind: "terms_of_service", title: "Terms of service", handle: "terms-of-service" },
} as const;

/** Shopify's documented limit on a subscription policy, 64 KB of UTF-8 including markup; stricter than the rich-text cap, so it stays. */
const MAX_SUBSCRIPTION_POLICY_BYTES = 64 * 1024;

/** A body of "" removes the policy, as saving an empty policy does in Shopify's admin. Any body is capped like every rich text. */
export function policyInput(body: Record<string, unknown>) {
  assertKnownKeys(body, ["type", "body"]);
  const type = oneOf(body.type, "type", Object.keys(POLICY_TYPES) as (keyof typeof POLICY_TYPES)[]);
  const bodyHtml = richTextInput(body.body, "body");
  if (type === "SUBSCRIPTION_POLICY" && Buffer.byteLength(bodyHtml, "utf8") > MAX_SUBSCRIPTION_POLICY_BYTES) {
    throw new UserError(400, `body must be at most ${MAX_SUBSCRIPTION_POLICY_BYTES} bytes of UTF-8 for a subscription policy`, { field: "body" });
  }
  return { type, bodyHtml };
}

/** What shopPolicyUpdate returns for a policy that exists. Subscription rows keep id null to match m1/v1. */
const policyView = (type: keyof typeof POLICY_TYPES, row: { legacyId: bigint; title: string; handle: string; bodyHtml: string }) => ({
  id: type === "SUBSCRIPTION_POLICY" ? null : gid("ShopPolicy", row.legacyId), type, title: row.title, handle: row.handle, body: row.bodyHtml,
});

/**
 * Sets (creates or replaces) one policy, or removes it when the body is empty. Setting the same text again writes nothing and queues nothing.
 * Answers in the shape of shopPolicyUpdate's payload: `shopPolicy` (null once removed) and `userErrors` (a refusal is a 4xx, so it is always empty here).
 */
export async function setPolicy(tx: Tx, orgId: string, input: ReturnType<typeof policyInput>) {
  const def = POLICY_TYPES[input.type];
  const t = cm.shopPolicies;
  const [current] = await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.kind, def.kind))).for("no key update");
  if (!input.bodyHtml.trim()) {
    if (!current) return { type: input.type, version: 0, unchanged: true, shopPolicy: null, userErrors: [] };
    await tx.delete(t).where(and(eq(t.orgId, orgId), eq(t.kind, def.kind)));
    await queueContentEvent(tx, orgId, "shop/update", { policy: def.kind, title: def.title, previousVersion: current.version, version: null, deleted: true });
    return { type: input.type, version: current.version, unchanged: false, shopPolicy: null, userErrors: [] };
  }
  // An empty body removes the policy (above); any other body is merchant rich text, sanitized like a page body. A body with
  // nothing left once sanitized (only a script, say) is refused rather than read as a removal the merchant did not ask for.
  const bodyHtml = sanitizeRichText(input.bodyHtml, "page", "body");
  if (!bodyHtml.trim()) throw new UserError(400, "body has no allowed content once sanitized; send an empty body to remove the policy", { field: "body" });
  if (current?.bodyHtml === bodyHtml) return { type: input.type, version: current.version, unchanged: true, shopPolicy: policyView(input.type, current), userErrors: [] };
  let version = 1;
  let row = current;
  if (current) {
    version = current.version + 1;
    [row] = await tx.update(t).set({ bodyHtml, version, updatedAt: sql`now()` }).where(and(eq(t.orgId, orgId), eq(t.kind, def.kind))).returning();
  } else {
    const [legacyId] = await allocateLegacyIds(tx, orgId);
    [row] = await tx.insert(t).values({ orgId, kind: def.kind, legacyId, title: def.title, handle: def.handle, bodyHtml }).returning();
  }
  await queueContentEvent(tx, orgId, "shop/update", { policy: def.kind, title: def.title, previousVersion: current?.version ?? null, version });
  return { type: input.type, version, unchanged: false, shopPolicy: policyView(input.type, row!), userErrors: [] };
}

// ---- reads: find a collection, page or blog by handle -------------------------------------------------------
// A rerunnable script must find what it made last time. The write routes answer with ids; these answer the question "is there one with this handle".

type Found = { id: string; legacyId: bigint; handle: string; title: string; version: number };
const found = (type: "Collection" | "OnlineStorePage" | "Blog", r: Found) => ({ id: r.id, gid: gid(type, r.legacyId), handle: r.handle, title: r.title, version: r.version });

export async function findByHandle(db: Db, orgId: string, kind: "collection" | "page" | "blog", handle: string) {
  if (kind === "collection") {
    const [r] = await db.select().from(cm.collections).where(and(eq(cm.collections.orgId, orgId), eq(cm.collections.handle, handle)));
    return r ? { ...found("Collection", r), ruleSet: r.ruleSet ?? null } : null;
  }
  if (kind === "page") {
    const [r] = await db.select().from(cm.pages).where(and(eq(cm.pages.orgId, orgId), eq(cm.pages.handle, handle)));
    return r ? found("OnlineStorePage", r) : null;
  }
  const [r] = await db.select().from(cm.blogs).where(and(eq(cm.blogs.orgId, orgId), eq(cm.blogs.handle, handle)));
  if (!r) return null;
  const articles = await db.select({ id: cm.articles.id, handle: cm.articles.handle, title: cm.articles.title }).from(cm.articles).where(and(eq(cm.articles.orgId, orgId), eq(cm.articles.blogId, r.id)));
  return { ...found("Blog", r), articles };
}

function presentPage(p: typeof cm.pages.$inferSelect, detail = false) {
  return { ...found("OnlineStorePage", p), templateSuffix: p.templateSuffix, isPublished: p.published,
    seo: { title: p.seoTitle, description: p.seoDescription }, ...(detail ? { body: p.bodyHtml } : {}),
    createdAt: p.createdAt, updatedAt: p.updatedAt };
}
function presentBlog(b: typeof cm.blogs.$inferSelect) {
  return { ...found("Blog", b), isPublished: b.publishedAt !== null && b.publishedAt <= new Date(), publishedAt: b.publishedAt,
    seo: { title: b.seoTitle, description: b.seoDescription }, createdAt: b.createdAt, updatedAt: b.updatedAt };
}

export function registerLookupRoutes(app: Hono, kit: AdminKit): void {
  const { org, read } = kit;
  for (const [path, kind] of [["collections", "collection"], ["pages", "page"], ["blogs", "blog"]] as const) {
    app.get(`${org}/${path}`, read(async (db, orgId, c) => {
      const handle = c.req.query("handle");
      // No handle on /collections: the admin's list of collections (src/admin/reads.ts). Pages and blogs list here.
      if (handle === undefined && path === "collections") return await listCollections(db, orgId, c);
      if (handle) return { [kind]: await findByHandle(db, orgId, kind, handle.toLowerCase()) };
      if (kind === "collection") throw new WriteError(400, "handle is required");
      const { limit, after } = pageArgs(c);
      if (kind === "page") {
        const t = cm.pages;
        const rows = await db.select().from(t).where(and(eq(t.orgId, orgId), after ? gt(t.id, after) : undefined)).orderBy(asc(t.id)).limit(limit + 1);
        const { items, pageInfo } = pageOf(rows, limit);
        return { pages: items.map((row) => presentPage(row)), pageInfo };
      }
      const t = cm.blogs;
      const rows = await db.select().from(t).where(and(eq(t.orgId, orgId), after ? gt(t.id, after) : undefined)).orderBy(asc(t.id)).limit(limit + 1);
      const { items, pageInfo } = pageOf(rows, limit);
      return { blogs: items.map(presentBlog), pageInfo };
    }));
  }

  app.get(`${org}/pages/:pageId`, read(async (db, orgId, c) => {
    const t = cm.pages;
    const [page] = await db.select().from(t).where(and(eq(t.orgId, orgId), eq(t.id, kit.id(c, "pageId"))));
    if (!page) throw new UserError(404, "Page not found", { field: "id" });
    return presentPage(page, true);
  }));
  app.get(`${org}/blogs/:blogId`, read(async (db, orgId, c) => {
    const t = cm.blogs;
    const [blog] = await db.select().from(t).where(and(eq(t.orgId, orgId), eq(t.id, kit.id(c, "blogId"))));
    if (!blog) throw new UserError(404, "Blog not found", { field: "id" });
    return presentBlog(blog);
  }));
}
