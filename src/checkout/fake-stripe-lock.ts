import { stripeSettingsFromEnv, type ShopSettings } from "../shop/settings.ts";

declare const validated: unique symbol;
export type FakeStripeOrigin = string & { readonly [validated]: true };

const fakeKey = (value?: string) => /^(sk|pk)_fakestripe_/.test(value?.trim() ?? "");

/** Validate before starting workers and again when a shop's stored keys become available.
 * Errors deliberately omit values, including the possibly malformed origin. */
export function fakeStripeOrigin(env: NodeJS.ProcessEnv, shop?: ShopSettings["stripe"]): FakeStripeOrigin | undefined {
  const { secretKey, publishableKey } = stripeSettingsFromEnv(env);
  if (env.ARCHWAY_LOADTEST_FAKE_STRIPE !== "1") {
    if ([secretKey, publishableKey, shop?.secretKey, shop?.publishableKey].some(fakeKey)) {
      throw new Error("FakeStripe keys require ARCHWAY_LOADTEST_FAKE_STRIPE=1");
    }
    return undefined;
  }
  const vercel = env.VERCEL_ENV?.trim().toLowerCase();
  if (env.ARCHWAY_ENV !== "loadtest" || vercel === "production" || vercel === "preview") {
    throw new Error("FakeStripe is forbidden outside ARCHWAY_ENV=loadtest or on Vercel production and preview deployments");
  }
  if (!/^sk_fakestripe_[a-zA-Z0-9_-]{16,}$/.test(secretKey ?? "")
      || !/^pk_fakestripe_[a-zA-Z0-9_-]{16,}$/.test(publishableKey ?? "")) {
    throw new Error("FakeStripe requires dedicated secret and publishable keys");
  }
  if ((shop?.secretKey && shop.secretKey !== secretKey) || (shop?.publishableKey && shop.publishableKey !== publishableKey)) {
    throw new Error("Shop keys conflict with the FakeStripe deployment");
  }
  const url = URL.parse(env.ARCHWAY_FAKE_STRIPE_URL ?? "");
  if (!url || !["http:", "https:"].includes(url.protocol) || url.origin !== env.ARCHWAY_FAKE_STRIPE_URL || url.port === "0") {
    throw new Error("ARCHWAY_FAKE_STRIPE_URL must be a canonical HTTP(S) origin");
  }
  return url.origin as FakeStripeOrigin;
}
