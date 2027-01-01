// Shopify-compatible Storefront GraphQL server (catalog and content reads; cart plugs in through src/cart/resolvers.ts).
import { fakeStripeOrigin } from "./checkout/fake-stripe-lock.ts";
import { ucpRoutes } from "./ucp/routes.ts";
import type { UcpLimits } from "./ucp/routes.ts";
import { acpRoutes } from "./acp/routes.ts";
import type { AcpLimits } from "./acp/routes.ts";
import { clientOf } from "./customer/http.ts";
import { registerPreviewRead } from "./content/sections/preview.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import { isIP } from "node:net";
import { serve } from "@hono/node-server";
import { attachDatabasePool } from "./ops/vercel.ts";
import { Hono } from "hono";
import type { Context } from "hono";
import { cors } from "hono/cors";
import { and, eq } from "drizzle-orm";
import { GraphQLError, Kind, experimentalExecuteIncrementally, getOperationAST } from "graphql";
import type { DocumentNode, FieldNode, FragmentDefinitionNode, GraphQLSchema, OperationDefinitionNode, SelectionSetNode } from "graphql";
import type { Ctx } from "./context.ts";
import { createDb, withReadOnlyOrgTx } from "./db/client.ts";
import type { Db } from "./db/client.ts";
import { assertTenantRlsPosture, bindOrg, orgScope, withOrg } from "./db/org-scope.ts";
import { shopPolicies, shopSecrets, shopSettingsRows, shops } from "./db/schema.ts";
import { gid } from "./format.ts";
import { checkoutDepsFromEnv, checkoutDepsFor, threeDSecureSecret } from "./checkout/config.ts";
import type { CheckoutDeps } from "./checkout/config.ts";
import { checkoutRoutes } from "./checkout/routes.ts";
import { sitemapRoutes } from "./catalog/sitemap.ts";
import { cronRoutes, RECONCILE_CRON_PATH, REPLAY_CRON_PATH, TRACKING_CRON_PATH } from "./ops/cron.ts";
import { runHourlyReconcile } from "./ops/reconcile-hourly.ts";
import { queueSchedule, runShopSchedule, shopCronDeadline } from "./ops/shop-schedule.ts";
import { opsRoutes } from "./ops/routes.ts";
import { clientQueryError, errorResponse, onServerError, requestIdFrom, requestLogging, safeGraphqlResult } from "./ops/http.ts";
import { UserError } from "./admin/input.ts";
import { logger, setOrgId } from "./ops/log.ts";
import { buildSchema } from "./schema.ts";
import { adminDepsFromEnv, adminRoutes } from "./admin/routes.ts";
import type { AdminDeps } from "./admin/routes.ts";
import { mediaStorageFor } from "./storage/config.ts";
import { demoPlaceholderRoutes } from "./storage/demo-placeholder.ts";
import { digitalDownloadRoutes } from "./digital/routes.ts";
import { bulkOperationCronRoutes, bulkOperationFileRoutes } from "./bulk-operations/routes.ts";
import { backupDownloadRoutes } from "./ops/backups-routes.ts";
import type { SettingsProbes } from "./shop/platform-tests.ts";
import { appOauthRoutes } from "./apps/oauth-routes.ts";
import { ADMIN_GRAPHQL_UNAUTHORIZED, adminGraphqlRoutes } from "./admin-graphql/routes.ts";
import { shopRestRoutes } from "./admin-graphql/shop-rest.ts";
import { CostThrottle } from "./admin-graphql/cost.ts";
import type { CostThrottleOptions } from "./admin-graphql/cost.ts";
import { outboxDepsFromEnv, outboxRoutes, settleBackgroundDeliveries } from "./webhooks/outbox.ts";
import type { OutboxConfig, OutboxDeps } from "./webhooks/outbox.ts";
import { paymentsFor } from "./shop/payments.ts";
import type { Payments } from "./shop/payments.ts";
import { deploymentLimiters, makeLimiter } from "./orders/rate-limit.ts";
import { registerConsoleExchange } from "./auth/console-exchange.ts";
import { registerTlsAsk } from "./shop/routes.ts";
import { platformShopRoutes } from "./shop/platform.ts";
import { hasBearer } from "./http/bearer.ts";
import { clientRetryAfter, throttled, tokenFailureLimiter } from "./http/client-limit.ts";
import { tenantRateLimit } from "./http/tenant-rate-limit.ts";
import { assumeConsentFromEnv } from "./ops/deployment.ts";
import { assertDeploymentEnv, requiresTenantRlsPosture } from "./ops/env-check.ts";
import { shippingWebhookRoutes, type ShippingWebhookOptions } from "./webhooks/shipping.ts";
import type { FulfillmentOptions } from "./fulfillment/shop-ports.ts";
import { webhookRoutes } from "./webhooks/stripe.ts";
import { emailDepsFromEnv } from "./email/config.ts";
import type { EmailDeps } from "./email/config.ts";
import { emailRoutes } from "./email/deliver.ts";
import { emailWebhookRoutes } from "./email/suppressions.ts";
import { abandonedConfigFromEnv } from "./abandoned/config.ts";
import type { AbandonedConfig } from "./abandoned/config.ts";
import { abandonedRoutes } from "./abandoned/routes.ts";
import { ratesRoutes } from "./markets/rates.ts";
import type { RatesPort } from "./markets/rates.ts";
import { sharedTokenOf } from "./governance/auth.ts";
import { OUTCOME_CRON_PATH, outcomeCronRoutes } from "./governance/routes.ts";
import { governanceFromEnv, runtimeFor } from "./governance/runtime.ts";
import type { Governance } from "./governance/port.ts";
import { standaloneGovernance } from "./governance/standalone.ts";
import { customerDepsFromEnv, MIN_SECRET_LENGTH } from "./customer/config.ts";
import type { CustomerDeps } from "./customer/config.ts";
import { customerMcpRoutes, mcpUnauthorized } from "./customer/mcp.ts";
import { customerRoutes } from "./customer/routes.ts";
import { errorBody } from "./http/errors.ts";
import { API_VERSION, unsupportedVersion } from "./http/api-version.ts";
import { httpCompression } from "./http/compression.ts";
import { negotiateEncoding } from "./http/content-negotiation.ts";
import { discoveryRoutes, isPlaygroundEnabled } from "./http/discovery.ts";
import { strictTransportSecurity } from "./http/transport-security.ts";
import { requestPublicOrigin } from "./http/request-origin.ts";
import { collectRoutes } from "./collect/routes.ts";
import { waitlistStorefrontRoutes } from "./inventory/waitlist.ts";
import { eventsConfigFromEnv, REQUEST_TIMEOUT_MS as WEBHOOK_TIMEOUT_MS } from "./events/webhooks.ts";
import type { EventsConfig } from "./events/webhooks.ts";
import { eventCronRoutes, WEBHOOK_CRON_PATH } from "./events/routes.ts";
import { serverEventRoutes } from "./serverevents/routes.ts";
import { adaptersFromEnv } from "./serverevents/adapters.ts";
import { transportFromEnv } from "./serverevents/port.ts";
import type { ServerEventsAdapter } from "./serverevents/port.ts";
import { feedRoutes } from "./feed/routes.ts";
import { connectAssociation, hydrogenDepsFromEnv, hydrogenRoutes } from "./hydrogen/routes.ts";
import type { HydrogenDeps } from "./hydrogen/routes.ts";
import { validationError, variableErrorBody, variableErrors } from "./http/query-errors.ts";
import { resolveByStorefrontToken, resolveDeploymentShop, routeRequest, withRoutedShop } from "./shop/resolve.ts";
import { requestDeps } from "./shop/request-deps.ts";
import { ignoredReason, loadShopSettings, settingsFromEnv, shopRouteDeps, shopSettings, storedSettings, withoutShopSettings, withShopSettings } from "./shop/settings.ts";
import type { ShopSettings } from "./shop/settings.ts";
import { openSecret } from "./shop/secrets.ts";
import { shopDeksFor } from "./shop/shop-keys.ts";
import { budgetError, budgetOf, parseBounded, readBounded, responseSizeError, argumentLimitError, listValuesError, MAX_LIST_VALUES } from "./http/query-budget.ts";
import { CatalogCache, catalogKey } from "./http/catalog-cache.ts";
import { checkedDocument } from "./http/document-cache.ts";
import { moduleCronRoutes } from "./modules/deliver.ts";
import { startStripeReplayWorker, replayScheduledShops } from "./ops/stripe-replay-worker.ts";
import { serveStandalone } from "./ops/workers.ts";

