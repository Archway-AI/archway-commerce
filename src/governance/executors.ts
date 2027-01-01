// What each governed action does when it is allowed to run. Each executor reads its plain-JSON parameters, validates them again with the
// same parsers the routes use (so a stored request cannot carry what the route would have refused), and calls the code that always did the
// work. Errors are thrown as they always were (WriteError, HoldError, RecoverError, ...) and the route that called turns them into responses.
import { settlementTax } from "../tax/operations.ts";
import { consoleBindingExecutors } from "../auth/console-bindings.ts";
import { consoleMint } from "../auth/console-mint.ts";
import { PAYMENTS_SHOP_CODE, paymentsShopMessage, requirePaymentsShop } from "../ops/payments-shop.ts";
import type { Tx } from "../db/client.ts";
import { withTx } from "../db/client.ts";
import { createCollection, createPage, deleteCollection, deleteProduct, setMembership, updateCollection, updatePage, updateProduct } from "../admin/catalog.ts";
import { assertKnownKeys, WriteError, uuid, collectionInput, object, pageInput, productCreateInput, productInput, stockInput, variantInput } from "../admin/input.ts";
import { editProductOptions } from "../admin/option-edits.ts";
import { changeVariantMedia, reorderProductMedia } from "../admin/product-media.ts";
import { bulkCreateVariants, bulkDeleteVariants, bulkReorderVariants } from "../admin/variant-batches.ts";
import { createVariant, setStock, updateVariant } from "../admin/variants.ts";
import { createProductWithVariants } from "../admin/product-create.ts";
import type { StripePort } from "../checkout/stripe.ts";
import type { EmailDeps } from "../email/config.ts";
import { deliverEmailsInBackground } from "../email/deliver.ts";
import { pricingExecutors } from "../admin/pricing-executors.ts";
import { subscriptionExecutors } from "../subscriptions/executors.ts";
import { contentExecutors } from "../content/executors.ts";
import { digitalExecutors } from "../digital/executors.ts";
import { bulkOperationExecutors } from "../bulk-operations/executors.ts";
import { backupExecutors } from "../ops/backups-executors.ts";
import { shopDetailsExecutors } from "../shop/details.ts";
import type { Write } from "../content/executors.ts";
import { appExecutors } from "../apps/executors.ts";
import { platformAppExecutors } from "../apps/platform.ts";
import { eventExecutors } from "../events/executors.ts";
import { deliverWebhooksInBackground, eventsConfigFromEnv } from "../events/webhooks.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import { domainExecutors } from "../shop/domains-admin.ts";
import { shopExecutors } from "../shop/executors.ts";
import { submitDisputeEvidence } from "../finance/dispute-evidence.ts";
import { managedShippingExecutors } from "../fulfillment/managed-shipping.ts";
import { paypalConnectExecutors } from "../payments/paypal-connect.ts";
import { paymentReconciliationExecutors } from "../payments/reconciliation-api.ts";
import { connectExecutors } from "../payments/stripe-connect.ts";
import { routingExecutorsFor } from "../payments/routing-admin.ts";
import { platformTestExecutors, type SettingsProbes } from "../shop/platform-tests.ts";
import { preferenceExecutors as settingsExecutors } from "../shop/preferences.ts";
import { privacySettingsExecutors } from "../shop/privacy-settings.ts";
import { translationExecutors } from "../translations/routes.ts";
import { abandonedCheckoutExecutors } from "../admin/abandoned-checkouts.ts";
import { emailSuppressionExecutors } from "../email/suppressions.ts";
import { emailTriggerExecutors } from "../email/triggers.ts";
import { checkoutBlockExecutors } from "../shop/checkout-blocks.ts";
import { checkoutLinkExecutors } from "../checkout/links.ts";
import { searchMerchandisingExecutors } from "../catalog/search-merchandising.ts";
import { checkoutSessionExecutors } from "../checkout/admin-sessions.ts";
import { checkoutThemeExecutors } from "../shop/checkout-theme.ts";
import { customPixelExecutors } from "../pixels/store.ts";
import { manageSavedSearch } from "../content/saved-searches.ts";
import { segmentExecutors } from "../customer/segments-routes.ts";
import { customReportExecutors } from "../reports/custom-routes.ts";
import { customerExecutors } from "../customer/executors.ts";
import type { CarrierPorts } from "../fulfillment/carrier-port.ts";
import type { RateOptions } from "../fulfillment/shop-ports.ts";
import { fulfillmentOrderExecutors } from "../fulfillment/executors.ts";
import { fulfillmentServiceExecutors } from "../fulfillment/services.ts";
import { shippingProfileExecutors } from "../fulfillment/profiles.ts";
import { packageExecutors } from "../fulfillment/packages.ts";
import { ucpExecutors } from "../ucp/executors.ts";
import { orderExecutors } from "../orders/executors.ts";
import type { OrderExecutorDeps } from "../orders/executors.ts";
import { giftCardExecutors } from "../giftcards/executors.ts";
import type { ProcessPlan } from "../returns/process.ts";
import { returnExecutors } from "../returns/executors.ts";
import { recordReturnRefundSettlement } from "../returns/exchange.ts";
import { actorReadsPersonalData } from "./actor-pii.ts";
import { keyScopeExecutors } from "./key-scopes.ts";
import { keyAdminExecutors } from "./key-admin.ts";
import { closeRequestExecutors } from "./close-request.ts";
import { preferenceExecutors } from "../admin/preferences.ts";
import { bulkExecutors } from "../admin/bulk.ts";
import { productOptionsExecutors } from "../admin/options.ts";
import { importerExecutors } from "../importer/executors.ts";
import { bundleExecutors } from "../bundles/executors.ts";
import { functionExecutors } from "../functions/executors.ts";
import { cartTransformExecutors } from "./cart-transforms.ts";
import { paymentCustomizationExecutors } from "./payment-customizations.ts";
import { deliveryCustomizationExecutors } from "./delivery-customizations.ts";
import { validationExecutors } from "./validations.ts";
import { locationExecutors } from "../locations/executors.ts";
import { collectionAdminExecutors } from "../catalog/collection-admin.ts";
import { duplicateExecutors } from "../admin/duplicate-routes.ts";
import { manualPaymentExecutors } from "../orders/manual-payment-executors.ts";
import { timelineExecutors } from "../orders/timeline.ts";
import { inventoryExecutors } from "../inventory/executors.ts";
import { channelExecutors } from "../channels/executors.ts";
import { marketExecutors } from "../markets/executors.ts";
import { reconcileExecutors } from "../reconcile/executors.ts";
import { runReconcile } from "../reconcile/run.ts";
import type { RatesPort } from "../markets/rates.ts";
import { notificationExecutors } from "../notifications/executors.ts";
import { purchaseOrderExecutors } from "../inventory/purchase-orders-executors.ts";
import { holdOf } from "../orders/queries.ts";
import { CheckoutRefused } from "../checkout/refusal.ts";
import { requoteAndRecommitLandedCost, waiveGateInput, waiveLandedCostGate } from "../landed-cost/gate-actions.ts";
import { overrideFraudEvaluation } from "../fraud/service.ts";
import { str } from "../orders/common.ts";
import { personOnly } from "./person-only.ts";
import { principalIdOf } from "./port.ts";
import { resolveHold } from "../orders/holds.ts";
import { parseStoredRefundParams, refundExecutionError, refundOrder } from "../orders/refund.ts";
import { refundReservationReleaseExecutors } from "../orders/refund-reservation-release.ts";
import { lineTaxReviewExecutors } from "../orders/line-tax-review.ts";
import { recoverCheckout } from "../ops/recover.ts";
import { deliverInBackground } from "../webhooks/outbox.ts";
import type { OutboxConfig } from "../webhooks/outbox.ts";
import { taxExecutors } from "../tax/executors.ts";
import { taxOverrideExecutors } from "../tax/nexus-overrides.ts";
import type { TaxRegistrationPort } from "../tax/registrations.ts";
import type { Params } from "./port.ts";
import { storeExecutionResult } from "./ledger.ts";
import type { ExecResult, Executor, Executors } from "./run.ts";
import { moduleExecutors } from "../modules/runtime.ts";
import { configExecutors } from "../config/routes.ts";

