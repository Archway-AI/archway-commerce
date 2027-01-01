// Settings > Checkout > Customize theme: the shop's checkout theme, stored on its cm__checkout_settings row (db/0785) and served by
// GET and PUT /admin/v1/orgs/:orgId/checkout-theme. A PUT replaces the whole theme (a field left out is its default, so `PUT {}` resets it). Each
// save that changes something is one governed action (cm.checkout.theme_set), one version and one `shop/update` event. The logo must be on one of the
// shop's own hosts (notifications/urls.ts urlPolicyFor): checked when the theme is saved, when a held request runs, and again on every page and email
// that shows it, since a domain can stop being verified.
import { randomUUIDv7 } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { eq } from "drizzle-orm";
import type { Hono } from "hono";
import { UserError, WriteError, object } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { DEFAULT_THEME, emailBrand, parseLogoUrl, parseTheme, storedTheme, themeRender } from "../checkout/theme.ts";
import type { CheckoutTheme, EmailBrand, ThemeRender } from "../checkout/theme.ts";
import type { Write } from "../content/executors.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { checkoutSettings, outbox, shops } from "../db/schema.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { hostAllowed, urlPolicyFor } from "../notifications/url-policy.ts";
import type { UrlPolicy } from "../notifications/url-policy.ts";

/** The deployment's own addresses, which count as the shop's (urlPolicyFor). */
export type ShopUrls = { publicUrl?: string; storefrontUrl?: string };

const darkTheme = Object.freeze(parseTheme({ colorScheme: "dark" }));
export type ThemeView = { theme: CheckoutTheme; defaultTheme: CheckoutTheme; darkTheme: CheckoutTheme; version: number };

export async function readCheckoutTheme(db: Queryable, orgId: string): Promise<ThemeView> {
  const [row] = await db.select({ theme: checkoutSettings.theme, version: checkoutSettings.themeVersion }).from(checkoutSettings).where(eq(checkoutSettings.orgId, orgId));
  return { theme: storedTheme(row?.theme), defaultTheme: DEFAULT_THEME, darkTheme, version: row?.version ?? 0 };
}

/** Whether the logo is, now, on one of the shop's own hosts. */
export async function logoOnShopHost(db: Queryable, orgId: string, logoUrl: string, urls?: ShopUrls): Promise<boolean> {
  return logoOnPolicy(logoUrl, () => urlPolicyFor(db, orgId, urls));
}

/** logoOnShopHost against the shop's host rule, which `policy` reads only when the address itself can be served. */
async function logoOnPolicy(logoUrl: string, policy: () => Promise<UrlPolicy>): Promise<boolean> {
  // The bytes that are served: the logo goes into CSS, an email and the page policy as written, where no entity is decoded. So the address
  // must parse to itself with a DNS host, and the shop-host rule reads it with no decoding (urlAllowed decodes, which is right only for markup).
  try {
    if (parseLogoUrl(logoUrl) !== logoUrl) return false;
  } catch {
    return false;
  }
  return hostAllowed(logoUrl, await policy());
}

/** The theme a page shows, with the logo dropped when it is no longer on one of the shop's hosts. */
export async function shopThemeRender(db: Queryable, orgId: string, urls?: ShopUrls): Promise<ThemeRender> {
  const { theme } = await readCheckoutTheme(db, orgId);
  return themeRenderFor(theme, () => urlPolicyFor(db, orgId, urls));
}

/** shopThemeRender of a theme already read (storedTheme), with the shop's host rule from `policy`, which is asked only when the theme has a logo. */
export async function themeRenderFor(theme: CheckoutTheme, policy: () => Promise<UrlPolicy>): Promise<ThemeRender> {
  return themeRender(theme, { logo: theme.logoUrl ? await logoOnPolicy(theme.logoUrl, policy) : false });
}

/** The theme an email shows (the default email shell's `brand`), with the logo dropped when it is no longer on one of the shop's hosts. */
export async function shopEmailBrand(db: Queryable, orgId: string, urls?: ShopUrls): Promise<EmailBrand> {
  const { theme } = await readCheckoutTheme(db, orgId);
  return emailBrand(theme, { logo: theme.logoUrl ? await logoOnShopHost(db, orgId, theme.logoUrl, urls) : false });
}

/** A request body: the theme's tokens and, optionally, the version the caller read. */
export function themeInput(body: Record<string, unknown>): { theme: CheckoutTheme; expectedVersion?: number } {
  const { expectedVersion, ...tokens } = body;
  if (expectedVersion !== undefined && (typeof expectedVersion !== "number" || !Number.isInteger(expectedVersion) || expectedVersion < 0 || expectedVersion > 2_147_483_647)) {
    throw new UserError(400, "expectedVersion must be the version you read", { field: "expectedVersion" });
  }
  return { theme: parseTheme(tokens), ...(expectedVersion !== undefined ? { expectedVersion } : {}) };
}

async function requireShopLogo(db: Queryable, orgId: string, theme: CheckoutTheme, urls?: ShopUrls) {
  if (theme.logoUrl && !(await logoOnShopHost(db, orgId, theme.logoUrl, urls))) {
    throw new UserError(400, "logoUrl must be on one of the shop's own hosts: its storefront, a verified domain or its media host", { field: "logoUrl", code: "INVALID" });
  }
}

/** Serialises saves of one shop's theme (the shop row is the lock), checks the version the caller read, and writes only a change. */
export async function saveCheckoutTheme(tx: Tx, orgId: string, input: { theme: CheckoutTheme; expectedVersion?: number }) {
  const [shop] = await tx.select({ orgId: shops.orgId }).from(shops).where(eq(shops.orgId, orgId)).for("no key update");
  if (!shop) throw new WriteError(404, "Shop not found");
  const current = await readCheckoutTheme(tx, orgId);
  if (input.expectedVersion !== undefined && input.expectedVersion !== current.version) {
    throw new WriteError(409, `Version conflict. The current version is ${current.version}`);
  }
  if (isDeepStrictEqual(current.theme, input.theme)) return { ...current, unchanged: true };
  const version = current.version + 1;
  const stored = isDeepStrictEqual(input.theme, DEFAULT_THEME) ? null : input.theme;
  await tx.insert(checkoutSettings).values({ orgId, theme: stored, themeVersion: version })
    .onConflictDoUpdate({ target: checkoutSettings.orgId, set: { theme: stored, themeVersion: version } });
  await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "shop/update", payload: { changed: ["checkoutTheme"], checkoutTheme: input.theme, version } });
  return { theme: input.theme, defaultTheme: DEFAULT_THEME, darkTheme, version, unchanged: false };
}

export const checkoutThemeExecutors = (write: Write, urls?: ShopUrls): Executors => ({
  "cm.checkout.theme_set": async (ctx, p: Params) => {
    const input = themeInput(object(p.body ?? {}, "body"));
    // Checked again when it runs: the shop's domains may have changed while the request waited for approval.
    await requireShopLogo(ctx.db, ctx.orgId, input.theme, urls);
    return write(200, (tx, orgId) => saveCheckoutTheme(tx, orgId, input))(ctx, p);
  },
});

export function registerCheckoutThemeRoutes(app: Hono, kit: AdminKit, urls?: ShopUrls): void {
  const { db, org, read, write } = kit;
  app.get(`${org}/checkout-theme`, read((database, orgId) => readCheckoutTheme(database, orgId)));
  app.put(`${org}/checkout-theme`, write("cm.checkout.theme_set", async (orgId, body) => {
    await requireShopLogo(db, orgId, themeInput(body).theme, urls);
    return { body };
  }));
}