if (existsSync(".env")) process.loadEnvFile(".env"); // never overrides variables already set

// ---- @inContext -----------------------------------------------------------------------------

// Reads country and language from the operation's @inContext directive (literals or variables).
export function inContext(doc: DocumentNode, operationName: string | null, variables: Record<string, unknown>) {
  const ops = doc.definitions.filter((d): d is OperationDefinitionNode => d.kind === Kind.OPERATION_DEFINITION);
  const op = operationName ? ops.find((o) => o.name?.value === operationName) : ops[0];
  const directive = op?.directives?.find((d) => d.name.value === "inContext");
  const read = (name: string): string | null => {
    const value = directive?.arguments?.find((a) => a.name.value === name)?.value;
    if (!value) return null;
    if (value.kind === Kind.VARIABLE) {
      const provided = Object.hasOwn(variables, value.name.value) ? variables[value.name.value] : undefined;
      if (provided !== undefined) return typeof provided === "string" ? provided : null;
      const def = op?.variableDefinitions?.find((d) => d.variable.name.value === value.name.value)?.defaultValue;
      return def && (def.kind === Kind.ENUM || def.kind === Kind.STRING) ? def.value : null;
    }
    return value.kind === Kind.ENUM || value.kind === Kind.STRING ? value.value : null;
  };
  return { country: read("country"), language: read("language") };
}

// ---- Hydrogen unstable consentManagement shim -----------------------------------------------
// Unmodified Shopify Hydrogen (`templates/react-router`, `<ShopifyScripts>`) sends a tokenless
// `POST /api/unstable/graphql.json` querying `consentManagement` (and optionally public `shop`
// policy fields). Only those read-only queries are served here; every other `unstable` operation
// still returns 404 `UNSUPPORTED_API_VERSION`.

const CONSENT_POLICY_KINDS: Readonly<Record<string, string>> = {
  privacyPolicy: "privacy",
  refundPolicy: "refund",
  shippingPolicy: "shipping",
  termsOfService: "terms_of_service",
};
const CONSENT_SAFE_SHOP_FIELDS = new Set([
  "__typename", "name", "customerAccountUrl", ...Object.keys(CONSENT_POLICY_KINDS),
]);
const CONSENT_SAFE_POLICY_FIELDS = new Set(["__typename", "id", "handle", "title", "body", "url"]);
const CONSENT_ROOT_FIELDS = new Set(["__typename", "consentManagement", "shop"]);
const CONSENT_MANAGEMENT_FIELDS = new Set(["__typename", "cookies", "customerAccountUrl"]);
const CONSENT_MAX_FIELDS = 64;
const CONSENT_MAX_DEPTH = 6;
const CONSENT_MAX_RESPONSE_BYTES = 256 * 1024;

type ConsentCookieField = { key: string; name: string };
type ConsentPolicyFieldName = "__typename" | "id" | "handle" | "title" | "body" | "url";
type ConsentPolicyField = { key: string; name: ConsentPolicyFieldName };
type ConsentManagementSelection =
  | { kind: "typename"; key: string }
  | { kind: "customerAccountUrl"; key: string }
  | { kind: "cookies"; key: string; fields: ConsentCookieField[] };
type ConsentShopSelection =
  | { kind: "typename"; key: string }
  | { kind: "name"; key: string }
  | { kind: "customerAccountUrl"; key: string }
  | { kind: "policy"; key: string; policyKind: string; fields: ConsentPolicyField[] };
type ConsentRootSelection =
  | { kind: "typename"; key: string }
  | { kind: "consentManagement"; key: string; fields: ConsentManagementSelection[] }
  | { kind: "shop"; key: string; fields: ConsentShopSelection[] };

type ConsentPlan = {
  roots: ConsentRootSelection[];
  needsShop: boolean;
  needsCustomerAccountUrl: boolean;
};

function parseGraphqlPayload(raw: string, contentType: string | undefined): { query: string; operationName: string | null } | null {
  if ((contentType ?? "").includes("application/graphql")) {
    return raw.trim() ? { query: raw, operationName: null } : null;
  }
  const body = (() => { try { return JSON.parse(raw); } catch { return null; } })() as { query?: unknown; operationName?: unknown } | null;
  if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.query !== "string" || !body.query.trim()) return null;
  return { query: body.query, operationName: typeof body.operationName === "string" ? body.operationName : null };
}

function collectSelectionFields(
  selectionSet: SelectionSetNode,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
  budget: { fields: number },
  depth = 0,
  seen: Set<string> = new Set(),
): FieldNode[] | null {
  if (depth > CONSENT_MAX_DEPTH) return null;
  const fields: FieldNode[] = [];
  for (const sel of selectionSet.selections) {
    if (sel.kind === Kind.FIELD) {
      budget.fields += 1;
      if (budget.fields > CONSENT_MAX_FIELDS) return null;
      fields.push(sel);
    } else if (sel.kind === Kind.INLINE_FRAGMENT) {
      const inner = collectSelectionFields(sel.selectionSet, fragments, budget, depth + 1, seen);
      if (!inner) return null;
      fields.push(...inner);
    } else if (sel.kind === Kind.FRAGMENT_SPREAD) {
      const name = sel.name.value;
      if (seen.has(name)) return null;
      const def = fragments.get(name);
      if (!def) return null;
      seen.add(name);
      const inner = collectSelectionFields(def.selectionSet, fragments, budget, depth + 1, seen);
      seen.delete(name);
      if (!inner) return null;
      fields.push(...inner);
    }
  }
  return fields;
}

function parseConsentManagementQuery(query: string, operationName: string | null): ConsentPlan | null {
  let doc: DocumentNode;
  try { doc = parseBounded(query); } catch { return null; }
  const op = getOperationAST(doc, operationName);
  if (!op || op.operation !== "query") return null;
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const def of doc.definitions) {
    if (def.kind === Kind.FRAGMENT_DEFINITION) fragments.set(def.name.value, def);
  }
  const budget = { fields: 0 };
  const rootFields = collectSelectionFields(op.selectionSet, fragments, budget, 0);
  if (!rootFields || !rootFields.length) return null;

  const roots: ConsentRootSelection[] = [];
  const policyBodyPath = new Map<string, string>();
  let hasConsentManagement = false;
  let needsShop = false;
  let needsCustomerAccountUrl = false;
  for (const rootField of rootFields) {
    const name = rootField.name.value;
    const rootKey = rootField.alias?.value ?? name;
    if (!CONSENT_ROOT_FIELDS.has(name)) return null;
    if (name === "__typename") {
      if (rootField.selectionSet) return null;
      roots.push({ kind: "typename", key: rootKey });
      continue;
    }
    if (!rootField.selectionSet) return null;
    const subFields = collectSelectionFields(rootField.selectionSet, fragments, budget, 1);
    if (!subFields || !subFields.length) return null;

    if (name === "consentManagement") {
      hasConsentManagement = true;
      const fields: ConsentManagementSelection[] = [];
      for (const f of subFields) {
        const subName = f.name.value;
        const subKey = f.alias?.value ?? subName;
        if (!CONSENT_MANAGEMENT_FIELDS.has(subName)) return null;
        if (subName === "cookies") {
          if (!f.selectionSet) return null;
          const cookieFields = collectSelectionFields(f.selectionSet, fragments, budget, 2);
          if (!cookieFields || !cookieFields.length || cookieFields.some((cf) => cf.selectionSet)) return null;
          fields.push({
            kind: "cookies",
            key: subKey,
            fields: cookieFields.map((cf) => ({ key: cf.alias?.value ?? cf.name.value, name: cf.name.value })),
          });
        } else {
          if (f.selectionSet) return null;
          if (subName === "customerAccountUrl") {
            needsCustomerAccountUrl = true;
            fields.push({ kind: "customerAccountUrl", key: subKey });
          } else {
            fields.push({ kind: "typename", key: subKey });
          }
        }
      }
      roots.push({ kind: "consentManagement", key: rootKey, fields });
    } else if (name === "shop") {
      needsShop = true;
      const fields: ConsentShopSelection[] = [];
      for (const f of subFields) {
        const subName = f.name.value;
        const subKey = f.alias?.value ?? subName;
        if (!CONSENT_SAFE_SHOP_FIELDS.has(subName)) return null;
        if (subName in CONSENT_POLICY_KINDS) {
          if (!f.selectionSet) return null;
          const policyFields = collectSelectionFields(f.selectionSet, fragments, budget, 2);
          if (!policyFields || !policyFields.length || policyFields.some((pf) => pf.selectionSet || !CONSENT_SAFE_POLICY_FIELDS.has(pf.name.value))) {
            return null;
          }
          const policyKind = CONSENT_POLICY_KINDS[subName]!;
          const compiled: ConsentPolicyField[] = [];
          for (const pf of policyFields) {
            const pName = pf.name.value as ConsentPolicyFieldName;
            const pKey = pf.alias?.value ?? pName;
            if (pName === "body") {
              const pathKey = `${rootKey}.${subKey}.${pKey}`;
              const prior = policyBodyPath.get(policyKind);
              if (prior !== undefined && prior !== pathKey) return null;
              policyBodyPath.set(policyKind, pathKey);
            }
            compiled.push({ key: pKey, name: pName });
          }
          fields.push({ kind: "policy", key: subKey, policyKind, fields: compiled });
        } else {
          if (f.selectionSet) return null;
          if (subName === "customerAccountUrl") {
            needsCustomerAccountUrl = true;
            fields.push({ kind: "customerAccountUrl", key: subKey });
          } else if (subName === "name") {
            fields.push({ kind: "name", key: subKey });
          } else {
            fields.push({ kind: "typename", key: subKey });
          }
        }
      }
      roots.push({ kind: "shop", key: rootKey, fields });
    }
  }
  return hasConsentManagement ? { roots, needsShop, needsCustomerAccountUrl } : null;
}

