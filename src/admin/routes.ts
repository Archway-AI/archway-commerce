// The internal catalog write API: JSON over HTTP under /admin/v1/orgs/:orgId, behind one bearer token. Every request
// is one transaction. Updates carry the version the caller read (`expectedVersion` in the body, or in the query for
// requests without a body) and get 409 when the row has moved on.
import type { Context } from "hono";
import { Hono } from "hono";
import { withReadOnlyOrgTx, type Db } from "../db/client.ts";
import { authenticate, credentialOf } from "../governance/auth.ts";
import { personalDataGuard } from "../governance/pii.ts";
import { staffScopeGuard } from "../governance/staff-scopes.ts";
import { actorFor, governedRoute, idempotencyKeyOf, respond } from "../governance/http.ts";
import { mapError, respondError, unauthorizedBody } from "../http/errors.ts";
import { governanceRoutes } from "../governance/routes.ts";
import { runtimeFor } from "../governance/runtime.ts";
import type { GovRuntime } from "../governance/run.ts";
import { standaloneGovernance } from "../governance/standalone.ts";
import { outboxConfigFromEnv } from "../webhooks/outbox.ts";
import type { OutboxConfig } from "../webhooks/outbox.ts";
import { requireVersion } from "./catalog.ts";
import { MAX_ADMIN_BODY_BYTES, readBounded } from "../http/query-budget.ts";
import { collectionInput, expectedVersion, object, pageInput, productCreateInput, productInput, refusalBody, stockInput, uuid, variantInput, UserError, WriteError } from "./input.ts";
import { govKeys, orgs, shops, variants } from "../db/schema.ts";
import { canonicalJson } from "../governance/canonical.ts";
import { priorByKey } from "../governance/ledger.ts";
import { sameRequest } from "./same-request.ts";
import type { Params } from "../governance/port.ts";
import { and, eq } from "drizzle-orm";
import type { EmailDeps } from "../email/config.ts";
import { orderApiRoutes } from "../orders/api.ts";
import { assertStripeKeyAllowed } from "../checkout/config.ts";
import { checkoutOrigin } from "../checkout/origin.ts";
import { paymentsFromSettings } from "../shop/payments.ts";
import { settingsFromEnv } from "../shop/settings.ts";
import type { TaxStatusPort } from "../tax/status.ts";
import type { FinancePort } from "../finance/port.ts";
import { registerFinanceRoutes } from "../finance/routes.ts";
import type { TaxRegistrationPort } from "../tax/registrations.ts";
import { registerTaxRegistrationRoutes } from "../tax/routes.ts";
import { registerPricingRoutes } from "./pricing-routes.ts";
import { orderPageRoutes } from "../orders/page-routes.ts";
import { registerManagedShippingRoutes, type ManagedShippingOptions } from "../fulfillment/managed-shipping.ts";
import { registerPayPalConnectRoutes, type PayPalConnectOptions } from "../payments/paypal-connect.ts";
import { paymentReconciliationRoutes } from "../payments/reconciliation-api.ts";
import { registerConnectRoutes, type ConnectOptions } from "../payments/stripe-connect.ts";
import { registerRoutingRoutes } from "../payments/routing-admin.ts";
import type { AdminKit, Plan } from "./kit.ts";
import { registerDiscoveryCatalogRoutes } from "../catalog/discovery-routes.ts";
import { registerContentRoutes } from "../content/routes.ts";
import { registerShopDetailsRoutes } from "../shop/details.ts";
import { registerMetricsRoutes } from "../collect/admin.ts";
import { registerFilterRoutes } from "../catalog/filter-routes.ts";
import { registerCollectionAdminRoutes } from "../catalog/collection-admin.ts";
import { registerDuplicateRoutes } from "./duplicate-routes.ts";
import { registerProductActivityRoutes } from "./product-activity.ts";
import { registerAbandonedCheckoutRoutes } from "./abandoned-checkouts.ts";
import { registerEmailSuppressionRoutes } from "../email/suppressions.ts";
import { registerEmailTriggerRoutes } from "../email/triggers.ts";
import { registerShopAdminRoutes } from "../shop/admin.ts";
import { registerSettingsReads } from "../shop/settings-reads.ts";
import { makeLimiter } from "../orders/rate-limit.ts";
import { clientOf } from "../customer/http.ts";
import { clientRetryAfter, throttled } from "../http/client-limit.ts";
import { registerSegmentRoutes } from "../customer/segments-routes.ts";
import { registerCustomReportRoutes } from "../reports/custom-routes.ts";
import { registerCustomerAdminRoutes } from "../customer/admin.ts";
import { registerCustomerDepthRoutes } from "../customer/depth-routes.ts";
import { registerUcpAdminRoutes } from "../ucp/admin.ts";
import { registerSubscriptionRoutes } from "../subscriptions/routes.ts";
import { registerOrderAdminRoutes } from "../orders/admin.ts";
import { registerFulfillmentOrderRoutes } from "../fulfillment/routes.ts";
import type { RateOptions } from "../fulfillment/shop-ports.ts";
import { registerRefundReservationReleaseRoute } from "../orders/refund-reservation-release.ts";
import { registerLineTaxReviewRoute } from "../orders/line-tax-review.ts";
import { registerGiftCardRoutes } from "../giftcards/admin.ts";
import { registerChannelRoutes } from "../channels/routes.ts";
import { registerMarketRoutes } from "../markets/routes.ts";
import { registerReconcileRoutes } from "../reconcile/routes.ts";
import { registerReturnRoutes } from "../returns/admin.ts";
import { registerImportRoutes } from "../importer/routes.ts";
import { registerCsvExports } from "../importer/export-routes.ts";
import type { ImportDeps } from "../importer/jobs.ts";
import { registerBundleRoutes } from "../bundles/routes.ts";
import { registerInventoryRoutes } from "../inventory/routes.ts";
import { registerPurchaseOrderRoutes } from "../inventory/purchase-orders-routes.ts";
import { registerReportRoutes } from "../reports/routes.ts";
import { registerAppRoutes } from "../apps/routes.ts";
import { registerEventRoutes } from "../events/routes.ts";
import { registerFunctionRoutes } from "../functions/routes.ts";
import { registerLocationRoutes } from "../locations/routes.ts";
import { registerManualPaymentRoutes } from "../orders/manual-payment.ts";
import { registerTimelineRoutes } from "../orders/timeline.ts";
import { registerShopRoutes } from "../shop/routes.ts";
import { registerTranslationRoutes } from "../translations/routes.ts";
import { registerAdminReads } from "./reads.ts";
import { registerKeyReads } from "../governance/key-reads.ts";
import { registerKeyScopeRoutes } from "../governance/key-scopes.ts";
import { registerKeyAdminRoutes } from "../governance/key-admin.ts";
import { registerCloseRequestRoute } from "../governance/close-request.ts";
import { registerPreferenceRoutes } from "./preferences.ts";
import { registerAdminSessionRoutes } from "./admin-sessions.ts";
import { registerBulkRoutes } from "./bulk.ts";
import { registerProductOptionsRoutes } from "./options.ts";
import { registerMediaRoutes, registerMediaServeRoute } from "./media.ts";
import { registerDigitalRoutes } from "../digital/routes.ts";
import { registerBulkOperationAdminRoutes } from "../bulk-operations/routes.ts";
import { registerBillingRoutes } from "../shop/billing-admin.ts";
import { registerBackupRoutes } from "../ops/backups-routes.ts";
import type { BackupDeps } from "../ops/backups.ts";
import type { DigitalDeps } from "../digital/routes.ts";
import { mediaOriginsOf, mediaStorageFor } from "../storage/config.ts";
import type { MediaStoragePort } from "../storage/port.ts";
import { registerCommentRoutes } from "../orders/comments.ts";
import { registerNotificationRoutes } from "../notifications/routes.ts";
import { registerCheckoutBlockRoutes } from "../shop/checkout-blocks.ts";
import { registerCheckoutLinkRoutes } from "../checkout/links.ts";
import { registerSearchMerchandisingRoutes } from "../catalog/search-merchandising.ts";
import { registerCheckoutSessionRoutes, type CheckoutSessionCheckoutConfig } from "../checkout/admin-sessions.ts";
import { registerFulfillmentServiceRoutes } from "../fulfillment/services.ts";
import { registerShippingProfileRoutes } from "../fulfillment/profiles.ts";
import { registerPackageRoutes } from "../fulfillment/packages.ts";
import { registerCheckoutThemeRoutes } from "../shop/checkout-theme.ts";
import { registerCustomPixelRoutes } from "../pixels/store.ts";
import { eventsConfigFromEnv } from "../events/webhooks.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import { registerModuleRoutes } from "../modules/runtime.ts";
import { registerConfigRoutes } from "../config/routes.ts";

