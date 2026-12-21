// GET /admin/v1/orgs/:orgId/domains: what Settings > Domains shows. Read only, because a domain is bound to a shop by the platform (cm.shop.domain_set needs
// the platform credential: a hostname belongs to one shop across the deployment, so a shop cannot claim one itself). The answer lists the shop's domain
// rows, the address the shop is known by to apps, and the DNS records the operator creates at their DNS host. Nothing here calls DNS.
import { asc, eq } from "drizzle-orm";
import type { Hono } from "hono";
import type { AdminKit } from "../admin/kit.ts";
import type { Db } from "../db/client.ts";
import { shopDomains, shops } from "../db/schema.ts";
import { loadShopSettings } from "./settings.ts";
import { withOrg } from "../db/org-scope.ts";

const hostOf = (url: string | undefined): string | null => {
  if (!url) return null;
  try { return new URL(url).host.toLowerCase(); } catch { return null; }
};

export type DnsRecord = { type: "CNAME" | "ALIAS"; name: string; value: string | null };

/**
 * The record that points a hostname at the engine: a CNAME for a subdomain, an ALIAS (or CNAME flattening) for a bare domain, whose target is the host of
 * the shop's public URL (urls.publicUrl). `value` is null while that setting is empty: the page says so instead of inventing a target.
 */
// Public suffixes of two labels that are common enough to matter. Without the full public-suffix list, a name of three labels under one of these is still a bare domain.
const TWO_LABEL_SUFFIXES = new Set(["co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "com.au", "net.au", "org.au", "co.nz", "co.jp", "co.in", "co.za", "com.br", "com.mx", "com.ar", "com.tr", "com.sg", "com.hk", "com.cn", "co.kr", "co.il"]);
export function dnsRecordFor(host: string, target: string | null): DnsRecord {
  const labels = host.split(".");
  const bare = labels.length <= 2 || (labels.length === 3 && TWO_LABEL_SUFFIXES.has(labels.slice(1).join(".")));
  return { type: bare ? "ALIAS" : "CNAME", name: host, value: target };
}

async function domainAddresses(db: Db, orgId: string) {
  const { urls } = await loadShopSettings(db, orgId);
  const [shop] = await db.select({ handle: shops.handle, myshopifyDomain: shops.myshopifyDomain }).from(shops).where(eq(shops.orgId, orgId));
  const apiHost = hostOf(urls.publicUrl);
  return {
    primary: hostOf(urls.storefrontUrl),
    // The permanent domain (db/0844) first; a shop made before it keeps what it showed.
    shopDomain: shop?.myshopifyDomain ?? urls.shopDomain?.toLowerCase() ?? apiHost ?? (shop?.handle ? `${shop.handle}.myshopify.com` : null),
    apiHost,
  };
}

export function readDomains(db: Db, orgId: string) {
  return withOrg(orgId, () => readDomainsOnce(db, orgId));
}

async function readDomainsOnce(db: Db, orgId: string) {
  const { primary: primaryHost, shopDomain, apiHost } = await domainAddresses(db, orgId);
  const rows = await db.select({ host: shopDomains.host, verified: shopDomains.verified }).from(shopDomains).where(eq(shopDomains.orgId, orgId)).orderBy(asc(shopDomains.host));
  const hosts = new Map(rows.map((r) => [r.host, r.verified]));
  // The storefront's own host is the primary domain even when the platform has not bound it as a domain row yet: it then shows as not connected.
  if (primaryHost && !hosts.has(primaryHost)) hosts.set(primaryHost, false);
  const domains = [...hosts].map(([host, verified]) => ({
    host,
    primary: host === primaryHost,
    status: verified ? "connected" : "awaiting_verification",
    verified,
    /** Only an unverified domain still needs its record. */
    records: verified ? [] : [dnsRecordFor(host, apiHost)],
  })).sort((a, b) => Number(b.primary) - Number(a.primary) || a.host.localeCompare(b.host));
  return {
    shopDomain,
    primary: primaryHost,
    apiHost,
    domains,
    /** Shown beside the records: how a domain becomes connected. */
    verification: "The platform operator checks the DNS record and then marks the domain as verified. A domain that is not verified does not serve this store.",
  };
}

export function registerDomainsRoutes(app: Hono, kit: AdminKit): void {
  app.get(`${kit.org}/domains`, kit.read(async (db, orgId, c) => {
    if (c.req.query("view") === "summary") {
      const { primary, shopDomain } = await domainAddresses(db, orgId);
      return { primary, shopDomain };
    }
    return readDomains(db, orgId);
  }));
}
