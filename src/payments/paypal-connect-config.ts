import { WriteError } from "../admin/input.ts";
import { isLivePaymentsAllowed } from "./port.ts";

export function paypalPartnerConfig(live: boolean, env: NodeJS.ProcessEnv = process.env) {
  const mode = live ? "LIVE" : "TEST";
  const other = live ? "TEST" : "LIVE";
  const credential = (name: string) => {
    const value = env[name.replace("MODE", mode)]?.trim();
    if (!value || !/^[!-~]+$/.test(value) || value === env[name.replace("MODE", other)]?.trim()) return;
    return value;
  };
  const bnCode = env.PAYPAL_PARTNER_BN_CODE?.trim();
  if (typeof live !== "boolean" || (live && !isLivePaymentsAllowed("paypal", env)) || !bnCode || !/^[!-~]+$/.test(bnCode)) return;
  const clientId = credential("PAYPAL_PARTNER_MODE_CLIENT_ID");
  const clientSecret = credential("PAYPAL_PARTNER_MODE_CLIENT_SECRET");
  const partnerMerchantId = credential("PAYPAL_PARTNER_MERCHANT_ID_MODE");
  const webhookId = credential("PAYPAL_PARTNER_WEBHOOK_ID_MODE");
  if (!clientId || !clientSecret || !partnerMerchantId || !webhookId) return;
  return { live, bnCode, clientId, clientSecret, partnerMerchantId, webhookId };
}

export function paypalConnectConfig(live: boolean, env: NodeJS.ProcessEnv = process.env) {
  const partner = paypalPartnerConfig(live, env);
  const redirectUri = env.PAYPAL_PARTNER_REDIRECT_URI?.trim();
  const url = redirectUri && URL.parse(redirectUri);
  if (!partner || env.ARCHWAY_PAYPAL_PARTNER_ENABLED !== "1" || !redirectUri ||
    !url || url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new WriteError(503, "PayPal Connect is unavailable in this mode");
  }
  return { ...partner, redirectUri };
}

export function paypalConnectEnabled(live: boolean, env: NodeJS.ProcessEnv = process.env) {
  try {
    paypalConnectConfig(live, env);
    return true;
  } catch {
    return false;
  }
}
