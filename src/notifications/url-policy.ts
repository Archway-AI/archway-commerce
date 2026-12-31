// Shop host allow-list policy shared by checkout themes, checkout blocks, and notification checks.
// Kept free of HTML/CSS parser dependencies so engine cold start does not load parse5.
import { and, eq } from "drizzle-orm";
import type { Db, Queryable } from "../db/client.ts";
import { shopDomains } from "../db/schema.ts";
import { loadShopSettings } from "../shop/settings.ts";
import type { ShopSettings } from "../shop/settings.ts";

/** Each an origin and path, lower case, ending in `/`: an address is the shop's when it starts with one of them. */
export type UrlPolicy = { prefixes: readonly string[] };

const prefixOf = (raw: string | undefined | null): string | null => {
  const text = raw?.trim();
  if (!text) return null;
  try {
    const url = new URL(text.includes("://") ? text : `https://${text}`);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    const path = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
    return `${url.origin}${path}`.toLowerCase();
  } catch {
    return null;
  }
};

/** The shop's own addresses. `urls` are the deployment's (publicUrl, storefrontUrl). */
export async function urlPolicyFor(db: Queryable, orgId: string, urls?: { publicUrl?: string; storefrontUrl?: string }): Promise<UrlPolicy> {
  // One statement after the other: `db` may be a transaction, whose one connection must not be sent a statement while it runs another.
  const domains = await db.select({ host: shopDomains.host }).from(shopDomains).where(and(eq(shopDomains.orgId, orgId), eq(shopDomains.verified, true)));
  const settings = await loadShopSettings(db as Db, orgId).catch(() => null);
  return urlPolicyFrom(domains.map((d) => d.host), settings, urls);
}

/** urlPolicyFor from what it reads: the shop's verified domains and its settings (null when they could not be read). */
export function urlPolicyFrom(domains: string[], settings: Pick<ShopSettings, "media"> | null, urls?: { publicUrl?: string; storefrontUrl?: string }): UrlPolicy {
  const media = settings?.media;
  const cloudinary = media?.cloudinaryCloudName?.trim() ? `https://res.cloudinary.com/${media.cloudinaryCloudName.trim()}/` : null;
  const prefixes = [
    urls?.publicUrl, urls?.storefrontUrl, ...domains.map((host) => `https://${host}`),
    media?.s3PublicUrl, media?.cloudflareZoneUrl, media?.imgproxyUrl, cloudinary,
  ].map(prefixOf).filter((p): p is string => p !== null);
  return { prefixes: [...new Set(prefixes)] };
}

/**
 * Whether an address, already read as a client reads it (entities decoded once, by the parser), stays with the shop. Exported for text that is used
 * as written, with no decoding (the checkout theme's logo in CSS and in the page policy).
 */
export function hostAllowed(decoded: string, policy: UrlPolicy): boolean {
  // A client drops tabs and newlines inside an address and trims the ends.
  const text = decoded.replace(/[\t\n\r]/g, "").trim();
  if (text === "" || text.startsWith("#")) return true;
  if (/^\/(?![/\\])/.test(text)) return true;
  if (/^[/\\]/.test(text)) return false;
  if (/^data:image\/(?:png|jpeg|gif|webp|avif);base64,[A-Za-z0-9+/]+={0,2}$/i.test(text)) return true;
  if (/^cid:[^\s"'<>]+$/i.test(text)) return true;
  // A relative path with no scheme names no host.
  if (!/^[a-z][a-z0-9+.-]*:/i.test(text)) return !text.includes("\\");
  let url: URL;
  try { url = new URL(text); } catch { return false; }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return false;
  const at = `${url.origin}${url.pathname}`.toLowerCase();
  return policy.prefixes.some((p) => at.startsWith(p) || `${at}/` === p);
}