function hostnameOfUrl(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try { return new URL(rawUrl).hostname.toLowerCase(); } catch { return null; }
}

function publicUrlsFromRow(settings: unknown): ShopSettings["urls"] {
  const row = storedSettings(settings);
  const urls: Record<string, string> = {};
  for (const field of ["publicUrl", "storefrontOrigin", "storefrontUrl", "checkoutUrl"] as const) {
    const key = `urls.${field}`;
    const value = row[key];
    if (typeof value === "string" && ignoredReason(key, value) === null) urls[field] = value;
  }
  return urls;
}

async function hasConfiguredCustomerSecret(db: Db, orgId: string): Promise<boolean> {
  const [row] = await db.select({ name: shopSecrets.name, keyId: shopSecrets.keyId, ciphertext: shopSecrets.ciphertext })
    .from(shopSecrets)
    .where(and(eq(shopSecrets.orgId, orgId), eq(shopSecrets.name, "customer.secret")));
  if (!row) return false;
  try {
    const deks = await shopDeksFor(db, orgId, [row]);
    const secret = openSecret(orgId, row, deks).trim();
    return secret.length >= MIN_SECRET_LENGTH;
  } catch {
    return false;
  }
}

async function executeConsentManagementQuery(
  plan: ConsentPlan,
  db: Db,
  orgId: string | null,
  req: Request,
  deps: ShopRouteDeps,
  loadPublicUrls = false,
): Promise<{ data: Record<string, unknown> } | { errors: { message: string; extensions: { code: string; maxResponseBytes: number } }[] }> {
  const reqHost = new URL(req.url).hostname.toLowerCase();
  type ResolvedShopData = { name: string; policies: Map<string, { legacyId: bigint; title: string; handle: string; bodyHtml: string }> };
  const initialUrls: ShopSettings["urls"] = orgId && !loadPublicUrls ? shopSettings(orgId).urls : {};
  const initialHasCustomerSecret = Boolean(orgId && deps.customer.secret);
  const { urls, hasCustomerSecret, shopData } = orgId && (loadPublicUrls || plan.needsShop || (plan.needsCustomerAccountUrl && !initialHasCustomerSecret))
    ? await withReadOnlyOrgTx(db, orgId, async () => {
      let nextUrls = initialUrls;
      let nextHasSecret = initialHasCustomerSecret;
      let nextShop: ResolvedShopData | null = null;
      if (loadPublicUrls) {
        const [settingsRow] = await db.select({ settings: shopSettingsRows.settings }).from(shopSettingsRows).where(eq(shopSettingsRows.orgId, orgId));
        nextUrls = publicUrlsFromRow(settingsRow?.settings);
      }
      if (plan.needsCustomerAccountUrl && !nextHasSecret) {
        nextHasSecret = await hasConfiguredCustomerSecret(db, orgId);
      }
      if (plan.needsShop) {
        const [shopRow] = await db.select({ name: shops.name }).from(shops).where(eq(shops.orgId, orgId));
        if (shopRow) {
          const policyRows = await db.select({
            kind: shopPolicies.kind,
            legacyId: shopPolicies.legacyId,
            title: shopPolicies.title,
            handle: shopPolicies.handle,
            bodyHtml: shopPolicies.bodyHtml,
          }).from(shopPolicies).where(eq(shopPolicies.orgId, orgId));
          nextShop = { name: shopRow.name, policies: new Map(policyRows.map((p) => [p.kind, p])) };
        }
      }
      return { urls: nextUrls, hasCustomerSecret: nextHasSecret, shopData: nextShop };
    })
    : { urls: initialUrls, hasCustomerSecret: initialHasCustomerSecret, shopData: null as ResolvedShopData | null };

  const cookieDomain = hostnameOfUrl(urls.storefrontOrigin ?? urls.storefrontUrl ?? urls.publicUrl) ?? reqHost;
  const publicUrl = urls.publicUrl ?? (orgId ? deps.customer.publicUrl : undefined);
  const customerAccountUrl = orgId && hasCustomerSecret && publicUrl
    ? `${publicUrl.replace(/\/+$/, "")}/account`
    : null;
  const storefrontOrigin = (urls.storefrontOrigin ?? urls.storefrontUrl ?? publicUrl ?? "").replace(/\/+$/, "");

  const data: Record<string, unknown> = {};
  for (const root of plan.roots) {
    if (root.kind === "typename") {
      data[root.key] = "QueryRoot";
      continue;
    }
    if (root.kind === "consentManagement") {
      const out = (data[root.key] as Record<string, unknown> | undefined) ?? {};
      for (const f of root.fields) {
        if (f.kind === "typename") out[f.key] = "ConsentManagement";
        else if (f.kind === "customerAccountUrl") out[f.key] = customerAccountUrl;
        else {
          const cookies = (out[f.key] as Record<string, unknown> | undefined) ?? {};
          for (const cf of f.fields) {
            if (cf.name === "__typename") cookies[cf.key] = "ConsentCookies";
            else if (cf.name === "cookieDomain") cookies[cf.key] = cookieDomain;
            else cookies[cf.key] = null;
          }
          out[f.key] = cookies;
        }
      }
      data[root.key] = out;
      continue;
    }
    if (!shopData) {
      data[root.key] = null;
      continue;
    }
    const out = (data[root.key] as Record<string, unknown> | undefined) ?? {};
    for (const f of root.fields) {
      if (f.kind === "typename") out[f.key] = "Shop";
      else if (f.kind === "name") out[f.key] = shopData.name;
      else if (f.kind === "customerAccountUrl") out[f.key] = customerAccountUrl;
      else {
        const row = shopData.policies.get(f.policyKind);
        if (!row) {
          out[f.key] = null;
        } else {
          const policyOut = (out[f.key] as Record<string, unknown> | undefined) ?? {};
          for (const pf of f.fields) {
            if (pf.name === "__typename") policyOut[pf.key] = "ShopPolicy";
            else if (pf.name === "id") policyOut[pf.key] = gid("ShopPolicy", row.legacyId);
            else if (pf.name === "handle") policyOut[pf.key] = row.handle;
            else if (pf.name === "title") policyOut[pf.key] = row.title;
            else if (pf.name === "body") policyOut[pf.key] = row.bodyHtml;
            else if (pf.name === "url") policyOut[pf.key] = storefrontOrigin ? `${storefrontOrigin}/policies/${row.handle}` : `/policies/${row.handle}`;
          }
          out[f.key] = policyOut;
        }
      }
    }
    data[root.key] = out;
  }

  const answer = { data };
  if (Buffer.byteLength(JSON.stringify(answer), "utf8") > CONSENT_MAX_RESPONSE_BYTES) {
    return {
      errors: [{
        message: `Response exceeds the maximum size of ${CONSENT_MAX_RESPONSE_BYTES} bytes`,
        extensions: { code: "MAX_RESPONSE_SIZE_EXCEEDED", maxResponseBytes: CONSENT_MAX_RESPONSE_BYTES },
      }],
    };
  }
  return answer;
}

