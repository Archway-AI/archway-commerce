// Retries, races and bad requests on the write path. One table runs every governed admin write it can twice with the same Idempotency-Key and
// compares the whole database before and after the second call: a replay answers as the first call did and changes no row anywhere (no second
// outbox event, no second ledger row). Then: a key with other parameters, concurrent identical writes, stale versions, the outbox retry cap and
// requests that are too big or not JSON. Shopify's own Admin API has no idempotency key on REST writes; GraphQL mutations take @idempotent
// (https://shopify.dev/docs/api/usage/idempotent-requests, unverified, from memory).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { adminRoutes } from "../admin/routes.ts";
import { createApp as createShopApp } from "../apps/store.ts";
import { TOKEN, world } from "../bundles/test-support.ts";
import type { World } from "../bundles/test-support.ts";
import { signPayload } from "../checkout/stripe.ts";
import { WEBHOOK_SECRET } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { createKey } from "../governance/keys.ts";
import { registerPaymentAccount, registerMerchantAccount } from "../payments/accounts.ts";
import { suppressionHash } from "../email/suppressions.ts";
import { ACTIONS } from "../governance/actions.ts";
import { setLogSink } from "../ops/log.ts";
import { GROUP_BODY, registerBillingRoute } from "../subscriptions/test-support.ts";
import { backoffMs, deliverOutbox } from "../webhooks/outbox.ts";

type Json = Record<string, any>;
type Req = { method: string; path: string; body?: Json };
type Case = {
  action: keyof typeof ACTIONS; family: string; req: (s: State) => Promise<Req> | Req; after?: (res: Json, s: State) => void;
  /** The route checks the object's current state before governance sees the key, so a retry after success is a 409 and not the first answer. */
  retryIs409?: true;
  /** What the first answer shows once and a replay must not show again. */
  shownOnce?: string[];
};
type State = Record<string, any>;

