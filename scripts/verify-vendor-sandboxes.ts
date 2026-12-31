// Run without flags to inspect names locally. Only --check and --deep contact vendors.
//   --check            one authenticated read-only request per configured sandbox
//   --deep             --check, then read-only or test-mode calls through the engine's own adapters (never a charge, label or order)
//   --json             print a secret-free receipt instead of lines
//   --receipt <path>   also write that receipt to <path> (mode 0600)
// Only pnpm verify:sandboxes reads SHIPENGINE_API_KEY, EASYPOST_API_KEY, SHIPBOB_ENVIRONMENT, SHIPBOB_ACCESS_TOKEN,
// SHIPSTATION_ENVIRONMENT, SHIPSTATION_API_KEY and SHIPSTATION_API_SECRET.
// Commerce never reads shipping credentials from the process environment.
// Sealed per-shop settings in src/shop/settings.ts hold shipping.shipengineApiKey,
// shipping.easypostApiKey, shipping.shipbobToken, shipping.shipstationApiKey
// and shipping.shipstationApiSecret.
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { fraudPortFor } from "../src/fraud/config.ts";
import { NOFRAUD_HOSTS, NOFRAUD_PATHS } from "../src/fraud/nofraud-adapter.ts";
import { SIGNIFYD_BASE, SIGNIFYD_PATHS } from "../src/fraud/signifyd-adapter.ts";
import { EasyPostRatesLabels } from "../src/fulfillment/adapters/easypost-rates-labels.ts";
import { SHIPBOB_HOSTS } from "../src/fulfillment/adapters/shipbob.ts";
import { ShipEngineRatesLabels } from "../src/fulfillment/adapters/shipengine-rates-labels.ts";
import type { RateRequest } from "../src/fulfillment/rate-port.ts";
import { zonosLandedCost } from "../src/landed-cost/zonos-adapter.ts";
import { mailingAddress } from "../src/orders/address.ts";
import { ADYEN_TEST_ENDPOINT } from "../src/payments/adyen-adapter.ts";
import { authorizeNetClient } from "../src/payments/authorizenet-client.ts";
import { nmiClient } from "../src/payments/nmi-client.ts";
import { PayPalClient } from "../src/payments/paypal-client.ts";

type Env = Readonly<Record<string, string | undefined>>;
type Check = "passed" | "failed";
type Probe = {
  url: string;
  init: RequestInit;
  /** Statuses besides 2xx that prove the credentials authenticated (a lookup of a case that does not exist: 404). */
  authenticated?: number[];
  accepts?: (response: Response) => Promise<boolean>;
};
type Deep = (credentials: Record<string, string>, fetchImpl: typeof fetch) => Promise<string[]>;
type VendorFields = {
  id: string;
  required: string[];
  optional?: string[];
  /** When the same names can mean another vendor's API, whether they mean this one. */
  applies?: (env: Env) => boolean;
};
type RemoteVendor = VendorFields & { probe: (env: Record<string, string>) => Probe; deep?: Deep; notes?: string[] };
type Vendor = RemoteVendor | (VendorFields & { requiresProbe: RemoteVendor });
type Adapter = {
  id: string;
  status: "unconfigured" | "misconfigured" | "configured-sandbox";
  missing: string[];
  invalid: string[];
  check?: Check;
  httpStatus?: number;
  latencyMs?: number;
  checkedAt?: string;
  deep?: Check | "skipped";
  notes?: string[];
};
type Report = { ok: boolean; refusals: { name: string; rule: string }[]; adapters: Adapter[] };

const PROBE_TIMEOUT_MS = 8000;
const DEEP_TIMEOUT_MS = 15_000;

function basic(user: string, password = "") {
  return { Authorization: "Basic " + Buffer.from(user + ":" + password).toString("base64") };
}
function bearer(token: string) {
  return { Authorization: "Bearer " + token };
}
function get(url: string, headers: Record<string, string>): Probe {
  return { url, init: { method: "GET", headers } };
}
function query(url: string, headers: Record<string, string>, body: object): Probe {
  return { url, init: { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) } };
}