export type ExecutorDeps = {
  outbox?: OutboxConfig; email?: EmailDeps; stripe?: StripePort; events?: EventsConfig;
  /** The one shop whose Stripe account this process holds (src/ops/payments-shop.ts). The refund and recovery executors refuse any other shop. */
  paymentsShop?: string;
  /** The checkout settings a draft order's payment link needs (public URLs, environment tag). */
  checkout?: OrderExecutorDeps["checkout"] & Pick<import("../checkout/config.ts").CheckoutDeps, "registry" | "scheduledRegistry">;
  /** The fulfilment providers, by name; the stub and the shop's own 3PLs when omitted. */
  fulfillment?: OrderExecutorDeps["fulfillment"];
  /** Test seams for the shop's own 3PL adapters (local base URLs). */
  fulfillmentOptions?: OrderExecutorDeps["fulfillmentOptions"];
  /** Where exchange rates come from (src/markets/rates.ts). Without it cm.exchange_rate.refresh has no executor; rates are then set by hand. */
  rates?: RatesPort;
  /** The carrier tracking adapters, by carrier key (src/fulfillment/carrier-port.ts). None by default. */
  carriers?: CarrierPorts;
  /** Test seams for the shop's label provider (src/fulfillment/shop-ports.ts RateOptions: local base URLs). The providers' own hosts by default. */
  rateOptions?: RateOptions;
  /** Stripe Tax registrations and head-office origin settings; without it the tax registration/origin write actions have no executor (503). */
  taxRegistrations?: TaxRegistrationPort;
  /** Where the Archway Commerce settings checks reach the email service and media storage (src/shop/platform-tests.ts); the shop's own when omitted. */
  probes?: SettingsProbes;
  domainEnv?: Record<string, string | undefined>;
};

