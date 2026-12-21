// The address a shop is known by to its apps (`example.myshopify.com`): what an app reads as X-Shopify-Shop-Domain and as `shop` in OAuth.
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { shops } from "../db/schema.ts";
import { loadShopSettings } from "./settings.ts";

/**
 * The shop's permanent domain (`cm__shops.myshopify_domain`, db/0844: set once when the shop is made, never changed, so an app's idea of the shop
 * survives a new public URL or custom domain). A shop made before it has none: then the setting `urls.shopDomain`, else the host of its public
 * URL, else its handle under myshopify.com, as before.
 */
export async function shopDomainOf(db: Db, orgId: string): Promise<string> {
  const [shop] = await db.select({ handle: shops.handle, myshopifyDomain: shops.myshopifyDomain }).from(shops).where(eq(shops.orgId, orgId));
  if (shop?.myshopifyDomain) return shop.myshopifyDomain;
  return legacyShopDomain(shop?.handle ?? orgId, (await loadShopSettings(db, orgId).catch(() => undefined))?.urls ?? {});
}

/**
 * The app-facing domain of a shop with no permanent one (a row from before db/0844): `urls.shopDomain`, else the host of `urls.publicUrl`, else
 * `<handle>.myshopify.com`. Read through the shop's own stored settings, not the request scope: a webhook is sent from the cron route and from
 * background jobs.
 */
export function legacyShopDomain(handle: string, urls: { shopDomain?: string; publicUrl?: string }): string {
  if (urls.shopDomain) return urls.shopDomain.toLowerCase();
  try { if (urls.publicUrl) return new URL(urls.publicUrl).host.toLowerCase(); } catch { /* fall through */ }
  return `${handle}.myshopify.com`;
}

/** The shop's numeric id as Shopify's REST shop resource and the compliance webhooks carry it: stable for the org, 48 bits (so it is exact as a JSON number). */
export const shopIdOf = (orgId: string): number => Number(BigInt(`0x${createHash("sha256").update(`shop:${orgId}`).digest("hex").slice(0, 12)}`));