/** A read the deep checks make themselves: redirects refused, a deadline, JSON back, and nothing of a failed reply kept. */
async function readJson(fetchImpl: typeof fetch, probe: Probe): Promise<any> {
  const response = await fetchImpl(probe.url, { ...probe.init, redirect: "error", signal: AbortSignal.timeout(DEEP_TIMEOUT_MS) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("HTTP " + response.status);
  }
  return response.json();
}
const call = { timeoutMs: DEEP_TIMEOUT_MS, retries: 0 } as const;
const today = () => new Date().toISOString();

/** A standard US domestic test parcel: 1 lb, 10 x 8 x 4 in, between two well-known public addresses. */
export const TEST_RATE_REQUEST: Omit<RateRequest, "carrierIds"> = {
  origin: mailingAddress({ name: "Sandbox Origin", address1: "417 Montgomery St", city: "San Francisco", provinceCode: "CA", zip: "94104", countryCode: "US", phone: "4155550100" })!,
  destination: mailingAddress({ name: "Sandbox Destination", address1: "1600 Amphitheatre Pkwy", city: "Mountain View", provinceCode: "CA", zip: "94043", countryCode: "US", phone: "6505550100" })!,
  parcels: [{ weightGrams: 454, lengthMm: 254, widthMm: 203, heightMm: 102 }],
  currency: "USD",
};

const braintree: RemoteVendor = {
  id: "braintree", required: ["BRAINTREE_ENVIRONMENT", "BRAINTREE_MERCHANT_ID", "BRAINTREE_PUBLIC_KEY", "BRAINTREE_PRIVATE_KEY"],
  optional: ["BRAINTREE_MERCHANT_ACCOUNT_ID", "BRAINTREE_VENMO_PROFILE_ID"],
  probe: e => ({
    ...query("https://payments.sandbox.braintree-api.com/graphql",
      { ...basic(e.BRAINTREE_PUBLIC_KEY, e.BRAINTREE_PRIVATE_KEY), "Braintree-Version": "2019-01-01" }, { query: "query { ping }" }),
    accepts: async r => (await r.json()).data?.ping === "pong",
  }),
  // The engine's own connection test: read the merchant account the shop charges through.
  deep: async (e, f) => {
    if (!e.BRAINTREE_MERCHANT_ACCOUNT_ID) return ["merchant account read skipped: BRAINTREE_MERCHANT_ACCOUNT_ID is unset"];
    const path = "/merchants/" + encodeURIComponent(e.BRAINTREE_MERCHANT_ID) + "/merchant_accounts/" + encodeURIComponent(e.BRAINTREE_MERCHANT_ACCOUNT_ID);
    const response = await f("https://api.sandbox.braintreegateway.com" + path, {
      method: "GET", headers: { ...basic(e.BRAINTREE_PUBLIC_KEY, e.BRAINTREE_PRIVATE_KEY), "X-ApiVersion": "6", Accept: "application/xml" },
      redirect: "error", signal: AbortSignal.timeout(DEEP_TIMEOUT_MS),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error("HTTP " + response.status);
    return ["merchant account readable"];
  },
};

/** Signifyd and NoFraud: look up a case that cannot exist. 404 means the key authenticated; 401 or 403 means it did not. */
function fraudVendor(provider: "signifyd" | "nofraud", optional?: string[]): RemoteVendor {
  const prefix = provider.toUpperCase();
  return {
    id: provider, required: [prefix + "_ENVIRONMENT", prefix + "_API_KEY"], optional,
    probe: e => {
      const caseId = randomUUID();
      const key = e[prefix + "_API_KEY"];
      // NoFraud's status route takes its key in the path (NOFRAUD_PATHS.status); the URL is never logged or written to a receipt.
      return provider === "signifyd"
        ? { ...get(SIGNIFYD_BASE + SIGNIFYD_PATHS.decision(caseId), basic(key)), authenticated: [404] }
        : {
          url: NOFRAUD_HOSTS.sandbox + NOFRAUD_PATHS.status(key, caseId), init: { method: "GET", headers: {} }, authenticated: [404],
          accepts: async r => {
            if (r.status === 404) return true;
            const body = await r.json().catch(() => null);
            return !!body && typeof body === "object" && !("Errors" in body) && !("error" in body);
          },
        };
    },
    deep: async (e, f) => {
      let missing = false;
      const port = fraudPortFor({ [provider]: { apiKey: e[prefix + "_API_KEY"], environment: "sandbox" } } as Parameters<typeof fraudPortFor>[0],
        { provider, live: false }, {
          env: { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" },
          transport: async (url, init) => {
            const response = await f(url, { ...init, redirect: "error" });
            missing = response.status === 404;
            return response;
          },
        });
      if (!port) throw new Error("adapter refused the configuration");
      const result = await port.retrieve({ caseId: randomUUID() }, call);
      if (!result.ok && !missing) throw new Error("retrieve failed");
      return ["adapter retrieve authenticated (unknown case)"];
    },
  };
}

// Require only the credentials used for server reads and the account identifiers.
// Opaque credentials on shared hosts need an explicit sandbox designation.
const vendors: Vendor[] = [
  {
    id: "stripe", required: ["STRIPE_SECRET_KEY"], optional: ["STRIPE_PUBLISHABLE_KEY", "STRIPE_WEBHOOK_SECRET"],
    probe: e => get("https://api.stripe.com/v1/balance", bearer(e.STRIPE_SECRET_KEY)),
    deep: async (e, f) => {
      const list = await readJson(f, get("https://api.stripe.com/v1/payment_intents?limit=1", bearer(e.STRIPE_SECRET_KEY)));
      if (list?.object !== "list" || !Array.isArray(list.data) || list.data.some((p: any) => p?.livemode !== false)) throw new Error("not a test-mode list");
      return ["payment intents listed in test mode"];
    },
  },
  {
    id: "stripe_tax", required: ["STRIPE_SECRET_KEY"],
    probe: e => get("https://api.stripe.com/v1/tax/settings", bearer(e.STRIPE_SECRET_KEY)),
  },
  {
    id: "stripe_connect", required: ["STRIPE_PLATFORM_TEST_SECRET_KEY", "STRIPE_CONNECT_TEST_CLIENT_ID"],
    probe: e => ({
      ...get("https://api.stripe.com/v1/account", bearer(e.STRIPE_PLATFORM_TEST_SECRET_KEY)),
      accepts: async r => {
        const account = await r.json();
        return typeof account.id === "string" && account.id.startsWith("acct_") && account.livemode !== true;
      },
    }),
  },
  {
    id: "paypal", required: ["PAYPAL_ENVIRONMENT", "PAYPAL_CLIENT_ID", "PAYPAL_CLIENT_SECRET"],
    probe: e => ({
      url: "https://api-m.sandbox.paypal.com/v1/oauth2/token",
      init: {
        method: "POST", headers: basic(e.PAYPAL_CLIENT_ID, e.PAYPAL_CLIENT_SECRET),
        body: new URLSearchParams({ grant_type: "client_credentials" }),
      },
      accepts: async r => {
        const token = (await r.json()).access_token;
        return typeof token === "string" && token.trim().length > 0;
      },
    }),
    deep: async (e, f) => {
      const client = new PayPalClient({ clientId: e.PAYPAL_CLIENT_ID, clientSecret: e.PAYPAL_CLIENT_SECRET, live: false, env: {}, fetch: f });
      if (!(await client.getBalances(call)).ok) throw new Error("balances failed");
      return ["adapter read sandbox balances"];
    },
  },
  braintree,
  {
    id: "braintree_3ds", required: ["ARCHWAY_3DS_CHALLENGE_ORIGIN", "ARCHWAY_3DS_GRANT_SECRET"],
    requiresProbe: braintree,
  },
  {
    id: "adyen", required: ["ADYEN_ENVIRONMENT", "ADYEN_API_KEY", "ADYEN_MERCHANT_ACCOUNT"],
    optional: ["ADYEN_CLIENT_KEY", "ADYEN_HMAC_KEY"],
    probe: e => query("https://checkout-test.adyen.com/v71/paymentMethods", { "X-API-Key": e.ADYEN_API_KEY }, { merchantAccount: e.ADYEN_MERCHANT_ACCOUNT }),
    deep: async (e, f) => {
      const body = await readJson(f, query(ADYEN_TEST_ENDPOINT + "/paymentMethods", { "X-API-Key": e.ADYEN_API_KEY }, {
        merchantAccount: e.ADYEN_MERCHANT_ACCOUNT, countryCode: "US", amount: { currency: "USD", value: 1000 }, channel: "Web",
      }));
      if (!Array.isArray(body?.paymentMethods)) throw new Error("no payment methods");
      return [`${body.paymentMethods.length} payment methods offered for a USD 10.00 test cart`];
    },
  },
  {
    id: "nmi", required: ["NMI_ENVIRONMENT", "NMI_SECURITY_KEY"],
    optional: ["NMI_TOKENIZATION_KEY", "NMI_WEBHOOK_SIGNING_KEY"],
    probe: e => ({
      url: "https://secure.nmi.com/api/query.php",
      init: { method: "POST", body: new URLSearchParams({ security_key: e.NMI_SECURITY_KEY, test_mode: "enabled", order_id: "sandbox-preflight" }) },
      accepts: async r => {
        const xml = await r.text();
        return /<nm_response[\s/>]/.test(xml) && !/<error/i.test(xml);
      },
    }),
    deep: async (e, f) => {
      const now = today().replace(/\D/g, "").slice(0, 14);
      const client = nmiClient({ environment: "sandbox", securityKey: e.NMI_SECURITY_KEY, env: {}, fetch: f });
      if (!(await client.settlements(now.slice(0, 8) + "000000", now, call)).ok) throw new Error("settlements failed");
      return ["adapter read today's settlements"];
    },
  },
  {
    id: "authorizenet", required: ["AUTHORIZENET_ENVIRONMENT", "AUTHORIZENET_API_LOGIN_ID", "AUTHORIZENET_TRANSACTION_KEY"],
    optional: ["AUTHORIZENET_CLIENT_KEY", "AUTHORIZENET_SIGNATURE_KEY"],
    probe: e => ({
      ...query("https://apitest.authorize.net/xml/v1/request.api", {}, {
        authenticateTestRequest: { merchantAuthentication: { name: e.AUTHORIZENET_API_LOGIN_ID, transactionKey: e.AUTHORIZENET_TRANSACTION_KEY } },
      }),
      accepts: async r => (await r.json()).messages?.resultCode === "Ok",
    }),
    deep: async (e, f) => {
      const client = authorizeNetClient({
        apiLoginId: e.AUTHORIZENET_API_LOGIN_ID, transactionKey: e.AUTHORIZENET_TRANSACTION_KEY, environment: "sandbox", currency: "USD", env: {}, fetch: f,
      });
      const now = today();
      if (!(await client.settledBatches(now.slice(0, 10), now, call)).ok) throw new Error("settled batches failed");
      return ["adapter read today's settled batches"];
    },
  },
  {
    id: "avalara", required: ["AVALARA_ENVIRONMENT", "AVALARA_ACCOUNT_ID", "AVALARA_LICENSE_KEY", "AVALARA_COMPANY_CODE"],
    probe: e => ({
      ...get("https://sandbox-rest.avatax.com/api/v2/utilities/ping", basic(e.AVALARA_ACCOUNT_ID, e.AVALARA_LICENSE_KEY)),
      accepts: async r => (await r.json()).authenticated === true,
    }),
    // The tax adapter takes no transport, so the deep check reads the company the adapter quotes under instead of quoting.
    deep: async (e, f) => {
      const filter = encodeURIComponent(`companyCode eq '${e.AVALARA_COMPANY_CODE.replace(/'/g, "''")}'`);
      const body = await readJson(f, get(`https://sandbox-rest.avatax.com/api/v2/companies?$filter=${filter}&$top=1`, basic(e.AVALARA_ACCOUNT_ID, e.AVALARA_LICENSE_KEY)));
      if (!Array.isArray(body?.value) || body.value.length !== 1) throw new Error("company code not found");
      return ["company code found on the sandbox account"];
    },
  },
  {
    id: "anrok", required: ["ANROK_ENVIRONMENT", "ANROK_API_KEY"],
    // The engine's connection test route (src/shop/payment-probes.ts).
    probe: e => get("https://api.sandbox.anrok.com/v1/seller/jurisdictions", bearer(e.ANROK_API_KEY)),
    deep: async (e, f) => {
      const body = await readJson(f, get("https://api.sandbox.anrok.com/v1/seller/jurisdictions", bearer(e.ANROK_API_KEY)));
      if (!body || typeof body !== "object") throw new Error("not JSON");
      return ["seller jurisdictions readable"];
    },
  },
  fraudVendor("signifyd"),
  fraudVendor("nofraud", ["NOFRAUD_WEBHOOK_SECRET"]),
  {
    id: "zonos", required: ["ZONOS_ENVIRONMENT", "ZONOS_ACCOUNT_NUMBER", "ZONOS_API_TOKEN"],
    probe: e => ({
      ...query("https://api.zonos.com/graphql", { credentialToken: e.ZONOS_API_TOKEN }, { query: "query { __typename }" }),
      accepts: async r => {
        const body = await r.json();
        return !body.errors && !!body.data?.__typename;
      },
    }),
    deep: async (e, f) => {
      const port = zonosLandedCost({ environment: "sandbox", credentialToken: e.ZONOS_API_TOKEN, env: {}, transport: (url, init) => f(url, { ...init, redirect: "error" }) });
      const result = await port.status(call);
      if (!result.ok || result.value.state !== "ready") throw new Error("not ready");
      return ["adapter status ready"];
    },
  },
  {
    id: "shipengine", required: ["SHIPENGINE_API_KEY"],
    probe: e => get("https://api.shipengine.com/v1/carriers", { "API-Key": e.SHIPENGINE_API_KEY }),
    deep: async (e, f) => {
      const body = await readJson(f, get("https://api.shipengine.com/v1/carriers", { "API-Key": e.SHIPENGINE_API_KEY }));
      const ids: string[] = (Array.isArray(body?.carriers) ? body.carriers : []).map((c: any) => c?.carrier_id).filter((id: unknown) => typeof id === "string" && id);
      if (!ids.length) throw new Error("no sandbox carriers");
      const port = new ShipEngineRatesLabels({ apiKey: e.SHIPENGINE_API_KEY, carriers: Object.fromEntries(ids.map(id => [id, id])), rateTimeoutMs: DEEP_TIMEOUT_MS, fetch: f });
      const quotes = await port.quoteRates({ ...TEST_RATE_REQUEST, carrierIds: ids });
      if (!quotes.length) throw new Error("no rates");
      return [`${ids.length} sandbox carriers`, `${quotes.length} sandbox rates quoted; no label bought`];
    },
  },
  {
    id: "easypost", required: ["EASYPOST_API_KEY"],
    probe: e => get("https://api.easypost.com/v2/shipments?page_size=1", basic(e.EASYPOST_API_KEY)),
    deep: async (e, f) => {
      const port = new EasyPostRatesLabels({ apiKey: e.EASYPOST_API_KEY, rateTimeoutMs: DEEP_TIMEOUT_MS, fetch: f });
      const quotes = await port.quoteRates(TEST_RATE_REQUEST);
      if (!quotes.length) throw new Error("no rates");
      return [`${quotes.length} test-mode rates quoted; no label bought`];
    },
  },
  {
    id: "shipbob", required: ["SHIPBOB_ENVIRONMENT", "SHIPBOB_ACCESS_TOKEN"],
    probe: e => get(SHIPBOB_HOSTS.sandbox + "/2026-07/channel", bearer(e.SHIPBOB_ACCESS_TOKEN)),
    deep: async (e, f) => {
      const body = await readJson(f, get(SHIPBOB_HOSTS.sandbox + "/2026-07/channel", bearer(e.SHIPBOB_ACCESS_TOKEN)));
      const channels = Array.isArray(body) ? body : Array.isArray(body?.items) ? body.items : null;
      if (!channels) throw new Error("no channel list");
      return [`${channels.length} sandbox channels`];
    },
  },
  // ShipStation V1, as the engine's adapter (src/fulfillment/adapters/shipstation.ts): key and secret at ssapi.shipstation.com. V1 has no
  // sandbox host, so the operator must designate the account with SHIPSTATION_ENVIRONMENT=sandbox, and the check only lists stores.
  {
    id: "shipstation", required: ["SHIPSTATION_ENVIRONMENT", "SHIPSTATION_API_KEY", "SHIPSTATION_API_SECRET"],
    applies: env => !isShipStationV2(env),
    probe: e => get("https://ssapi.shipstation.com/stores", basic(e.SHIPSTATION_API_KEY, e.SHIPSTATION_API_SECRET)),
    notes: ["ShipStation V1 has no sandbox host; read-only store list only"],
  },
  // ShipStation V2 (ShipEngine platform) sandbox: a TEST_ key and no secret.
  {
    id: "shipstation_v2", required: ["SHIPSTATION_API_KEY"],
    applies: isShipStationV2,
    probe: e => get("https://api.shipstation.com/v2/carriers", { "API-Key": e.SHIPSTATION_API_KEY }),
  },
];

const SHIPSTATION_KEY = "SHIPSTATION_API_KEY";
const SHIPSTATION_SECRET = "SHIPSTATION_API_SECRET";
function isShipStationV2(e: Env) {
  return !!e[SHIPSTATION_KEY]?.trim().startsWith("TEST_") && !e[SHIPSTATION_SECRET]?.trim();
}

const formats: Record<string, RegExp> = {
  STRIPE_SECRET_KEY: /^(sk|rk)_test_.+/,
  STRIPE_PLATFORM_TEST_SECRET_KEY: /^sk_test_\S+$/,
  STRIPE_CONNECT_TEST_CLIENT_ID: /^ca_\S+$/,
  STRIPE_PUBLISHABLE_KEY: /^pk_test_.+/,
  ADYEN_ENVIRONMENT: /^test$/,
  SHIPENGINE_API_KEY: /^TEST_.+/,
  EASYPOST_API_KEY: /^EZTK.+/,
};

export function inspectSandboxEnv(env: Env): Report {
  const refusals: Report["refusals"] = [];
  for (const [name, raw] of Object.entries(env)) {
    const value = raw?.trim() ?? "";
    if (/(sk|rk|pk)_live_/i.test(value) || (name === "EASYPOST_API_KEY" && value.startsWith("EZAK"))) {
      refusals.push({ name, rule: "live key" });
    } else if (name === "STRIPE_CONNECT_TEST_CLIENT_ID" && value &&
      (/^ca_live(?:_|$)/i.test(value) || value === env.STRIPE_CONNECT_LIVE_CLIENT_ID?.trim())) {
      refusals.push({ name, rule: "live client" });
    } else if (/^(ADYEN_CLIENT_KEY|PAYPAL_CLIENT_ID|PAYPAL_CLIENT_SECRET)$/.test(name) && /^(live|production)_/i.test(value)) {
      refusals.push({ name, rule: "live key" });
    } else if (name === "SHIPENGINE_API_KEY" && value && !formats[name].test(value)) {
      refusals.push({ name, rule: "sandbox key required" });
    } else if (name === SHIPSTATION_KEY && value && !value.startsWith("TEST_") && !env[SHIPSTATION_SECRET]?.trim()) {
      // Without a secret this can only be a V2 key, and a V2 sandbox key starts with TEST_.
      refusals.push({ name, rule: "sandbox key required" });
    } else if (/_ENVIRONMENT$/i.test(name) && /^(production|live|prod)$/i.test(value)) {
      refusals.push({ name, rule: "production environment" });
    } else if (/^ARCHWAY_ALLOW_LIVE_(PAYMENTS|STRIPE)$/.test(name) && value === "1") {
      refusals.push({ name, rule: "live payments enabled" });
    }
  }
  if (refusals.length) return { ok: false, refusals, adapters: [] };

  const adapters: Adapter[] = vendors.map(vendor => {
    const { id, required, optional = [] } = vendor;
    const present = [...required, ...optional].filter(name => env[name]?.trim());
    if (!present.length || (vendor.applies && !vendor.applies(env))) return { id, status: "unconfigured", missing: [], invalid: [] };
    const dependencies = "requiresProbe" in vendor ? vendor.requiresProbe.required : [];
    const missing = [...required, ...dependencies].filter(name => !env[name]?.trim());
    const invalid = [...present, ...dependencies.filter(name => env[name]?.trim())].filter(name => {
      if (name === "ARCHWAY_3DS_GRANT_SECRET") return Buffer.byteLength(env[name]!) < 32;
      if (name === "ARCHWAY_3DS_CHALLENGE_ORIGIN") {
        const url = URL.parse(env[name]!);
        return url?.protocol !== "https:" || url.origin !== env[name];
      }
      const pattern = formats[name] ?? (name.endsWith("_ENVIRONMENT") ? /^sandbox$/ : undefined);
      return pattern && !pattern.test(env[name]!);
    });
    return { id, status: missing.length || invalid.length ? "misconfigured" : "configured-sandbox", missing, invalid };
  });
  return { ok: adapters.every(a => a.status !== "misconfigured"), refusals, adapters };
}

type Outcome = { check: Check; httpStatus?: number; latencyMs: number; checkedAt: string };

async function runProbe(probe: Probe, fetchImpl: typeof fetch): Promise<Outcome> {
  const checkedAt = today();
  const started = performance.now();
  const latency = () => Math.round(performance.now() - started);
  let response: Response;
  try {
    response = await fetchImpl(probe.url, { ...probe.init, redirect: "error", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
  } catch {
    // Transport exceptions can contain credentials.
    return { check: "failed", latencyMs: latency(), checkedAt };
  }
  const httpStatus = response.status;
  try {
    const authenticated = response.ok || (probe.authenticated ?? []).includes(httpStatus);
    const passed = authenticated && (!probe.accepts || await probe.accepts(response));
    return { check: passed ? "passed" : "failed", httpStatus, latencyMs: latency(), checkedAt };
  } catch {
    // A body that does not parse is a failure; its text can contain credentials.
    return { check: "failed", httpStatus, latencyMs: latency(), checkedAt };
  } finally {
    if (!response.bodyUsed) await response.body?.cancel().catch(() => {});
  }
}

const credentialsOf = (vendor: RemoteVendor, snapshot: Env) =>
  Object.fromEntries([...vendor.required, ...(vendor.optional ?? [])].filter(name => snapshot[name]?.trim()).map(name => [name, snapshot[name]!.trim()]));

export async function checkConfiguredSandboxes(env: Env, fetchImpl: typeof fetch, opts: { deep?: boolean } = {}): Promise<Report> {
  const snapshot = { ...env };
  const report = inspectSandboxEnv(snapshot);
  const checks = new Map<RemoteVendor, Promise<Outcome>>();
  async function check(vendor: RemoteVendor): Promise<Outcome> {
    try {
      return await runProbe(vendor.probe(credentialsOf(vendor, snapshot)), fetchImpl);
    } catch {
      // Provider errors and transport exceptions can contain credentials.
      return { check: "failed", latencyMs: 0, checkedAt: today() };
    }
  }
  await Promise.all(report.adapters.map(async adapter => {
    if (adapter.status !== "configured-sandbox") return;
    const vendor = vendors.find(v => v.id === adapter.id)!;
    const target = "requiresProbe" in vendor ? vendor.requiresProbe : vendor;
    if (!checks.has(target)) checks.set(target, check(target));
    Object.assign(adapter, await checks.get(target)!);
    if (target.notes) adapter.notes = [...target.notes];
    if (!opts.deep) return;
    if (adapter.check !== "passed" || "requiresProbe" in vendor || !vendor.deep) {
      adapter.deep = "skipped";
      adapter.notes = [...adapter.notes ?? [], adapter.check !== "passed" ? "deep skipped: check failed" : "no deep step beyond --check"];
      return;
    }
    try {
      const notes = await vendor.deep(credentialsOf(vendor, snapshot), fetchImpl);
      adapter.deep = "passed";
      adapter.notes = [...adapter.notes ?? [], ...notes];
    } catch {
      // Adapter errors are discarded whole: their messages can carry provider text.
      adapter.deep = "failed";
      adapter.notes = [...adapter.notes ?? [], "deep check failed"];
    }
  }));
  if (report.adapters.some(a => a.check === "failed" || a.deep === "failed")) report.ok = false;
  return report;
}

export type ReceiptEntry = {
  provider: string;
  configured: boolean;
  status: Adapter["status"] | Check;
  httpStatus: number | null;
  latencyMs: number | null;
  checkedAt: string | null;
  deep?: Adapter["deep"];
  notes: string[];
};
export type Receipt = { ok: boolean; mode: "inspect" | "check" | "deep"; generatedAt: string; refusals: Report["refusals"]; providers: ReceiptEntry[] };

/** Names whose values are credentials: a receipt that contains one of their values is never printed or written. */
const SECRET_NAME = /KEY|SECRET|TOKEN|PASSWORD/;
const CREDENTIAL_SHAPES = /\b(?:sk|rk|pk)_(?:test|live)_|\bEZ[AT]K\w|\bTEST_\w|\b(?:Bearer|Basic)\s+\S/;

/** Throws, without naming the value, when the text holds a credential value from env or anything shaped like one. */
export function assertSecretFree(text: string, env: Env): void {
  for (const [name, raw] of Object.entries(env)) {
    const value = raw?.trim();
    if (value && value.length >= 6 && SECRET_NAME.test(name) && text.includes(value)) throw new Error(`receipt would contain the value of ${name}; refusing`);
  }
  if (CREDENTIAL_SHAPES.test(text)) throw new Error("receipt would contain a credential-shaped value; refusing");
}

export function sandboxReceipt(report: Report, mode: Receipt["mode"], env: Env, now = today()): Receipt {
  const receipt: Receipt = {
    ok: report.ok, mode, generatedAt: now, refusals: report.refusals.map(({ name, rule }) => ({ name, rule })),
    providers: report.adapters.map(a => ({
      provider: a.id,
      configured: a.status === "configured-sandbox",
      status: a.deep === "failed" ? "failed" : a.check ?? a.status,
      httpStatus: a.httpStatus ?? null,
      latencyMs: a.latencyMs ?? null,
      checkedAt: a.checkedAt ?? null,
      ...(a.deep ? { deep: a.deep } : {}),
      notes: [...a.missing.map(name => "missing " + name), ...a.invalid.map(name => "invalid " + name), ...a.notes ?? []],
    })),
  };
  assertSecretFree(JSON.stringify(receipt), env);
  return receipt;
}

export type CliOptions = { check: boolean; deep: boolean; json: boolean; receipt?: string };

export function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = { check: false, deep: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") options.check = true;
    else if (arg === "--deep") options.check = options.deep = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--receipt") {
      const path = argv[++i];
      if (!path || path.startsWith("--")) throw new Error("--receipt needs a path");
      options.receipt = path;
    } else if (arg.startsWith("--receipt=")) options.receipt = arg.slice("--receipt=".length) || undefined;
    else throw new Error("unknown argument " + arg.split("=")[0].slice(0, 40));
  }
  return options;
}

/** The whole run, with the transport, output and file writer injected for tests. Returns the exit code. */
export async function main(argv: readonly string[], env: Env, io: {
  fetch: typeof fetch; out: (line: string) => void; err: (line: string) => void; write?: (path: string, text: string) => void;
}): Promise<number> {
  let options: CliOptions;
  try {
    options = parseArgs(argv);
  } catch (error) {
    io.err((error as Error).message);
    return 2;
  }
  const report = options.check ? await checkConfiguredSandboxes(env, io.fetch, { deep: options.deep }) : inspectSandboxEnv(env);
  const mode = options.deep ? "deep" : options.check ? "check" : "inspect";
  if (options.json || options.receipt) {
    let text: string;
    try {
      text = JSON.stringify(sandboxReceipt(report, mode, env), null, 2) + "\n";
    } catch (error) {
      io.err((error as Error).message);
      return 1;
    }
    if (options.receipt) (io.write ?? ((path, body) => writeFileSync(path, body, { mode: 0o600 })))(options.receipt, text);
    if (options.json) io.out(text.trimEnd());
  }
  if (!options.json) {
    for (const { name, rule } of report.refusals) io.err(name + " " + rule);
    for (const { id, status, missing, invalid, check, deep } of report.adapters) {
      io.out([id, status, ...missing, ...invalid, check, deep && "deep:" + deep].filter(Boolean).join(" "));
    }
  }
  return report.ok ? 0 : 1;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2), process.env, { fetch, out: line => console.log(line), err: line => console.error(line) });
}