/** Actions this file does not replay, with the reason. A new action fails the guard test until it is covered or named here. */
const NOT_COVERED: Partial<Record<keyof typeof ACTIONS, string>> = {
  "cm.loyalty.earn": "a paid order's event is delivered concurrently in modules/modules.test.ts",
  "cm.loyalty.reverse": "a refunded or cancelled order takes its points back once, in modules/loyalty-policy.test.ts",
  "cm.loyalty.redeem": "an approved redemption is replayed in modules/modules.test.ts",
  "cm.app.create": "replay proven in apps/apps.test.ts (a retried write with the same idempotency key)",
  "cm.order.payment_terms": "requires a pending manual order. Same-key races run in admin-graphql/payment-terms.test.ts",
  "cm.web_pixel.configure": "requires an installed app token and its source extension. Same-key races run in admin-graphql/web-pixels.test.ts",
  "cm.app.install_source": "resolves remote manifests outside the tx; same-key replay without re-exposing one-time secrets is proven in apps/source-apps.test.ts",
  "cm.app.upgrade_source": "resolves remote manifests outside the tx; same-key replay without re-exposing one-time secrets is proven in apps/source-apps.test.ts",
  "cm.app.update": "replay proven in apps/apps.test.ts",
  "cm.app.install": "replay proven in apps/apps.test.ts, which also shows a replay mints no second token",
  "cm.app.uninstall": "replay proven in apps/apps.test.ts",
  "cm.app.rotate_secret": "replay proven in apps/apps.test.ts",
  "cm.app.webhook_subscribe": "an app's own token runs it through the GraphQL mutation; the ledger path is the same as every other case",
  "cm.app.webhook_update": "an app's own token runs it through the GraphQL mutation; the ledger path is the same as every other case",
  "cm.app.webhook_unsubscribe": "an app's own token runs it through the GraphQL mutation; the ledger path is the same as every other case",
  "cm.shop.create": "one-time platform credentials and replay are tested in shop/persistence.test.ts",
  "cm.platform_app.create": "requires the platform credential; replay (no second secret shown) is tested in apps/platform-apps.test.ts",
  "cm.platform_app.update": "requires the platform credential; the version guard is tested in apps/platform-apps.test.ts",
  "cm.platform_app.rotate_secret": "requires the platform credential; tested in apps/platform-apps.test.ts",
  "cm.platform_app.disable": "requires the platform credential; tested in apps/platform-apps.test.ts",
  "cm.platform_app.install": "requires the platform credential; an idempotent second install mints no second token, tested in apps/platform-apps.test.ts",
  "cm.platform_app.uninstall": "requires the platform credential; tested in apps/platform-apps.test.ts",
  "cm.notification.test_send": "writes no row but the ledger; a same-key replay sending once is tested in notifications/notifications.test.ts",
  "cm.shop.disable": "requires the platform credential; replay is tested in shop/persistence.test.ts",
  "cm.shop.console_bind": "requires the platform credential; an idempotent second bind (changed: false, no second event) is tested in auth/console-bindings.test.ts",
  "cm.shop.console_unbind": "requires the platform credential; a repeated unbind (unbound: false, no second event) is tested in auth/console-bindings.test.ts",
  "cm.shop.key_rotate": "requires the platform credential; rotation is tested in shop/shop-keys.test.ts",
  "cm.shop.keys_destroy": "requires the platform credential; a repeated destroy (destroyedCount: 0) is tested in shop/shop-keys.test.ts",
  "cm.session.console_exchange": "each exchange requires a fresh verified grant and a server-generated request ID, tested in auth/console-exchange.test.ts",
  "cm.shop.domain_remove": "the platform credential replays removal in shop/domain-lifecycle.test.ts",
  "cm.shop.domain_set": "requires the platform credential; replay is tested in shop/persistence.test.ts",
  "cm.shop.secret_set": "needs an encryption keyring; replay across rotation is tested in shop/persistence.test.ts",
  "cm.shop.rotate_storefront_token": "returns a one-time storefront token (never stored); replay omits token by design, proven in shop/storefront-token.test.ts",
  "cm.payment.refund": "needs a Stripe port the admin app is built without (503); replay proven in governance/http.test.ts and returns/returns.test.ts",
  "cm.payment.reconciliation_resolve": "needs an unresolved provider operation and gateway registry; replay and audited resolution are proven in payments/reconciliation-api.test.ts",
  "cm.checkout.recover": "reads Stripe sessions; replay proven in ops/recovery.test.ts",
  "cm.reconcile.dismiss": "needs a Payments check finding, which only a run over Stripe's lists makes; the same request id replays to the same answer and one dismissal, proven in reconcile/payments-check.test.ts",
  "cm.reconcile.run": "reads Stripe, which the admin app is built without (503); the same request id replays to the same run, proven in reconcile/payments-check.test.ts",
  "cm.order.release_hold": "needs a held order from a mismatched payment; replay is the same ledger path, proven in governance/http.test.ts for ending a hold",
  "cm.order.edit": "needs a priced edit plan; covered by the ledger path of every other case, edit-specific replay not written",
  "cm.order_edit.begin": "staged order edit; same ledger path as cm.order.edit, no replay case written (flow proven in orders/edit-session.test.ts)",
  "cm.order_edit.add_variant": "staged order edit; same ledger path, no replay case written",
  "cm.order_edit.add_custom_item": "staged order edit; same ledger path, no replay case written",
  "cm.order_edit.set_quantity": "staged order edit; same ledger path, no replay case written",
  "cm.order_edit.add_discount": "staged order edit; same ledger path, no replay case written",
  "cm.product_media.reorder": "GraphQL replay in admin-graphql/product-media.test.ts",
  "cm.variant.append_media": "GraphQL replay in admin-graphql/product-media.test.ts",
  "cm.variant.detach_media": "GraphQL replay in admin-graphql/product-media.test.ts",
  "cm.variant.bulk_create": "GraphQL replay in admin-graphql/variant-operations.test.ts",
  "cm.variant.bulk_delete": "GraphQL replay in admin-graphql/variant-operations.test.ts",
  "cm.variant.bulk_reorder": "GraphQL replay in admin-graphql/variant-operations.test.ts",
  "cm.product_options.edit": "GraphQL replay in admin-graphql/product-options.test.ts",
  "cm.draft_order.bulk": "Versioned tag and deletion replay in admin-graphql/draft-orders.test.ts",
  "cm.file.batch": "Stale file versions and idempotent retry in admin-graphql/files.test.ts",
  "cm.redirect.bulk_delete": "Stale redirect batch and retry isolation in admin-graphql/saved-searches.test.ts",
  "cm.saved_search.manage": "Replay and stale search updates in admin-graphql/saved-searches.test.ts",
  "cm.discount.bulk": "Replay and stale discount targets in admin-graphql/discount-lifecycle.test.ts",
  "cm.selling_plan_group.set_membership": "Multi-group approval and replay in admin-graphql/selling-plan-groups.test.ts",
  "cm.inventory.transfer_ready": "Competing reservations and GraphQL replay in admin-graphql/inventory-transfers.test.ts",
  "cm.inventory.toggle_activation": "GraphQL replay in admin-graphql/inventory-activation.test.ts",
  "cm.shipping_profile.configure": "GraphQL replay in admin-graphql/delivery-profiles.test.ts",
  "cm.collection.duplicate": "GraphQL replay in admin-graphql/catalog-lifecycle.test.ts",
  "cm.cart_transform.create": "App GraphQL replay after deletion in admin-graphql/cart-transforms.test.ts",
  "cm.cart_transform.delete": "App GraphQL replay in admin-graphql/cart-transforms.test.ts",
  "cm.payment_customization.create": "App GraphQL replay in admin-graphql/payment-customizations.test.ts",
  "cm.payment_customization.update": "App GraphQL replay in admin-graphql/payment-customizations.test.ts",
  "cm.payment_customization.delete": "App GraphQL replay in admin-graphql/payment-customizations.test.ts",
  "cm.payment_customization.activate": "App GraphQL replay in admin-graphql/payment-customizations.test.ts",
  "cm.delivery_customization.create": "App GraphQL replay in admin-graphql/delivery-customizations.test.ts",
  "cm.delivery_customization.update": "App GraphQL replay in admin-graphql/delivery-customizations.test.ts",
  "cm.delivery_customization.delete": "App GraphQL replay in admin-graphql/delivery-customizations.test.ts",
  "cm.delivery_customization.activate": "App GraphQL replay in admin-graphql/delivery-customizations.test.ts",
  "cm.validation.create": "App GraphQL replay in admin-graphql/validations.test.ts",
  "cm.validation.update": "App GraphQL replay in admin-graphql/validations.test.ts",
  "cm.validation.delete": "App GraphQL replay in admin-graphql/validations.test.ts",
  "cm.order_edit.update_discount": "replay and concurrent removal covered in orders/edit-session.test.ts",
  "cm.order_edit.remove_discount": "staged order edit; same ledger path, no replay case written",
  "cm.order_edit.add_shipping_line": "staged order edit; same ledger path, no replay case written",
  "cm.order_edit.update_shipping_line": "staged order edit; same ledger path, no replay case written",
  "cm.order_edit.remove_shipping_line": "staged order edit; same ledger path, no replay case written",
  "cm.order_edit.discard": "staged order edit; same ledger path, no replay case written",
  "cm.order_edit.recalculate_tax": "staged order edit; asks Stripe Tax again and keeps the quote on the session, no replay case written (flow proven in orders/edit-tax.test.ts)",
  "cm.order_edit.commit": "money action: needs a paid order and, for a balance, Stripe; flow proven in orders/edit-session.test.ts",
  "cm.order_edit.send_payment_link": "money action: makes a Stripe Checkout session; proven in orders/edit-session.test.ts",
  "cm.order_edit.mark_paid": "money action: needs an edited paid order; proven in orders/edit-session.test.ts",
  "cm.order.assess_risk": "needs a placed order; idempotent by design (same facts write nothing), proven in orders/risk.test.ts",
  "cm.shop.set_risk_policy": "same ledger path as the other shop settings; proven in orders/risk.test.ts",
  "cm.order.import": "importer writes whole historical orders; covered by importer tests, no replay case written",
  "cm.import.record_run": "importer bookkeeping, no replay case written",
  "cm.exchange_rate.refresh": "asks the rates source, which the admin app is built without (the job is proven in markets/rates.test.ts); the ledger path is the same as cm.exchange_rate.set",
  "cm.import.start": "background import replay is covered by importer/jobs.test.ts",
  "cm.import.upsert_record": "importer source matching and replay are covered by importer/records.test.ts",
  "cm.gift_card.import": "historical gift card replay is covered by importer/records.test.ts",
  "cm.product_media.set": "importer media, no replay case written",
  "cm.customer.update": "same ledger path as cm.customer.create",
  "cm.customers.data_request": "returns personal data once (never stored), replay answers from the stored request without it; proven in governance/pii.test.ts",
  "cm.customers.redact": "destructive and irreversible; needs its own customer; no replay case written",
  "cm.customer_account.register_client": "returns a client secret once (never stored); replay shows no secret by design",
  "cm.customer_account.update_client": "same ledger path as register_client",
  "cm.ucp_platform.register": "replay and the one-active-per-profile rule are proven in ucp/order.test.ts",
  "cm.ucp_platform.revoke": "replay and revocation are proven in ucp/order.test.ts",
  "cm.key.scope_grant": "needs an agent key; proven in governance/pii.test.ts",
  "cm.draft_order.complete": "money action: creates an order and a Stripe payment link; needs Stripe",
  "cm.draft_order.update": "same ledger path as draft_order.create",
  "cm.draft_order.delete": "same ledger path as draft_order.create",
  "cm.subscription.cancel": "needs a live Stripe subscription; replay proven in subscriptions/subscriptions.test.ts",
  "cm.subscription.fail": "Admin GraphQL only, requires an eligible local subscription",
  "cm.subscription.select_delivery": "Customer Account API only, requires a current delivery option for a signed-in buyer",
  "cm.subscription.pause": "needs a live Stripe subscription; replay proven in subscriptions/subscriptions.test.ts",
  "cm.subscription.resume": "needs a live Stripe subscription",
  "cm.subscription.skip": "needs a live Stripe subscription",
  "cm.subscription.draft_open": "Admin GraphQL only; needs a subscription contract; replay proven in admin-graphql/subscription-drafts.test.ts",
  "cm.subscription.draft_edit": "Admin GraphQL only; needs a subscription draft",
  "cm.subscription.draft_commit": "Admin GraphQL only; needs a live Stripe subscription; replay proven in admin-graphql/subscription-drafts.test.ts",
  "cm.subscription.set_next_billing_date": "Admin GraphQL only; needs a live Stripe subscription",
  "cm.backup.create": "runs a whole-shop export into private storage the admin app here is built without; it records a pending snapshot in one write like cm.file.create; the snapshot, its bytes and the signed download are proven in shop/billing-and-agentic-backups.test.ts",
  "cm.backup.schedule_set": "an owner-only upsert of the one schedule row (an overwrite, never a duplicate); same ledger path as cm.privacy.settings_update; proven in shop/billing-and-agentic-backups.test.ts",
  "cm.digital_asset.attach": "needs a multipart file upload and private storage the admin app here is built without; same ledger path as cm.file.create; attach and the stored file are proven in digital/digital-downloads.test.ts",
  "cm.digital_asset.delete": "needs an attached asset (a multipart upload); same ledger path as cm.file.delete; proven in digital/digital-downloads.test.ts",
  "cm.digital_grant.revoke": "needs a paid order with an issued grant; same ledger path as cm.order.close; revoked links answer 410, proven in digital/digital-downloads.test.ts",
  "cm.digital_grant.reissue": "needs a paid order with an issued grant; same ledger path as cm.order.close; proven in digital/digital-downloads.test.ts",
  "cm.bulk_operation.run_query": "one in progress per key, so a second submission is a 409, not a replay; the same Idempotency-Key replaying one operation and one governance request is proven in bulk-operations/bulk-operations.test.ts",
  "cm.bulk_operation.run_mutation": "needs a signed staged upload that holds a file; each line's replay under bulk:<operation>:<line> is proven in bulk-operations/bulk-operations.test.ts",
  "cm.bulk_operation.cancel": "needs a submitted bulk operation; the REST cancel and its 409 on a second call are proven in bulk-operations/bulk-operations.test.ts",
  "cm.staged_upload.create": "its links need the deployment's signing secret; proven in bulk-operations/bulk-operations.test.ts",
  "cm.subscription.unskip": "Admin GraphQL only; needs a live Stripe subscription",
  "cm.subscription.billing_cycle_batch": "Admin GraphQL only. Concurrent snapshot creation runs in admin-graphql/bulk-cycles.test.ts",
  "cm.subscription.billing_attempt_create": "Admin GraphQL only; needs a Stripe invoice; one pay call for two concurrent calls proven in admin-graphql/subscription-billing-attempt.test.ts",
  "cm.subscription.create": "Admin GraphQL only; needs a customer's saved card",
  "cm.subscription.atomic_create": "Admin GraphQL only; needs a customer's saved card",
  "cm.selling_plan_group.update": "same ledger path as create",
  "cm.selling_plan_group.delete": "same ledger path as create",
  "cm.content.publish": "sections/landing pages need seeded sections; same ledger path",
  "cm.content.unpublish": "sections/landing pages need seeded sections; same ledger path",
  "cm.landing_page.set_sections": "sections/landing pages need seeded sections; same ledger path",
  "cm.collection.set_rules": "same ledger path as collection.create",
  "cm.collection.resync": "no row of its own; same ledger path",
  "cm.filter.configure": "settings write; same ledger path as cm.brand.set",
  "cm.file.create": "needs a file host; same ledger path as cm.redirect.create",
  "cm.file.delete": "same ledger path",
  "cm.bundle.create": "proven for every write by the same path; bundle-specific replay not written",
  "cm.bundle.update": "same ledger path as bundle.create",
  "cm.bundle.delete": "same ledger path as bundle.create",
  "cm.webhook.unsubscribe": "same ledger path as subscribe",
  "cm.webhook.update": "same ledger path as subscribe; the stale-address and filter checks are in events/shopify/delivery.test.ts",
  "cm.webhook.send_test": "sends one request and writes nothing, so a replay returns the first answer",
  "cm.email.send_test": "sends one test email and writes nothing, so a replay returns the first answer (shop/platform-tests.test.ts)",
  "cm.media.test_connection": "stores and deletes one test file and writes nothing, so a replay returns the first answer (shop/platform-tests.test.ts)",
  "cm.payments.paypal_connect.start": "Partner referral lifecycle covered in payments/paypal-connect.test.ts",
  "cm.payments.paypal_connect.complete": "Partner referral lifecycle covered in payments/paypal-connect.test.ts",
  "cm.payments.paypal_connect.verify": "Partner referral lifecycle covered in payments/paypal-connect.test.ts",
  "cm.payments.paypal_connect.disconnect": "Partner referral lifecycle covered in payments/paypal-connect.test.ts",
  "cm.payments.stripe_connect.start": "requires a configured Connect client and one-time OAuth state, exercised in payments/stripe-connect.test.ts",
  "cm.payments.stripe_connect.complete": "OAuth exchange replay is exercised in payments/stripe-connect.test.ts",
  "cm.payments.stripe_connect.disconnect": "deauthorization replay is exercised in payments/stripe-connect.test.ts",
  "cm.payments.stripe_connect.verify": "requires a connected account, with charge availability changes exercised in payments/stripe-connect.test.ts",
  "cm.finance.dispute_evidence.submit": "requires an open dispute, with submission receipt replay covered in finance/dispute-evidence.test.ts",
  "cm.payments.test_connection": "only checks authentication and writes nothing, so replay returns the first answer (shop/payment-provider-console.test.ts)",
  "cm.fraud.override_evaluation": "needs a gate-holding fraud evaluation; same-key replay returns the first answer and a second key is refused 409, proven in fraud/p7b.test.ts",
  "cm.landed_cost.waive_gate": "needs a gated DDP order with a succeeded landed-cost refund; same-key replay returns the first answer and a second key is refused 409, proven in landed-cost/p7a.test.ts",
  "cm.landed_cost.recommit": "needs a gated DDP order with a refused commit and fake Zonos quote; same-key replay returns the first answer and a second key is refused 409, proven in landed-cost/p7a.test.ts",
  "cm.webhook.retry_delivery": "resetting a delivery that is already reset changes nothing, so a replay is harmless",
  "cm.webhook.replay_deliveries": "requeuing already-requeued dead letters is an idempotent no-op, proven in events/webhook-durability.test.ts",
  "cm.inventory.transfer_update": "same ledger path as transfer_create; stale version proven in inventory/inventory.test.ts",
  "cm.inventory.transfer_delete": "same ledger path as transfer_create",
  "cm.approval.close": "same ledger path; closing twice is refused 409 (nothing left that Base holds), proven in governance/held-by-base.test.ts",
  "cm.order.clear_line_tax_review": "one correction is allowed while the line has no return, a second is refused 409, and the lines together hold no more than the order's tax, under the order lock; proven in subscriptions/line-tax-review.test.ts",
  "cm.approval.release_refund_reservation": "release retries return the same result and queue one event, proven in returns/returns.test.ts",
  "cm.key.access_set": "setting the same access again changes nothing and queues nothing, proven in governance/staff-scopes.test.ts",
  "cm.key.revoke": "same ledger path as cm.key.mint; revoking twice is idempotent by construction, proven in admin/aux2.test.ts",
  "cm.staff_preference.delete": "same ledger path as cm.staff_preference.set",
  "cm.discount.update": "same ledger path as discount.create", "cm.discount.delete": "same ledger path as discount.create",
  "cm.discount.redeem_codes_add": "same ledger path as discount.create; a replay without the key adds nothing again (every code is TAKEN), proven in admin-graphql/redeem-codes.test.ts",
  "cm.discount.redeem_codes_delete": "same ledger path as discount.create; a second delete of the same ids is refused (the ids are no longer the discount's codes)",
  "cm.shipping_zone.update": "same ledger path", "cm.shipping_zone.delete": "same ledger path",
  "cm.shipping_rate.update": "same ledger path", "cm.shipping_rate.delete": "same ledger path",
  "cm.scheduled_price.create": "same ledger path as cm.price.set", "cm.scheduled_price.update": "same ledger path", "cm.scheduled_price.delete": "same ledger path",
  "cm.collection.delete": "same ledger path", "cm.page.update": "same ledger path as page.create", "cm.menu.update": "same ledger path", "cm.menu.delete": "same ledger path",
  "cm.search.synonym_create": "same ledger path as cm.redirect.create", "cm.search.synonym_update": "same ledger path", "cm.search.synonym_delete": "same ledger path",
  "cm.search.boost_upsert": "same ledger path as cm.redirect.create", "cm.search.boost_delete": "same ledger path",
  "cm.redirect.update": "same ledger path", "cm.redirect.delete": "same ledger path", "cm.metafield_definition.update": "same ledger path", "cm.metafield_definition.delete": "same ledger path",
  "cm.metafield.set": "same ledger path as metafield_definition.create", "cm.metafield.delete": "same ledger path", "cm.metaobject_definition.update": "same ledger path",
  "cm.metaobject_definition.delete": "same ledger path", "cm.metaobject.update": "same ledger path", "cm.metaobject.upsert": "same ledger path", "cm.metaobject.delete": "same ledger path",
  "cm.product.delete": "same ledger path as product.update", "cm.variant.update": "same ledger path as product.update (variant PATCH without a price change)",
  "cm.giftcard.reissue_code": "replay preserves the funded card and returns no code, proven in orders/refund-replacement-code.test.ts",
  "cm.gift_card.update": "same ledger path as gift_card.issue",
  "cm.fulfillment.update": "same ledger path as fulfillment.create",
  "cm.fulfillment_order.move": "same ledger path as fulfillment.create; replay and the stock it moves are proven in fulfillment/orders.test.ts",
  "cm.fulfillment_order.hold": "same ledger path as fulfillment.create; a repeated handle is refused, proven in fulfillment/orders.test.ts",
  "cm.fulfillment_order.release_hold": "same ledger path as fulfillment.create; proven in fulfillment/orders.test.ts",
  "cm.fulfillment_order.reschedule": "same ledger path as fulfillment.create; proven in fulfillment/orders.test.ts",
  "cm.fulfillment_event.create": "same ledger path; a carrier event with the same id is recorded once, proven in fulfillment/events.test.ts",
  "cm.fulfillment.sync_tracking": "reads the carrier port, then records events once each; proven in fulfillment/events.test.ts",
  "cm.fulfillment_service.update": "same ledger path as cm.fulfillment_service.create; proven in fulfillment/services.test.ts",
  "cm.shipping_profile.update": "same ledger path as cm.shipping_profile.create; a stale expectedVersion is a 409, proven in fulfillment/profiles.test.ts",
  "cm.shipping_profile.delete": "same ledger path as cm.shipping_profile.create; proven in fulfillment/profiles.test.ts",
  "cm.shipping_profile.set_products": "replaces the whole list, so a replay sets the same list; proven in fulfillment/profiles.test.ts",
  "cm.package.update": "same ledger path as cm.package.create; a stale expectedVersion is a 409, proven in fulfillment/packages.test.ts",
  "cm.package.delete": "same ledger path as cm.package.create; proven in fulfillment/packages.test.ts",
  "cm.shipping.managed_enable": "opens one account at a provider fake; a second enable reconnects it, proven in fulfillment/managed-shipping.test.ts",
  "cm.shipping.managed_disable": "a second disable changes nothing, proven in fulfillment/managed-shipping.test.ts",
  "cm.shipping.managed_wallet_add": "a replay of one Idempotency-Key answers from the ledger and calls EasyPost once, proven in fulfillment/managed-shipping-wallet.test.ts",
  "cm.domain.add": "asking again for a pending domain returns the same challenge and a second row is never made, proven in shop/domains-self-serve.test.ts",
  "cm.domain.verify": "a verified domain is answered as it is and queues no second event, proven in shop/domains-self-serve.test.ts",
  "cm.domain.remove": "a second removal is a 404 and queues no second event, proven in shop/domains-self-serve.test.ts",
  "cm.shipping_label.buy": "buys from a provider mock: idempotent on the target's reference (a replay answers with the label it has and buys nothing), proven in fulfillment/labels.test.ts",
  "cm.shipping_label.record_adjustment": "one ledger entry per (label, carrier reference), a unique index and ON CONFLICT DO NOTHING; the request id is the default reference, proven in fulfillment/cancellation-and-adjustments.test.ts",
  "cm.shipping_label.void": "voids at a provider mock: a voided label is answered as it is with no provider call, proven in fulfillment/labels.test.ts",
  "cm.fulfillment_service.delete": "same ledger path as cm.location.deactivate; proven in fulfillment/services.test.ts",
  "cm.fulfillment_order.submit_request": "same ledger path as cm.fulfillment_order.hold; a repeated request is refused by its status, proven in fulfillment/services.test.ts",
  "cm.fulfillment_order.accept_request": "same ledger path as cm.fulfillment_order.submit_request; proven in fulfillment/services.test.ts",
  "cm.fulfillment_order.reject_request": "same ledger path as cm.fulfillment_order.submit_request; proven in fulfillment/services.test.ts",
  "cm.fulfillment_order.submit_cancellation_request": "same ledger path as cm.fulfillment_order.submit_request; proven in fulfillment/cancellation-and-adjustments.test.ts",
  "cm.fulfillment_order.accept_cancellation_request": "same ledger path as cm.fulfillment_order.submit_request; proven in fulfillment/cancellation-and-adjustments.test.ts",
  "cm.fulfillment_order.reject_cancellation_request": "same ledger path as cm.fulfillment_order.submit_request; proven in fulfillment/cancellation-and-adjustments.test.ts",
  "cm.fulfillment_order.close": "same ledger path as cm.fulfillment_order.submit_request; proven in fulfillment/cancellation-and-adjustments.test.ts",
  "cm.packing_slip_template.set": "one row per shop, replaced whole; proven in fulfillment/packing-slip.test.ts",
  "cm.packing_slip_template.reset": "deleting a missing row is a no-op; proven in fulfillment/packing-slip.test.ts",
  "cm.local_delivery.settings_set": "same ledger path as cm.location.update; proven in fulfillment/local-delivery.test.ts",
  "cm.local_delivery.zone_create": "same ledger path as cm.shipping_zone.create; proven in fulfillment/local-delivery.test.ts",
  "cm.local_delivery.zone_update": "same ledger path as cm.shipping_zone.update; proven in fulfillment/local-delivery.test.ts",
  "cm.local_delivery.zone_delete": "same ledger path as cm.shipping_zone.delete; proven in fulfillment/local-delivery.test.ts", "cm.order.update": "same ledger path as order.close",
  "cm.return.decline": "same ledger path as return.approve",
  "cm.return.create": "same ledger path as return.request + return.approve; proven in returns/exchanges.test.ts",
  "cm.return.remove": "GraphQL-only removal and same-key retry in admin-graphql/remove.test.ts",
  "cm.return.process": "GraphQL-only processing and same-key retry in admin-graphql/return-process.test.ts",
  "cm.return.dispose": "GraphQL-only inventory dispositions and same-key retry in admin-graphql/return-process.test.ts",
  "cm.return.delivery_create": "GraphQL-only shipment creation and same-key retry in admin-graphql/delivery.test.ts",
  "cm.return.delivery_update": "GraphQL-only shipment metadata updates and same-key retry in admin-graphql/delivery.test.ts",
  "cm.return.settle_exchange": "money action needing a Stripe port (like cm.payment.refund); replay proven in returns/exchanges.test.ts",
  "cm.return_policy.set": "settings write; same ledger path as cm.brand.set",
  "cm.location.update": "same ledger path as location.create",
  "cm.location.deactivate": "same ledger path as location.create",
  "cm.orders.capture": "needs an active authorization, covered by orders/manual-capture-admin.test.ts",
  "cm.orders.void": "shares the active authorization with capture and cancellation, covered by orders/manual-capture-admin.test.ts",
  "cm.order.mark_as_paid": "money action: needs a pending manual-payment draft order; replay is the same ledger path",
  "cm.order.collect_balance": "money action needing a Stripe port and a pre-order's open schedule; replay proven in subscriptions/preorder-deposits.test.ts",
  "cm.tags.bulk_update": "same ledger path as cm.order.update; tested in admin/aux3.test.ts",
  "cm.product.bulk_edit": "version-pinned bulk write covered in admin/bulk-edit.test.ts",
  "cm.product.bulk_status": "same ledger path as cm.product.update; tested in admin/aux3.test.ts",
  "cm.order.bulk_status": "same ledger path as cm.order.close; tested in admin/aux3.test.ts",
  "cm.product_options.set": "same ledger path as cm.product.update; tested in admin/aux3.test.ts",
  "cm.tax.add_registration": "needs a TaxRegistrationPort the admin app is built without (503); replay proven in src/tax/admin.test.ts",
  "cm.tax.expire_registration": "needs a TaxRegistrationPort the admin app is built without (503); replay proven in src/tax/admin.test.ts",
  "cm.tax.set_origin": "needs a TaxRegistrationPort the admin app is built without (503); replay proven in src/tax/admin.test.ts",
  "cm.privacy.settings_update": "same ledger path as cm.checkout.settings_update; version-checked upsert covered in src/shop/privacy-and-abandoned.test.ts",
  "cm.abandoned_checkout.bulk_archive": "idempotent bulk upsert on abandoned checkout ops; covered in src/shop/privacy-and-abandoned.test.ts",
  "cm.abandoned_checkout.update_note": "idempotent note upsert on abandoned checkout ops; covered in src/shop/privacy-and-abandoned.test.ts",
  "cm.channel.create": "a duplicate handle is refused 409; covered in src/channels/channels.test.ts",
  "cm.channel.update": "last-writer-wins on name and flags; covered in src/channels/channels.test.ts",
  "cm.channel.publish": "idempotent upsert per (channel, resource); covered in src/channels/channels.test.ts",
  "cm.market.set_catalog": "idempotent per-market product exclusion update; covered in src/markets/wave3b2-markets-taxes-metafields.test.ts",
  "cm.tax.create_override": "same ledger path as cm.shipping_zone.create; covered in src/markets/wave3b2-markets-taxes-metafields.test.ts",
  "cm.tax.update_override": "version-pinned update; covered in src/markets/wave3b2-markets-taxes-metafields.test.ts",
  "cm.tax.delete_override": "version-pinned delete; covered in src/markets/wave3b2-markets-taxes-metafields.test.ts",
  "cm.translation.upsert": "needs a market that publishes a non-default language and the source's digests; same ledger path as cm.page.create, no replay case written (digest checks proven in src/translations/translations.test.ts)",
  "cm.translation.delete": "needs a market that publishes a non-default language; same ledger path as cm.translation.upsert, no replay case written (removal proven in src/translations/translations.test.ts)",
};