// ---- app ------------------------------------------------------------------------------------

// Checkout needs Stripe. Without a key the storefront API still serves and the checkout and webhook routes answer 503.
const storefrontOrg = Symbol("authenticated storefront");
const storefrontVersion = Symbol("catalog version");
const storefrontConsentPlan = Symbol("consent management plan");
const storefrontLoadPublicUrls = Symbol("load public consent urls");
const noStripe = (): CheckoutDeps => checkoutDepsFromEnv({});

// The admin API and the outbox route refuse every request until their tokens are set.
// `governance` is who decides the governed writes (standalone unless the environment says base); without it they are decided in standalone mode.
// `customer` is the customer-account settings; without them (no ARCHWAY_CUSTOMER_SECRET) its routes answer 503.
export type OpsDeps = { admin: AdminDeps; outbox: OutboxDeps; email: EmailDeps; customer?: CustomerDeps; governance?: Governance; abandoned?: AbandonedConfig; events?: EventsConfig; hydrogen?: Partial<HydrogenDeps>; ucp?: UcpLimits; acp?: AcpLimits; serverEvents?: ServerEventsAdapter[]; assumeConsent?: boolean; rates?: RatesPort; adminGraphql?: { cost?: CostThrottleOptions; throttle?: CostThrottle }; probes?: SettingsProbes;
  /** Test seams: local servers standing in for the 3PLs' APIs. Never from a shop's settings, which name no host. */
  shipping?: { fulfillment?: FulfillmentOptions; webhooks?: ShippingWebhookOptions } };
const noOps = (): OpsDeps => ({ admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}) });
export function opsDepsFromEnv(env: NodeJS.ProcessEnv, db: Db, settings = settingsFromEnv(env), governance = governanceFromEnv(env, db), payments?: Payments): OpsDeps {
  const email = emailDepsFromEnv(env, settings);
  const customer = customerDepsFromEnv(env, email, settings);
  const events = eventsConfigFromEnv(env, settings);
  if (settings.webhooks.includeOrderStatusUrl === "true" && customer.secret) {
    events.orderStatusLinks = { secret: customer.secret, publicUrl: customer.publicUrl };
  }
  return {
    admin: adminDepsFromEnv(env, settings, payments), outbox: outboxDepsFromEnv(env, settings), email,
    customer, governance,
    abandoned: abandonedConfigFromEnv(env, settings), events,
    hydrogen: { appleDomainAssociation: settings.checkout.applePayDomainAssociation, connectAssociation: connectAssociation(env) },
    // Dry-run unless the deployment sets SERVER_EVENTS_LIVE=1 (port.ts transportFromEnv).
    serverEvents: adaptersFromEnv(env, transportFromEnv(env), settings), assumeConsent: assumeConsentFromEnv(env, { warn: true }, settings),
  };
}

/** Production dispatch is the default. In-process tests can supply isolated dependencies. */
export async function createApp(db: Db, checkout?: CheckoutDeps, ops?: OpsDeps): Promise<Hono> {
  if (!checkout && !ops) return createShopApp(db);
  return shopRoutes(await buildSchema(), db, routeDeps(db, checkout ?? noStripe(), ops ?? noOps()), { logRequests: true });
}

function routeDeps(db: Db, checkout: CheckoutDeps, ops: OpsDeps) {
  const only = checkout.paymentsShop;
  const scopedOutbox = <T extends OutboxConfig | undefined>(config: T): T => (config && only ? { ...config, onlyOrgId: only } : config);
  const outbox = scopedOutbox(ops.admin.outbox);
  const events = ops.events && only ? { ...ops.events, onlyOrgId: ops.events.onlyOrgId ?? only } : ops.events;
  const mediaStorage = ops.admin.mediaStorage ?? mediaStorageFor({}, {});
  const eventConfig = events ?? eventsConfigFromEnv({});
  const governance = ops.governance ?? standaloneGovernance(db);
  let runtime: ReturnType<typeof runtimeFor> | undefined;
  const governed = () => runtime ??= runtimeFor(db, governance, {
    outbox, email: ops.email, stripe: checkout.stripe, checkout, events, paymentsShop: only, rates: ops.rates,
    taxRegistrations: ops.admin.taxRegistrations, probes: ops.probes, fulfillmentOptions: ops.shipping?.fulfillment,
    // The label provider is the live-rate provider (src/fulfillment/shop-ports.ts): its test seams are checkout's.
    rateOptions: checkout.liveRates,
    domainEnv: ops.admin.connect?.env,
  });
  const customer = ops.customer ?? customerDepsFromEnv({}, ops.email);
  return {
    checkout,
    ops,
    get runtime() { return governed(); },
    admin: { ...ops.admin, digital: ops.admin.digital ?? { secret: customer.secret, publicUrl: customer.publicUrl }, checkout, evidenceCheckout: checkout, outbox, paymentsShop: only, events, mediaStorage, rateOptions: checkout.liveRates },
    shared: sharedTokenOf(ops.admin),
    events: eventConfig,
    oauthEvents: events,
    outbox: { ...ops.outbox, config: scopedOutbox(ops.outbox.config) },
    abandoned: ops.abandoned ?? {},
    collect: { assumeConsent: ops.assumeConsent, orgId: ops.hydrogen?.orgId ?? only },
    hydrogen: {
      ...hydrogenDepsFromEnv({}, { publicUrl: checkout.publicUrl, storefrontUrl: checkout.storefrontUrl, checkoutUrl: checkout.checkoutOrigin }),
      ...ops.hydrogen,
    },
    customer,
    customerRoutes: { ...customer, get runtime() { return governed(); } },
    orgId: ops.hydrogen?.orgId ?? only,
  };
}

export type ShopRouteDeps = ReturnType<typeof routeDeps>;

const CUSTOMER_ACCOUNT_CORS_PATHS = [
  "/:shopId{[0-9]{1,18}}/account/customer/api/:version/graphql",
  "/authentication/:shopId{[0-9]{1,18}}/oauth/token",
  "/authentication/:shopId{[0-9]{1,18}}/oauth/logout",
  "/authentication/:shopId{[0-9]{1,18}}/oauth/revoke",
  "/authentication/:shopId{[0-9]{1,18}}/logout",
  "/authentication/:shopId{[0-9]{1,18}}/.well-known/openid-configuration",
  "/authentication/:shopId{[0-9]{1,18}}/.well-known/jwks.json",
  "/.well-known/openid-configuration",
  "/.well-known/customer-account-api",
  "/.well-known/oauth-authorization-server/authentication/:shopId{[0-9]{1,18}}",
  "/customer/api/mcp",
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/customer/api/mcp",
  "/.well-known/ucp",
] as const;

function registerCustomerAccountCors(app: Hono, exposeHeaders: string[]) {
  const middleware = cors({
    origin: "*",
    allowHeaders: ["Authorization", "Content-Type", "*"],
    allowMethods: ["GET", "POST", "OPTIONS"],
    exposeHeaders: [...exposeHeaders, "WWW-Authenticate"],
  });
  for (const path of CUSTOMER_ACCOUNT_CORS_PATHS) app.use(path, middleware);
}

