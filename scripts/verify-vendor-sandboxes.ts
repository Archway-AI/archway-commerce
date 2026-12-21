// Run without flags to inspect names locally. Only --check contacts vendors.
// Only pnpm verify:sandboxes reads SHIPENGINE_API_KEY, EASYPOST_API_KEY,
// SHIPBOB_ENVIRONMENT, SHIPBOB_ACCESS_TOKEN and SHIPSTATION_API_KEY.
// Commerce never reads shipping credentials from the process environment.
// Sealed per-shop settings in src/shop/settings.ts hold shipping.shipengineApiKey,
// shipping.easypostApiKey, shipping.shipbobToken, shipping.shipstationApiKey
// and shipping.shipstationApiSecret.
type Env = Readonly<Record<string, string | undefined>>;
type Check = "passed" | "failed" | "reachable";
type Probe = {
  url: string;
  init: RequestInit;
  accepts?: (response: Response) => Promise<boolean>;
};
type VendorFields = {
  id: string;
  required: string[];
  optional?: string[];
};
type RemoteVendor = VendorFields & { probe: (env: Record<string, string>) => Probe };
type Vendor = RemoteVendor | (VendorFields & { requiresProbe: RemoteVendor });
type Report = {
  ok: boolean;
  refusals: { name: string; rule: string }[];
  adapters: {
    id: string;
    status: "unconfigured" | "misconfigured" | "configured-sandbox";
    missing: string[];
    invalid: string[];
    check?: Check;
  }[];
};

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

const braintree: RemoteVendor = {
  id: "braintree", required: ["BRAINTREE_ENVIRONMENT", "BRAINTREE_MERCHANT_ID", "BRAINTREE_PUBLIC_KEY", "BRAINTREE_PRIVATE_KEY"],
  optional: ["BRAINTREE_MERCHANT_ACCOUNT_ID", "BRAINTREE_VENMO_PROFILE_ID"],
  probe: e => ({
    ...query("https://payments.sandbox.braintree-api.com/graphql",
      { ...basic(e.BRAINTREE_PUBLIC_KEY, e.BRAINTREE_PRIVATE_KEY), "Braintree-Version": "2019-01-01" }, { query: "query { ping }" }),
    accepts: async r => (await r.json()).data?.ping === "pong",
  }),
};

// Require only the credentials used for server reads and the account identifiers.
// Opaque credentials on shared hosts need an explicit sandbox designation.
const vendors: Vendor[] = [
  {
    id: "stripe", required: ["STRIPE_SECRET_KEY"], optional: ["STRIPE_PUBLISHABLE_KEY", "STRIPE_WEBHOOK_SECRET"],
    probe: e => get("https://api.stripe.com/v1/balance", bearer(e.STRIPE_SECRET_KEY)),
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
  },
  {
    id: "avalara", required: ["AVALARA_ENVIRONMENT", "AVALARA_ACCOUNT_ID", "AVALARA_LICENSE_KEY", "AVALARA_COMPANY_CODE"],
    probe: e => ({
      ...get("https://sandbox-rest.avatax.com/api/v2/utilities/ping", basic(e.AVALARA_ACCOUNT_ID, e.AVALARA_LICENSE_KEY)),
      accepts: async r => (await r.json()).authenticated === true,
    }),
  },
  {
    id: "anrok", required: ["ANROK_ENVIRONMENT", "ANROK_API_KEY"],
    // Ping the adapter's sandbox host without a key until the vendor confirms the host.
    probe: () => ({ url: "https://api.sandbox.anrok.com/v1/seller/productTaxCategories/list", init: { method: "HEAD" } }),
  },
  // Ping the route without sending credentials or putting a token in a URL.
  {
    id: "signifyd", required: ["SIGNIFYD_ENVIRONMENT", "SIGNIFYD_API_KEY"],
    probe: () => ({ url: "https://api.signifyd.com/v3/orders/events/checkouts", init: { method: "HEAD" } }),
  },
  {
    id: "nofraud", required: ["NOFRAUD_ENVIRONMENT", "NOFRAUD_API_KEY"],
    optional: ["NOFRAUD_WEBHOOK_SECRET"],
    probe: () => ({ url: "https://apitest.nofraud.com/api/v1/transactions", init: { method: "HEAD" } }),
  },
  {
    id: "zonos", required: ["ZONOS_ENVIRONMENT", "ZONOS_ACCOUNT_NUMBER", "ZONOS_API_TOKEN"],
    probe: e => ({
      ...query("https://api.zonos.com/graphql", { credentialToken: e.ZONOS_API_TOKEN }, { query: "query { __typename }" }),
      accepts: async r => {
        const body = await r.json();
        return !body.errors && !!body.data?.__typename;
      },
    }),
  },
  {
    id: "shipengine", required: ["SHIPENGINE_API_KEY"],
    probe: e => get("https://api.shipengine.com/v1/carriers", { "API-Key": e.SHIPENGINE_API_KEY }),
  },
  {
    id: "easypost", required: ["EASYPOST_API_KEY"],
    probe: e => get("https://api.easypost.com/v2/shipments?page_size=1", basic(e.EASYPOST_API_KEY)),
  },
  {
    id: "shipbob", required: ["SHIPBOB_ENVIRONMENT", "SHIPBOB_ACCESS_TOKEN"],
    probe: e => get("https://sandbox-api.shipbob.com/2026-07/channel", bearer(e.SHIPBOB_ACCESS_TOKEN)),
  },
  // ShipStation V2 only. The engine's V1 adapter uses a key and secret at ssapi.shipstation.com.
  {
    id: "shipstation", required: ["SHIPSTATION_API_KEY"],
    probe: e => get("https://api.shipstation.com/v2/carriers", { "API-Key": e.SHIPSTATION_API_KEY }),
  },
];

