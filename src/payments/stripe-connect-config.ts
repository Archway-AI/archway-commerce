import { WriteError } from "../admin/input.ts";
import { isLivePaymentsAllowed } from "./port.ts";

export const connectPublishableKey = (live: boolean, env: NodeJS.ProcessEnv = process.env): string | undefined =>
  (live ? env.STRIPE_PLATFORM_LIVE_PUBLISHABLE_KEY : env.STRIPE_PLATFORM_TEST_PUBLISHABLE_KEY)?.trim() || undefined;

export function connectConfig(live: boolean, env: NodeJS.ProcessEnv = process.env) {
  const testClient = env.STRIPE_CONNECT_TEST_CLIENT_ID?.trim();
  const liveClient = env.STRIPE_CONNECT_LIVE_CLIENT_ID?.trim();
  const clientId = live ? liveClient : testClient;
  const secretKey = (live ? env.STRIPE_PLATFORM_LIVE_SECRET_KEY : env.STRIPE_PLATFORM_TEST_SECRET_KEY)?.trim();
  const publishableKey = connectPublishableKey(live, env);
  const redirectUri = env.STRIPE_CONNECT_REDIRECT_URI?.trim();
  const redirect = redirectUri && URL.parse(redirectUri);
  if (env.ARCHWAY_STRIPE_CONNECT_ENABLED !== "1" || typeof live !== "boolean" ||
    (live && !isLivePaymentsAllowed("stripe", env)) ||
    !clientId || liveClient === testClient ||
    !secretKey || !(live ? /^sk_live_\S+$/ : /^sk_test_\S+$/).test(secretKey) ||
    (publishableKey && !(live ? /^pk_live_\S+$/ : /^pk_test_\S+$/).test(publishableKey)) ||
    !redirectUri || !redirect || redirect.protocol !== "https:" || redirect.username || redirect.password || redirect.hash) {
    throw new WriteError(503, "Stripe Connect is unavailable in this mode");
  }
  return { clientId, secretKey, publishableKey, redirectUri };
}

export function connectEnabled(live: boolean, env: NodeJS.ProcessEnv = process.env) {
  try {
    connectConfig(live, env);
    return true;
  } catch {
    return false;
  }
}