function shopRoutes(schema: GraphQLSchema, db: Db, defaults: ShopRouteDeps, options: {
  logRequests?: boolean;
  scoped?: boolean;
  env?: NodeJS.ProcessEnv;
  withShop?: (orgId: string, run: () => Promise<Response>) => Promise<Response>;
  catalogDomains?: boolean;
  limiter?: typeof makeLimiter;
  tenantLimit?: ReturnType<typeof tenantRateLimit>;
  adminThrottle?: CostThrottle;
}) {
  const { logRequests, scoped, limiter = makeLimiter, adminThrottle } = options;
  const app = new Hono();
  // First, so every response (CORS preflights and errors too) carries x-request-id and every request is logged once.
  if (logRequests) app.use("*", requestLogging());
  // Each request binds the one shop it serves (bindOrg) for its statements; a shop's dispatch in createShopApp binds it around the request.
  app.use("*", orgScope());
  if (options.tenantLimit) app.use("*", options.tenantLimit);
  app.use("*", strictTransportSecurity);
  app.use("*", httpCompression());
  // CORS is for the Storefront API and Customer Account OIDC/GraphQL endpoints only. The checkout and thank-you pages, the admin pages and the webhook and cron routes must not
  // be readable from another site's script.
  app.use("/api/*", cors({ origin: "*", allowHeaders: ["*"], allowMethods: ["GET", "POST", "OPTIONS"], exposeHeaders: ["x-request-id", "X-Shopify-API-Version"] }));
  app.use("/storefront/v1/back-in-stock", cors({ origin: "*", allowHeaders: ["*"], allowMethods: ["POST", "OPTIONS"], exposeHeaders: ["x-request-id"] }));
  registerCustomerAccountCors(app, ["x-request-id", "X-Shopify-API-Version"]);

  app.onError(onServerError);
  app.notFound((c) => c.json(c.req.path.startsWith("/admin/") ? errorBody(404, "not found") : { error: "not found" }, 404));

  const current = () => (scoped ? shopRouteDeps() : undefined) ?? defaults;
  const checkout = requestDeps(() => current().checkout);
  const email = requestDeps(() => current().ops.email);
  const runtime = requestDeps(() => current().runtime);
  const shared = requestDeps(() => current().shared);
  const events = requestDeps(() => current().events);
  const hydrogen = requestDeps(() => current().hydrogen);
  const customer = requestDeps(() => current().customer);
  const cronSecret = defaults.ops.outbox.cronSecret;
  const paymentOrg = () => checkout.paymentsShop;
  const cache = new CatalogCache();
  const shop = { get orgId() { return current().orgId; }, limiter };
  // Digital download links and bulk operation links are signed alike: the admin's digital deps, else the customer secret and public address.
  const signing = () => current().admin.digital ?? { secret: current().customer.secret, publicUrl: current().customer.publicUrl };
  const privateStorage = () => current().admin.mediaStorage ?? mediaStorageFor({}, {});

  registerPreviewRead(app, db);
  app.get("/health", (c) => c.json({ ok: true }));
  app.route("/", discoveryRoutes(db, options.env, limiter));
  app.route("/", demoPlaceholderRoutes());
  app.route("/", checkoutRoutes(db, checkout, email, { events, limiter }));
  app.route("/", webhookRoutes(db, checkout, email, { env: options.env, events, withShop: options.withShop }));
  app.route("/", shippingWebhookRoutes(db, email, () => current().admin.outbox, events, () => current().ops.shipping?.webhooks));
  const backupDeps = () => {
    const d = current().admin.backups ?? current().admin.digital ?? { secret: current().customer.secret, publicUrl: current().customer.publicUrl };
    return { ...d, storage: current().admin.mediaStorage ?? mediaStorageFor({}, {}) };
  };
  app.route("/", cronRoutes(db, checkout, cronSecret, email, options.env, backupDeps));
  app.route("/", moduleCronRoutes(runtime, cronSecret, paymentOrg));
  app.route("/", bulkOperationCronRoutes(runtime, privateStorage, cronSecret, paymentOrg));
  app.route("/", opsRoutes(db, runtime, { shared, cronSecret }));
  app.route("/", adminRoutes(db, requestDeps(() => current().admin, { runtime, events }), email, limiter, scoped));
  app.route("/", adminGraphqlRoutes(db, {
    runtime, shared,
    get orderStatus() { return customer; },
    get bulkSigning() { return signing(); },
    get throttle() { return current().ops.adminGraphql?.throttle ?? adminThrottle; },
    cost: defaults.ops.adminGraphql?.cost,
  }));
  app.route("/", shopRestRoutes(db, shared));
  app.route("/", appOauthRoutes(db, { runtime, get events() { return current().oauthEvents; } }, limiter));
  app.route("/", outboxRoutes(db, requestDeps(() => current().outbox)));
  app.route("/", eventCronRoutes(db, events, cronSecret));
  app.route("/", emailRoutes(db, email, cronSecret));
  app.route("/", emailWebhookRoutes(db));
  app.route("/", waitlistStorefrontRoutes(db, limiter));
  app.route("/", collectRoutes(db, undefined, requestDeps(() => current().collect), limiter));
  app.route("/", abandonedRoutes(db, requestDeps(() => current().abandoned), cronSecret, paymentOrg));
  app.route("/", ratesRoutes(runtime, () => current().ops.rates, cronSecret, paymentOrg));
  app.route("/", outcomeCronRoutes(runtime, cronSecret, defaults.checkout.paymentsShop));
  app.route("/", serverEventRoutes(db, () => current().ops.serverEvents ?? [], cronSecret, paymentOrg));
  app.route("/", feedRoutes(db, () => checkout.storefrontUrl, limiter));
  app.route("/", sitemapRoutes(db, shop));
  app.route("/", hydrogenRoutes(db, hydrogen, limiter));
  app.route("/", ucpRoutes(db, hydrogen, checkout, defaults.ops.ucp, limiter, customer));
  app.route("/", acpRoutes(db, checkout, defaults.ops.acp, limiter));
  app.route("/", customerRoutes(db, requestDeps(() => current().customerRoutes), limiter));
  app.route("/", digitalDownloadRoutes(db, signing, privateStorage, limiter));
  app.route("/", bulkOperationFileRoutes(db, signing, privateStorage));
  app.route("/", backupDownloadRoutes(db, backupDeps, limiter));
  app.route("/", customerMcpRoutes(db, customer, shop));

  app.post("/api/:version/graphql.json", async (c) => {
    c.header("Cache-Control", "private, no-store");
    if (c.req.param("version") === "unstable") {
      const envBindings = c.env as {
        [storefrontOrg]?: string | null;
        [storefrontConsentPlan]?: ConsentPlan | null;
        [storefrontLoadPublicUrls]?: boolean;
      } | undefined;
      let consentPlan: ConsentPlan | null;
      if (envBindings && storefrontConsentPlan in envBindings) {
        consentPlan = envBindings[storefrontConsentPlan] ?? null;
      } else {
        const raw = await readBounded(c.req.raw);
        if (raw === null) return c.json({ errors: [{ message: "Request body is too large", extensions: { code: "PAYLOAD_TOO_LARGE" } }] }, 413);
        const extracted = parseGraphqlPayload(raw, c.req.header("content-type"));
        consentPlan = extracted ? parseConsentManagementQuery(extracted.query, extracted.operationName) : null;
      }
      if (!consentPlan) return unsupportedVersion(c)!;

      const token = c.req.header("X-Shopify-Storefront-Access-Token") ?? c.req.header("Shopify-Storefront-Private-Token");
      let orgId: string | null;
      if (envBindings && storefrontOrg in envBindings) {
        orgId = envBindings[storefrontOrg] ?? null;
      } else if (token !== undefined) {
        orgId = await resolveByStorefrontToken(db, token);
        if (!orgId) return c.json({ errors: "[API] Invalid API key or access token (unrecognized login or wrong password)" }, 401);
      } else {
        orgId = await resolveDeploymentShop(db, { hostname: new URL(c.req.url).hostname });
      }
      if (orgId) bindOrg(orgId);
      c.header("X-Shopify-API-Version", API_VERSION);
      return c.json(await executeConsentManagementQuery(consentPlan, db, orgId, c.req.raw, current(), envBindings?.[storefrontLoadPublicUrls] === true));
    }
    const unsupported = unsupportedVersion(c);
    if (unsupported) return unsupported;
    const token = c.req.header("X-Shopify-Storefront-Access-Token") ?? c.req.header("Shopify-Storefront-Private-Token");
    const orgId = (c.env as { [storefrontOrg]?: string } | undefined)?.[storefrontOrg] ?? await resolveByStorefrontToken(db, token);
    if (!orgId) return c.json({ errors: "[API] Invalid API key or access token (unrecognized login or wrong password)" }, 401);
    bindOrg(orgId);

    let version = (c.env as { [storefrontVersion]?: string } | undefined)?.[storefrontVersion];
    let query: string | undefined;
    let variables: Record<string, unknown> = {};
    let operationName: string | null = null;
    const raw = await readBounded(c.req.raw);
    if (raw === null) return c.json({ errors: [{ message: "Request body is too large", extensions: { code: "PAYLOAD_TOO_LARGE" } }] }, 413);
    if ((c.req.header("content-type") ?? "").includes("application/graphql")) query = raw;
    else {
      const body = (() => { try { return JSON.parse(raw); } catch { return null; } })();
      if (body && typeof body === "object" && !Array.isArray(body)) {
        if (Object.keys(body).some(key => !["query", "variables", "operationName"].includes(key))) version = undefined;
        query = body.query;
        variables = body.variables && typeof body.variables === "object" && !Array.isArray(body.variables) ? body.variables : {};
        operationName = typeof body.operationName === "string" ? body.operationName : null;
      }
    }
    if (typeof query !== "string" || !query.trim()) return c.json({ errors: [{ message: "A query attribute must be specified and must be a string." }] }, 400);

    let checked;
    try { checked = checkedDocument(schema, query); }
    catch (e) { return c.json({ errors: [clientQueryError(e as GraphQLError, "GRAPHQL_PARSE_FAILED")] }); }
    const { document, invalid } = checked;
    if (invalid.length) return c.json({ errors: invalid.map((e) => validationError(e, document)) });
    // A variable that is missing or of the wrong type is the request's fault and answers in Shopify's words (HTTP 200, as Shopify does).
    const badVariables = variableErrors(schema, document, operationName, variables);
    if (badVariables.length) return c.json({ errors: badVariables.map(variableErrorBody) });
    const outOfRange = argumentLimitError(schema, document, operationName, variables);
    if (outOfRange) return c.json({ errors: [outOfRange] });
    // The work the operation asks for, counted before any resolver runs (Shopify's cost rules; src/http/query-budget.ts).
    const tooBig = budgetError(budgetOf(schema, document, operationName, variables), "storefront");
    if (tooBig) return c.json({ errors: [tooBig] });

    const bindings = c.env as { incoming?: import("node:http").IncomingMessage } | undefined;
    const connectedIp = process.env.VERCEL ? clientOf(c) : bindings?.incoming?.socket.remoteAddress;
    // A storefront server that calls with its private token reaches us from its own address for every shopper. Shopify's answer is the
    // Shopify-Storefront-Buyer-IP header, honoured only with the private token. A shop has one storefront token here, the one browsers hold, so
    // the header is a claim anyone can make: the shopper is counted by it, and the address the request came from is counted too (relayIp).
    const relayed = !c.req.header("X-Shopify-Storefront-Access-Token") && Boolean(c.req.header("Shopify-Storefront-Private-Token"));
    const buyerIp = c.req.header("Shopify-Storefront-Buyer-IP")?.trim();
    const clientIp = relayed ? (buyerIp && isIP(buyerIp) ? buyerIp : undefined) : connectedIp;
    const customerNow = current().ops.customer?.now;
    const ctx: Ctx = {
      orgId, db, clientIp, relayIp: relayed ? connectedIp : undefined,
      ...(customerNow ? { customerNow } : {}),
      completion: { checkoutOrigin: checkout.checkoutOrigin, paymentsShop: checkout.paymentsShop },
      ...inContext(document, operationName, variables),
    };
    // Every hit reauthenticates and pays the same variable, argument and query budget checks.
    // Only complete results which passed the list and byte limits can enter the cache.
    const key = version && catalogKey(schema, document, ctx, version, variables, raw, c.req.raw.headers, options.catalogDomains);
    const preferredEncoding = key ? negotiateEncoding(c.req.header("accept-encoding")) : undefined;
    if (key) {
      const hit = await cache.getEncoded(key, preferredEncoding);
      if (hit) return encodedJsonResponse(c, hit);
    }
    // The schema declares @defer and @stream, so graphql-js needs the incremental entry point; we only serve whole responses.
    const execute = () => experimentalExecuteIncrementally({ schema, document, variableValues: variables, operationName, contextValue: ctx });
    // A query only reads: its statements share read-only transactions (withReadOnlyOrgTx). A mutation opens no read scope of its own: served by
    // createApp (one shop) each of its statements is bound alone, as always; served by createShopApp the request already runs in its shop's read
    // scope (readScopedPath), so the mutation's plain SELECTs join read-only transactions while its writes, row-locking SELECTs and transactions
    // go alone, each ending the idle read transaction first so the reads after them see them.
    const result = await (getOperationAST(document, operationName)?.operation === "query" ? withReadOnlyOrgTx(db, orgId, execute) : execute());
    if ("initialResult" in result) return c.json({ errors: [{ message: "@defer and @stream are not supported" }] });
    const overCount = listValuesError(ctx, MAX_LIST_VALUES.storefront, document, operationName);
    if (overCount) return c.json({ errors: [overCount] });
    const answer = safeGraphqlResult(result);
    const tooLarge = responseSizeError(answer, document, operationName);
    if (tooLarge) return c.json({ errors: [tooLarge] });
    if (key && !answer.errors && answer.data && Object.values(answer.data).every(value => value != null)) {
      const json = JSON.stringify(answer);
      const encoded = await cache.setEncoded(key, json, preferredEncoding);
      return encodedJsonResponse(c, encoded);
    }
    return c.json(answer);
  });

  return app;
}

