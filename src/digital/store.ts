// Digital downloads: files attached to variants, and the grants a paid order line owes its buyer.
//
// A grant's link is `/downloads/:orgId/:grantId?sig=<mac>`. The mac is HMAC-SHA256 (ARCHWAY_CUSTOMER_SECRET) over the org, the grant and the grant's
// `token_sha256`, which is the digest of a random per-grant nonce kept nowhere else. So a link can be rebuilt for the thank-you and status pages
// without storing the secret part, a database read alone forges nothing, and rotating `token_sha256` (reissue) kills every earlier link at once.
// A download is one conditional UPDATE: the cap, the expiry, the revocation and the order's state are all in its WHERE, so concurrent downloads
// cannot pass `max_downloads` and a cancelled or refunded order stops downloading on the next request.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { digitalAssets, digitalDownloadGrants, orderLines, orders } from "../db/schema.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { prepared } from "../db/prepared.ts";
import { mac, safeEqual } from "../customer/crypto.ts";

export type DigitalAsset = typeof digitalAssets.$inferSelect;
export type DigitalGrant = typeof digitalDownloadGrants.$inferSelect;
type OrderState = Pick<typeof orders.$inferSelect, "orgId" | "id" | "status" | "financialStatus" | "holdReason">;

const DAY_MS = 24 * 3600 * 1000;

/** The digest stored in a new grant: random, so it names nothing about the buyer or the file. */
export const newTokenDigest = (): string => createHash("sha256").update(randomBytes(32)).digest("hex");

export const grantSignature = (secret: string, orgId: string, grantId: string, tokenSha256: string): string =>
  mac(secret, "digital-download", `${orgId}:${grantId}:${tokenSha256}`);

/** Whether `sig` is the grant's current signature, compared in constant time. */
export const signatureValid = (secret: string, grant: Pick<DigitalGrant, "orgId" | "id" | "tokenSha256">, sig: string): boolean =>
  sig.length > 0 && sig.length <= 128 && safeEqual(sig, grantSignature(secret, grant.orgId, grant.id, grant.tokenSha256));

export const downloadUrl = (publicUrl: string, secret: string, grant: Pick<DigitalGrant, "orgId" | "id" | "tokenSha256">): string =>
  `${publicUrl.replace(/\/+$/, "")}/downloads/${grant.orgId}/${grant.id}?sig=${grantSignature(secret, grant.orgId, grant.id, grant.tokenSha256)}`;

/** Whether an order owes its buyer files: paid (or partly refunded), not cancelled, not held. A fully refunded order is `refunded` and owes none. */
export const orderOwesFiles = (o: Pick<OrderState, "status" | "financialStatus" | "holdReason">): boolean =>
  o.status !== "cancelled" && o.holdReason === null && (o.financialStatus === "paid" || o.financialStatus === "partially_refunded");

/** A filename safe in a header and on a disk: no path, no control characters, no quotes, at most 255 characters. */
export function safeFilename(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f\u007f"<>:|?*\\]/g, "_").replace(/^\.+/, "").trim().slice(0, 255);
  return cleaned || "download";
}