const formats: Record<string, RegExp> = {
  STRIPE_SECRET_KEY: /^(sk|rk)_test_.+/,
  STRIPE_PLATFORM_TEST_SECRET_KEY: /^sk_test_\S+$/,
  STRIPE_CONNECT_TEST_CLIENT_ID: /^ca_\S+$/,
  STRIPE_PUBLISHABLE_KEY: /^pk_test_.+/,
  ADYEN_ENVIRONMENT: /^test$/,
  SHIPENGINE_API_KEY: /^TEST_.+/,
  SHIPSTATION_API_KEY: /^TEST_.+/,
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
    } else if ((name === "SHIPENGINE_API_KEY" || name === "SHIPSTATION_API_KEY") && value && !formats[name].test(value)) {
      refusals.push({ name, rule: "sandbox key required" });
    } else if (/_ENVIRONMENT$/i.test(name) && /^(production|live|prod)$/i.test(value)) {
      refusals.push({ name, rule: "production environment" });
    } else if (/^ARCHWAY_ALLOW_LIVE_(PAYMENTS|STRIPE)$/.test(name) && value === "1") {
      refusals.push({ name, rule: "live payments enabled" });
    }
  }
  if (refusals.length) return { ok: false, refusals, adapters: [] };

  const adapters: Report["adapters"] = vendors.map(vendor => {
    const { id, required, optional = [] } = vendor;
    const present = [...required, ...optional].filter(name => env[name]?.trim());
    if (!present.length) return { id, status: "unconfigured", missing: [], invalid: [] };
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

async function runProbe(probe: Probe, fetchImpl: typeof fetch): Promise<Check> {
  const response = await fetchImpl(probe.url, { ...probe.init, redirect: "error", signal: AbortSignal.timeout(8000) });
  try {
    if (probe.init.method === "HEAD") return response.ok || [401, 403, 405].includes(response.status) ? "reachable" : "failed";
    return response.ok && (!probe.accepts || await probe.accepts(response)) ? "passed" : "failed";
  } finally {
    if (!response.bodyUsed) await response.body?.cancel();
  }
}

export async function checkConfiguredSandboxes(env: Env, fetchImpl: typeof fetch): Promise<Report> {
  const snapshot = { ...env };
  const report = inspectSandboxEnv(snapshot);
  const checks = new Map<RemoteVendor, Promise<Check>>();
  async function check(vendor: RemoteVendor): Promise<Check> {
    try {
      const credentials = Object.fromEntries(vendor.required.map(name => [name, snapshot[name]!]));
      return await runProbe(vendor.probe(credentials), fetchImpl);
    } catch {
      // Provider errors and transport exceptions can contain credentials.
      return "failed";
    }
  }
  await Promise.all(report.adapters.map(async adapter => {
    if (adapter.status !== "configured-sandbox") return;
    const vendor = vendors.find(v => v.id === adapter.id)!;
    const target = "requiresProbe" in vendor ? vendor.requiresProbe : vendor;
    if (!checks.has(target)) checks.set(target, check(target));
    adapter.check = await checks.get(target)!;
  }));
  if (report.adapters.some(a => a.check === "failed")) report.ok = false;
  return report;
}

if (import.meta.main) {
  const report = process.argv.includes("--check") ? await checkConfiguredSandboxes(process.env, fetch) : inspectSandboxEnv(process.env);
  for (const { name, rule } of report.refusals) console.error(name, rule);
  for (const { id, status, missing, invalid, check } of report.adapters) {
    console.log([id, status, ...missing, ...invalid, check].filter(Boolean).join(" "));
  }
  process.exitCode = report.ok ? 0 : 1;
}
