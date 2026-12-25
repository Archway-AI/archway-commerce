// Two decisions about the deployment as a whole, shared so every dev-only switch is refused by the same rule.
//
// A deployment is live when the host says production (VERCEL_ENV or NODE_ENV) or its Stripe key is a live key. A switch that loosens a safety rule
// for local work (ARCHWAY_WEBHOOKS_ALLOW_HTTP, ARCHWAY_DEV_ASSUME_CONSENT) is ignored on a live deployment.
import { checkoutOrigin } from "../checkout/origin.ts";
import { environmentName } from "../checkout/environment.ts";
import { logger } from "./log.ts";
import { isLiveStripeKey } from "../shop/payments.ts";
import { settingsFromEnv } from "../shop/settings.ts";

export const isLiveDeployment = (env: NodeJS.ProcessEnv, settings = settingsFromEnv(env)): boolean =>
  env.VERCEL_ENV === "production" || env.NODE_ENV === "production" || isLiveStripeKey(settings.stripe.secretKey);

/** Developer's own machine: no host names an environment and the Stripe key is not live. Only here may a missing setting fall back to localhost. */
export const isLocalDeployment = (env: NodeJS.ProcessEnv): boolean => environmentName(env) === "local" && !isLiveDeployment(env);

/** Where the storefront runs on a developer's machine (`pnpm dev` of the storefront). */
export const DEV_STOREFRONT_ORIGIN = "http://localhost:3000";

/** Environment names that mean a developer's or a test machine, as `local` does. Any other ARCHWAY_ENV (production, preview, staging) names a deployment. */
const WORKSTATION_ENVS = new Set(["local", "test", "development"]);

/**
 * A deployment shoppers reach: Vercel says production or preview (whatever ARCHWAY_ENV says), ARCHWAY_ENV names something other than a workstation,
 * or the Stripe key is live.
 */
export const isDeployedEnvironment = (env: NodeJS.ProcessEnv): boolean => {
  if (env.VERCEL_ENV === "production" || env.VERCEL_ENV === "preview") return true;
  const named = env.ARCHWAY_ENV?.trim();
  return named ? !WORKSTATION_ENVS.has(named) || isLiveDeployment(env) : !isLocalDeployment(env);
};

/**
 * A host that reaches this machine, as URL.parse gives it (IPv4 already in dotted form, so 127.1 and 2130706433 arrive as 127.0.0.x): localhost and
 * its subdomains with or without the trailing dot, 127/8, 0.0.0.0, and IPv6 ::1, :: and the IPv4-mapped forms of those.
 */
export const isLoopbackHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  return host === "localhost" || host.endsWith(".localhost") || /^(127(\.\d{1,3}){3}|0\.0\.0\.0)$/.test(host)
    || /^::1?$/.test(host) || /^::ffff:(7f[0-9a-f]{2}:[0-9a-f]{1,4}|0:0|127(\.\d{1,3}){3}|0\.0\.0\.0)$/.test(host);
};

/**
 * The origin a cart's checkout link is built on (src/checkout/origin.ts decides it). Only a developer's machine may use localhost, as a fallback or as
 * a configured address: a checkout link that names this machine goes nowhere for a shopper, so on a deployment a shop with no address, or one whose
 * address is loopback, is an error. ARCHWAY_ENV=test and development are workstations, as local is.
 */
export function checkoutOriginOrThrow(urls: { checkoutUrl?: string; storefrontUrl?: string; publicUrl?: string }, env: NodeJS.ProcessEnv = process.env): string {
  if (!isDeployedEnvironment(env)) return checkoutOrigin(urls);
  const origin = [urls.checkoutUrl, urls.storefrontUrl, urls.publicUrl].map((address) => address ? URL.parse(address) : null).find((url) => url?.protocol === "http:" || url?.protocol === "https:");
  if (!origin) throw new Error("ARCHWAY_PUBLIC_URL is not set: the shop's public URL is required outside local development, so the checkout link cannot be built");
  if (isLoopbackHost(origin.hostname)) throw new Error("ARCHWAY_PUBLIC_URL names this machine (localhost, 127.0.0.1, 0.0.0.0, [::1] or another loopback form): a shopper cannot reach it, so the checkout link cannot be built");
  return checkoutOrigin(urls);
}

/**
 * A deployment that is not on a developer's machine has no storefront or engine address to fall back to: links in the Storefront API, menus, sitemaps,
 * return links and the cart's checkoutUrl (ARCHWAY_PUBLIC_URL) would name localhost. A live deployment refuses to start without STOREFRONT_ORIGIN and ARCHWAY_STOREFRONT_URL; a preview starts, says so at error
 * level, and the Storefront API answers an error for a link it cannot build (src/content/common.ts) until it is set.
 */
const naturalList = (names: readonly string[]) => names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

export function assertStorefrontConfigured(env: NodeJS.ProcessEnv): void {
  if (isLocalDeployment(env)) return;
  const { urls } = settingsFromEnv(env);
  const missing = ([["STOREFRONT_ORIGIN", urls.storefrontOrigin], ["ARCHWAY_STOREFRONT_URL", urls.storefrontUrl], ["ARCHWAY_PUBLIC_URL", urls.publicUrl]] as const).filter(([, value]) => !value?.trim()).map(([name]) => name);
  if (!missing.length) return;
  if (isLiveDeployment(env)) throw new Error(`${naturalList(missing)} must be set on a live deployment: they say where the storefront and the engine are, and the links the engine builds would otherwise name localhost.`);
  logger.error("config.storefront_missing", new Error(`${naturalList(missing)} not set`), { reason: "the Storefront API and the cart's checkout links cannot be built until STOREFRONT_ORIGIN and ARCHWAY_PUBLIC_URL are set; set all three on every deployed environment" });
}

/**
 * Local disk is media storage for a developer's machine only: a deployed host loses its disk (Vercel keeps none between requests), so an
 * upload would vanish or fail with a 500. On any other deployment this reports the problem at error level and returns the reason, and
 * src/storage/config.ts makes uploads answer 503 with it until the shop or the deployment chooses lasting storage.
 */
export function checkMediaStorage(env: NodeJS.ProcessEnv, kind: string, opts: { log?: boolean } = {}): string | undefined {
  if (kind !== "local" || isLocalDeployment(env)) return undefined;
  const reason = "Uploads are off: this engine is deployed and its media storage is local disk, which a deployed host does not keep. "
    + "Choose S3-compatible storage, Cloudinary or Vercel Blob in the shop's media settings or the deployment's ARCHWAY_MEDIA_STORAGE (docs/media.md).";
  if (opts.log !== false) logger.error("config.media_storage_local", new Error("local disk media storage on a deployed engine"), { reason });
  return reason;
}

/**
 * ARCHWAY_DEV_ASSUME_CONSENT=1 (Mike, 6 Dec 2026: test without a consent banner until consent itself is under test): the checkout tracker, the
 * pixel and the collector treat analytics and marketing consent as granted when no consent signal exists. A real signal still decides, a denial
 * included. On a live deployment the flag is ignored, with a warning when `warn` is set (start-up passes it).
 */
export function assumeConsentFromEnv(env: NodeJS.ProcessEnv, opts: { warn?: boolean } = {}, settings = settingsFromEnv(env)): boolean {
  if (env.ARCHWAY_DEV_ASSUME_CONSENT !== "1") return false;
  if (isLiveDeployment(env, settings)) {
    if (opts.warn) logger.warn("consent.assume_refused", { reason: "ARCHWAY_DEV_ASSUME_CONSENT=1 is ignored on a live deployment (production, or a live Stripe key)" });
    return false;
  }
  return true;
}