/** The Content-Disposition of an attachment: an ASCII fallback and the RFC 5987 name. */
export function attachmentHeader(filename: string): string {
  const name = safeFilename(filename);
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/%/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

/** A type a browser never renders inline from a download: anything that could run script is served as opaque bytes. */
export function servedType(contentType: string): string {
  return /^(?:text\/html|application\/xhtml|image\/svg|text\/xml|application\/xml|text\/javascript|application\/javascript)/i.test(contentType) ? "application/octet-stream" : contentType;
}

export const assetView = (a: DigitalAsset) => ({
  id: a.id, variantId: a.variantId, filename: a.filename, contentType: a.contentType, byteSize: a.byteSize, sha256: a.sha256,
  maxDownloads: a.maxDownloads, linkTtlDays: a.linkTtlDays, createdAt: a.createdAt.toISOString(),
});

export async function listAssets(db: Queryable, orgId: string, variantId: string): Promise<DigitalAsset[]> {
  return db.select().from(digitalAssets).where(and(eq(digitalAssets.orgId, orgId), eq(digitalAssets.variantId, variantId))).orderBy(asc(digitalAssets.createdAt), asc(digitalAssets.id));
}

type DigitalOrderLineAsset = {
  lineId: string;
  assetId: string;
  maxDownloads: number | null;
  linkTtlDays: number | null;
};

const digitalOrderLineAssets = prepared<[orgId: string, orderId: string], DigitalOrderLineAsset>("digital_order_line_assets", sql`
  select l.id as "lineId", a.id as "assetId", a.max_downloads as "maxDownloads", a.link_ttl_days as "linkTtlDays"
  from base.cm__order_lines l
  join base.cm__digital_assets a on a.org_id = l.org_id and a.variant_id = l.variant_id
  where l.org_id = $1 and l.order_id = $2 and l.variant_id is not null and coalesce(l.edited_quantity, l.quantity) > 0
  order by l.id asc, a.created_at asc, a.id asc`);

/**
 * Makes the grants a paid order owes: one per (order line, asset) of a variant that has files, once. Safe to run again (a grant that exists is
 * kept as it is, revoked or not: only a reissue brings it back). Returns the number made. An order that owes nothing yet (unpaid, held,
 * cancelled) makes none, and hold release calls this again.
 */
export async function issueDigitalGrants(tx: Tx, order: OrderState, now: Date = new Date()): Promise<number> {
  if (!orderOwesFiles(order)) return 0;
  const rows = await digitalOrderLineAssets(tx, order.orgId, order.id);
  if (!rows.length) return 0;
  const inserted = await tx.insert(digitalDownloadGrants).values(rows.map((row) => ({
    orgId: order.orgId,
    id: randomUUID(),
    orderId: order.id,
    orderLineId: row.lineId,
    assetId: row.assetId,
    tokenSha256: newTokenDigest(),
    maxDownloads: row.maxDownloads,
    expiresAt: row.linkTtlDays === null ? null : new Date(now.getTime() + row.linkTtlDays * DAY_MS),
  }))).onConflictDoNothing({ target: [digitalDownloadGrants.orgId, digitalDownloadGrants.orderLineId, digitalDownloadGrants.assetId] })
    .returning({ id: digitalDownloadGrants.id });
  return inserted.length;
}

/** Revokes every live grant of an order (cancel, full refund, staff). Returns how many were revoked now. */
export async function revokeDigitalGrants(tx: Queryable, orgId: string, orderId: string, grantId?: string): Promise<number> {
  const rows = await tx.update(digitalDownloadGrants).set({ revokedAt: sql`now()` })
    .where(and(eq(digitalDownloadGrants.orgId, orgId), eq(digitalDownloadGrants.orderId, orderId), isNull(digitalDownloadGrants.revokedAt), ...(grantId ? [eq(digitalDownloadGrants.id, grantId)] : [])))
    .returning({ id: digitalDownloadGrants.id });
  return rows.length;
}

/**
 * A fresh link for one grant (or every grant of the order): a new digest (every earlier link stops working), the count back at zero, the lifetime
 * restarted, and the revocation lifted. Grants the order should hold but does not (a file attached after the sale) are made first. Refused for an
 * order that owes no files. Returns the grants after the change.
 */
export async function reissueDigitalGrants(tx: Tx, order: OrderState, grantId?: string, now: Date = new Date()): Promise<DigitalGrant[] | null> {
  if (!orderOwesFiles(order)) return null;
  await issueDigitalGrants(tx, order, now);
  const mine = await tx.select({ id: digitalDownloadGrants.id, assetId: digitalDownloadGrants.assetId }).from(digitalDownloadGrants)
    .where(and(eq(digitalDownloadGrants.orgId, order.orgId), eq(digitalDownloadGrants.orderId, order.id), ...(grantId ? [eq(digitalDownloadGrants.id, grantId)] : [])));
  if (grantId && !mine.length) return null;
  if (!mine.length) return [];
  const assets = new Map((await tx.select().from(digitalAssets).where(and(eq(digitalAssets.orgId, order.orgId), inArray(digitalAssets.id, [...new Set(mine.map((m) => m.assetId))])))).map((a) => [a.id, a]));
  for (const grant of mine) {
    const asset = assets.get(grant.assetId);
    await tx.update(digitalDownloadGrants).set({
      tokenSha256: newTokenDigest(), downloadCount: 0, revokedAt: null, lastDownloadedAt: null,
      expiresAt: asset?.linkTtlDays == null ? null : new Date(now.getTime() + asset.linkTtlDays * DAY_MS),
    }).where(and(eq(digitalDownloadGrants.orgId, order.orgId), eq(digitalDownloadGrants.id, grant.id)));
  }
  return listGrants(tx, order.orgId, order.id);
}

export type GrantRow = DigitalGrant & { filename: string; contentType: string; byteSize: number; productTitle: string; variantTitle: string };

export async function listGrants(db: Queryable, orgId: string, orderId: string): Promise<GrantRow[]> {
  const rows = await db.select({
    grant: digitalDownloadGrants, filename: digitalAssets.filename, contentType: digitalAssets.contentType, byteSize: digitalAssets.byteSize,
    productTitle: orderLines.productTitle, variantTitle: orderLines.variantTitle,
  }).from(digitalDownloadGrants)
    .innerJoin(digitalAssets, and(eq(digitalAssets.orgId, digitalDownloadGrants.orgId), eq(digitalAssets.id, digitalDownloadGrants.assetId)))
    .innerJoin(orderLines, and(eq(orderLines.orgId, digitalDownloadGrants.orgId), eq(orderLines.id, digitalDownloadGrants.orderLineId)))
    .where(and(eq(digitalDownloadGrants.orgId, orgId), eq(digitalDownloadGrants.orderId, orderId)))
    .orderBy(asc(digitalDownloadGrants.createdAt), asc(digitalDownloadGrants.id));
  return rows.map((r) => ({ ...r.grant, filename: r.filename, contentType: r.contentType, byteSize: r.byteSize, productTitle: r.productTitle, variantTitle: r.variantTitle }));
}

export type ShownLink = { filename: string; byteSize: number; url: string; remaining: number | null; expiresAt: string | null };

/** The links a buyer is shown for an order: live grants only, and none when the order owes no files. */
export async function buyerLinks(db: Queryable, order: OrderState, secret: string | undefined, publicUrl: string, now: Date = new Date()): Promise<ShownLink[]> {
  if (!secret || !orderOwesFiles(order)) return [];
  return (await listGrants(db, order.orgId, order.id))
    .filter((g) => g.revokedAt === null && (g.expiresAt === null || g.expiresAt > now) && (g.maxDownloads === null || g.downloadCount < g.maxDownloads))
    .map((g) => ({
      filename: g.filename, byteSize: g.byteSize, url: downloadUrl(publicUrl, secret, g),
      remaining: g.maxDownloads === null ? null : g.maxDownloads - g.downloadCount, expiresAt: g.expiresAt?.toISOString() ?? null,
    }));
}

export type Claim =
  | { kind: "ok"; grant: DigitalGrant; asset: DigitalAsset }
  | { kind: "not_found" }
  | { kind: "gone"; why: "revoked" | "expired" | "exhausted" | "order" };

/** Counts one download if, and only if, the grant is live right now. The statement is atomic: the row lock makes concurrent claims take turns against the cap. */
export async function claimDownload(db: Queryable, orgId: string, grantId: string, secret: string, sig: string): Promise<Claim> {
  const [grant] = await db.select().from(digitalDownloadGrants).where(and(eq(digitalDownloadGrants.orgId, orgId), eq(digitalDownloadGrants.id, grantId)));
  // The signature is checked before anything about the grant's state is told, so a stranger learns nothing about a grant they cannot name.
  if (!grant || !signatureValid(secret, grant, sig)) return { kind: "not_found" };
  const claimed = await db.execute<{ id: string }>(sql`
    update base.cm__digital_download_grants g
       set download_count = g.download_count + 1, last_downloaded_at = now()
     where g.org_id = ${orgId} and g.id = ${grantId} and g.token_sha256 = ${grant.tokenSha256}
       and g.revoked_at is null and (g.expires_at is null or g.expires_at > now())
       and (g.max_downloads is null or g.download_count < g.max_downloads)
       and exists (select 1 from base.cm__orders o where o.org_id = g.org_id and o.id = g.order_id
                    and o.status <> 'cancelled' and o.hold_reason is null and o.financial_status in ('paid', 'partially_refunded'))
    returning g.id`);
  const [asset] = await db.select().from(digitalAssets).where(and(eq(digitalAssets.orgId, orgId), eq(digitalAssets.id, grant.assetId)));
  if (claimed.rows.length === 1 && asset) return { kind: "ok", grant, asset };
  if (claimed.rows.length === 1) { await releaseDownload(db, orgId, grantId); return { kind: "not_found" }; }
  const [now] = (await db.execute<{ revoked: boolean; expired: boolean; exhausted: boolean; owes: boolean }>(sql`
    select g.revoked_at is not null as revoked, (g.expires_at is not null and g.expires_at <= now()) as expired,
           (g.max_downloads is not null and g.download_count >= g.max_downloads) as exhausted,
           exists (select 1 from base.cm__orders o where o.org_id = g.org_id and o.id = g.order_id
                    and o.status <> 'cancelled' and o.hold_reason is null and o.financial_status in ('paid', 'partially_refunded')) as owes
      from base.cm__digital_download_grants g where g.org_id = ${orgId} and g.id = ${grantId}`)).rows;
  if (!now) return { kind: "not_found" };
  return { kind: "gone", why: now.revoked ? "revoked" : !now.owes ? "order" : now.expired ? "expired" : "exhausted" };
}

/** Gives back a count claimed for a file that could not be read, so a storage failure does not use up a buyer's download. */
export async function releaseDownload(db: Queryable, orgId: string, grantId: string): Promise<void> {
  await db.update(digitalDownloadGrants).set({ downloadCount: sql`greatest(${digitalDownloadGrants.downloadCount} - 1, 0)` })
    .where(and(eq(digitalDownloadGrants.orgId, orgId), eq(digitalDownloadGrants.id, grantId)));
}