function encodedJsonResponse(c: Context, hit: { body: string | Uint8Array; encoding?: "br" | "gzip" }) {
  const headers: Record<string, string> = { "Content-Type": "application/json", Vary: "Accept-Encoding" };
  if (hit.encoding) headers["Content-Encoding"] = hit.encoding;
  return c.body(hit.body instanceof Uint8Array ? new Uint8Array(hit.body) : hit.body, 200, headers);
}

/**
 * The admin routes that read and fix a shop's settings and secrets: GET and PATCH /settings, POST /settings/secrets, and GET /settings-pages/:page.
 * Also the Admin's session check and sign-out (GET /session, POST /session/sign-out, src/admin/admin-sessions.ts): the Admin asks the first before
 * every page, so without it a settings fault would lock the merchant out of the repair screens. Neither reads the shop's settings.
 */
const SETTINGS_REPAIR = /^\/admin\/v1\/orgs\/[^/]+\/(?:settings(?:\/secrets(?:\/[^/]+)?)?|settings-pages\/[^/]+|session(?:\/sign-out)?)\/?$/;
const isSettingsRepairRoute = (method: string, path: string, orgId: string) => SETTINGS_REPAIR.test(path) && path.split("/")[4] === orgId && ["GET", "PATCH", "POST", "DELETE"].includes(method);

type ShopAppOptions = {
  env?: NodeJS.ProcessEnv;
  /** Test hook for per-dispatch setup and failures. */
  forShop?: (orgId: string, checkout: CheckoutDeps, ops: OpsDeps) => void;
};

async function scopedResponse(dispatch: () => Response | Promise<Response>) {
  const response = await dispatch();
  if (!response.body) return response;

  // A response body can be pulled or cancelled by the HTTP adapter after fetch has returned.
  const inScope = AsyncLocalStorage.snapshot();
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    pull: controller => inScope(async () => {
      const chunk = await reader.read();
      if (chunk.done) controller.close();
      else controller.enqueue(chunk.value);
    }),
    cancel: reason => inScope(() => reader.cancel(reason)),
  }, { highWaterMark: 0 });
  return new Response(body, response);
}

const SHOP_CONFIGURATION_UNAVAILABLE = "Shop configuration unavailable";

/**
 * How many shops one cron run serves at once, so one shop's stalled receiver cannot hold the others back (docs/verification-chaos.md, F2). Each shop in
 * flight spends most of its time waiting on receivers with no connection checked out, but the outbox, email and webhook paths each start up to 25 short
 * database jobs at once per shop. The pool is DATABASE_POOL_MAX, 3 in production (POOL_MAX below) and 10 in tests (src/db/client.ts), and it also serves
 * the requests that arrive meanwhile. 2 shops in flight fix a single dead receiver and leave a connection free; no path holds a connection while it asks
 * for a second one, so a small pool cannot deadlock, but a larger number made a live request wait about twice as long during a cron burst (PR #94 review).
 */
export const SHOPS_IN_FLIGHT = 2;
/** Takes one process-wide lock per run (`pg_try_advisory_xact_lock`): a second shop in flight would find it taken and be skipped as busy. */
export const SEQUENTIAL_CRON_PATHS: ReadonlySet<string> = new Set(["/internal/serverevents/dispatch"]);
/**
 * The shopper- and payment-facing requests (the Storefront API, UCP and ACP, payment webhooks, checkout pages), served in a read scope of their
 * shop (withShop): on a login that row-level security applies to, the shop's settings read and the request's bare reads share read-only
 * transactions instead of each sending its own begin, bind and commit. Admin routes and cron jobs, which may read for longer than a read
 * transaction's statement timeout, run as before.
 */
const ORDER_PATH = /^\/(?:api|webhooks|checkouts)\//;
/** Whether createShopApp serves a request for `path` in its shop's read scope (ORDER_PATH): never an Admin, Customer Account or cron path. */
export const readScopedPath = (path: string): boolean => ORDER_PATH.test(path);
const bindingOnly = <T>(_db: Db, orgId: string, run: () => T | Promise<T>) => withOrg(orgId, run);