/**
 * `outbox` is where a committed write's webhooks go right away; without it they wait for the cron route.
 * `runtime` is the governance every governed write goes through; without it the writes are governed in standalone mode.
 * `taxStatus` reads Stripe Tax's settings and registrations; without it the status endpoint says "not configured".
 * `finance` reads the shop's Stripe balance, payouts and balance transactions; without it the finance routes say "not configured".
 * `taxRegistrations` manages Stripe Tax registrations and head-office origin settings; without it reads say "not configured" and writes answer 503.
 */
export type AdminDeps = ImportDeps & import("../finance/dispute-evidence.ts").EvidenceDeps & { connect?: ConnectOptions; paypalConnect?: PayPalConnectOptions; managedShipping?: ManagedShippingOptions; domains?: import("../shop/domains-admin.ts").DomainsOptions; token?: string; tokenOrgId?: string; tokenWrites?: boolean; outbox?: OutboxConfig; runtime?: GovRuntime; taxStatus?: TaxStatusPort; taxRegistrations?: TaxRegistrationPort; finance?: FinancePort; paymentsShop?: string; events?: EventsConfig; mediaStorage?: MediaStoragePort;
  /** Explicitly configured public base URL (`urls.publicUrl` / `ARCHWAY_PUBLIC_URL`) used to absolutize relative `/media/` upload URLs. Unset when not configured. */
  mediaPublicUrl?: string;
  /** The signing secret and public address of buyer download links (ARCHWAY_CUSTOMER_SECRET, ARCHWAY_PUBLIC_URL). */
  digital?: DigitalDeps;
  /** Where store backups are signed and kept (db/0897): the signing secret and public address of their download links. Storage is the shop's media storage. */
  backups?: { secret?: string; publicUrl: string; now?: () => Date };
  checkout?: CheckoutSessionCheckoutConfig;
  /** Test seams for the shop's label provider (local base URLs): the label quote and list routes, and the label executors of the fallback runtime. */
  rateOptions?: RateOptions };
