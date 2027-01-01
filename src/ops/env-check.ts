// The start-up check of the deployment's own environment (docs/launch/live-money-checklist.md 5.2 and 15.5). A live deployment refuses to start
// without its two deployment-wide secrets, or with a value the operator set and got wrong, and names every problem at once. What a shop may store
// in its own settings (docs/multi-shop.md) is logged at error level when absent, not refused: this check cannot see the database. A preview starts
// and logs; a developer's machine is never checked. Messages carry names, never values.
import { describeOpsAlertEnvWarning } from "./alerts.ts";
import { isDeployedEnvironment, isLiveDeployment, isLoopbackHost } from "./deployment.ts";
import { logger } from "./log.ts";
import { isLiveStripeKey } from "../shop/payments.ts";
import { isAuthorizeNetSignatureKey, fraudEnvironmentLabels, settingsFromEnv } from "../shop/settings.ts";

/**
 * Live for the start-up check. Not isLiveDeployment: Vercel builds a preview with NODE_ENV=production, and a preview must start. A live Stripe key
 * wins over everything, VERCEL_ENV=preview included, because it moves real money. Otherwise Vercel's own VERCEL_ENV decides when it is set, and a
 * host without it (a container) is live when NODE_ENV=production.
 */
export const isLiveForStartup = (env: NodeJS.ProcessEnv): boolean => {
  if (isLiveStripeKey(settingsFromEnv(env).stripe.secretKey)) return true;
  const vercel = env.VERCEL_ENV?.trim();
  return vercel ? vercel === "production" : env.NODE_ENV === "production";
};

/**
 * Whether tenant RLS posture must be verified at startup. Defaults to on for live deployments
 * unless explicitly disabled with `ARCHWAY_REQUIRE_TENANT_RLS=0` or `"false"`.
 */
export function requiresTenantRlsPosture(env: NodeJS.ProcessEnv): boolean {
  const raw = env.ARCHWAY_REQUIRE_TENANT_RLS?.trim().toLowerCase();
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  return isLiveForStartup(env);
}

/** What is wrong with a set, non-blank value, or undefined when it will do. */
type Rule = (value: string) => string | undefined;

const publicAddress: Rule = (value) => {
  const url = URL.parse(value);
  if (url?.protocol !== "http:" && url?.protocol !== "https:") return "is not an http(s) URL";
  return isLoopbackHost(url.hostname) ? "names this machine (a loopback host a shopper cannot reach)" : undefined;
};

/** The EMAIL_PROVIDER values that send mail (src/email/config.ts, buildTransport). log, the default, sends nothing. */
const SENDING_PROVIDERS = new Set(["resend", "smtp"]);

/** Names no shop can store: every shop's secrets are sealed with the one, and the scheduler of every shop signs with the other. */
const REQUIRED = ["ARCHWAY_SECRETS_KEY", "CRON_SECRET"];

/** Names a shop may store instead. A value the operator did set must be right, so a live deployment refuses a wrong one. */
const gatewayMode: Rule = value => value === "sandbox" || value === "production" ? undefined : "must be sandbox or production";
const gatewayCredential: Rule = value => /\s/.test(value) ? "must not contain whitespace" : undefined;
const CHECKED_WHEN_SET: Readonly<Record<string, Rule>> = {
  NMI_ENVIRONMENT: gatewayMode,
  NMI_SECURITY_KEY: gatewayCredential,
  NMI_TOKENIZATION_KEY: gatewayCredential,
  NMI_WEBHOOK_SIGNING_KEY: gatewayCredential,
  AUTHORIZENET_ENVIRONMENT: gatewayMode,
  AUTHORIZENET_API_LOGIN_ID: gatewayCredential,
  AUTHORIZENET_TRANSACTION_KEY: gatewayCredential,
  AUTHORIZENET_CLIENT_KEY: gatewayCredential,
  AUTHORIZENET_SIGNATURE_KEY: value => isAuthorizeNetSignatureKey(value) ? undefined : "must be 128 hexadecimal characters",
  ARCHWAY_PUBLIC_URL: publicAddress,
  ARCHWAY_STOREFRONT_URL: publicAddress,
  STOREFRONT_ORIGIN: publicAddress,
  ZONOS_ENVIRONMENT: value => ["sandbox", "production"].includes(value) ? undefined : "must be sandbox or production",
};

const unlessEveryShop = (setting: string) => `needed unless every shop stores it in its own settings (${setting})`;

/** Names a deployment can start without, what stands in for each, and what a set value must be to count. The reasons are in docs/RUNBOOK.md (start-up). */
const RECOMMENDED: Readonly<Record<string, { why: string; rule?: Rule }>> = {
  /** The app trims it and turns customer accounts off when it is shorter than 32 (src/customer/config.ts); a shop that stores its own is not affected. That is a warning here, not a refusal to start. */
  ARCHWAY_CUSTOMER_SECRET: { why: unlessEveryShop("customer.secret"), rule: (value) => value.length < 32 ? "is shorter than 32 characters" : undefined },
  ARCHWAY_PUBLIC_URL: { why: unlessEveryShop("urls.publicUrl") },
  ARCHWAY_STOREFRONT_URL: { why: unlessEveryShop("urls.storefrontUrl") },
  STOREFRONT_ORIGIN: { why: unlessEveryShop("urls.storefrontOrigin") },
  EMAIL_PROVIDER: {
    why: unlessEveryShop("email.provider"),
    rule: (value) => SENDING_PROVIDERS.has(value.toLowerCase()) ? undefined : "selects no sending transport (resend or smtp)",
  },
  STRIPE_PUBLISHABLE_KEY: { why: unlessEveryShop("stripe.publishableKey") },
  STRIPE_WEBHOOK_SECRET: { why: unlessEveryShop("stripe.webhookSecret") },
  ARCHWAY_ADMIN_TOKEN: { why: "needed unless scripts and CI use shop owner keys" },
};

