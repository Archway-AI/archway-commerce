// Test saved credentials only. A provider body, header, or transport exception must never reach the action result or ledger.
import { UserError, WriteError } from "../admin/input.ts";
import { fraudPortFor } from "../fraud/config.ts";
import { shipBobBaseUrl } from "../fulfillment/adapters/shipbob.ts";
import { zonosLandedCost } from "../landed-cost/zonos-adapter.ts";
import { readBoundedUtf8 } from "../http/bounded-utf8.ts";
import { ADYEN_TEST_ENDPOINT } from "../payments/adyen-adapter.ts";
import { assertExperimentalProviderAllowed } from "../payments/experimental.ts";
import { nmiClient } from "../payments/nmi-client.ts";
import { PayPalClient } from "../payments/paypal-client.ts";
import { authorizeNetClient } from "../payments/authorizenet-client.ts";
import { adyenConfig, authorizeNetConfig, nmiConfig } from "./payments.ts";
import { PAYMENT_NAMES, providerReadiness, taxReadiness } from "./payments-admin.ts";
import type { ShopSettings } from "./settings.ts";

const SHIPPING_NAMES = { shipengine: "ShipEngine", easypost: "EasyPost", shipbob: "ShipBob", shipstation: "ShipStation" } as const;
const names = { ...PAYMENT_NAMES, zonos: "Zonos DDP", signifyd: "Signifyd v3", nofraud: "NoFraud", avalara: "Avalara", anrok: "Anrok", ...SHIPPING_NAMES };
type Provider = keyof typeof names;
type ShippingProvider = keyof typeof SHIPPING_NAMES;
const isShipping = (provider: Provider): provider is ShippingProvider => Object.hasOwn(SHIPPING_NAMES, provider);

type ShippingReadiness = { configured: boolean; live: boolean; liveAllowed: boolean; usable: boolean; problems: string[] };

/**
 * A shipping provider's readiness from the shop's sealed credentials. Test mode is what the credential itself says: a ShipEngine `TEST_` key, an
 * EasyPost `EZTK` key, ShipBob's sandbox environment. ShipStation V1 has no sandbox, so its key and secret are always a live account. A live credential
 * is only probed where the deployment allows live payments, the same switch the payment probes honour.
 */
function shippingReadiness(provider: ShippingProvider, { shipping }: ShopSettings, env: NodeJS.ProcessEnv): ShippingReadiness {
  const credentials = {
    shipengine: [shipping.shipengineApiKey], easypost: [shipping.easypostApiKey], shipbob: [shipping.shipbobToken],
    shipstation: [shipping.shipstationApiKey, shipping.shipstationApiSecret],
  }[provider].map(value => value?.trim() ?? "");
  const configured = credentials.every(Boolean);
  const live = provider === "shipengine" ? !credentials[0].startsWith("TEST_")
    : provider === "easypost" ? !credentials[0].startsWith("EZTK")
    : provider === "shipbob" ? shipping.shipbobEnvironment !== "sandbox"
    : true;
  const liveAllowed = env.ARCHWAY_ALLOW_LIVE_PAYMENTS === "1";
  // Sent in a header: a line break would split it.
  const problems = credentials.some(value => /[\r\n]/.test(value)) ? ["Enter credentials without line breaks."] : [];
  return { configured, live, liveAllowed, usable: configured && problems.length === 0, problems };
}

export function probeProvider(body: Record<string, unknown>, env?: NodeJS.ProcessEnv): Provider {
  if (Object.keys(body).length !== 1 || typeof body.provider !== "string" || !Object.hasOwn(names, body.provider)) {
    throw new UserError(400, "Choose a supported payment, tax, duty, fraud or shipping provider.", { field: "provider" });
  }
  const provider = body.provider as Provider;
  assertExperimentalProviderAllowed(provider, "provider", env);
  return provider;
}

const basic = (user: string, password: string) => "Basic " + Buffer.from(user + ":" + password).toString("base64");