export const adminDepsFromEnv = (env: NodeJS.ProcessEnv, settings = settingsFromEnv(env), payments?: ReturnType<typeof paymentsFromSettings>): AdminDeps => {
  if (!payments) assertStripeKeyAllowed(settings.stripe.secretKey, env);
  const tokenOrgId = env.ARCHWAY_ADMIN_TOKEN_ORG?.trim().toLowerCase() || undefined;
  if (tokenOrgId && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(tokenOrgId)) throw new Error("ARCHWAY_ADMIN_TOKEN_ORG must be the id (a UUID) of the one shop the shared admin token is bound to");
  const tokenWrites = env.ARCHWAY_ADMIN_TOKEN_WRITES === "1";
  if (tokenWrites && !tokenOrgId) throw new Error("ARCHWAY_ADMIN_TOKEN_WRITES needs ARCHWAY_ADMIN_TOKEN_ORG: the shared admin token only writes in the one shop it is bound to");
  const resolved = payments ?? paymentsFromSettings(settings, env);
  return {
    connect: { env },
    token: env.ARCHWAY_ADMIN_TOKEN || undefined,
    tokenOrgId,
    tokenWrites,
    outbox: outboxConfigFromEnv(env, settings),
    taxStatus: resolved.taxStatus,
    taxRegistrations: resolved.taxRegistrations,
    finance: resolved.finance,
    checkout: {
      checkoutOrigin: checkoutOrigin({ checkoutUrl: settings.urls.checkoutUrl, storefrontUrl: settings.urls.storefrontUrl, publicUrl: settings.urls.publicUrl }),
      storefrontUrl: settings.urls.storefrontUrl,
      publicUrl: settings.urls.publicUrl,
      cartUrl: settings.urls.cartUrl,
      stripeLivemode: resolved.livemode,
    },
    evidenceCheckout: { registry: resolved.registry, adyenGateway: resolved.adyenGateway, stripe: resolved.stripe, stripeAccount: resolved.stripeAccount, stripeLivemode: resolved.livemode },
    mediaStorage: mediaStorageFor(settings.media, env),
    mediaPublicUrl: settings.urls.publicUrl?.trim() || undefined,
  };
};

