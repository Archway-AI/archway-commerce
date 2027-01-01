// The settings registry's reads. GET /settings-pages is the Settings index: both groups, in order. GET /settings-pages/:page is one page's
// stored settings: every non-secret setting tagged with the page (null when unset), whether each of its secrets is set (never the value), the
// destination a bound secret is tied to, and what the page shows beside its settings (a platform page's status). A parity page gets only its own
// settings, so it cannot show a platform one.
import { and, count, eq, gte } from "drizzle-orm";
import type { Hono } from "hono";
import { UserError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { readServerDestinations } from "../collect/pixels-admin.ts";
import type { Db } from "../db/client.ts";
import { agentCheckouts, shops, shopSecrets, shopSettingsRows, ucpPlatforms } from "../db/schema.ts";
import { emailDepsFromEnv, requireReady } from "../email/config.ts";
import { API_VERSION } from "../http/api-version.ts";
import { isLocalDeployment } from "../ops/deployment.ts";
import { areExperimentalAdaptersEnabled, isExperimentalProvider } from "../payments/experimental.ts";
import { mediaStorageStatus } from "../storage/config.ts";
import { DESTINATION_FIELDS, secretDestination } from "./admin.ts";
import { braintreeWallet, PAYMENT_NAMES, primaryProvider, providerReadiness, taxReadiness } from "./payments-admin.ts";
import { shopDeksFor } from "./shop-keys.ts";
import { SECRET_FIELDS, expandSettings, ignoredInRow, ignoredSecrets, loadShopSettings, publicSettingsFields, type ShopSettings } from "./settings.ts";
import { SETTINGS_PAGES, pageOf, settingsOfPage, type SettingsPage } from "./settings-registry.ts";

const GROUP_TITLES = { parity: "Store settings", platform: "Archway Commerce" } as const;

export function settingsIndex() {
  const entry = ({ id, title, hint, href, ownerOnly }: SettingsPage) => ({ id, title, hint, href, ownerOnly: ownerOnly ?? false });
  const pages = SETTINGS_PAGES as readonly SettingsPage[];
  return { groups: (["parity", "platform"] as const).map((group) => ({ group, title: GROUP_TITLES[group], pages: pages.filter((p) => p.group === group).map(entry) })) };
}

const urlOf = (base: string | undefined, path: string) => (base?.trim() ? base.trim().replace(/\/+$/, "") + path : null);

/** Why this shop's mail cannot be sent, or null when it can. */
export function mailProblem(s: ShopSettings, env: NodeJS.ProcessEnv): string | null {
  try { requireReady(emailDepsFromEnv(env, s)); return null; } catch (error) { return (error as Error).message; }
}

type Check = { id: string; label: string; ok: boolean; detail: string };

/** The deployment checks the engine makes when it starts, answered for this shop's settings. */
export function healthChecks(s: ShopSettings, env: NodeJS.ProcessEnv): Check[] {
  const local = isLocalDeployment(env);
  const primary = primaryProvider(s);
  const payment = providerReadiness(s, env)[primary];
  const paymentDetail = payment.configured ? `${payment.live ? "live" : "test"} mode.` : "credentials are incomplete.";
  const media = mediaStorageStatus(s.media, env);
  const mail = mailProblem(s, env);
  const provider = (s.email.provider || "log").trim().toLowerCase();
  return [
    { id: "public-url", label: "Engine public URL", ok: Boolean(s.urls.publicUrl?.trim()), detail: s.urls.publicUrl?.trim() ? "Set." : "Not set: links in emails and apps name a local address." },
    {
      id: "storefront", label: "Storefront", ok: local || Boolean(s.urls.storefrontUrl?.trim() && s.urls.storefrontOrigin?.trim()),
      detail: s.urls.storefrontUrl?.trim() && s.urls.storefrontOrigin?.trim() ? "Storefront URL and origin are set." : local ? "Not set: this local engine links to http://localhost:3000." : "The storefront URL or origin is not set: the Storefront API cannot build links.",
    },
    { id: "media", label: "Media storage", ok: media.problem === null, detail: media.problem ?? `Uploads go to ${media.kind}.` },
    { id: "email", label: "Email", ok: mail === null && provider !== "log", detail: mail ?? (provider === "log" ? "Emails are written to the log, not sent." : "Ready to send.") },
    { id: "payments", label: "Payments", ok: payment.usable, detail: [PAYMENT_NAMES[primary], paymentDetail, ...payment.problems].join(" ") },
  ];
}

type ActiveProviders = Pick<typeof shops.$inferSelect, "landedCostProvider" | "fraudProvider">;

/** What a page shows beside its settings. Only status derived from the settings; never a secret. */
const STATUS: Partial<Record<string, (db: Db, orgId: string, s: ShopSettings, env: NodeJS.ProcessEnv, active: ActiveProviders) => Promise<unknown> | unknown>> = {
  "payment-provider": (_db, orgId, s, env, active) => {
    const publicUrl = s.urls.publicUrl ?? "";
    const url = URL.parse(publicUrl);
    // URL.search and URL.hash hide empty delimiters, which still swallow an appended path.
    const base = url && !url.username && !url.password && !/[?#]/.test(publicUrl) ? publicUrl : undefined;
    const experimental = areExperimentalAdaptersEnabled(env);
    const ready = providerReadiness(s, env);
    // Presence and mode of each provider, and the routing new checkouts follow: never a key, a merchant account, a client key or a prefix.
    const providers = Object.fromEntries(
      Object.entries(ready)
        .filter(([id]) => experimental || !isExperimentalProvider(id))
        .map(([id, r]) => [id, { configured: r.configured, mode: r.configured ? (r.live ? "live" : "test") : null, livePaymentsAllowed: r.livePaymentsAllowed, usable: r.usable, problems: r.problems }]),
    );
    const webhooks = {
      stripe: urlOf(base, "/webhooks/stripe/" + orgId),
      braintree: urlOf(base, "/webhooks/payments/braintree/" + orgId),
      paypal: urlOf(base, "/webhooks/paypal/" + orgId),
      ...(experimental ? {
        signifyd: urlOf(base, "/webhooks/fraud/signifyd/" + orgId),
        nofraud: urlOf(base, "/webhooks/fraud/nofraud/" + orgId),
        nmi: urlOf(base, "/webhooks/payments/nmi/" + orgId),
        authorizenet: urlOf(base, "/webhooks/payments/authorizenet/" + orgId),
        adyen: urlOf(base, "/webhooks/payments/adyen/" + orgId),
      } : {}),
    };
    return {
      experimentalAdaptersEnabled: experimental,
      mode: providers.stripe.mode, livePaymentsAllowed: ready.stripe.livePaymentsAllowed,
      routing: { primary: primaryProvider(s), wallet: braintreeWallet(s) ? "braintree" : "none" },
      landedCostProvider: experimental ? (active.landedCostProvider ?? "none") : "none",
      fraudProvider: experimental ? (active.fraudProvider ?? "none") : "none",
      webhooks,
      tax: taxReadiness(s, env),
      taxProviders: experimental ? { avalara: taxReadiness(s, env, "avalara"), anrok: taxReadiness(s, env, "anrok") } : {},
      providers,
    };
  },
  email: (_db, _orgId, s, env) => ({ provider: (s.email.provider || "log").trim().toLowerCase(), problem: mailProblem(s, env), sender: s.email.from?.trim() || null, testRecipient: s.email.senderAddress?.trim() || null }),
  media: (_db, _orgId, s, env) => {
    const status = mediaStorageStatus(s.media, env);
    return { usesDeploymentDefault: !s.media.storage?.trim(), storage: status.kind, problem: status.problem };
  },
  hosting: (_db, _orgId, s, env) => ({ health: healthChecks(s, env) }),
  "server-events": async (db, orgId, s) => ({ destinations: await readServerDestinations(db, orgId, s) }),
  agentic: async (db, orgId, s, env) => {
    const [platforms] = await db.select({ n: count() }).from(ucpPlatforms).where(and(eq(ucpPlatforms.orgId, orgId), eq(ucpPlatforms.status, "active")));
    const [recent] = await db.select({ n: count() }).from(agentCheckouts).where(and(eq(agentCheckouts.orgId, orgId), gte(agentCheckouts.createdAt, new Date(Date.now() - 30 * 86_400_000))));
    // The contract-tested stand-in for an ACP payment vault: only in a deployment that turned it on, and never with a live Stripe key.
    const live = providerReadiness(s, env).stripe.live;
    return {
      discovery: { ucpProfile: urlOf(s.urls.publicUrl, "/.well-known/ucp"), ucpMcp: urlOf(s.urls.publicUrl, "/api/ucp/mcp"), acp: urlOf(s.urls.publicUrl, "/.well-known/acp.json") },
      testPaymentVaultEnabled: env.ARCHWAY_ACP_TEST_VAULT === "1" && !live,
      activePlatforms: platforms?.n ?? 0,
      recentAgentCheckouts: { days: 30, count: recent?.n ?? 0 },
    };
  },
  "api-access": (_db, _orgId, s) => ({
    endpoints: {
      adminApi: urlOf(s.urls.publicUrl, "/admin/v1"),
      adminGraphql: urlOf(s.urls.publicUrl, `/admin/api/${API_VERSION}/graphql.json`),
      storefrontGraphql: urlOf(s.urls.publicUrl, `/api/${API_VERSION}/graphql.json`),
      customerAccountMcp: urlOf(s.urls.publicUrl, "/customer/api/mcp"),
      ucpMcp: urlOf(s.urls.publicUrl, "/api/ucp/mcp"),
    },
  }),
  data: () => ({ exports: ["products", "customers", "orders", "discounts", "gift-cards", "inventory"] }),
};

/**
 * The settings a page's status is worked out from. When they cannot be loaded (a deployment without its secrets key) the page is still answered, from the
 * plain stored values with no secrets: a page that fails to load is a merchant who cannot reach the form that fixes it.
 */
async function settingsForStatus(db: Db, orgId: string, stored: Record<string, string>): Promise<ShopSettings> {
  try {
    return await loadShopSettings(db, orgId);
  } catch (error) {
    if (error instanceof UserError) throw error;
    return expandSettings(stored);
  }
}

export async function readSettingsPage(db: Db, orgId: string, id: string, env: NodeJS.ProcessEnv = process.env) {
  const page = pageOf(id);
  if (!page) throw new UserError(404, "Settings page not found", { field: "page" });
  const names = settingsOfPage(id);
  const [row] = await db.select({ settings: shopSettingsRows.settings, currency: shops.currency, taxMode: shops.taxMode,
    landedCostProvider: shops.landedCostProvider, fraudProvider: shops.fraudProvider })
    .from(shops).leftJoin(shopSettingsRows, eq(shops.orgId, shopSettingsRows.orgId)).where(eq(shops.orgId, orgId));
  if (!row) throw new UserError(404, "Shop not found");
  const stored = publicSettingsFields(row);
  const sealed = await db.select({ name: shopSecrets.name, keyId: shopSecrets.keyId, ciphertext: shopSecrets.ciphertext }).from(shopSecrets).where(eq(shopSecrets.orgId, orgId));
  const set = new Set(sealed.map((s) => s.name));
  const secretNames = names.filter((n) => SECRET_FIELDS.has(n));
  // What this page's settings and secrets hold that the engine does not use, and why: the page shows "not in use: <reason>" beside it.
  const notInUse = { ...ignoredInRow(row.settings), ...ignoredSecrets(orgId, sealed, await shopDeksFor(db, orgId, sealed).catch(() => undefined)) };
  const status = STATUS[id];
  return {
    id: page.id, group: page.group, title: page.title, hint: page.hint, href: page.href,
    settings: Object.fromEntries(names.filter((n) => !SECRET_FIELDS.has(n)).map((n) => [n, stored[n] ?? null])),
    secrets: Object.fromEntries(secretNames.map((n) => [n, set.has(n)])),
    ignored: Object.fromEntries(Object.entries(notInUse).filter(([n]) => (names as readonly string[]).includes(n))),
    /** A bound secret is sent with the destination it is for (the SMTP host and user, the webhook URL); null while that is incomplete. */
    destinations: Object.fromEntries(secretNames.flatMap((n) => { const d = secretDestination(n, stored); return d === undefined ? [] : [[n, d]]; })),
    destinationFields: Object.fromEntries(secretNames.filter(n => DESTINATION_FIELDS[n]).map(n => [n, DESTINATION_FIELDS[n]])),
    sections: page.sections ?? [],
    status: status ? await status(db, orgId, await settingsForStatus(db, orgId, stored), env, row) : null,
  };
}

export function registerSettingsPages(app: Hono, kit: AdminKit): void {
  app.get(`${kit.org}/settings-pages`, kit.read(async () => settingsIndex()));
  app.get(`${kit.org}/settings-pages/:page`, kit.read((db, orgId, c) => readSettingsPage(db, orgId, c.req.param("page") ?? "", kit.connectEnv)));
}