/** Switches that loosen a safety rule for local work. A live deployment ignores them already; set there, they are a mistake worth an error line. */
const DEV_ONLY = ["ARCHWAY_WEBHOOKS_ALLOW_HTTP", "ARCHWAY_DEV_ASSUME_CONSENT"];

const ZONOS_FIELDS = ["ZONOS_API_TOKEN", "ZONOS_ACCOUNT_NUMBER", "ZONOS_ENVIRONMENT"];

const fraudProblemsIn = (env: NodeJS.ProcessEnv, live: boolean): string[] => {
  const optedIn = env.ARCHWAY_ALLOW_LIVE_PAYMENTS === "1";
  const signifyd = settingsFromEnv({ ...env, ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" }).signifyd;
  return [
    ...Object.entries(fraudEnvironmentLabels(env)).flatMap(([name, value]) => {
      if (!value?.trim()) return [];
      if (value !== "sandbox" && value !== "production") return [`${name} is not sandbox or production`];
      return value === "production" && !optedIn ? [`${name} is production without ARCHWAY_ALLOW_LIVE_PAYMENTS=1`] : [];
    }),
    ...(live && signifyd.apiKey?.trim() && signifyd.environment !== "production"
      ? ["SIGNIFYD_API_KEY is set on a live deployment without SIGNIFYD_ENVIRONMENT=production (one Signifyd host serves sandbox and production, so only the key separates them)"]
      : []),
  ];
};

const problemsIn = (env: NodeJS.ProcessEnv, live: boolean): string[] => [
  ...(ZONOS_FIELDS.some(name => env[name]?.trim())
    ? ZONOS_FIELDS.filter(name => !env[name]?.trim()).map(name => name + " is required for Zonos") : []),
  ...REQUIRED.filter((name) => !env[name]?.trim()).map((name) => `${name} is not set`),
  ...Object.entries(CHECKED_WHEN_SET).flatMap(([name, rule]) => {
    const value = name.startsWith("NMI_") || name.startsWith("AUTHORIZENET_") ? env[name] : env[name]?.trim();
    const problem = value && rule(value);
    return problem ? [`${name} ${problem}`] : [];
  }),
  ...fraudProblemsIn(env, live),
];

const absentIn = (env: NodeJS.ProcessEnv): string[] => Object.entries(RECOMMENDED).flatMap(([name, { why, rule }]) => {
  const value = env[name]?.trim();
  const problem = value ? rule?.(value) : "is not set";
  return problem ? [`${name} ${problem}: ${why}`] : [];
});

export function assertDeploymentEnv(env: NodeJS.ProcessEnv): void {
  // ARCHWAY_SECRETS_KEY also signs Admin sessions when ARCHWAY_ADMIN_SESSION_SECRET is absent.
  const live = isLiveForStartup(env);
  if (!live && !isDeployedEnvironment(env)) return;
  const devOnly = DEV_ONLY.filter((name) => env[name]?.trim());
  if (isLiveDeployment(env) && devOnly.length) logger.error("config.dev_switch_on_live", new Error(`${devOnly.join(" and ")} set on a live deployment`), { reason: "a live deployment ignores it; remove it from the production environment" });
  if (live && !requiresTenantRlsPosture(env)) logger.warn("config.tenant_rls_disabled", { reason: "ARCHWAY_REQUIRE_TENANT_RLS is disabled on a live deployment" });
  const alertWarning = describeOpsAlertEnvWarning(env);
  if (alertWarning) logger.warn("config.ops_alerts_invalid", { reason: alertWarning });
  const absent = absentIn(env);
  // Shop selection by ARCHWAY_SHOP_ORG_ID is development-only. Storefront hooks are optional.
  const valueOf = (name: string) => env[name]?.trim();
  const hookUrl = valueOf("ARCHWAY_STOREFRONT_WEBHOOK_URL");
  const hookSecret = valueOf("SHOPIFY_WEBHOOK_SECRET");
  if (hookUrl && !hookSecret) absent.push("SHOPIFY_WEBHOOK_SECRET is not set: " + unlessEveryShop("webhooks.storefrontSecret"));
  if (hookSecret && !hookUrl) absent.push("ARCHWAY_STOREFRONT_WEBHOOK_URL is not set: " + unlessEveryShop("webhooks.storefrontUrl"));
  const provider = valueOf("EMAIL_PROVIDER")?.toLowerCase();
  if (provider && SENDING_PROVIDERS.has(provider)) {
    const required = provider === "resend" ? ["RESEND_API_KEY"] : ["SMTP_HOST"];
    if (provider === "smtp" && (valueOf("SMTP_USER") || valueOf("SMTP_PASSWORD"))) required.push("SMTP_USER", "SMTP_PASSWORD");
    for (const name of ["EMAIL_FROM", ...required]) {
      if (!valueOf(name)) absent.push(`${name} is not set: needed for ${provider} unless configured per shop`);
    }
  }
  if (absent.length) logger.error("config.env_recommended_missing", new Error(absent.join("; ")), { reason: "set each one in the environment unless what stands in for it is in place (docs/RUNBOOK.md, start-up)" });
  const problems = problemsIn(env, live);
  if (!problems.length) return;
  if (live) throw new Error(`This live deployment will not start: ${problems.join("; ")}. Set each one in the production environment (docs/RUNBOOK.md, start-up).`);
  logger.error("config.env_incomplete", new Error(problems.join("; ")), { reason: "a live deployment would refuse to start with these; set them on every deployed environment (docs/RUNBOOK.md, start-up)" });
}