export async function createShopApp(db: Db, options: ShopAppOptions = {}) {
  const suppliedEnv = options.env ?? process.env;
  const depsBySettings = options.forShop ? undefined : new WeakMap<ShopSettings, ShopRouteDeps>();
  const env = depsBySettings ? { ...suppliedEnv } : suppliedEnv;
  const simulator = fakeStripeOrigin(env);
  assertDeploymentEnv(env);
  await assertTenantRlsPosture((db as ReturnType<typeof createDb>["db"]).$client, env);
  const schema = await buildSchema();
  const governance = governanceFromEnv(env, db);
  // A deployment that stops taking Base's decisions is guarded per shop, at each governed write (standalone.ts, `assertShopNotHeldByBase`), not here: the server
  // asks the database nothing at start unless tenant RLS verification is required, so a database that is slow or down when a cold instance boots cannot keep every shop down.
  const empty = settingsFromEnv({});
  const deployment = opsDepsFromEnv(env, db, empty, governance);
  const limiter = deploymentLimiters(env);
  const meAuthFailures = limiter({ name: "admin-me-auth-fail", max: 30, windowMs: 60_000 });
  const tenantLimit = tenantRateLimit(env);
  const adminThrottle = new CostThrottle();
  const documentSecret = threeDSecureSecret(env, settingsFromEnv(env).customer.secret);
  const common = shopRoutes(schema, db, routeDeps(db, {
    ...noStripe(), challengeOrigin: env.ARCHWAY_3DS_CHALLENGE_ORIGIN, threeDSecureSecret: documentSecret, fakeStripeOrigin: simulator,
  }, deployment), {
    scoped: true, env, withShop, limiter, tenantLimit, adminThrottle, catalogDomains: env.ARCHWAY_STOREFRONT_CACHE_DOMAINS !== "0",
  });
  const jobs = new Set(common.routes
    .filter(r => r.path.startsWith("/internal/") && r.path !== "/internal/ops/health" && r.method !== "ALL")
    .map(r => r.method + " " + r.path));
  const shared = sharedTokenOf(deployment.admin);

  /**
   * Serves one shop: its settings and route deps, and every statement of the dispatch bound to it (withOrg). `readScope` serves it in a read scope
   * of the shop (withReadOnlyOrgTx) instead: the settings read and the reads of the route that follow share read-only transactions. `prepared` is
   * the settings the router already read in its own snapshot (an Admin product read): they are not read again.
   */
  function withShop<T>(orgId: string, dispatch: () => T | Promise<T>, repair = false, readScope = false, prepared?: ShopSettings): Promise<T> {
    return (readScope ? withReadOnlyOrgTx : bindingOnly)(db, orgId, () => shopDispatch(orgId, dispatch, repair, prepared));
  }

  function buildShopDeps(orgId: string, settings: ShopSettings, seam: boolean): ShopRouteDeps {
    const payments = paymentsFor(orgId, env);
    const checkout = checkoutDepsFor(env, settings, payments);
    if (checkout.threeDSecureSecret !== documentSecret) checkout.threeDSecureSecret = undefined;
    const ops = opsDepsFromEnv(env, db, settings, governance, payments);
    if (seam) options.forShop?.(orgId, checkout, ops);
    checkout.paymentsShop = orgId;
    ops.email = { ...ops.email, onlyOrgId: orgId };
    if (ops.events) ops.events = { ...ops.events, onlyOrgId: orgId };
    ops.hydrogen = { ...ops.hydrogen, orgId };
    return routeDeps(db, checkout, ops);
  }

  async function shopDispatch<T>(orgId: string, dispatch: () => T | Promise<T>, repair: boolean, prepared?: ShopSettings): Promise<T> {
    let settings: ShopSettings;
    try {
      settings = prepared ?? await loadShopSettings(db, orgId);
    } catch (error) {
      // The routes a merchant fixes settings with (GET and PATCH /settings, the secrets, GET /settings-pages/:page) are served even when the shop's
      // settings cannot be loaded (a deployment without its secrets key, a stored value no reader handles): a failure to load must never be a failure to
      // repair. They run on the deployment's defaults. A shop that does not exist still answers as it did, and every other route still fails.
      if (!repair || error instanceof UserError) throw error;
      logger.error("shop.settings_unavailable", error, { orgId });
      settings = settingsFromEnv({});
    }
    // loadShopSettings reuses a snapshot only for the same shop and unchanged settings and secrets.
    let deps = depsBySettings?.get(settings);
    if (!deps) {
      try {
        deps = withShopSettings(orgId, settings, () => buildShopDeps(orgId, settings, true));
        depsBySettings?.set(settings, deps);
      } catch (error) {
        if (!repair) throw error;
        logger.error("shop.routes_unavailable", error, { orgId });
        settings = settingsFromEnv({});
        deps = withShopSettings(orgId, settings, () => buildShopDeps(orgId, settings, false));
      }
    }
    return withShopSettings(orgId, settings, dispatch, deps);
  }

  const app = new Hono();
  app.use("*", requestLogging());
  app.use("*", strictTransportSecurity);
  app.use("*", (_c, next) => withoutShopSettings(next));
  app.onError(onServerError);
  const exposeHeaders = ["x-request-id", "X-Shopify-API-Version"];
  if (tenantLimit) exposeHeaders.push("Retry-After", "X-RateLimit-Limit", "X-RateLimit-Remaining", "X-RateLimit-Reset");
  app.use("/api/*", cors({ origin: "*", allowHeaders: ["*"], allowMethods: ["GET", "POST", "OPTIONS"], exposeHeaders }));
  registerCustomerAccountCors(app, exposeHeaders);
  registerConsoleExchange(app, db, governance, env);
  registerTlsAsk(app, db, env);
  app.route("/", demoPlaceholderRoutes());
  app.use("/admin/v1/platform/*", httpCompression());
  app.route("/", platformShopRoutes(db, env.ARCHWAY_PLATFORM_ADMIN_KEY, governance, { env }));
  app.all("*", async (c) => {
    const req = c.req.raw;
    const path = c.req.path;
    const dispatch = (request: Request, bindings: unknown = c.env) => scopedResponse(() => common.fetch(request, bindings));
    const dispatchCron = (deadline: number) => dispatch(req.clone(), Object.assign({}, c.env, { [shopCronDeadline]: deadline }));
    if (jobs.has(c.req.method + " " + path)) {
      if (path === TRACKING_CRON_PATH) c.header("Cache-Control", "no-store");
      if ((path === REPLAY_CRON_PATH || path === TRACKING_CRON_PATH) && !deployment.outbox.cronSecret) return common.fetch(req, c.env);
      if (!hasBearer(req.headers.get("authorization") ?? undefined, deployment.outbox.cronSecret)) return c.json({ error: "unauthorized" }, 401);
      if (path === OUTCOME_CRON_PATH) return common.fetch(req, c.env);
      if (path === RECONCILE_CRON_PATH) {
        c.header("Cache-Control", "no-store");
        const response = await runHourlyReconcile(db, async (orgId, deadline) => {
          try {
            return await withShop(orgId, () => dispatchCron(deadline));
          } catch {
            return Response.json({ shops: [{ orgId, status: 503, error: SHOP_CONFIGURATION_UNAVAILABLE }] }, { status: 503 });
          }
        });
        return c.newResponse(response.body, response);
      }
      const batch = await runShopSchedule(queueSchedule(db, path === TRACKING_CRON_PATH ? "tracking-sync" : path), (orgId, deadline, latestStart) => withShop(orgId, async () => {
        if (Date.now() > latestStart) return undefined;
        const response = await dispatchCron(deadline);
        const result = await response.json() as Record<string, unknown>;
        const unconfigured = response.status === 503 && (result.error === "Set ARCHWAY_WEBHOOK_KEY"
          || result.error === "Set ARCHWAY_STOREFRONT_WEBHOOK_URL and SHOPIFY_WEBHOOK_SECRET");
        return { status: response.status, result, failed: !response.ok && !unconfigured };
      }), {
        concurrency: SEQUENTIAL_CRON_PATHS.has(path) ? 1 : SHOPS_IN_FLIGHT,
        minRemainingMs: path === WEBHOOK_CRON_PATH ? WEBHOOK_TIMEOUT_MS : undefined,
      });
      if (batch.deferred) logger.info("ops.cron.deferred", { path, shops: batch.deferred });
      let failed = false;
      const results = batch.attempts.map(attempt => {
        const { orgId } = attempt;
        if ("error" in attempt) {
          failed = true;
          return { orgId, status: 503, error: SHOP_CONFIGURATION_UNAVAILABLE };
        }
        const { status, result, failed: shopFailed } = attempt.value;
        failed ||= shopFailed;
        return { orgId, status, result };
      });
      const sole = batch.shops === 1 ? results[0] : undefined;
      if (sole?.result) return Response.json(sole.result, { status: sole.status, headers: path === TRACKING_CRON_PATH ? { "Cache-Control": "no-store" } : undefined });
      return c.json({ shops: results }, failed ? 503 : 200);
    }
    // Only a known method and path may enter the production job loop above.
    if (path.startsWith("/internal/") && path !== "/internal/ops/health") return c.json({ error: "not found" }, 404);
    if (path === "/admin/v1/me") {
      const client = clientOf(c);
      if (client) {
        const wait = await meAuthFailures.retryAfterSeconds(client);
        if (wait > 0) return throttled(c, wait);
      }
    }
    const resolved = await routeRequest(db, req, { shared, prepareAdmin: true, catalog: env.ARCHWAY_STOREFRONT_CACHE === "1" });
    // Unmodified Hydrogen sends tokenless POST /api/unstable/graphql.json for consentManagement; allow
    // that narrow read-only query to resolve by verified host or run shopless without leaking tenant data.
    if (req.method === "POST" && path === "/api/unstable/graphql.json" && resolved.kind === "refused" && resolved.status === 401
      && !req.headers.get("X-Shopify-Storefront-Access-Token") && !req.headers.get("Shopify-Storefront-Private-Token")) {
      const raw = await readBounded(req.clone());
      if (raw === null) return c.json({ errors: [{ message: "Request body is too large", extensions: { code: "PAYLOAD_TOO_LARGE" } }] }, 413);
      const extracted = parseGraphqlPayload(raw, req.headers.get("content-type") ?? undefined);
      const consentPlan = extracted ? parseConsentManagementQuery(extracted.query, extracted.operationName) : null;
      if (consentPlan) {
        const hostOrgId = await resolveDeploymentShop(db, { hostname: new URL(req.url).hostname });
        if (hostOrgId) {
          setOrgId(hostOrgId);
          return withReadOnlyOrgTx(db, hostOrgId, () => dispatch(req, Object.assign({}, c.env, {
            [storefrontOrg]: hostOrgId,
            [storefrontConsentPlan]: consentPlan,
            [storefrontLoadPublicUrls]: true,
          })));
        }
        return dispatch(req, Object.assign({}, c.env, { [storefrontOrg]: null, [storefrontConsentPlan]: consentPlan }));
      }
      return dispatch(req, Object.assign({}, c.env, { [storefrontConsentPlan]: null }));
    }
    if (resolved.kind === "refused" && resolved.status === 401 && path === "/customer/api/mcp" && req.method === "POST") {
      return mcpUnauthorized(requestPublicOrigin(req), (req.headers.get("authorization") ?? "").trim() !== "");
    }
    if (resolved.kind === "refused") {
      if (resolved.status === 401 && path === "/admin/v1/me") {
        const wait = await clientRetryAfter(c, meAuthFailures);
        if (wait) return throttled(c, wait);
      }
      // Unknown OAuth clients never reach the token/revocation handlers. Charge these requests here, once.
      if (req.method === "POST") {
        const kind = path === "/admin/oauth/access_token" ? "app"
          : /^\/authentication\/\d{1,18}\/oauth\/(?:token|revoke)$/.test(path) ? "customer" : undefined;
        if (kind) {
          const wait = await clientRetryAfter(c, tokenFailureLimiter(limiter, kind));
          if (wait) return throttled(c, wait);
        }
      }
      // An agent speaking ACP gets ACP's own error body.
      if (path.startsWith("/api/acp/")) return c.json({ type: "invalid_request", code: resolved.status === 401 ? "unauthorized" : "shop_unavailable", message: resolved.status === 401 ? "Valid Bearer storefront token is required." : "Shop unavailable" }, resolved.status);
      if (resolved.status === 401 && path.startsWith("/admin/api/")) return c.json(ADMIN_GRAPHQL_UNAUTHORIZED, 401);
      return c.json({ error: resolved.status === 401 ? "unauthorized" : "Shop unavailable" }, resolved.status);
    }
    if (resolved.kind === "shopless") return common.fetch(req, c.env);
    setOrgId(resolved.orgId);
    if (resolved.publicSettings) {
      return withOrg(resolved.orgId, () => withShopSettings(resolved.orgId, resolved.publicSettings!, () =>
        dispatch(req, Object.assign({}, c.env, { [storefrontOrg]: resolved.orgId, [storefrontVersion]: resolved.catalogVersion }))));
    }
    const bindings = withRoutedShop(c.env, resolved);
    // The index reads its public origin and counts together under the tenant policy.
    if (resolved.answer?.via === "sitemap" && path === "/sitemap.xml") {
      return withOrg(resolved.orgId, () => dispatch(req, bindings));
    }
    return withShop(resolved.orgId, () => dispatch(req, bindings), isSettingsRepairRoute(req.method, path, resolved.orgId), readScopedPath(path),
      resolved.adminSettings);
  });
  return app;
}