async function probe(provider: Provider, s: ShopSettings, live: boolean, env: NodeJS.ProcessEnv, transport: typeof fetch): Promise<boolean | "reachable"> {
  const request = async (url: string, headers: Record<string, string>, body?: string) => {
    const response = await transport(url, {
      method: body ? "POST" : "GET", headers, body, redirect: "error", signal: AbortSignal.timeout(10_000),
    });
    // AvaTax also returns 200 for anonymous pings. Only its authenticated flag proves the credentials worked.
    if (provider === "avalara" && response.ok) return JSON.parse(await readBoundedUtf8(response))?.authenticated === true;
    await response.body?.cancel();
    return response.ok;
  };
  switch (provider) {
    case "stripe":
      return request("https://api.stripe.com/v1/balance", { Authorization: "Bearer " + s.stripe.secretKey!.trim() });
    case "braintree": {
      const b = s.braintree;
      const host = live ? "api.braintreegateway.com" : "api.sandbox.braintreegateway.com";
      const path = "/merchants/" + encodeURIComponent(b.merchantId!) + "/merchant_accounts/" + encodeURIComponent(b.merchantAccountId!);
      return request("https://" + host + path, { Authorization: basic(b.publicKey!, b.privateKey!), "X-ApiVersion": "6", Accept: "application/xml" });
    }
    case "adyen": {
      const config = adyenConfig(s, env);
      if (!config) return false;
      const base = live ? `https://${config.livePrefix}-checkout-live.adyenpayments.com/checkout/v71` : ADYEN_TEST_ENDPOINT;
      return request(base + "/paymentMethods", { "X-API-Key": config.apiKey, "Content-Type": "application/json" }, JSON.stringify({ merchantAccount: config.merchantAccount }));
    }
    case "nmi": {
      const config = nmiConfig(s, env);
      if (!config) return false;
      const now = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
      const client = nmiClient({ environment: config.environment, securityKey: config.securityKey, env, fetch: transport });
      return (await client.settlements(now.slice(0, 8) + "000000", now, { timeoutMs: 10_000, retries: 0 })).ok;
    }
    case "paypal": {
      const { clientId, clientSecret } = s.paypal;
      if (!clientId || !clientSecret) return false;
      const client = new PayPalClient({ clientId, clientSecret, live, env, fetch: transport });
      return (await client.verifyCredentials({ timeoutMs: 10_000, retries: 0 })).ok;
    }
    case "authorizenet": {
      const config = authorizeNetConfig(s, env);
      if (!config) return false;
      const { apiLoginId, transactionKey, environment, currency } = config;
      const client = authorizeNetClient({ apiLoginId, transactionKey, environment, currency, env, fetch: transport });
      const now = new Date().toISOString();
      return (await client.settledBatches(now.slice(0, 10), now, { timeoutMs: 10_000, retries: 0 })).ok;
    }
    case "zonos": {
      const port = zonosLandedCost({ environment: live ? "production" : "sandbox", credentialToken: s.zonos.apiToken!, env, transport });
      const result = await port.status({ timeoutMs: 10_000, retries: 0 });
      return result.ok && result.value.state === "ready";
    }
    case "signifyd":
    case "nofraud": {
      let missingCase = false;
      const port = fraudPortFor(s, { provider, live }, {
        env,
        transport: async (url, init) => {
          const response = await transport(url, init);
          missingCase = response.status === 404;
          return response;
        },
      });
      if (!port) return false;
      const result = await port.retrieve({ caseId: crypto.randomUUID() }, { timeoutMs: 10_000, retries: 0 });
      return missingCase ? "reachable" : result.ok;
    }
    case "avalara": {
      const host = live ? "rest.avatax.com" : "sandbox-rest.avatax.com";
      return request("https://" + host + "/api/v2/utilities/ping", { Authorization: basic(s.avalara.accountId!, s.avalara.licenseKey!) });
    }
    case "anrok": {
      const host = live ? "api.anrok.com" : "api.sandbox.anrok.com";
      return request("https://" + host + "/v1/seller/jurisdictions", { Authorization: "Bearer " + s.anrok.apiKey });
    }
    // Shipping reads only: list carriers, one shipment, channels or stores. Nothing is rated, bought or created.
    case "shipengine":
      return request("https://api.shipengine.com/v1/carriers", { "API-Key": s.shipping.shipengineApiKey!.trim() });
    case "easypost":
      return request("https://api.easypost.com/v2/shipments?page_size=1", { Authorization: basic(s.shipping.easypostApiKey!.trim(), "") });
    case "shipbob":
      return request(shipBobBaseUrl(s.shipping.shipbobEnvironment) + "/2026-07/channel", { Authorization: "Bearer " + s.shipping.shipbobToken!.trim() });
    case "shipstation":
      return request("https://ssapi.shipstation.com/stores", { Authorization: basic(s.shipping.shipstationApiKey!.trim(), s.shipping.shipstationApiSecret!.trim()) });
  }
}

export async function checkPaymentConnection(provider: Provider, s: ShopSettings, env: NodeJS.ProcessEnv, transport: typeof fetch = fetch) {
  assertExperimentalProviderAllowed(provider, "provider", env);
  const name = names[provider];
  const ready = isShipping(provider) ? shippingReadiness(provider, s, env)
    : provider === "avalara" || provider === "anrok" ? taxReadiness(s, env, provider) : providerReadiness(s, env)[provider];
  if (!ready.configured) throw new UserError(400, `Save your ${name} credentials first.`);
  const live = "live" in ready ? ready.live : ready.mode === "live";
  const allowed = "livePaymentsAllowed" in ready ? ready.livePaymentsAllowed : ready.liveAllowed;
  if (live && !allowed) throw new UserError(403, isShipping(provider) ? `Live ${name} credentials are off for this deployment.` : "Live payments are off for this deployment.");
  if (!ready.usable) throw new UserError(400, `Check your ${name} settings. ${ready.problems.join(" ")}`);
  const started = performance.now();
  const connected = await probe(provider, s, live, env, transport).catch(() => false);
  if (!connected) throw new WriteError(502, `Could not connect to ${name}. Check your saved credentials and try again.`);
  const summary = connected === "reachable"
    ? `${name} responded to the test lookup. Credentials remain unverified.`
    : `Connected to ${name}.`;
  return { ok: true, provider, mode: live ? "live" : "test", latencyMs: Math.round(performance.now() - started), summary };
}