describe("concurrency, retries and bad requests", () => {
  let w: World;
  let restoreLog: () => void;
  let admin: Hono;
  const s: State = {};
  let seq = 0;
  const uniq = (p: string) => `${p}-${++seq}`;

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("econ");
    admin = new Hono();
    admin.onError((err, c) => c.json({ error: "Internal error", detail: String(err) }, 500));
    // TOKEN is the world shop owner's key (bundles/test-support.ts seeds it), not the shared admin token, which is bound to one configured shop.
    admin.route("/", adminRoutes(w.t.db, { events: { key: "edge-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "edge.example", inline: false } }));
  });
  after(async () => { await w.t.drop(); restoreLog(); });

  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await admin.request(`/admin/v1/orgs/${w.shop.orgId}${path}`, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let json: Json = {};
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json, text, request: res.headers.get("x-governance-request") };
  };

  /** Row count of every table in the base schema. */
  const snapshot = async () => {
    const { rows } = await w.t.pool.query(`select table_name as t, (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', table_schema, table_name), false, true, '')))[1]::text::int as n
      from information_schema.tables where table_schema = 'base' and table_type = 'BASE TABLE'`);
    return new Map<string, number>(rows.map((r) => [r.t, r.n]));
  };
  const domain = (d: Record<string, number>) => Object.fromEntries(Object.entries(d).filter(([t]) => !t.startsWith("cm__gov_")));
  const diff = (a: Map<string, number>, b: Map<string, number>) => Object.fromEntries([...b].filter(([t, n]) => n !== (a.get(t) ?? 0)).map(([t, n]) => [t, n - (a.get(t) ?? 0)]));
  const version = async (table: string, id: string) => Number((await w.t.pool.query(`select version from base.${table} where org_id = $1 and id = $2`, [w.shop.orgId, id])).rows[0].version);
  const orderId = async (n: number) => (await w.t.pool.query("select id from base.cm__orders where org_id = $1 and number = $2", [w.shop.orgId, n])).rows[0].id as string;
  const orderNumber = async () => Number((await w.t.pool.query("select number from base.cm__orders where org_id = $1 order by number desc limit 1", [w.shop.orgId])).rows[0].number);
  const ok = async (method: string, path: string, body?: unknown, status = 200) => {
    const r = await call(method, path, body);
    assert.equal(r.status, status, `${method} ${path}: ${r.text}`);
    return r.json;
  };

  before(async () => {
    const product = await w.product("Idem", "idem", { priceMinor: 1000, stock: 40 });
    s.product = product;
    s.variant = product.variants[0];
    s.annex = await w.secondLocation("Idem annex");
    s.collection = await ok("POST", "/collections", { title: "Idem collection", handle: "idem-collection" }, 201);
    s.customer = (await ok("POST", "/customers", { email: "idem@example.com", firstName: "Idem" }, 201));
    s.giftCard = (await ok("POST", "/gift-cards", { initialValue: "10" }, 201)).giftCard;
    await ok("POST", "/inventory/adjustments", { reason: "other", name: "incoming", changes: [{ delta: 6, inventoryItemId: s.variant.id, locationId: s.annex }] });
    await ok("POST", "/metaobject-definitions", { type: "idem_obj", name: "Idem", displayNameKey: "name", fieldDefinitions: [{ key: "name", name: "Name", type: "single_line_text_field" }] }, 201);
    s.blog = await ok("POST", "/blogs", { title: "Idem blog", handle: "idem-blog" }, 201);
    s.editorialPage = await ok("POST", "/pages", { title: "Draft preview", isPublished: false }, 201);
    s.editorialArticle = await ok("POST", "/articles", { blogId: s.blog.id, title: "Replay article" }, 201);
    const a = await w.buy([{ gid: s.variant.gid, quantity: 2 }]);
    await w.pay(a);
    s.order = await orderNumber();
    const b = await w.buy([{ gid: s.variant.gid, quantity: 2 }]);
    await w.pay(b);
    s.orderB = await orderNumber();
    const c = await w.buy([{ gid: s.variant.gid, quantity: 2 }]);
    await w.pay(c);
    s.orderC = await orderNumber();
    // Place domestic orders before restricting the shop to the two foreign markets.
    s.market = (await ok("POST", "/markets", { name: "Idem market", regions: [{ countryCode: "DE" }], currencySettings: { baseCurrency: "EUR" }, exchangeRate: { rate: "0.68" } }, 201)).market;
    s.market2 = (await ok("POST", "/markets", { name: "Idem market two", regions: [{ countryCode: "IT" }], currencySettings: { baseCurrency: "EUR" } }, 201)).market;
    s.zone = await ok("POST", "/shipping/zones", { name: "Idem zone", countries: ["CA"] }, 201);
    const waitlisted = await w.product("Idem sold out", "idem-sold-out", { priceMinor: 1000, stock: 0 });
    s.waitlistId = crypto.randomUUID();
    await w.t.pool.query("insert into base.cm__back_in_stock_subscriptions (org_id, id, variant_id, email, email_normalized) values ($1, $2, $3, 'idem@example.com', 'idem@example.com')", [w.shop.orgId, s.waitlistId, waitlisted.variants[0].id]);
    s.transfer = (await ok("POST", "/inventory/transfers", { originLocationId: w.shop.locationId, destinationLocationId: s.annex, lineItems: [{ inventoryItemId: s.variant.id, quantity: 3 }] }, 201)).inventoryTransfer;
    s.transferB = (await ok("POST", "/inventory/transfers", { originLocationId: w.shop.locationId, destinationLocationId: s.annex, lineItems: [{ inventoryItemId: s.variant.id, quantity: 1 }] }, 201)).inventoryTransfer;
    await ok("POST", `/inventory/transfers/${s.transferB.id}/ship`, {});
    s.transferS = (await ok("POST", "/inventory/transfers", { originLocationId: w.shop.locationId, destinationLocationId: s.annex, lineItems: [{ inventoryItemId: s.variant.id, quantity: 10 }] }, 201)).inventoryTransfer;
    const shipmentOf = async (quantity: number) => (await ok("POST", `/inventory/transfers/${s.transferS.id}/shipments`, { lines: [{ inventoryItemId: s.variant.id, quantity }] }, 201)).inventoryShipment;
    s.shipmentEdit = await shipmentOf(1);
    s.shipmentDelete = await shipmentOf(1);
    s.shipmentShip = await shipmentOf(2);
    s.shipmentReceive = await shipmentOf(2);
    await ok("POST", `/inventory/shipments/${s.shipmentReceive.id}/ship`, {});
    const po = async (verb?: "order") => {
      const made = (await ok("POST", "/purchase-orders", { supplier: { name: "Idem supply" }, destinationLocationId: s.annex, currencyCode: "CAD", lineItems: [{ inventoryItemId: s.variant.id, quantity: 2, unitCost: { amount: "3.00" } }] }, 201)).purchaseOrder;
      return verb ? (await ok("POST", `/purchase-orders/${made.id}/${verb}`, {})).purchaseOrder : made;
    };
    s.poUpdate = await po(); s.poOrder = await po(); s.poDelete = await po(); s.poStale = await po(); s.poReceive = await po("order"); s.poClose = await po("order");
    await ok("POST", `/orders/${s.orderB}/fulfillments`, {}, 201);
    s.orderLine = (await w.t.pool.query("select ol.id from base.cm__order_lines ol join base.cm__orders o on o.id = ol.order_id where o.org_id = $1 and o.number = $2", [w.shop.orgId, s.orderB])).rows[0].id;
  });

  const cases: Case[] = [
    { action: "cm.shop.settings_update", family: "shop", req: () => ({ method: "PATCH", path: "/settings", body: { email: { senderName: "Replay test" } } }) },
    // catalog
    { action: "cm.product.create", family: "catalog", req: () => ({ method: "POST", path: "/products", body: { title: "Idem two", handle: uniq("idem-p") } }) },
    { action: "cm.product.update", family: "catalog", req: async () => ({ method: "PATCH", path: `/products/${s.product.productId}`, body: { title: uniq("Renamed"), expectedVersion: await version("cm__products", s.product.productId) } }) },
    { action: "cm.variant.create", family: "catalog", req: () => ({ method: "POST", path: `/products/${s.product.productId}/variants`, body: { priceMinor: 1200, options: [{ name: "Title", value: uniq("opt") }] } }) },
    { action: "cm.price.set", family: "catalog", req: async () => ({ method: "PATCH", path: `/variants/${s.variant.id}`, body: { priceMinor: 1050, expectedVersion: await version("cm__variants", s.variant.id) } }) },
    { action: "cm.collection.create", family: "catalog", req: () => ({ method: "POST", path: "/collections", body: { title: "Idem c2", handle: uniq("idem-c") } }) },
    { action: "cm.collection.update", family: "catalog", req: async () => ({ method: "PUT", path: `/collections/${s.collection.id}/products/${s.product.productId}`, body: { expectedVersion: await version("cm__collections", s.collection.id) } }) },
    { action: "cm.page.create", family: "content", req: () => ({ method: "POST", path: "/pages", body: { title: "Idem page", handle: uniq("idem-pg"), bodyHtml: "<p>x</p>" } }) },
    { action: "cm.menu.create", family: "content", req: () => ({ method: "POST", path: "/menus", body: { title: "Idem menu", handle: uniq("idem-m"), items: [{ title: "Home", type: "FRONTPAGE" }] } }) },
    { action: "cm.redirect.create", family: "content", req: () => ({ method: "POST", path: "/redirects", body: { path: `/${uniq("old")}`, target: "/products/idem" } }) },
    { action: "cm.metafield_definition.create", family: "content", req: () => ({ method: "POST", path: "/metafield-definitions", body: { ownerType: "PRODUCT", namespace: "custom", key: uniq("k").replace("-", "_"), name: "K", type: "single_line_text_field" } }) },
    { action: "cm.metafield_definition.pin", family: "content", req: async () => {
      const d = await ok("POST", "/metafield-definitions", { ownerType: "PRODUCT", namespace: "custom", key: uniq("pn").replace("-", "_"), name: "Pin me", type: "single_line_text_field" }, 201);
      return { method: "POST", path: `/metafield-definitions/${d.id}/pin`, body: { expectedVersion: await version("cm__metafield_definitions", d.id) } };
    } },
    { action: "cm.metafield_definition.unpin", family: "content", req: async () => {
      const d = await ok("POST", "/metafield-definitions", { ownerType: "PRODUCT", namespace: "custom", key: uniq("up").replace("-", "_"), name: "Unpin me", type: "single_line_text_field", pin: true }, 201);
      return { method: "POST", path: `/metafield-definitions/${d.id}/unpin`, body: { expectedVersion: await version("cm__metafield_definitions", d.id) } };
    } },
    { action: "cm.metaobject_definition.create", family: "content", req: () => ({ method: "POST", path: "/metaobject-definitions", body: { type: uniq("obj").replace("-", "_"), name: "O", displayNameKey: "name", fieldDefinitions: [{ key: "name", name: "Name", type: "single_line_text_field" }] } }) },
    { action: "cm.metaobject.create", family: "content", req: () => ({ method: "POST", path: "/metaobjects", body: { type: "idem_obj", handle: uniq("o"), fields: { name: "One" } } }) },
    { action: "cm.blog.create", family: "content", req: () => ({ method: "POST", path: "/blogs", body: { title: "Idem b2", handle: uniq("idem-b") } }) },
    { action: "cm.article.create", family: "content", req: async () => ({ method: "POST", path: "/articles", body: { blogId: s.blog.id, title: "Idem article", handle: uniq("a") } }) },
    { action: "cm.content.preview", family: "content", shownOnce: ["token", "path"], req: () => ({ method: "POST", path: "/content/preview", body: { kind: "page", id: s.editorialPage.id } }) },
    { action: "cm.page.delete", family: "content", req: () => ({ method: "DELETE", path: `/pages/${s.editorialPage.id}`, body: { expectedVersion: s.editorialPage.version, redirectTo: "/" } }) },
    { action: "cm.article.update", family: "content", req: () => ({ method: "PATCH", path: `/articles/${s.editorialArticle.id}`, body: { expectedVersion: s.editorialArticle.version, tags: ["replay"] } }) },
    { action: "cm.article.unpublish", family: "content", req: async () => ({ method: "POST", path: `/articles/${s.editorialArticle.id}/unpublish`, body: { expectedVersion: await version("cm__articles", s.editorialArticle.id) } }) },
    { action: "cm.article.publish", family: "content", req: async () => ({ method: "POST", path: `/articles/${s.editorialArticle.id}/publish`, body: { expectedVersion: await version("cm__articles", s.editorialArticle.id) } }) },
    { action: "cm.article.delete", family: "content", req: async () => ({ method: "DELETE", path: `/articles/${s.editorialArticle.id}`, body: { expectedVersion: await version("cm__articles", s.editorialArticle.id), redirectTo: "/blogs/idem-blog" } }) },
    { action: "cm.blog.update", family: "content", req: () => ({ method: "PATCH", path: `/blogs/${s.blog.id}`, body: { expectedVersion: s.blog.version, handle: "renamed-blog", redirectNewHandle: true } }) },
    { action: "cm.blog.unpublish", family: "content", req: async () => ({ method: "POST", path: `/blogs/${s.blog.id}/unpublish`, body: { expectedVersion: await version("cm__blogs", s.blog.id) } }) },
    { action: "cm.blog.publish", family: "content", req: async () => ({ method: "POST", path: `/blogs/${s.blog.id}/publish`, body: { expectedVersion: await version("cm__blogs", s.blog.id) } }) },
    { action: "cm.blog.delete", family: "content", req: async () => ({ method: "DELETE", path: `/blogs/${s.blog.id}`, body: { expectedVersion: await version("cm__blogs", s.blog.id) } }) },
    { action: "cm.policy.set", family: "content", req: () => ({ method: "PUT", path: "/policies", body: { type: "REFUND_POLICY", body: `<p>${uniq("refunds")}</p>` } }) },
    { action: "cm.shop.update", family: "content", req: () => ({ method: "PATCH", path: "/shop", body: { name: uniq("Shop name") } }) },
    { action: "cm.checkout.settings_update", family: "content", req: () => ({ method: "PATCH", path: "/checkout-settings", body: { shippingPhone: "REQUIRED" } }) },
    { action: "cm.customer_account.settings_update", family: "content", req: () => ({ method: "PATCH", path: "/customer-account/settings", body: { customerAccounts: "DISABLED" } }) },
    { action: "cm.checkout.blocks_set", family: "content", req: () => ({ method: "PUT", path: "/checkout-blocks", body: { expectedVersion: 0, blocks: [{ id: "test", slot: "before_pay_button", order: 1, enabled: true, type: "control_holdout" }] } }) },
    { action: "cm.checkout.theme_set", family: "content", req: () => ({ method: "PUT", path: "/checkout-theme", body: { accentColor: "#7C3AED", borderRadiusPx: 4 } }) },
    // Custom pixels: TOKEN is an owner's key, and every pixel action is an owner's.
    { action: "cm.pixel.create", family: "content", req: () => ({ method: "POST", path: "/custom-pixels", body: { name: uniq("Pixel"), code: "analytics.subscribe('all_events', function () {});", allowedDomains: ["collect.example.com"] } }) },
    { action: "cm.pixel.update", family: "content", req: async () => {
      const p = await ok("POST", "/custom-pixels", { name: uniq("Pixel up"), code: "1;" }, 201);
      return { method: "PATCH", path: `/custom-pixels/${p.id}`, body: { code: "2;", expectedVersion: p.version } };
    } },
    { action: "cm.pixel.connect", family: "content", req: async () => {
      const p = await ok("POST", "/custom-pixels", { name: uniq("Pixel on"), code: "1;" }, 201);
      return { method: "POST", path: `/custom-pixels/${p.id}/connect`, body: { expectedVersion: p.version } };
    } },
    { action: "cm.pixel.disconnect", family: "content", req: async () => {
      const p = await ok("POST", "/custom-pixels", { name: uniq("Pixel off"), code: "1;" }, 201);
      const on = await ok("POST", `/custom-pixels/${p.id}/connect`, {}, 200);
      return { method: "POST", path: `/custom-pixels/${p.id}/disconnect`, body: { expectedVersion: on.version } };
    } },
    { action: "cm.pixel.delete", family: "content", req: async () => {
      const p = await ok("POST", "/custom-pixels", { name: uniq("Pixel gone"), code: "1;" }, 201);
      return { method: "DELETE", path: `/custom-pixels/${p.id}`, body: { expectedVersion: p.version } };
    } },
    // Named checkout links (/buy/<slug>).
    { action: "cm.checkout_link.create", family: "content", req: () => ({ method: "POST", path: "/checkout-links", body: { slug: uniq("idem-link"), title: "Idem link", lines: [{ variantLegacyId: "1", quantity: 1 }] } }) },
    { action: "cm.checkout_link.update", family: "content", req: async () => {
      const l = await ok("POST", "/checkout-links", { slug: uniq("idem-link-up"), title: "Idem link", lines: [{ variantLegacyId: "1", quantity: 1 }] }, 201);
      return { method: "PATCH", path: `/checkout-links/${l.id}`, body: { enabled: false, expectedVersion: l.version } };
    } },
    { action: "cm.checkout_link.delete", family: "content", req: async () => {
      const l = await ok("POST", "/checkout-links", { slug: uniq("idem-link-gone"), title: "Idem link", lines: [{ variantLegacyId: "1", quantity: 1 }] }, 201);
      return { method: "DELETE", path: `/checkout-links/${l.id}`, body: {} };
    } },
    { action: "cm.brand.set", family: "content", req: () => ({ method: "PUT", path: "/brand", body: { slogan: uniq("slogan") } }) },
    // pricing and tax
    { action: "cm.discount.create", family: "pricing", req: () => ({ method: "POST", path: "/discounts", body: { code: uniq("IDEM").toUpperCase().replace("-", ""), kind: "percentage", percentOff: 5 } }) },
    { action: "cm.shipping_profile.create", family: "pricing", req: () => ({ method: "POST", path: "/shipping-profiles", body: { name: uniq("Profile") } }) },
    { action: "cm.package.create", family: "pricing", req: () => ({ method: "POST", path: "/packages", body: { name: uniq("Box"), lengthMm: 300, widthMm: 200, heightMm: 100 } }) },
    { action: "cm.shipping_zone.create", family: "pricing", req: () => ({ method: "POST", path: "/shipping/zones", body: { name: uniq("Zone"), countries: ["US"] } }) },
    { action: "cm.shipping_rate.create", family: "pricing", req: () => ({ method: "POST", path: `/shipping/zones/${s.zone.id}/rates`, body: { name: uniq("Rate"), kind: "flat", amountMinor: "700" } }) },
    { action: "cm.tax.set_mode", family: "pricing", req: () => ({ method: "PUT", path: "/tax", body: { mode: "none" } }) },
    // inventory
    { action: "cm.inventory.set", family: "inventory", req: async () => ({ method: "PUT", path: `/variants/${s.variant.id}/stock`, body: { onHand: 30 + (++seq), reason: "received", expectedVersion: await version("cm__variants", s.variant.id) } }) },
    { action: "cm.inventory.activate", family: "inventory", req: async () => {
      const item = await w.product("Stock start", uniq("stock-start"), { priceMinor: 1000, stock: 0 });
      return { method: "POST", path: "/inventory/activate", body: { inventoryItemId: item.variants[0].id, locationId: s.annex, quantity: 3 } };
    } },
    { action: "cm.inventory.item_update", family: "inventory", req: async () => {
      const item = await w.product("Inventory SKU", uniq("stock-sku"), { priceMinor: 1000, stock: 0 });
      return { method: "PATCH", path: `/inventory/items/${item.variants[0].id}`, body: { expectedVersion: 1, sku: "ABC" } };
    } },
    { action: "cm.inventory.adjust", family: "inventory", req: () => ({ method: "POST", path: "/inventory/adjustments", body: { reason: "correction", name: "available", changes: [{ delta: -1, inventoryItemId: s.variant.id, locationId: w.shop.locationId }] } }) },
    { action: "cm.inventory.move", family: "inventory", req: () => ({ method: "POST", path: "/inventory/moves", body: { reason: "damaged", changes: [{ quantity: 1, from: { locationId: w.shop.locationId, inventoryItemId: s.variant.id, name: "available" }, to: { locationId: w.shop.locationId, inventoryItemId: s.variant.id, name: "damaged" } }] } }) },
    { action: "cm.inventory.receive_incoming", family: "inventory", req: () => ({ method: "POST", path: "/inventory/incoming/receive", body: { inventoryItemId: s.variant.id, locationId: s.annex, quantity: 2 } }) },
    { action: "cm.inventory.set_threshold", family: "inventory", req: () => ({ method: "PUT", path: `/variants/${s.variant.id}/low-stock-threshold`, body: { locationId: w.shop.locationId, lowStockThreshold: 3 + seq++ } }) },
    { action: "cm.inventory.transfer_create", family: "inventory", req: () => ({ method: "POST", path: "/inventory/transfers", body: { originLocationId: w.shop.locationId, destinationLocationId: s.annex, lineItems: [{ inventoryItemId: s.variant.id, quantity: 1 }] } }) },
    { action: "cm.inventory_shipment.update", family: "inventory", req: () => ({ method: "PATCH", path: `/inventory/shipments/${s.shipmentEdit.id}`, body: { expectedVersion: 1, trackingNumber: uniq("TRK") } }) },
    { action: "cm.inventory_shipment.delete", family: "inventory", req: () => ({ method: "DELETE", path: `/inventory/shipments/${s.shipmentDelete.id}`, body: { expectedVersion: 1 } }) },
    { action: "cm.inventory_shipment.create_in_transit", family: "inventory", req: async () => {
      const shipmentTransfer = await ok("POST", "/inventory/transfers", { originLocationId: w.shop.locationId, destinationLocationId: s.annex, lineItems: [{ inventoryItemId: s.variant.id, quantity: 1 }] }, 201);
      return { method: "POST", path: `/inventory/transfers/${shipmentTransfer.inventoryTransfer.id}/shipments/in-transit`, body: { expectedVersion: 1, lines: [{ inventoryItemId: s.variant.id, quantity: 1 }] } };
    } },
    { action: "cm.inventory_shipment.create", family: "inventory", req: () => ({ method: "POST", path: `/inventory/transfers/${s.transferS.id}/shipments`, body: { lines: [{ inventoryItemId: s.variant.id, quantity: 1 }], trackingNumber: uniq("TRK") } }) },
    { action: "cm.inventory_shipment.ship", family: "inventory", req: () => ({ method: "POST", path: `/inventory/shipments/${s.shipmentShip.id}/ship`, body: {} }) },
    { action: "cm.inventory_shipment.receive", family: "inventory", req: () => ({ method: "POST", path: `/inventory/shipments/${s.shipmentReceive.id}/receive`, body: { lines: [{ shipmentLineId: s.shipmentReceive.lines[0].id, accepted: 1, damaged: 1 }] } }) },
    { action: "cm.waitlist.remove", family: "inventory", req: () => ({ method: "DELETE", path: `/inventory/waitlist/${s.waitlistId}`, body: {} }) },
    { action: "cm.inventory.transfer_ship", family: "inventory", req: () => ({ method: "POST", path: `/inventory/transfers/${s.transfer.id}/ship`, body: {} }) },
    { action: "cm.inventory.transfer_receive", family: "inventory", req: () => ({ method: "POST", path: `/inventory/transfers/${s.transfer.id}/receive`, body: {} }) },
    { action: "cm.inventory.transfer_cancel", family: "inventory", req: () => ({ method: "POST", path: `/inventory/transfers/${s.transferB.id}/cancel`, body: {} }) },
    { action: "cm.purchase_order.create", family: "inventory", req: () => ({ method: "POST", path: "/purchase-orders", body: { supplier: { name: uniq("Supplier") }, destinationLocationId: s.annex, currencyCode: "CAD", lineItems: [{ inventoryItemId: s.variant.id, quantity: 1, unitCost: { amount: "2.50" } }] } }) },
    { action: "cm.purchase_order.update", family: "inventory", req: async () => ({ method: "PATCH", path: `/purchase-orders/${s.poUpdate.id}`, body: { note: uniq("note"), expectedVersion: await version("cm__purchase_orders", s.poUpdate.id) } }) },
    { action: "cm.purchase_order.order", family: "inventory", req: () => ({ method: "POST", path: `/purchase-orders/${s.poOrder.id}/order`, body: {} }) },
    { action: "cm.purchase_order.receive", family: "inventory", req: () => ({ method: "POST", path: `/purchase-orders/${s.poReceive.id}/receive`, body: { lineItems: [{ purchaseOrderLineItemId: s.poReceive.lineItems[0].id, quantity: 1 }] } }) },
    { action: "cm.purchase_order.close", family: "inventory", req: () => ({ method: "POST", path: `/purchase-orders/${s.poClose.id}/close`, body: {} }) },
    { action: "cm.purchase_order.delete", family: "inventory", req: async () => ({ method: "DELETE", path: `/purchase-orders/${s.poDelete.id}`, body: { expectedVersion: await version("cm__purchase_orders", s.poDelete.id) } }) },
    { action: "cm.location.create", family: "inventory", req: () => ({ method: "POST", path: "/locations", body: { name: uniq("Warehouse"), address: { countryCode: "CA" } } }) },
    { action: "cm.fulfillment_service.create", family: "inventory", req: () => ({ method: "POST", path: "/fulfillment-services", body: { name: uniq("Idem 3PL") } }) },
    // orders and fulfilment
    { action: "cm.order.comment_add", family: "orders", req: () => ({ method: "POST", path: `/orders/${s.order}/comments`, body: { message: uniq("note") } }) },
    { action: "cm.fulfillment.create", family: "orders", req: () => ({ method: "POST", path: `/orders/${s.order}/fulfillments`, body: { trackingNumber: "IDEM1" } }), after: (r) => { s.fulfillment = r.fulfillment; } },
    { action: "cm.fulfillment.cancel", family: "orders", req: () => ({ method: "POST", path: `/fulfillments/${s.fulfillment.id}/cancel`, body: { expectedVersion: s.fulfillment.version } }) },
    { action: "cm.order.close", family: "orders", req: () => ({ method: "POST", path: `/orders/${s.orderC}/close`, body: {} }) },
    { action: "cm.order.open", family: "orders", req: () => ({ method: "POST", path: `/orders/${s.orderC}/open`, body: {} }) },
    { action: "cm.order.revoke_status_links", family: "orders", req: () => ({ method: "POST", path: `/orders/${s.orderC}/status-links/revoke`, body: {} }) },
    { action: "cm.order.cancel", family: "orders", req: () => ({ method: "POST", path: `/orders/${s.orderC}/cancel`, body: { reason: "customer", restock: true, by: "idem" } }) },
    { action: "cm.draft_order.create", family: "orders", req: () => ({ method: "POST", path: "/draft-orders", body: { email: "draft@example.com", lines: [{ variantId: s.variant.id, quantity: 1 }] } }) },
    { action: "cm.checkout.create_session", family: "orders", req: () => ({ method: "POST", path: "/checkout-sessions", body: { lines: [{ variantId: s.variant.id, quantity: 1 }] } }) },
    { action: "cm.order.comment_add", family: "orders", req: () => ({ method: "POST", path: `/orders/${s.orderC}/comments`, body: { message: uniq("comment") } }) },
    { action: "cm.staff_preference.set", family: "admin", req: () => ({ method: "PUT", path: `/preferences/${uniq("views").replace(/-/g, ".")}`, body: { value: [{ name: "x" }] } }) },
    { action: "cm.config.apply", family: "admin", req: () => ({ method: "POST", path: "/config/apply", body: { config: { schema: "archway.commerce.config.v1", schema_version: "1", resources: { brand: { slogan: uniq("Slogan") } } } } }) },
    { action: "cm.key.mint", family: "admin", shownOnce: ["key"], req: () => ({ method: "POST", path: "/keys", body: { kind: "person", role: "staff", display: uniq("Idem key") } }) },
    // returns
    { action: "cm.return.cancel", family: "returns", req: async () => {
      const { return: opened } = await ok("POST", `/orders/${s.orderB}/returns/create`, {
        returnLineItems: [{ lineItemId: s.orderLine, quantity: 1, returnReason: "UNWANTED" }],
      }, 201);
      return { method: "POST", path: `/returns/${opened.id}/cancel`, body: {} };
    } },
    { action: "cm.return.request", family: "returns", req: () => ({ method: "POST", path: `/orders/${s.orderB}/returns`, body: { returnLineItems: [{ lineItemId: s.orderLine, quantity: 1, returnReason: "UNWANTED" }] } }), after: (r) => { s.ret = r.return; } },
    { action: "cm.return.approve", family: "returns", req: () => ({ method: "POST", path: `/returns/${s.ret.id}/approve`, body: {} }), after: (r) => { s.ret = r.return; } },
    { action: "cm.return.receive", family: "returns", req: () => ({ method: "POST", path: `/returns/${s.ret.id}/receive`, body: { expectedVersion: s.ret.version, returnLineItems: [{ returnLineItemId: s.ret.returnLineItems[0].id, quantity: 1 }] } }), after: (r) => { s.ret = r.return; } },
    { action: "cm.return.restock", family: "returns", req: () => ({ method: "POST", path: `/returns/${s.ret.id}/restock`, body: { expectedVersion: s.ret.version, returnLineItems: [{ returnLineItemId: s.ret.returnLineItems[0].id, quantity: 1 }] } }), after: (r) => { s.ret = r.return; } },
    { action: "cm.return.close", family: "returns", req: () => ({ method: "POST", path: `/returns/${s.ret.id}/close`, body: {} }) },
    { action: "cm.return.reopen", family: "returns", req: () => ({ method: "POST", path: `/returns/${s.ret.id}/reopen`, body: {} }) },
    // markets
    { action: "cm.market.create", family: "markets", req: () => ({ method: "POST", path: "/markets", body: { name: uniq("Market"), regions: [{ countryCode: "FR" }], currencySettings: { baseCurrency: "EUR" } } }) },
    { action: "cm.market.backup_region_update", family: "markets", req: async () => ({ method: "PUT", path: "/backup-region", body: { countryCode: "IT", expectedVersion: (await ok("GET", "/backup-region")).version } }) },
    { action: "cm.market.update", family: "markets", req: async () => ({ method: "PATCH", path: `/markets/${s.market.uuid}`, body: { expectedVersion: (await ok("GET", `/markets/${s.market.uuid}`)).market.version, name: uniq("Renamed") } }) },
    { action: "cm.market.set_prices", family: "markets", req: () => ({ method: "PUT", path: `/markets/${s.market.uuid}/prices`, body: { prices: [{ variantId: s.variant.gid, price: { amount: "9.99", currencyCode: "EUR" } }] } }) },
    { action: "cm.market.remove_prices", family: "markets", req: () => ({ method: "POST", path: `/markets/${s.market.uuid}/prices/delete`, body: { variantIds: [s.variant.gid] } }) },
    { action: "cm.market.delete", family: "markets", req: async () => ({ method: "DELETE", path: `/markets/${s.market2.uuid}`, body: { expectedVersion: (await ok("GET", `/markets/${s.market2.uuid}`)).market.version } }) },
    { action: "cm.exchange_rate.set", family: "markets", req: () => ({ method: "PUT", path: "/exchange-rates", body: { quoteCurrency: "EUR", rate: "0.69", source: "idem" } }) },
    // gift cards, customers, subscriptions, webhooks
    { action: "cm.gift_card.issue", family: "giftcards", shownOnce: ["giftCardCode"], req: () => ({ method: "POST", path: "/gift-cards", body: { initialValue: "15.00", note: uniq("note") } }) },
    { action: "cm.gift_card.disable", family: "giftcards", req: () => ({ method: "POST", path: `/gift-cards/${s.giftCard.id}/disable`, body: { expectedVersion: s.giftCard.version } }) },
    { action: "cm.customer_segment.create", family: "customer", req: () => ({
      method: "POST", path: "/customer-segments",
      body: { name: uniq("VIP"), queryAst: { combinator: "all", predicates: [{ field: "tag", op: "has", value: "vip" }] } },
    }), after: (r) => { s.segment = r.segment; } },
    { action: "cm.customer_segment.update", family: "customer", req: () => ({
      method: "PATCH", path: `/customer-segments/${s.segment.id}`, body: { expectedVersion: s.segment.version, description: "VIP shoppers" },
    }), after: (r) => { s.segment = r.segment; } },
    { action: "cm.customer_segment.delete", family: "customer", req: () => ({
      method: "DELETE", path: `/customer-segments/${s.segment.id}`, body: { expectedVersion: s.segment.version },
    }) },
    { action: "cm.report.create", family: "reports", req: () => ({
      method: "POST", path: "/reports/custom",
      body: { name: uniq("Report"), dataset: "sales", spec: { dimensions: ["day"], metrics: ["orders"] } },
    }), after: (r) => { s.report = r.report; } },
    { action: "cm.report.update", family: "reports", req: () => ({
      method: "PATCH", path: `/reports/custom/${s.report.id}`, body: { description: "Orders per day" },
    }), after: (r) => { s.report = r.report; } },
    { action: "cm.report.delete", family: "reports", req: () => ({ method: "DELETE", path: `/reports/custom/${s.report.id}` }) },
    { action: "cm.customer.create", family: "customer", req: () => ({ method: "POST", path: "/customers", body: { email: `${uniq("c")}@example.com`, firstName: "Idem" } }) },
    { action: "cm.customer.address_create", family: "customer", req: () => ({ method: "POST", path: `/customers/${s.customer.id}/addresses`, body: { address: { address1: uniq("1 Idem St"), city: "Lyon", countryCode: "FR" } } }), after: (r) => { s.addressId = r.address.id; } },
    { action: "cm.customer.address_update", family: "customer", req: () => ({ method: "PATCH", path: `/customers/${s.customer.id}/addresses/${s.addressId}`, body: { address: { city: uniq("City") } } }) },
    { action: "cm.customer.address_set_default", family: "customer", req: () => ({ method: "PUT", path: `/customers/${s.customer.id}/default-address`, body: { addressId: s.addressId } }) },
    { action: "cm.customer.address_delete", family: "customer", req: async () => { const extra = await ok("POST", `/customers/${s.customer.id}/addresses`, { address: { address1: uniq("2 Idem St"), city: "Nice", countryCode: "FR" } }, 201); return { method: "DELETE", path: `/customers/${s.customer.id}/addresses/${extra.address.id}` }; } },
    { action: "cm.customer.sms_consent_update", family: "customer", req: async () => { const c = await ok("POST", "/customers", { email: `${uniq("sms")}@example.com`, phone: "+14155550199" }, 201); return { method: "PUT", path: `/customers/${c.id}/sms-marketing-consent`, body: { smsMarketingConsent: { marketingState: "SUBSCRIBED", marketingOptInLevel: "SINGLE_OPT_IN" } } }; } },
    { action: "cm.customer.tax_exemptions_add", family: "customer", req: () => ({ method: "POST", path: `/customers/${s.customer.id}/tax-exemptions`, body: { taxExemptions: ["CA_STATUS_CARD_EXEMPTION"] } }) },
    { action: "cm.customer.tax_exemptions_remove", family: "customer", req: () => ({ method: "DELETE", path: `/customers/${s.customer.id}/tax-exemptions`, body: { taxExemptions: ["CA_STATUS_CARD_EXEMPTION"] } }) },
    { action: "cm.customer.send_invite", family: "customer", req: async () => { const c = await ok("POST", "/customers", { email: `${uniq("inv")}@example.com` }, 201); return { method: "POST", path: `/customers/${c.id}/send-invite`, body: { email: { subject: "Join" } } }; } },
    { action: "cm.customer.merge", family: "customer", req: async () => { const a = await ok("POST", "/customers", { email: `${uniq("ma")}@example.com` }, 201); const b = await ok("POST", "/customers", { email: `${uniq("mb")}@example.com` }, 201); return { method: "POST", path: "/customers/merge", body: { customerOneId: a.id, customerTwoId: b.id } }; } },
    { action: "cm.customer.comment_add", family: "customer", req: () => ({ method: "POST", path: `/customers/${s.customer.id}/comments`, body: { message: "Called about a late parcel" } }) },
    { action: "cm.customer.store_credit_credit", family: "customer", req: () => ({ method: "POST", path: `/customers/${s.customer.id}/store-credit/credit`, body: { creditAmount: { amount: "12.50" } } }) },
    { action: "cm.customer.store_credit_debit", family: "customer", req: async () => { await ok("POST", `/customers/${s.customer.id}/store-credit/credit`, { creditAmount: { amount: "30.00" } }, 200); return { method: "POST", path: `/customers/${s.customer.id}/store-credit/debit`, body: { debitAmount: { amount: "5.00" } } }; } },
    { action: "cm.customer.contact", family: "customer", req: () => ({ method: "POST", path: `/customers/${s.customer.id}/contact`, body: { subject: uniq("Hello"), message: "We have news" } }) },
    { action: "cm.customer.request_payment_method_update", family: "customer", req: async () => {
      const c = await ok("POST", "/customers", { email: `${uniq("pmu")}@example.com` }, 201);
      await w.t.pool.query(`insert into base.cm__customer_payment_methods (org_id, id, customer_id, stripe_payment_method_id, stripe_customer_id, brand, last4, exp_month, exp_year, created_at, updated_at)
        values ($1, $2, $3, $4, $5, 'Visa', '4242', 3, 2031, now(), now())`, [w.shop.orgId, randomUUID(), c.id, uniq("pm_idem"), uniq("cus_idem")]);
      return { method: "POST", path: `/customers/${c.id}/payment-methods/request-update`, body: {} };
    } },
    { action: "cm.order.send_status_link", family: "orders", req: async () => ({ method: "POST", path: `/orders/${await orderId(s.orderB)}/send-status-link`, body: {} }) },
    { action: "cm.order.send_payment_reminder", family: "orders", req: async () => {
      const id = await orderId(s.orderB);
      await w.t.pool.query("update base.cm__orders set financial_status = 'pending', captured_minor = 0 where org_id = $1 and id = $2", [w.shop.orgId, id]);
      return { method: "POST", path: `/orders/${id}/send-payment-reminder`, body: {} };
    } },
    { action: "cm.email.suppression_remove", family: "admin", req: async () => {
      const hash = suppressionHash(w.shop.orgId, `${uniq("gone")}@example.com`);
      await w.t.pool.query("insert into base.cm__email_suppressions (org_id, email_hash, reason, provider) values ($1, $2, 'manual', 'admin')", [w.shop.orgId, hash]);
      return { method: "DELETE", path: `/email/suppressions/${hash}` };
    } },
    { action: "cm.customers.record_marketing_consent", family: "customer", req: () => ({ method: "POST", path: `/customers/${s.customer.id}/marketing-consent`, body: { state: "subscribed", source: "admin" } }) },
    { action: "cm.selling_plan_group.create", family: "subscriptions", req: () => ({ method: "POST", path: "/selling-plan-groups", body: GROUP_BODY(s.product.productId) }) },
    // No Stripe call: the owner gives a shop-owned contract (seeded here, no checkout needed) to an app of the shop.
    { action: "cm.subscription.assign_app", family: "subscriptions", req: async () => {
      const app = await withTx(w.t.db, (tx) => createShopApp(tx, w.shop.orgId, { title: uniq("Owner app"), kind: "custom", scopes: ["write_own_subscription_contracts"] }, "test"));
      const contractId = randomUUID();
      const route = await registerBillingRoute(w.t.db, w.shop.orgId);
      await w.t.pool.query(`insert into base.cm__subscription_contracts (org_id, id, legacy_id, customer_id, status, currency, stripe_subscription_id,
          billing_interval, billing_interval_count, delivery_interval, delivery_interval_count, lines, payment_provider, provider_account_id, merchant_account_id)
        values ($1, $2, 990212, $3, 'active', 'CAD', 'sub_idem_assign_app', 'WEEK', 1, 'WEEK', 1, '[]', 'stripe', $4, $5)`, [w.shop.orgId, contractId, s.customer.id, route.providerAccountId, route.merchantAccountId]);
      return { method: "POST", path: `/subscription-contracts/${contractId}/app`, body: { appId: app.id } };
    } },
    { action: "cm.webhook.subscribe", family: "events", req: () => ({ method: "POST", path: "/webhooks", body: { topic: "orders/create", webhookSubscription: { callbackUrl: `https://app.example.com/${uniq("hook")}` } } }) },
    { action: "cm.shop.details_update", family: "shop", req: () => ({ method: "PATCH", path: "/shop/details", body: { name: uniq("Shop") } }) },
    // functions: minimal valid Wasm module `(module (memory (export "memory") 1) (func (export "_start")))`
    {
      action: "cm.function.install",
      family: "functions",
      req: () => ({
        method: "POST",
        path: "/functions",
        body: {
          handle: uniq("idem-fn"),
          title: "Idem discount function",
          inputQuery: "query { cart { lines { id } } }",
          wasmBase64: Buffer.from([
            0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
            1, 4, 1, 0x60, 0, 0,
            3, 2, 1, 0,
            5, 3, 1, 0, 1,
            7, 19, 2, 6, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 2, 0, 6, 0x5f, 0x73, 0x74, 0x61, 0x72, 0x74, 0, 0,
            10, 4, 1, 2, 0, 0x0b,
          ]).toString("base64"),
        },
      }),
      after: (r) => { s.fn = r; },
    },
    {
      action: "cm.function.enable",
      family: "functions",
      req: () => ({ method: "POST", path: `/functions/${s.fn.id}/enable`, body: { expectedVersion: s.fn.version } }),
      after: (r) => { s.fn = r; },
    },
    {
      action: "cm.function.disable",
      family: "functions",
      req: () => ({ method: "POST", path: `/functions/${s.fn.id}/disable`, body: { expectedVersion: s.fn.version } }),
      after: (r) => { s.fn = r; },
    },
    {
      action: "cm.function.delete",
      family: "functions",
      req: () => ({ method: "DELETE", path: `/functions/${s.fn.id}?expectedVersion=${s.fn.version}` }),
    },
    // notifications
    { action: "cm.notification.update", family: "notifications", req: () => ({ method: "PATCH", path: "/notifications/order_confirmation", body: { subject: `Order {{ name }} ${uniq("ntf")}` } }) },
    { action: "cm.notification.revert", family: "notifications", req: () => ({ method: "POST", path: "/notifications/order_confirmation/revert", body: {} }) },
    // locations, collections and products. Making a default changes where stock is set, so it is last.
    { action: "cm.location.activate", family: "inventory", req: async () => {
      const dormant = (await ok("POST", "/locations", { name: uniq("Dormant"), address: { countryCode: "CA" } }, 201)).location;
      await ok("POST", `/locations/${dormant.id}/deactivate`, {});
      return { method: "POST", path: `/locations/${dormant.id}/activate`, body: {} };
    } },
    { action: "cm.collection.reorder_products", family: "catalog", req: async () => {
      const made = await ok("POST", "/collections", { title: uniq("Reorder"), handle: uniq("idem-ro") }, 201);
      const second = await ok("POST", "/products", { title: uniq("Second"), handle: uniq("idem-second") }, 201);
      const first = await ok("PUT", `/collections/${made.id}/products/${s.product.productId}`, { expectedVersion: made.version });
      const both = await ok("PUT", `/collections/${made.id}/products/${second.id}`, { expectedVersion: first.version });
      return { method: "POST", path: `/collections/${made.id}/reorder`, body: { expectedVersion: both.version, moves: [{ id: second.id, newPosition: 0 }] } };
    } },
    { action: "cm.product.duplicate", family: "catalog", req: () => ({ method: "POST", path: `/products/${s.product.productId}/duplicate`, body: { newTitle: uniq("Copy") } }) },
    { action: "cm.location.set_default", family: "inventory", req: async () => {
      const next = (await ok("POST", "/locations", { name: uniq("Default"), address: { countryCode: "CA" } }, 201)).location;
      return { method: "POST", path: `/locations/${next.id}/make-default`, body: {} };
    } },
  ];

  const covered = new Set<string>();
  const retriedRefused = new Set<string>(); // none now: kept so the guard test below still reads
  for (const c of cases) {
    test(`${c.family}: ${c.action} sent twice with one Idempotency-Key is one write`, async () => {
      const spec = await c.req(s);
      const key = `idem-${c.action}-${Math.random().toString(36).slice(2)}`;
      const before = await snapshot();
      const first = await call(spec.method, spec.path, spec.body, { "idempotency-key": key });
      assert.ok(first.status >= 200 && first.status < 300, `${c.action} first call: ${first.status}`);
      c.after?.(first.json, s);
      const afterFirst = await snapshot();
      const wrote = diff(before, afterFirst);
      assert.ok(Object.keys(wrote).length > 1, `the first call changed nothing but the ledger: ${JSON.stringify(wrote)}`);

      const second = await call(spec.method, spec.path, spec.body, { "idempotency-key": key });
      assert.deepEqual(diff(afterFirst, await snapshot()), {}, "no row anywhere changed on the replay");
      if (c.retryIs409) {
        assert.equal(second.status, 409, "GAP: the retry is refused by the route's own state check, with no write");
        retriedRefused.add(c.action);
        return;
      }
      assert.equal(second.status, first.status);
      const receipt = { ...first.json };
      for (const field of c.shownOnce ?? []) {
        assert.ok(receipt[field], `${field} is shown to the first caller`);
        assert.ok(!(field in second.json), `${field} must not appear in the replay`);
        delete receipt[field];
      }
      assert.deepEqual(second.json, receipt, "a replay answers with the first receipt");
      const { rows } = await w.t.pool.query("select action from base.cm__gov_requests where org_id = $1 and id = $2", [w.shop.orgId, first.request]);
      assert.equal(rows[0]?.action, c.action, "the ledger recorded the action under test");
      assert.equal(second.request, first.request, "and names the same governance request");
      covered.add(c.action);
    });
  }

  test("CONC-08: a retry of a price change after success is the first answer, but the same key with another price is still refused", async () => {
    const made = await ok("POST", `/products/${s.product.productId}/variants`, { priceMinor: 1300, options: [{ name: "Title", value: uniq("conc8") }] }, 201);
    const row = (await w.t.pool.query("select id, version from base.cm__variants where org_id = $1 and id = $2", [w.shop.orgId, made.id ?? made.variant?.id])).rows[0];
    const key = `conc8-${Math.random().toString(36).slice(2)}`;
    const body = { priceMinor: 1777, expectedVersion: row.version };
    const first = await call("PATCH", `/variants/${row.id}`, body, { "idempotency-key": key });
    assert.equal(first.status, 200, first.text);
    const again = await call("PATCH", `/variants/${row.id}`, body, { "idempotency-key": key });
    assert.deepEqual([again.status, again.request], [200, first.request]);
    const other = await call("PATCH", `/variants/${row.id}`, { ...body, priceMinor: 1888 }, { "idempotency-key": key });
    assert.equal(other.status, 409, "another price under the same key is not the same request");
    assert.equal(Number((await w.t.pool.query("select price_minor from base.cm__variants where id = $1", [row.id])).rows[0].price_minor), 1777);
  });

  test("payment routing writes replay their receipts and conflict on a fresh key", async () => {
    const path = "/payments/routing-rules";
    const { orgId } = w.shop;
    const target = async (paymentProvider: "braintree" | "paypal") => {
      const ref = randomUUID();
      const account = await registerPaymentAccount(w.t.db, orgId, { paymentProvider, merchantRef: ref, live: false, accepting: true });
      const merchant = await registerMerchantAccount(w.t.db, orgId, { providerAccountId: account.id, externalRef: ref });
      return { paymentProvider, providerAccountId: account.id, merchantAccountId: merchant.id };
    };
    const primary = await target("braintree");
    const fallback = await target("paypal");
    const body = { priority: 2, name: "USD checkout", currency: "USD", minTotalMinor: "9007199254740993", onInactiveTarget: "refuse", ...primary, fallbacks: [fallback] };
    const staff = await createKey(w.t.db, { orgId, kind: "person", role: "staff", display: "Routing staff" });
    const agent = await createKey(w.t.db, { orgId, kind: "agent", onBehalfOf: staff.id, display: "Routing agent" });
    const headers = { authorization: `Bearer ${agent.key}` };
    assert.equal((await call("GET", path, undefined, headers)).status, 403);
    assert.equal((await call("GET", "/payments/acceptance", undefined, headers)).status, 403);
    assert.equal((await call("POST", path, body, headers)).status, 403);
    await ok("POST", path, { ...body, fallbacks: [primary] }, 400);
    await ok("POST", path, { ...body, fallbacks: [{ ...fallback, merchantAccountId: randomUUID() }] }, 409);
    assert.deepEqual((await ok("GET", path)).rules, []);

    const replay = async (action: keyof typeof ACTIONS, route: string, input: Json, status: number) => {
      const key = { "idempotency-key": randomUUID() };
      const first = await call("POST", route, input, key);
      assert.equal(first.status, status, first.text);
      const before = await snapshot();
      const again = await call("POST", route, input, key);
      assert.deepEqual(diff(before, await snapshot()), {});
      assert.equal(again.status, status);
      assert.equal(again.request, first.request);
      assert.deepEqual(again.json, first.json);
      const { rows } = await w.t.pool.query("select action from base.cm__gov_requests where org_id = $1 and id = $2", [orgId, first.request]);
      assert.equal(rows[0]?.action, action);
      assert.equal((await call("POST", route, input, { "idempotency-key": randomUUID() })).status, 409);
      covered.add(action);
      return first.json.id;
    };
    const id = await replay("cm.payments.create_routing_rule", path, body, 201);
    const { rules } = await ok("GET", path);
    assert.equal(rules.length, 1);
    assert.equal(rules[0].minTotalMinor, body.minTotalMinor);
    assert.equal(rules[0].fallbacks[0].merchantAccountId, fallback.merchantAccountId);
    const retire = `${path}/${id}/retire`;
    assert.equal((await call("POST", retire, {}, headers)).status, 403);
    assert.equal(await replay("cm.payments.retire_routing_rule", retire, {}, 200), id);
    assert.ok((await ok("GET", path)).rules[0].retiredAt);

    await w.t.pool.query(`insert into base.cm__provider_balance_transactions
      (org_id, payment_provider, provider_account_id, merchant_account_id, provider_balance_txn_id, provider_type,
       gross_minor, fee_minor, net_minor, currency, status, provider_created_at, livemode)
      select $1, 'braintree', $2, $3, d::text || kind, kind, 1000, fee, net, 'USD', 'available', d, false
      from (values (timestamptz '2026-01-01 UTC'), (timestamptz '2026-01-02 UTC')) t(d)
      cross join (values ('sale', 29, 971), ('refund', 0, 1000), ('payout', 0, 1000), ('dispute', 0, 1000)) b(kind, fee, net)`, [orgId, primary.providerAccountId, primary.merchantAccountId]);
    const report = await ok("GET", "/payments/acceptance");
    const offset = report.rows.findIndex((r: Json) => r.merchantAccountId === primary.merchantAccountId);
    assert.ok(offset >= 0);
    const page = await ok("GET", `/payments/acceptance?limit=1&offset=${offset}`);
    assert.equal(page.nextOffset, offset + 1);
    assert.equal(page.rows.length, 1);
    assert.equal(page.rows[0].day, "2026-01-02");
    assert.equal(page.rows[0].effectiveFeeBps, 290);
    assert.equal(page.rows[0].acceptanceRateBps, null);
    await ok("GET", "/payments/acceptance?limit=0", undefined, 400);
  });

  test("every governed action is replayed above or named with the reason it is not", () => {
    const missing = Object.keys(ACTIONS).filter((a) => !covered.has(a) && !retriedRefused.has(a) && !(a in NOT_COVERED));
    assert.deepEqual(missing, [], `new actions with no replay case and no reason: ${missing.join(", ")}`);
    const stale = Object.keys(NOT_COVERED).filter((a) => covered.has(a) || retriedRefused.has(a) || !(a in ACTIONS));
    assert.deepEqual(stale, [], "an action is listed as not covered but is covered, or no longer exists");
  });

  test("the same key with other parameters is refused, on different routes, and nothing is written", async () => {
    const pairs: [string, string, Json, Json][] = [
      ["POST", "/products", { title: "A", handle: uniq("same-a") }, { title: "B", handle: uniq("same-b") }],
      ["POST", "/inventory/adjustments", { reason: "correction", name: "available", changes: [{ delta: 1, inventoryItemId: s.variant.id, locationId: w.shop.locationId }] }, { reason: "correction", name: "available", changes: [{ delta: 2, inventoryItemId: s.variant.id, locationId: w.shop.locationId }] }],
      ["POST", "/gift-cards", { initialValue: "5" }, { initialValue: "500" }],
    ];
    for (const [method, path, one, other] of pairs) {
      const key = `conflict-${Math.random().toString(36).slice(2)}`;
      assert.ok((await call(method, path, one, { "idempotency-key": key })).status < 300);
      const before = await snapshot();
      const refused = await call(method, path, other, { "idempotency-key": key });
      assert.equal(refused.status, 409, path);
      assert.equal(refused.json.code, "idempotency_conflict", path);
      assert.deepEqual(diff(before, await snapshot()), {}, path);
    }
    const reordered = { handle: uniq("order"), title: "Same" };
    const key = `reorder-${Math.random().toString(36).slice(2)}`;
    const first = await call("POST", "/products", reordered, { "idempotency-key": key });
    const second = await call("POST", "/products", JSON.stringify({ title: "Same", handle: reordered.handle }), { "idempotency-key": key });
    assert.deepEqual([first.status, second.status, second.json.id === first.json.id], [201, 201, true], "key order inside the body does not matter");
  });

  test("a malformed or oversized Idempotency-Key is a 400 and writes nothing", async () => {
    const before = await snapshot();
    for (const key of ["has space", "x".repeat(201), "tab\there"]) {
      const r = await call("POST", "/products", { title: "No", handle: uniq("no") }, { "idempotency-key": key });
      assert.equal(r.status, 400, key);
      assert.equal(r.json.code, "bad_idempotency_key");
    }
    assert.deepEqual(diff(before, await snapshot()), {});
  });

  test("five identical writes at the same moment with one key make one product and answer alike", async () => {
    const handle = uniq("race");
    const key = `race-${Math.random().toString(36).slice(2)}`;
    const results = await Promise.all(Array.from({ length: 5 }, () => call("POST", "/products", { title: "Race", handle }, { "idempotency-key": key })));
    const statuses = results.map((r) => r.status);
    assert.ok(statuses.every((st) => st === 201 || st === 409), JSON.stringify(statuses));
    assert.ok(statuses.includes(201));
    const made = results.filter((r) => r.status === 201);
    assert.ok(made.every((r) => r.json.id === made[0].json.id), "every success is the same product");
    assert.equal((await w.t.pool.query("select count(*)::int as n from base.cm__products where org_id = $1 and handle = $2", [w.shop.orgId, handle])).rows[0].n, 1);
    assert.equal(new Set(results.map((r) => r.request).filter(Boolean)).size, 1, "one governance request");
    assert.ok(results.every((r) => r.status !== 409 || r.json.error === "in_progress"), "a loser is told the request is running, not a 500");
  });

  test("two different writes for one handle at the same moment: one wins and the other is a 409, never a 500", async () => {
    const handle = uniq("dup");
    const results = await Promise.all([1, 2, 3].map((i) => call("POST", "/products", { title: `Dup ${i}`, handle })));
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409]);
  });

  test("a stale expectedVersion is a 409 on every versioned write, and nothing changes", async () => {
    const stale = 999;
    const stales: [string, string, Json][] = [
      ["PATCH", `/products/${s.product.productId}`, { title: "Stale", expectedVersion: stale }],
      ["PATCH", `/variants/${s.variant.id}`, { sku: "STALE", expectedVersion: stale }],
      ["PATCH", `/variants/${s.variant.id}`, { priceMinor: 1, expectedVersion: stale }],
      ["PUT", `/variants/${s.variant.id}/stock`, { onHand: 1, reason: "correction", expectedVersion: stale }],
      ["PATCH", `/collections/${s.collection.id}`, { title: "Stale", expectedVersion: stale }],
      ["PATCH", `/inventory/transfers/${s.transfer.id}`, { note: "stale", expectedVersion: stale }],
      ["PATCH", `/purchase-orders/${s.poUpdate.id}`, { note: "stale", expectedVersion: stale }],
      ["DELETE", `/purchase-orders/${s.poStale.id}`, { expectedVersion: stale }],
      ["PATCH", `/orders/${s.orderB}`, { note: "stale", expectedVersion: stale }],
      ["POST", `/returns/${s.ret?.id ?? "00000000-0000-4000-8000-000000000001"}/receive`, { expectedVersion: stale, returnLineItems: [] }],
    ];
    for (const [method, path, body] of stales) {
      const before = await snapshot();
      const r = await call(method, path, body);
      assert.ok([409, 400, 404].includes(r.status), `${method} ${path}: ${r.status} ${r.text}`);
      if (!path.includes("/returns/") && !path.includes("/orders/")) assert.equal(r.status, 409, `${method} ${path}: ${r.text}`);
      assert.deepEqual(domain(diff(before, await snapshot())), {}, `${method} ${path} wrote something`);
    }
  });

  test("a body that is not JSON, not an object, or empty is a 4xx and writes nothing", async () => {
    const before = await snapshot();
    const bodies: [string, string][] = [["{not json", "broken"], ["[1,2]", "array"], ["null", "null"], ['"text"', "string"], ["{", "open brace"], ["", "empty"], ["\u0000\u0001", "control bytes"]];
    for (const [body, label] of bodies) {
      const r = await call("POST", "/products", body);
      assert.ok(r.status >= 400 && r.status < 500, `${label}: ${r.status} ${r.text}`);
    }
    for (const path of ["/inventory/adjustments", "/gift-cards", "/discounts", "/draft-orders", "/customers"]) {
      const r = await call("POST", path, "{nope");
      assert.equal(r.status, 400, path);
    }
    assert.deepEqual(domain(diff(before, await snapshot())), {}, "a refused request leaves a ledger entry, and no domain row");
  });

  test("CONC-24 an admin write over 10 MiB, and a Stripe webhook over 1 MiB, are refused with a 413 before the body is parsed or held whole", async () => {
    const big = "x".repeat(11 * 1024 * 1024);
    const r = await call("POST", "/products", { title: big, handle: uniq("huge") });
    assert.equal(r.status, 413);
    assert.match(r.text, /too large/i);
    const ok = await call("POST", "/products", { title: "x".repeat(3 * 1024 * 1024), handle: uniq("three") });
    assert.notEqual(ok.status, 413, "3 MiB is under the cap and is judged by its content");
    const wide = await call("POST", "/products", `{"title":"t","handle":"${uniq("w")}","extra":${JSON.stringify(Array.from({ length: 20000 }, (_, i) => i))}}`);
    assert.ok(wide.status < 500, String(wide.status));
    const before = await snapshot();
    const hook = (body: string, headers: Record<string, string> = {}) => w.checkout.request(`/webhooks/stripe/${w.shop.orgId}`, { method: "POST", body, headers: { "stripe-signature": signPayload(body, WEBHOOK_SECRET), "content-type": "application/json", ...headers } });
    const padded = JSON.stringify({ id: "evt_big", type: "ping", pad: "x".repeat(1024 * 1024 + 1) });
    assert.equal((await hook(padded)).status, 413, "a signed body over the cap is refused");
    assert.equal((await hook("{}", { "content-length": String(2 * 1024 * 1024) })).status, 413, "a declared length over the cap is refused without reading");
    assert.deepEqual(diff(before, await snapshot()), {}, "the refused webhooks stored nothing");
  });

  test("a Stripe webhook whose signed body is not JSON, or whose signature is for another body, is a 400 and stores nothing", async () => {
    const before = await snapshot();
    const post = (body: string, signature?: string) => w.checkout.request(`/webhooks/stripe/${w.shop.orgId}`, { method: "POST", body, headers: { "stripe-signature": signature ?? signPayload(body, WEBHOOK_SECRET), "content-type": "application/json" } });
    assert.equal((await post("{broken")).status, 400);
    assert.equal((await post("")).status, 400);
    assert.equal((await post("[]")).status, 400);
    assert.equal((await post('{"id":"evt_x"}', signPayload("another body", WEBHOOK_SECRET))).status, 400);
    assert.equal((await post('{"id":"evt_x"}', "t=1,v1=00")).status, 400);
    assert.deepEqual(diff(before, await snapshot()), {});
  });

  test("the storefront outbox: a row that keeps failing is tried 12 times with growing waits, then left with its last error and never claimed again", async () => {
    await w.t.pool.query("delete from base.cm__outbox");
    const id = crypto.randomUUID();
    await w.t.pool.query("insert into base.cm__outbox (org_id, id, topic, payload) values ($1, $2, 'pages/create', '{\"id\":1}')", [w.shop.orgId, id]);
    const config = { url: "https://storefront.invalid/hook", secret: "s", shopDomain: "x.test", onlyOrgId: w.shop.orgId };
    let sent = 0;
    const failing = (async () => { sent++; return new Response("boom", { status: 500 }); }) as typeof fetch;
    let now = new Date(Date.now() + 1000);
    const waits: number[] = [];
    for (let attempt = 1; attempt <= 14; attempt++) {
      const result = await deliverOutbox(w.t.db, config, { now, fetch: failing });
      const [row] = (await w.t.pool.query("select attempts, next_attempt_at, last_error, delivered_at from base.cm__outbox where id = $1", [id])).rows;
      if (attempt <= 12) {
        assert.equal(result.claimed, 1, `attempt ${attempt}`);
        assert.equal(row.attempts, attempt);
        waits.push(row.next_attempt_at.getTime() - now.getTime());
        now = new Date(row.next_attempt_at.getTime() + 1);
      } else assert.equal(result.claimed, 0, "past the cap nothing is claimed");
      assert.equal(row.delivered_at, null);
    }
    assert.equal(sent, 12);
    assert.deepEqual(waits.slice(0, 4), [backoffMs(1), backoffMs(2), backoffMs(3), backoffMs(4)]);
    assert.equal(waits.at(-1), 60 * 60_000, "the wait stops growing at one hour");
    assert.match((await w.t.pool.query("select last_error from base.cm__outbox where id = $1", [id])).rows[0].last_error, /HTTP 500/);
  });

  test("the storefront outbox: a row is delivered once even when two deliverers run at the same moment, and a retry after a failure delivers it once", async () => {
    await w.t.pool.query("delete from base.cm__outbox");
    const id = crypto.randomUUID();
    await w.t.pool.query("insert into base.cm__outbox (org_id, id, topic, payload) values ($1, $2, 'pages/update', '{\"id\":2}')", [w.shop.orgId, id]);
    const config = { url: "https://storefront.invalid/hook", secret: "s", shopDomain: "x.test", onlyOrgId: w.shop.orgId };
    const bodies: string[] = [];
    let healthy = false;
    const flaky = (async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return healthy ? new Response("{}", { status: 200 }) : new Response("down", { status: 503 });
    }) as unknown as typeof fetch;
    const t0 = new Date(Date.now() + 1000);
    await deliverOutbox(w.t.db, config, { now: t0, fetch: flaky });
    healthy = true;
    const t1 = new Date(t0.getTime() + backoffMs(1) + 1);
    const runs = await Promise.all([deliverOutbox(w.t.db, config, { now: t1, fetch: flaky }), deliverOutbox(w.t.db, config, { now: t1, fetch: flaky })]);
    assert.equal(runs.reduce((n, r) => n + r.delivered, 0), 1);
    assert.equal(bodies.length, 2, "one failed attempt and one delivery");
    assert.notEqual((await w.t.pool.query("select delivered_at from base.cm__outbox where id = $1", [id])).rows[0].delivered_at, null);
  });
});