async function readBody(c: Context) {
  const text = await readBounded(c.req.raw, MAX_ADMIN_BODY_BYTES);
  if (text === null) throw new WriteError(413, `the request body is too large (the limit is ${MAX_ADMIN_BODY_BYTES} bytes)`);
  if (!text.trim()) return {};
  try {
    return object(JSON.parse(text), "body");
  } catch (error) {
    throw error instanceof WriteError ? error : new WriteError(400, "body must be JSON");
  }
}

/** `email` is for the orders API: ending a hold sends the mail it was holding back. */
export function adminRoutes(db: Db, deps: AdminDeps, email?: EmailDeps, limiter = makeLimiter, scoped = false): Hono {
  const app = new Hono();
  const localStorage = mediaStorageFor({}, {});
  const storage = () => deps.mediaStorage ?? localStorage;
  const checkoutConfig = deps.checkout ?? deps.evidenceCheckout;
  const rt = deps.runtime ?? runtimeFor(db, standaloneGovernance(db), { outbox: deps.outbox, email, events: deps.events, domainEnv: deps.connect?.env, taxRegistrations: deps.taxRegistrations, rateOptions: deps.rateOptions, checkout: checkoutConfig as import("../checkout/config.ts").CheckoutDeps | undefined });

  // Serve locally-stored media bytes publicly (outside /admin/v1/* auth, with strict nosniff + CSP headers).
  registerMediaServeRoute(app, storage, scoped);

  app.use("/admin/v1/*", async (c, next) => {
    await next();
    const existing = c.res.headers.get("Cache-Control");
    if (!existing || !/\bno-store\b/i.test(existing)) {
      c.res.headers.set("Cache-Control", "no-store");
    }
  });

  const meAuthFailures = limiter({ name: "admin-me-auth-fail", max: 30, windowMs: 60_000 });
  app.use("/admin/v1/me", async (c, next) => {
    const client = clientOf(c);
    if (client) {
      const wait = await meAuthFailures.retryAfterSeconds(client);
      if (wait > 0) return throttled(c, wait);
    }
    await next();
    if (c.res.status === 401 && client) {
      const wait = await clientRetryAfter(c, meAuthFailures);
      if (wait > 0) c.res = throttled(c, wait);
    }
  });

  // Who is asking: a person's or an agent's key, or the shared admin token (see governance/auth.ts). Nothing below runs without one.
  app.use("/admin/v1/*", authenticate(db, {
    get token() { return deps.token; },
    get orgId() { return deps.tokenOrgId; },
    get writes() { return deps.tokenWrites; },
  }));
  // An agent key without the customer_pii scope gets customers' personal fields empty (governance/pii.ts).
  app.use("/admin/v1/*", personalDataGuard);
  // A scoped staff key (db/0868) reaches only the admin paths its resource scopes open (governance/staff-scopes.ts).
  app.use("/admin/v1/*", staffScopeGuard);

  // Who the caller is: principal id, name, role and org (for the admin UI sign-in check).
  const keyExpiry = async (orgId: string, keyId: string) =>
    (await db.select({ expiresAt: govKeys.expiresAt }).from(govKeys).where(and(eq(govKeys.orgId, orgId), eq(govKeys.id, keyId))))[0]?.expiresAt ?? null;
  app.get("/admin/v1/me", async (c) => {
    const { actor, sharedToken, scopes } = credentialOf(c);
    const orgId = actor.orgId;
    // The shared token stands in its one bound shop. ?orgId= may only repeat that shop; another is the same 401 as a wrong token.
    const requested = c.req.query("orgId");
    if (sharedToken && requested !== undefined) {
      try {
        if (uuid(requested, "orgId") !== orgId) return c.json(unauthorizedBody(), 401, { "www-authenticate": "Bearer" });
      } catch (error) {
        const refused = respondError(c, error);
        if (refused) return refused;
        throw error;
      }
    }
    // `name` is the organization's own name (the orgs table); `shopName` is the store's name. An organization holds one shop, and the two are often
    // different ("Harbor Group" owns "Harbor Goods"). Read the store's name from `shopName`.
    let org: { id: string; name: string; shopName?: string; currency: string | null; timezone: string } | null = null;
    let expiresAt: Date | null = null;
    if (orgId) {
      const [[shop], [orgRow], expiry] = await withReadOnlyOrgTx(db, orgId, () => Promise.all([
        db.select({ name: shops.name, currency: shops.currency, timezone: shops.ianaTimezone }).from(shops).where(eq(shops.orgId, orgId)),
        db.select({ name: orgs.name }).from(orgs).where(eq(orgs.id, orgId)),
        sharedToken ? Promise.resolve(null) : keyExpiry(orgId, actor.id),
      ]));
      if (shop || orgRow) {
        org = {
          id: orgId,
          name: orgRow?.name ?? shop?.name ?? orgId,
          ...(shop ? { shopName: shop.name } : {}),
          currency: shop?.currency ?? null,
          timezone: shop?.timezone ?? "UTC",
        };
      }
      expiresAt = expiry;
    }
    return c.json({
      id: actor.id,
      name: actor.display,
      kind: actor.kind,
      role: actor.role,
      // `scoped`: a staff key limited to the resource scopes in `scopes` (db/0868); `legacy_all`: what its role opens.
      permissionMode: actor.staffScopes ? "scoped" : "legacy_all",
      ...(actor.onBehalfOf ? { onBehalfOf: actor.onBehalfOf } : {}),
      orgId: org?.id ?? orgId,
      org,
      sharedToken,
      // What the key was granted (customer_pii, finance, and a scoped staff key's resource scopes): the admin shows the Finance pages to a staff key that holds `finance`.
      scopes: [...scopes],
      // When the key stops working (null: never), so a session made from it can end then. The shared token has no expiry.
      expiresAt: expiresAt?.toISOString() ?? null,
    });
  });

  // Read-only orders API, behind the check above, with the two governed order actions (ending a hold, a refund); the orders page, which signs
  // in with a person's key by cookie; and the approvals API.
  registerCsvExports(app, db);
  app.route("/", orderApiRoutes(db, rt));
  app.route("/", paymentReconciliationRoutes(db, rt));
  app.route("/", orderPageRoutes(db, {}, limiter));
  app.route("/", governanceRoutes(rt));

  /**
   * A governed catalog write. `plan` reads and checks the request (so a bad one is refused before anything is asked) and names the action and its
   * plain-JSON parameters. The port decides; an allowed write runs in one transaction and its webhooks are sent in the background (executors.ts);
   * one that needs a person answers 202 and waits in the approvals list.
   */
  const writeFor: AdminKit["writeFor"] = (actions, plan, replay) => governedRoute(rt, actions, async (c, run) => {
    try {
      const orgId = uuid(c.req.param("orgId"), "orgId");
      const actor = { ...actorFor(rt, c), orgId };
      const body = await readBody(c);
      // A key that already made a request is looked up before the planner: the planner reads the state that request changed (see same-request.ts).
      const key = c.req.header("idempotency-key");
      const prior = key ? await priorByKey(db, orgId, key) : undefined;
      const planned: Awaited<ReturnType<Plan>> = prior && actions.includes(prior.action) && await sameRequest(prior, body, c, replay)
        ? { action: prior.action, params: prior.params }
        : await plan(orgId, body, c);
      const { action, params } = planned;
      return respond(c, await run({ action, params, actor, idempotencyKey: idempotencyKeyOf(c) }));
    } catch (error) {
      // m1/v1's content routes name the field of a plain refusal from its message ("fields.heading is required"), or expectedVersion on a conflict.
      if (error instanceof WriteError && !(error instanceof UserError) && !error.userErrors && /\/(pages|blogs|articles|landing-pages|sections|metaobjects|content\/preview)(?:\/|$)/.test(c.req.path)) {
        const field = error.status === 409 && error.message.startsWith("Version conflict") ? "expectedVersion"
          : error.status === 400 ? /^([a-z][\w.[\]]*) /.exec(error.message)?.[1] : undefined;
        return respondError(c, new UserError(error.status, error.message, { field }))!;
      }
      const refused = respondError(c, error);
      if (!refused) throw error;
      return refused;
    }
  });
  const write: AdminKit["write"] = (action, plan, replay) => writeFor([action], async (...args) => ({ action, params: await plan(...args) }), replay);
  const read: AdminKit["read"] = (run) => async (c) => {
    try {
      return c.json(await run(db, uuid(c.req.param("orgId"), "orgId"), c));
    } catch (error) {
      const refused = respondError(c, error);
      if (!refused) throw error;
      return refused;
    }
  };
  const id = (c: Context, name: string) => uuid(c.req.param(name), name);
  const version = (c: Context, body: Record<string, unknown>) => expectedVersion(body, c.req.query("expectedVersion"));

  const org = "/admin/v1/orgs/:orgId";

  const versioned = { allow: ["expectedVersion"] as const };

  app.post(`${org}/products`, write("cm.product.create", async (_o, body) => { productCreateInput(body); return { body }; }));
  app.patch(`${org}/products/:productId`, write("cm.product.update", async (_o, body, c) => { productInput(body, versioned); return { id: id(c, "productId"), expectedVersion: version(c, body), body }; }));
  app.delete(`${org}/products/:productId`, write("cm.product.delete", async (_o, body, c) => ({ id: id(c, "productId"), expectedVersion: version(c, body) })));

  app.post(`${org}/products/:productId/variants`, write("cm.variant.create", async (_o, body, c) => { variantInput(body); return { productId: id(c, "productId"), body }; }));
  // A variant update that changes the price is `cm.price.set`, and its size (the percentage) is worked out here from the row at the version the caller read.
  // A caller whose version is stale gets the 409 now, before the decision, so a write that raced a price change cannot be judged against the wrong price.
  app.patch(`${org}/variants/:variantId`, writeFor(["cm.variant.update", "cm.price.set"], async (orgId, body, c) => {
    const patch = variantInput(body, versioned);
    const variantId = id(c, "variantId");
    const expected = version(c, body);
    if (patch.priceMinor !== undefined) {
      const [row] = await db.select({ version: variants.version, priceMinor: variants.priceMinor }).from(variants).where(and(eq(variants.orgId, orgId), eq(variants.id, variantId)));
      if (!row) throw new WriteError(404, "Variant not found");
      requireVersion(expected, row.version);
      if (row.priceMinor !== patch.priceMinor) {
        return { action: "cm.price.set", params: { id: variantId, expectedVersion: expected, body, fromMinor: Number(row.priceMinor), toMinor: Number(patch.priceMinor) } };
      }
    }
    return { action: "cm.variant.update", params: { id: variantId, expectedVersion: expected, body } };
  }, { action: "cm.price.set", matches: (stored, body, c) => stored.id === c.req.param("variantId") && canonicalJson((stored.body ?? {}) as Params) === canonicalJson(body as Params) }));
  app.put(`${org}/variants/:variantId/stock`, write("cm.inventory.set", async (_o, body, c) => { stockInput(body); return { id: id(c, "variantId"), expectedVersion: version(c, body), body }; }));

  app.post(`${org}/collections`, write("cm.collection.create", async (_o, body) => { collectionInput(body); return { body }; }));
  app.patch(`${org}/collections/:collectionId`, write("cm.collection.update", async (_o, body, c) => { collectionInput(body, versioned); return { id: id(c, "collectionId"), expectedVersion: version(c, body), body }; }));
  app.delete(`${org}/collections/:collectionId`, write("cm.collection.delete", async (_o, body, c) => ({ id: id(c, "collectionId"), expectedVersion: version(c, body) })));
  const membership = (add: boolean) => write("cm.collection.update", async (_o, body, c) => ({ id: id(c, "collectionId"), productId: id(c, "productId"), expectedVersion: version(c, body), add }));
  app.put(`${org}/collections/:collectionId/products/:productId`, membership(true));
  app.delete(`${org}/collections/:collectionId/products/:productId`, membership(false));


  // Discovery and the content model (sprint A4): each registrar adds its own routes.
  const kit: AdminKit = { db, org, connectEnv: deps.connect?.env || deps.paypalConnect?.env ? { ...deps.connect?.env, ...deps.paypalConnect?.env } : undefined, get mediaOrigins() { return mediaOriginsOf(storage()); }, readBody, write, writeFor, read, id, version };
  // The Admin's session check and sign-out (x-archway-admin-session, see governance/auth.ts), beside /me, the sign-in check.
  registerAdminSessionRoutes(app, kit);
  registerDiscoveryCatalogRoutes(app, kit);
  registerContentRoutes(app, kit);
  // Store details after setup: name, email, time zone, address.
  registerShopDetailsRoutes(app, kit);
  registerMetricsRoutes(app, kit);
  registerFilterRoutes(app, kit);
  registerCollectionAdminRoutes(app, kit);
  registerDuplicateRoutes(app, kit);
  registerProductActivityRoutes(app, kit);
  registerAbandonedCheckoutRoutes(app, kit);
  registerEmailSuppressionRoutes(app, kit);
  registerEmailTriggerRoutes(app, kit);
  // Customer accounts (sprint A3): privacy requests, marketing consent and the OAuth clients of storefronts.
  registerShopAdminRoutes(app, kit);
  registerRoutingRoutes(app, kit);
  registerConnectRoutes(app, kit, deps.connect);
  registerPayPalConnectRoutes(app, kit, deps.paypalConnect);
  registerManagedShippingRoutes(app, kit, deps.managedShipping);
  registerSettingsReads(app, kit, limiter, deps.domains);
  registerSegmentRoutes(app, kit);
  registerCustomReportRoutes(app, kit);
  registerCustomerAdminRoutes(app, kit);
  registerCustomerDepthRoutes(app, kit);
  registerUcpAdminRoutes(app, kit);
  // Pricing (lane P): discounts, shipping zones and rates, scheduled prices, the tax mode and Stripe Tax's status.
  registerPricingRoutes(app, kit, deps);
  // Finance: balance, payouts, transactions and disputes from the shop's own Stripe account, read-only.
  registerFinanceRoutes(app, kit, deps);
  // Stripe Tax registrations and head-office origin address.
  registerTaxRegistrationRoutes(app, kit, deps);
  registerSubscriptionRoutes(app, kit);
  // Orders and fulfilment (lane O): fulfilments, order edits, tags and notes, cancellation, draft orders.
  registerOrderAdminRoutes(app, kit);
  registerFulfillmentOrderRoutes(app, kit, deps.rateOptions);
  // Gift cards (lane R): issue, update, disable, balance.
  registerGiftCardRoutes(app, kit, email);
  // Markets: countries, currencies, fixed prices and exchange rates.
  registerMarketRoutes(app, kit);
  // Sales channels and catalog publications.
  registerChannelRoutes(app, kit);
  registerReconcileRoutes(app, kit);
  // Returns (lane R): request, approve, decline, receive, restock, close, and a refund through cm.payment.refund.
  registerReturnRoutes(app, kit);
  // Shopify importer (lane I): customers, historical orders, product media, import runs, CSV export.
  registerImportRoutes(app, kit, deps, rt);
  // Bundles, inventory operations and reports (sprint A9).
  registerBundleRoutes(app, kit);
  registerInventoryRoutes(app, kit);
  registerPurchaseOrderRoutes(app, kit);
  registerReportRoutes(app, kit);
  // Doors for apps and agents (sprint A11): the event catalogue, webhook subscriptions, the action and operator manifests.
  registerEventRoutes(app, kit, deps.events ?? eventsConfigFromEnv({}), limiter);
  // Functions: Wasm discount function registration, enable/disable, and run logs.
  registerFunctionRoutes(app, kit);
  registerAppRoutes(app, kit, deps.events ?? eventsConfigFromEnv({}));
  // Reads for the operator side (the MCP server): products, stock, customers and shop policies.
  registerLocationRoutes(app, kit);
  registerTimelineRoutes(app, kit);
  registerManualPaymentRoutes(app, kit);
  registerShopRoutes(app, kit);
  registerTranslationRoutes(app, kit);
  registerAdminReads(app, kit);
  registerKeyScopeRoutes(app, kit);
  registerModuleRoutes(app, kit);
  registerKeyReads(app, kit);
  registerKeyAdminRoutes(app, kit);
  registerCloseRequestRoute(app, kit, rt);
  registerRefundReservationReleaseRoute(app, kit);
  registerLineTaxReviewRoute(app, kit);
  registerPreferenceRoutes(app, kit);
  registerCommentRoutes(app, kit);
  registerBulkRoutes(app, kit);
  registerProductOptionsRoutes(app, kit);
  registerMediaRoutes(app, kit, storage, rt, () => deps.mediaPublicUrl);
  registerDigitalRoutes(app, kit, storage, () => deps.digital ?? { publicUrl: "" }, rt);
  registerBulkOperationAdminRoutes(app, kit, rt, () => deps.digital ?? { publicUrl: "" });
  registerBillingRoutes(app, kit);
  registerBackupRoutes(app, kit, () => ({ ...(deps.backups ?? deps.digital ?? { publicUrl: "" }), storage: storage() }) satisfies BackupDeps, rt);
  registerNotificationRoutes(app, kit, email);
  registerCheckoutThemeRoutes(app, kit, email);
  registerCheckoutBlockRoutes(app, kit, email);
  registerCheckoutLinkRoutes(app, kit);
  registerSearchMerchandisingRoutes(app, kit);
  registerCheckoutSessionRoutes(app, kit, checkoutConfig);
  registerFulfillmentServiceRoutes(app, kit, deps.events ?? eventsConfigFromEnv({}));
  registerShippingProfileRoutes(app, kit);
  registerPackageRoutes(app, kit);
  registerCustomPixelRoutes(app, kit);
  registerConfigRoutes(app, kit);

  return app;
}
