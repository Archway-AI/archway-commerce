// Minimal Shopify REST Admin shop probe: GET /admin/api/:version/shop.json
// Used by Shopify OAuth apps and connectors (Klaviyo, ShipStation, Zapier, ERPs) right after OAuth
// to verify the access token and read basic shop metadata.
import { and, eq, isNull } from "drizzle-orm";
import { Hono } from "hono";
import type { Context } from "hono";
import type { Db } from "../db/client.ts";
import { bindOrg, orgScope, withOrg } from "../db/org-scope.ts";
import { shops } from "../db/schema.ts";
import type { SharedToken } from "../governance/auth.ts";
import { mayReadPersonalData } from "../governance/pii.ts";
import { unsupportedVersion } from "../http/api-version.ts";
import { countryName } from "../orders/address.ts";
import { legacyShopDomain, shopIdOf } from "../shop/domain.ts";
import { currentShopSettings, shopSettings } from "../shop/settings.ts";
import { ADMIN_GRAPHQL_UNAUTHORIZED, authenticate, SCOPED_STAFF_REFUSAL } from "./routes.ts";

const WEIGHT_UNIT_MAP: Readonly<Record<string, string>> = {
  GRAMS: "g",
  KILOGRAMS: "kg",
  OUNCES: "oz",
  POUNDS: "lb",
};

function hostOf(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    return new URL(rawUrl).host.toLowerCase();
  } catch {
    return null;
  }
}

export function shopRestRoutes(db: Db, shared?: SharedToken): Hono {
  const app = new Hono();
  app.use("*", orgScope());

  app.get("/admin/api/:version/shop.json", async (c: Context) => {
    const unsupported = unsupportedVersion(c);
    if (unsupported) return unsupported;
    c.header("Cache-Control", "no-store");

    const credential = await authenticate(db, { shared }, c);
    if (!credential) return c.json(ADMIN_GRAPHQL_UNAUTHORIZED, 401);
    if (credential.actor.staffScopes) return c.json({ errors: SCOPED_STAFF_REFUSAL }, 403);

    const orgId = credential.actor.orgId;
    bindOrg(orgId);
    c.set("credential", credential);
    // The shop's own metadata is not customer personal data (src/governance/pii.ts SHOP_OWN_TYPES);
    // advertise the PII redaction posture header consistently with Admin GraphQL.
    if (!mayReadPersonalData(credential)) c.header("x-archway-pii", "redacted");

    const shop = await withOrg(orgId, async () => {
      const [row] = await db
        .select()
        .from(shops)
        .where(and(eq(shops.orgId, orgId), isNull(shops.disabledAt)));
      return row;
    });
    if (!shop) return c.json({ errors: "Not Found" }, 404);

    const urls = (await currentShopSettings(db, orgId).catch(() => shopSettings(orgId))).urls;
    const myshopifyDomain = shop.myshopifyDomain ?? legacyShopDomain(shop.handle ?? orgId, urls);
    const domain = hostOf(urls.storefrontOrigin ?? urls.storefrontUrl) ?? myshopifyDomain;
    const addr = (shop.address ?? {}) as Record<string, string | undefined>;
    const rawCountry = (addr.countryCode ?? shop.country ?? "US").trim().toUpperCase();
    const countryCode = /^[A-Z]{2}$/.test(rawCountry) ? rawCountry : "US";
    const resolvedCountryName = countryName(countryCode) ?? countryCode;
    const currency = shop.currency.trim();
    const moneyFormat = shop.moneyFormat;
    const moneyWithCurrencyFormat = shop.moneyWithCurrencyFormat ?? `${moneyFormat} ${currency}`;
    const createdAt = shop.createdAt.toISOString();

    return c.json({
      shop: {
        id: shopIdOf(orgId),
        name: shop.name,
        email: shop.email ?? shop.contactEmail ?? null,
        domain,
        myshopify_domain: myshopifyDomain,
        currency,
        country_code: countryCode,
        country_name: resolvedCountryName,
        iana_timezone: shop.ianaTimezone ?? "UTC",
        weight_unit: WEIGHT_UNIT_MAP[shop.weightUnit] ?? "g",
        taxes_included: shop.pricesIncludeTax,
        money_format: moneyFormat,
        money_with_currency_format: moneyWithCurrencyFormat,
        created_at: createdAt,
        updated_at: createdAt,
      },
    });
  });

  return app;
}