const body = (p: Params) => object(p.body ?? {}, "body");
const text = (p: Params, name: string) => p[name] as string;
const version = (p: Params) => p.expectedVersion as number;

export function buildExecutors(deps: ExecutorDeps): Executors {
  const afterCommit = (db: Parameters<typeof deliverInBackground>[0]) => {
    if (deps.outbox) deliverInBackground(db, deps.outbox);
    deliverWebhooksInBackground(db, deps.events);
  };
  /** A catalog write: one transaction, then the webhooks it queued are sent in the background. */
  const write: Write = (status, run, project) => async ({ db, orgId, requestId, requester }, p) => {
    const result = await withTx(db, async (tx) => {
      const written = await run(tx, orgId, p, requestId, requester);
      const result = project ? project(written) : { body: written };
      await storeExecutionResult(tx, orgId, requestId, { status, body: result.body });
      return { status, ...result };
    }, { orgId });
    if (deps.outbox) deliverInBackground(db, deps.outbox);
    deliverWebhooksInBackground(db, deps.events);
    return result;
  };
  const versioned = { allow: ["expectedVersion"] as const };
  const updateVariantFrom = write(200, (tx, org, p) => updateVariant(tx, org, text(p, "id"), version(p), variantInput(body(p), versioned)));

  const executors: Executors = {
    ...moduleExecutors(write),
    ...configExecutors(),
    "cm.product.create": write(201, (tx, org, p) => createProductWithVariants(tx, org, productCreateInput(body(p)))),
    "cm.product.update": write(200, (tx, org, p) => updateProduct(tx, org, text(p, "id"), version(p), productInput(body(p), versioned))),
    "cm.product.delete": write(200, (tx, org, p) => deleteProduct(tx, org, text(p, "id"), version(p), p.variantVersions)),
    "cm.product_options.edit": write(200, editProductOptions),
    "cm.product_media.reorder": write(200, reorderProductMedia),
    "cm.variant.append_media": write(200, changeVariantMedia(true)),
    "cm.variant.detach_media": write(200, changeVariantMedia(false)),
    "cm.variant.bulk_create": write(200, bulkCreateVariants),
    "cm.variant.bulk_delete": write(200, bulkDeleteVariants),
    "cm.variant.bulk_reorder": write(200, bulkReorderVariants),
    "cm.variant.create": write(201, (tx, org, p) => createVariant(tx, org, text(p, "productId"), variantInput(body(p)))),
    "cm.variant.update": updateVariantFrom,
    "cm.price.set": updateVariantFrom,
    "cm.inventory.set": write(200, (tx, org, p) => setStock(tx, org, text(p, "id"), version(p), stockInput(body(p)))),
    "cm.collection.create": write(201, (tx, org, p) => createCollection(tx, org, collectionInput(body(p)))),
    "cm.collection.update": write(200, (tx, org, p) => p.productId === undefined
      ? updateCollection(tx, org, text(p, "id"), version(p), collectionInput(body(p), versioned))
      : setMembership(tx, org, text(p, "id"), text(p, "productId"), version(p), p.add === true)),
    "cm.collection.delete": write(200, (tx, org, p) => deleteCollection(tx, org, text(p, "id"), version(p))),
    "cm.page.create": write(201, (tx, org, p) => createPage(tx, org, pageInput(body(p)))),
    "cm.page.update": write(200, (tx, org, p) => updatePage(tx, org, text(p, "id"), version(p), pageInput(body(p), versioned))),
    // Discovery and the content model: menus, redirects, metafields, metaobjects, files, the brand, smart collection rules, filter settings.
    ...contentExecutors(write),
    // Digital downloads: variant files and the grants a paid order owes its buyer.
    ...digitalExecutors(write),
    // Bulk operations: the row the worker runs, its cancel, and the staged uploads a bulk mutation reads.
    ...bulkOperationExecutors(write),
    // Store backups: a snapshot of the shop's exported data and its schedule, owner-only.
    ...backupExecutors(write),
    // Store details after setup.
    ...shopDetailsExecutors(write),
    // Customer accounts: privacy requests, marketing consent, the OAuth clients of storefronts.
    ...shopExecutors(write, deps.domainEnv),
    // Archway Commerce settings checks: Send test, Test connection.
    ...routingExecutorsFor(deps.domainEnv),
    "cm.finance.dispute_evidence.submit": submitDisputeEvidence,
    ...connectExecutors,
    ...paypalConnectExecutors,
    ...paymentReconciliationExecutors(deps),
    ...managedShippingExecutors,
    ...domainExecutors,
    ...platformTestExecutors(deps.probes),
    // Settings > Checkout and Settings > Customer accounts.
    ...settingsExecutors(write),
    ...checkoutThemeExecutors(write, deps.email),
    ...checkoutBlockExecutors(write, deps.email),
    ...checkoutLinkExecutors(write),
    // Storefront search: synonym groups and pinned product boosts.
    ...searchMerchandisingExecutors(write),
    ...checkoutSessionExecutors(write, deps.checkout),
    // Settings > Customer events: custom pixels and the GTM pixel, owner-only.
    ...customPixelExecutors(write),
    ...segmentExecutors(write),
    "cm.saved_search.manage": write(200, (tx, org, p) => manageSavedSearch(tx, org, p.body)),
    ...customReportExecutors(write),
    ...customerExecutors(write, deps.email),
    // Agent platforms: approving and revoking the apps that may sign UCP requests.
    ...ucpExecutors(write),
    // Shopify importer: customers, historical orders, product media, the run record.
    ...importerExecutors(write),
    // Pricing: discounts, shipping zones and rates, scheduled prices, the tax mode.
    ...pricingExecutors(write),
    // Stripe Tax registrations and head-office origin settings (require a configured TaxRegistrationPort).
    ...taxExecutors({ taxRegistrations: deps.taxRegistrations, paymentsShop: deps.paymentsShop }, afterCommit),
    // Contract actions resolve the stored billing engine before selecting a provider.
    ...subscriptionExecutors(write, deps.stripe, deps.checkout?.tag, deps.checkout),
    // Orders and fulfilment: fulfilments, order edits, tags and notes, cancellation, draft orders.
    ...orderExecutors(deps, (db) => { if (deps.outbox) deliverInBackground(db, deps.outbox); deliverWebhooksInBackground(db, deps.events); }),
    // Fulfilment orders: move, hold, release, reschedule.
    ...fulfillmentOrderExecutors({
      payment: deps,
      background: (db) => { if (deps.outbox) deliverInBackground(db, deps.outbox); deliverWebhooksInBackground(db, deps.events); if (deps.email) void deliverEmailsInBackground(db, deps.email); },
      carriers: deps.carriers,
      rateOptions: deps.rateOptions,
    }),
    // Fulfilment services (db/0830): a 3PL's registration, and the fulfilment requests a merchant submits to it.
    ...fulfillmentServiceExecutors(write, deps.events ?? eventsConfigFromEnv({}), deps),
    // Shipping profiles and packages (db/0831).
    ...shippingProfileExecutors(write),
    ...packageExecutors(write),
    // Gift cards: issue, update, disable.
    ...giftCardExecutors(write, deps.email),
    // Returns and exchanges: request, create, approve, decline, receive, restock, close, policy, and exchange balance settlement.
    ...returnExecutors(write, {
      stripe: deps.stripe,
      checkout: deps.checkout,
      paymentsShop: deps.paymentsShop,
      afterWrite: (db) => { if (deps.outbox) deliverInBackground(db, deps.outbox); deliverWebhooksInBackground(db, deps.events); },
    }, deps.email),
    // Bundles and inventory operations (transfers, adjustments, incoming stock, low-stock thresholds).
    ...bundleExecutors(write),
    ...inventoryExecutors(write),
    // Markets: the countries a shop sells in, their prices, and the exchange rates.
    ...marketExecutors(write, deps.rates),
    // Sales channels: create and edit channels, publish products and collections to them.
    ...channelExecutors(write),
    ...purchaseOrderExecutors(write),
    // Keys: granting an agent key a scope.
    ...keyScopeExecutors(write),
    ...locationExecutors(write),
    ...collectionAdminExecutors(write),
    ...duplicateExecutors(write),
    ...timelineExecutors(write),
    ...manualPaymentExecutors(write, deps),
    // Minting and revoking keys, staff preferences. Order comments are timelineExecutors' (one executor per action).
    "cm.session.console_exchange": consoleMint(),
    ...consoleBindingExecutors,
    ...keyAdminExecutors(write),
    // Ending a request Base holds, here (standalone mode; the route refuses in base mode).
    ...closeRequestExecutors(write),
    ...reconcileExecutors(write),
    ...refundReservationReleaseExecutors(write),
    ...lineTaxReviewExecutors(write),
    ...preferenceExecutors(write),
    ...privacySettingsExecutors(write),
    ...translationExecutors(write),
    ...abandonedCheckoutExecutors(write),
    ...emailSuppressionExecutors(write),
    ...emailTriggerExecutors(write, deps.email),
    ...taxOverrideExecutors(write),
    // Admin polish: bulk product edits, tags/status, product option-and-variant sync. cm.shop.update is shopDetailsExecutors'.
    ...bulkExecutors(write),
    ...productOptionsExecutors(write),
    // Notification templates: update and revert.
    ...notificationExecutors(write, deps.email),
    // Doors for apps and agents: webhook subscriptions.
    ...eventExecutors(write, deps.events ?? eventsConfigFromEnv({})),
    // Functions: Wasm function install, enable, disable.
    ...functionExecutors(write),
    ...cartTransformExecutors(write),
    ...paymentCustomizationExecutors(write),
    ...deliveryCustomizationExecutors(write),
    ...validationExecutors(write),
    ...appExecutors(write, deps.events ?? eventsConfigFromEnv({})),
    ...platformAppExecutors(deps.events ?? eventsConfigFromEnv({})),

    "cm.landed_cost.waive_gate": personOnly("waive a landed cost gate", write(200, async (tx, orgId, p, _requestId, requester) => {
      const orderId = uuid(p.orderId, "orderId");
      const actor = principalIdOf(requester);
      await waiveLandedCostGate(tx, { orgId, id: orderId }, { ...waiveGateInput(body(p)), actor });
      return { orderId, actor, waived: true };
    })),
    "cm.landed_cost.recommit": personOnly("recommit landed cost", write(200, async (tx, orgId, p, _requestId, requester) => {
      assertKnownKeys(body(p), []);
      const orderId = uuid(p.orderId, "orderId");
      try {
        const quote = await requoteAndRecommitLandedCost(tx, { orgId, id: orderId });
        return { orderId, actor: principalIdOf(requester), quoteId: quote.id };
      } catch (error) {
        if (error instanceof CheckoutRefused) throw new WriteError(409, "Cannot confirm a new landed cost quote");
        throw error;
      }
    })),
    "cm.fraud.override_evaluation": personOnly("override a fraud evaluation", write(200, async (tx, orgId, p, _requestId, requester) => {
      const { id, state, overrideActor, overrideReason, overriddenAt } = await overrideFraudEvaluation(tx, orgId, uuid(p.id, "id"), {
        actor: principalIdOf(requester), reason: str(body(p).reason, "reason"),
      }, new Date());
      return { evaluation: { id, state, overrideActor, overrideReason, overriddenAt: overriddenAt?.toISOString() } };
    })),

    "cm.order.release_hold": async ({ db, orgId, requester }, p) => {
      const order = await resolveHold(db, orgId, text(p, "idOrNumber"), {
        resolution: p.resolution as "released" | "refunded",
        by: requester.display,
        displayBy: typeof p.by === "string" ? p.by : undefined,
        note: text(p, "note"),
      });
      if (deps.email && order.holdResolution === "released") void deliverEmailsInBackground(db, deps.email);
      return { status: 200, body: { order: { id: order.id, number: order.number, financialStatus: order.financialStatus, status: order.status, hold: holdOf(order) } } };
    },

    "cm.checkout.recover": async ({ db, orgId }, p) => {
      const result = await recoverCheckout(db, { stripe: deps.stripe, paymentsShop: deps.paymentsShop }, orgId, text(p, "ref"), { email: deps.email });
      return { status: result.outcome === "created" ? 201 : 200, body: result } satisfies ExecResult;
    },
  };
  // The Payments check needs Stripe. Without it the action has no executor, so asking for it is refused before anything is stored.
  if (deps.stripe) {
    const stripe = deps.stripe;
    executors["cm.reconcile.run"] = async ({ db, orgId }) => {
      requirePaymentsShop(deps.paymentsShop, orgId, () => new WriteError(409, paymentsShopMessage, [{ field: [], message: paymentsShopMessage, code: PAYMENTS_SHOP_CODE }]));
      const tag = deps.checkout?.tag;
      if (!tag) throw new WriteError(409, "This server does not know which environment its Stripe objects are tagged for, so it cannot tell its own payments from another environment's");
      return { status: 200, body: { run: await runReconcile(db, { orgId, stripe, tag, startedBy: "owner" }), userErrors: [] } };
    };
  }
  if (deps.stripe || deps.checkout?.registry) {
    const stripe = deps.stripe;
    executors["cm.payment.refund"] = async ({ db, orgId, requestId, requester }, p) => {
      let result: Awaited<ReturnType<typeof refundOrder>>;
      try {
        requirePaymentsShop(deps.paymentsShop, orgId, () => new WriteError(409, paymentsShopMessage, [{ field: [], message: paymentsShopMessage, code: PAYMENTS_SHOP_CODE }]));
        const input = parseStoredRefundParams(p);
        if (p.processReturn) input.processing = { plan: p.processReturn as ProcessPlan, app: requester.app };
        result = await refundOrder(db, stripe, orgId, requestId, input, await actorReadsPersonalData(db, requester), p.surface === "graphql", settlementTax(stripe, deps.checkout?.tax), deps.checkout?.registry);
      } catch (error) {
        throw await refundExecutionError(db, orgId, requestId, error);
      }
      if (typeof p.returnId === "string") {
        const bodyObj = result.body as { order?: { id?: string }; refund?: { currency?: string } };
        if (bodyObj.order?.id && bodyObj.refund?.currency) {
          try {
            await withTx(db, (tx) => recordReturnRefundSettlement(tx, orgId, p.returnId as string, bodyObj.order!.id!, BigInt(p.amountMinor as number), bodyObj.refund!.currency!, requestId), { orgId });
          } catch (error) {
            // The refund is made. A request that failed here would stop counting against what the return can be refunded for, and the same
            // amount could be asked for again (VRET MED 7, LOW 10). It stays approved instead, and sending it again writes the row (the refund replays).
            throw Object.assign(
              new WriteError(502, "The refund was made but the return's ledger row could not be written. Send the same request again."),
              { outcomeUnknown: true as const, cause: error },
            );
          }
        }
      }
      return result;
    };
  }
  return executors;
}