// Run as a program: `node src/server.ts`. Importing this module (tests) starts nothing.
// ARCHWAY_WORKERS (src/ops/workers.ts) may serve it from several processes; unset, it serves from this one as it always has.
if (import.meta.main) {
  fakeStripeOrigin(process.env);
  const url = process.env.DATABASE_URL;
  if (!url) {
    process.stderr.write(
      "Missing DATABASE_URL.\n"
      + "Start the full Docker stack with:\n"
      + "  ./scripts/quickstart.sh\n"
      + "Or start PostgreSQL 18 locally and run the engine directly:\n"
      + "  docker run -d --name archway-commerce-pg -p 127.0.0.1:54417:5432 -e POSTGRES_PASSWORD=dev postgres:18\n"
      + "  DATABASE_URL=postgres://postgres:dev@127.0.0.1:54417/commerce pnpm dev\n",
    );
    process.exit(1);
  }
  await serveStandalone(process.env, async (poolMax) => {
    const { db, pool } = createDb(url, poolMax);
    const app = await createShopApp(db);
    const replay = startStripeReplayWorker(signal => replayScheduledShops(db, undefined, signal));
    const port = Number(process.env.PORT ?? 4318);
    const server = serve({ fetch: app.fetch, port }, (info) => {
      const origin = `http://localhost:${info.port}`;
      const playgroundEnabled = isPlaygroundEnabled(process.env);
      logger.info("server.listening", {
        url: `${origin}/api/${API_VERSION}/graphql.json`,
        origin,
        health: `${origin}/health`,
        ready: `${origin}/ready`,
        storefrontGraphql: `${origin}/api/${API_VERSION}/graphql.json`,
        adminGraphql: `${origin}/admin/api/${API_VERSION}/graphql.json`,
        ...(playgroundEnabled ? { playground: `${origin}/playground` } : {}),
        tenantRlsRequired: requiresTenantRlsPosture(process.env),
      });
    });
    return {
      server: server as import("node:http").Server,
      beginStop: replay.beginStop,
      drain: async () => { await replay.stop(); await settleBackgroundDeliveries(); await pool.end(); },
    };
  });
}

// ---- Vercel -----------------------------------------------------------------------------------
// On Vercel this module is the function's entrypoint: it imports the module and calls the default export's `fetch` per request.

// One function instance serves many requests at once and many instances run side by side, so keep each pool small.
// Point DATABASE_URL at the database's pooled (PgBouncer) endpoint.
const POOL_MAX = Number(process.env.DATABASE_POOL_MAX ?? 3);
let vercelApp: ReturnType<typeof createShopApp> | undefined;
// Built on the first request, so a missing DATABASE_URL answers 500 with a log line instead of failing the whole deployment.
const getVercelApp = () => vercelApp ??= (async () => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Set DATABASE_URL");
  const { pool, db } = createDb(url, POOL_MAX);
  attachDatabasePool(pool);
  return createShopApp(db);
})();

export default {
  async fetch(request: Request): Promise<Response> {
    try {
      return await (await getVercelApp()).fetch(request);
    } catch (err) {
      vercelApp = undefined; // retry the setup on the next request
      const requestId = requestIdFrom(request.headers.get("x-request-id"));
      logger.error("http.error", err, { requestId, method: request.method, path: new URL(request.url).pathname });
      return errorResponse(request, err, requestId);
    }
  },
};
