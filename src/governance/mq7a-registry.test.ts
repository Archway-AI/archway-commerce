// The final sets of governed actions, policy levels, manifest entries, executors, routes and outbox topics, and how they hold together. A lane that
// adds or drops one changes the counts pinned here, and each merged lane's own names are listed so none is lost by a later merge.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Hono } from "hono";
import { testDatabase } from "../checkout/test-support.ts";
import { EVENT_CATALOGUE } from "../events/catalogue.ts";
import { ACTION_ENTRIES, actionPath } from "../events/manifest.ts";
import { createApp, createShopApp, opsDepsFromEnv } from "../server.ts";
import { ACTIONS } from "./actions.ts";
import { buildExecutors } from "./executors.ts";
import { DEFAULT_RULES } from "./policy.ts";

/** What the five lanes added to m1/v1 (732eb36). m1/v1's own actions and topics are all still here. */
const MQ6_ACTIONS = [
  "cm.article.delete", "cm.article.publish", "cm.article.unpublish", "cm.article.update", "cm.blog.delete", "cm.blog.publish", "cm.blog.unpublish",
  "cm.blog.update", "cm.content.preview", "cm.exchange_rate.refresh", "cm.exchange_rate.set", "cm.gift_card.import", "cm.import.start",
  "cm.import.upsert_record", "cm.key.mint", "cm.key.revoke", "cm.market.create", "cm.market.delete", "cm.market.remove_prices", "cm.market.set_prices",
  "cm.market.update", "cm.order_edit.add_custom_item", "cm.order_edit.add_discount", "cm.order_edit.add_variant", "cm.order_edit.begin",
  "cm.order_edit.commit", "cm.order_edit.discard", "cm.order_edit.mark_paid", "cm.order_edit.remove_discount", "cm.order_edit.send_payment_link",
  "cm.order_edit.set_quantity", "cm.order.assess_risk", "cm.order.bulk_status", "cm.page.delete", "cm.product_options.set", "cm.product.bulk_status", "cm.product.bulk_edit",
  "cm.shop.set_risk_policy", "cm.staff_preference.delete", "cm.staff_preference.set", "cm.tags.bulk_update",
];
/** TAXCALC added recalculation; TAXCALC5 added a person's clearing of a line's tax review, with its topic. */
const TAXCALC_ACTIONS = ["cm.order_edit.recalculate_tax", "cm.order.clear_line_tax_review"];
const TAXCALC_TOPICS = ["orders/line_tax_review_cleared"];
const MQ6_TOPICS = [
  "articles/delete", "blogs/delete", "blogs/update", "content/preview", "exchange_rates/update", "imports/complete", "imports/fail", "imports/progress",
  "imports/queue", "imports/start", "keys/mint", "keys/revoke", "markets/create", "markets/delete", "markets/update", "orders/risk_assessment_changed",
  "pages/delete", "staff_preferences/delete", "staff_preferences/set", "taxonomy_categories/create",
];

/** BASE0B (VBASE0 HIGH 1) added one action and its topic: an owner ends a request that Base holds, here. */
const BASE0B_ACTIONS = ["cm.approval.close"];
const BASE0B_TOPICS = ["approvals/close"];
const BASE0F_ACTIONS = ["cm.approval.release_refund_reservation"];
const BASE0F_TOPICS = ["approvals/refund_reservation_release"];
// Saved cards (phase 1b) and challenged billing attempts (phase 4).
// Phase 2: a subscription contract's draft is opened, edited and committed. Phase 3: its next billing date is set.
const CORESUB1_ACTIONS = ["cm.subscription.draft_commit", "cm.subscription.draft_edit", "cm.subscription.draft_open", "cm.subscription.set_next_billing_date"];
/** A skipped billing cycle is given back; a new contract is made, through a draft or in one call; a billing cycle is billed. */
const CORESUB3_ACTIONS = ["cm.subscription.fail", "cm.subscription.select_delivery", "cm.subscription.unskip", "cm.subscription.create", "cm.subscription.atomic_create", "cm.subscription.billing_attempt_create"];
/** GR-19 (db/0846, db/0847): the platform's first-party apps, registered once and installed on many shops. No topic of their own. */
const PLATFORM_APP_ACTIONS = ["cm.platform_app.create", "cm.platform_app.update", "cm.platform_app.rotate_secret", "cm.platform_app.disable", "cm.platform_app.install", "cm.platform_app.uninstall"];
/** C2.4C (db/0849, db/0850): Console store bindings and per-shop data encryption keys, the platform credential's. One topic each. */
const C24C_ACTIONS = ["cm.shop.console_bind", "cm.shop.console_unbind", "cm.shop.key_rotate", "cm.shop.keys_destroy"];
const C24C_TOPICS = ["shop/console_bind", "shop/console_unbind", "shop/key_rotate", "shop/keys_destroy"];
/** D2 (db/0868): an owner sets a staff key's permission mode and resource scopes. One topic. */
const D2_ACTIONS = ["cm.key.access_set"];
const D2_TOPICS = ["keys/access_set"];
/** SUB-APP-OWNERSHIP1 (db/0807): an owner chooses which app owns a subscription contract. */
const SUBAPP1_ACTIONS = ["cm.subscription.assign_app"];
/** BULKCODE1: a code discount's codes, added in bulk and deleted by id. */
/** The events the bulk code actions queue: Shopify's discounts/redeemcode_added and _removed. */
const INVENTORY_SHIPMENT_ACTIONS = ["cm.inventory_shipment.update", "cm.inventory_shipment.delete", "cm.inventory_shipment.create_in_transit", "cm.inventory_shipment.create", "cm.inventory_shipment.ship", "cm.inventory_shipment.receive"];
const INVENTORY_SHIPMENT_TOPICS = ["inventory_shipments/delete", "inventory_shipments/create", "inventory_shipments/update", "inventory_shipments/receive"];
const REDEEM_CODE_TOPICS = ["discounts/redeemcode_added", "discounts/redeemcode_removed"];
const BULKCODE1_ACTIONS = ["cm.discount.redeem_codes_add", "cm.discount.redeem_codes_delete"];
const THEME_ACTIONS = ["cm.checkout.theme_set", "cm.checkout.blocks_set"];
/** Custom pixels and the GTM pixel, owner-only. */
const PIXEL_ACTIONS = ["cm.pixel.create", "cm.pixel.update", "cm.pixel.connect", "cm.pixel.disconnect", "cm.pixel.delete"];
/** Search merchandising (db/0891): synonym groups and boost rules. */
const SEARCH_ACTIONS = ["cm.search.synonym_create", "cm.search.synonym_update", "cm.search.synonym_delete", "cm.search.boost_upsert", "cm.search.boost_delete"];
/** CHECKOUT-LINKS1 (db/0813): named checkout links served at /buy/<slug>. */
const CHECKOUT_LINKS_ACTIONS = ["cm.checkout_link.create", "cm.checkout_link.update", "cm.checkout_link.delete"];
const CORESUB1_TOPICS = ["customer_payment_methods/create", "customer_payment_methods/revoke", "customer_payment_methods/update", "subscription_billing_attempts/challenged"];
/** RECON1 added one action and no topic: an owner runs the Payments check now. RECON2 added a second: an owner dismisses a finding. A finding is a record of Stripe and the orders, not a thing an app subscribes to. */
/** db/0884: the notifications a person or a customer action asks for one at a time (src/email/topics.ts TRIGGERED_TOPICS). */
const NOTIFICATION_TRIGGER_TOPICS = ["orders/link_sent", "orders/payment_reminder", "gift_cards/receipt", "customers/contacted", "customers/email_changed", "customers/marketing_confirmed", "customer_payment_methods/update_requested"];
const RECON1_ACTIONS = ["cm.reconcile.run", "cm.reconcile.dismiss"];
/** SHIPPING-S2B: Shopify 2026-10 FulfillmentService and its fulfillment request lifecycle. A service's location queues locations/create, update and deactivate. */
const S2B_ACTIONS = [
  "cm.fulfillment_service.create", "cm.fulfillment_service.update", "cm.fulfillment_service.delete",
  "cm.fulfillment_order.submit_request", "cm.fulfillment_order.accept_request", "cm.fulfillment_order.reject_request",
  "cm.fulfillment_order.submit_cancellation_request", "cm.fulfillment_order.accept_cancellation_request", "cm.fulfillment_order.reject_cancellation_request", "cm.fulfillment_order.close",
];
/** SHIPPING-S3B1: shipping profiles (Shopify DeliveryProfile) and packages, db/0831. No topic: Shopify has none for either. */
const S3B1_ACTIONS = [
  "cm.shipping_profile.create", "cm.shipping_profile.update", "cm.shipping_profile.delete", "cm.shipping_profile.set_products",
  "cm.package.create", "cm.package.update", "cm.package.delete",
];
/** SHIPPING-S3B2: shipping labels, db/0833. Outbound tracking reaches its fulfilment as fulfillments/update. */
const S3B2_ACTIONS = ["cm.shipping_label.buy", "cm.shipping_label.void", "cm.shipping_label.record_adjustment"];
/** Archway Shipping, managed mode (db/0870): enable and disable the shop's managed label account. */
const MERCHANT_BATCH_ACTIONS = ["cm.file.batch", "cm.redirect.bulk_delete", "cm.saved_search.manage", "cm.draft_order.bulk", "cm.discount.bulk", "cm.selling_plan_group.set_membership"];
const PROFILE_AND_OPTION_ACTIONS = ["cm.product_options.edit", "cm.inventory.toggle_activation", "cm.inventory.transfer_ready", "cm.shipping_profile.configure"];
const CATALOG_BATCH_ACTIONS = ["cm.product_media.reorder", "cm.variant.append_media", "cm.variant.detach_media", "cm.variant.bulk_create", "cm.variant.bulk_delete", "cm.variant.bulk_reorder", "cm.collection.duplicate"];
const BACKUP_ACTIONS = ["cm.backup.create", "cm.backup.schedule_set"];
const DIGITAL_ACTIONS = ["cm.digital_asset.attach", "cm.digital_asset.delete", "cm.digital_grant.revoke", "cm.digital_grant.reissue"];
const BULK_OPERATION_ACTIONS = ["cm.bulk_operation.run_query", "cm.bulk_operation.run_mutation", "cm.bulk_operation.cancel", "cm.staged_upload.create"];
/** db/0885 adds the wallet funding action and the three self-serve domain actions (all owner-only, level 1). */
const MANAGED_SHIPPING_ACTIONS = ["cm.shipping.managed_enable", "cm.shipping.managed_disable", "cm.shipping.managed_wallet_add", "cm.domain.add", "cm.domain.verify", "cm.domain.remove"];
const S2B_TOPICS = ["fulfillment_orders/fulfillment_request_submitted", "fulfillment_orders/fulfillment_request_accepted", "fulfillment_orders/fulfillment_request_rejected",
  "fulfillment_orders/cancellation_request_submitted", "fulfillment_orders/cancellation_request_accepted", "fulfillment_orders/cancellation_request_rejected", "fulfillment_orders/fulfillment_service_failed_to_complete"];

/** Platform, webhook and settings actions and topics. */
const ADMIN_ACTIONS: Record<string, string[]> = {
  inventoryItems: ["cm.inventory.activate", "cm.inventory.item_update"],
  smcp: ["cm.ucp_platform.register", "cm.ucp_platform.revoke"],
  whk: [
    "cm.app.create", "cm.app.install", "cm.app.rotate_secret", "cm.app.uninstall", "cm.app.update", "cm.app.webhook_subscribe", "cm.app.webhook_unsubscribe",
    "cm.app.webhook_update", "cm.webhook.replay_deliveries", "cm.webhook.retry_delivery", "cm.webhook.send_test", "cm.webhook.update",
  ],
  // SET1 adds no topic: both settings saves queue shop/update.
  set1: ["cm.checkout.settings_update", "cm.customer_account.settings_update"],
  // SET2 adds no topic: a pin or an unpin queues metafield_definitions/update.
  set2: ["cm.metafield_definition.pin", "cm.metafield_definition.unpin"],
  // Platform settings add no webhook topic. Send test and Test connection change nothing.
  setx: ["cm.email.send_test", "cm.media.test_connection", "cm.payments.test_connection"],
};
const ADMIN_TOPICS: Record<string, string[]> = {
  smcp: ["ucp_platforms/create", "ucp_platforms/revoke"],
  whk: [
    "app/create", "app/install", "app/rotate_secret", "app/scopes_update", "app/uninstalled", "app/update", "shop/redact", "staff_notifications/webhook_removed",
    "subscription_contracts/activate", "subscription_contracts/fail", "subscription_contracts/pause",
  ],
};
/** Business actions and topics by domain. */
const BUSINESS_DOMAINS: Record<string, { actions: string[]; topics: string[] }> = {
  returns: {
    actions: ["cm.return.cancel", "cm.return.reopen", "cm.return.process", "cm.return.dispose", "cm.return.delivery_create", "cm.return.delivery_update", "cm.return.remove"],
    topics: ["returns/cancel", "returns/reopen", "returns/update", "reverse_fulfillment_orders/dispose", "reverse_deliveries/attach_deliverable"],
  },
  inv: {
    actions: [
      "cm.collection.reorder_products", "cm.inventory.move", "cm.location.activate", "cm.location.set_default", "cm.product.duplicate",
      "cm.purchase_order.close", "cm.purchase_order.create", "cm.purchase_order.delete", "cm.purchase_order.order", "cm.purchase_order.receive", "cm.purchase_order.update",
    ],
    topics: ["purchase_orders/close", "purchase_orders/create", "purchase_orders/delete", "purchase_orders/order", "purchase_orders/receive", "purchase_orders/update"],
  },
  ful: {
    actions: [
      "cm.fulfillment.sync_tracking", "cm.fulfillment_event.create", "cm.fulfillment_order.hold", "cm.fulfillment_order.move", "cm.fulfillment_order.release_hold",
      "cm.fulfillment_order.reschedule", "cm.local_delivery.settings_set", "cm.local_delivery.zone_create", "cm.local_delivery.zone_delete",
      "cm.local_delivery.zone_update", "cm.packing_slip_template.reset", "cm.packing_slip_template.set",
    ],
    topics: [
      "fulfillment_events/create", "fulfillment_orders/hold_released", "fulfillment_orders/moved", "fulfillment_orders/order_routing_complete",
      "fulfillment_orders/placed_on_hold", "fulfillment_orders/rescheduled", "local_delivery/update", "packing_slip_template/update",
    ],
  },
  segments: {
    actions: ["cm.customer_segment.create", "cm.customer_segment.update", "cm.customer_segment.delete"],
    topics: ["customer_segments/create", "customer_segments/update", "customer_segments/delete"],
  },
  reports: {
    actions: ["cm.report.create", "cm.report.update", "cm.report.delete"],
    topics: [],
  },
  cus: {
    actions: [
      "cm.customer.address_create", "cm.customer.address_delete", "cm.customer.address_set_default", "cm.customer.address_update", "cm.customer.comment_add",
      "cm.customer.merge", "cm.customer.send_invite", "cm.customer.sms_consent_update", "cm.customer.store_credit_credit", "cm.customer.store_credit_debit",
      "cm.customer.tax_exemptions_add", "cm.customer.tax_exemptions_remove",
    ],
    topics: ["customer_invites/create", "customers/comment_added", "customers/delete", "customers/merge", "store_credit/credit", "store_credit/debit"],
  },
  // Its three actions queue shop/update, which MQ6 already had.
  taxr: { actions: ["cm.tax.add_registration", "cm.tax.expire_registration", "cm.tax.set_origin"], topics: [] },
  // Analytics adds read routes only (reports, overview, CSV exports) and no governed action or topic.
  anl: { actions: [], topics: [] },
};
/** What each of these lanes added, by name (MEDIA, LOOP1, LOOP2, REF2, CHK and FD2 add no action or topic). */
const MERGE_FIX_ACTIONS: Record<string, string[]> = {
  ret2: ["cm.return.create", "cm.return.settle_exchange", "cm.return_policy.set"],
  fnh2: ["cm.function.disable", "cm.function.enable", "cm.function.install"],
  cartTransforms: ["cm.cart_transform.create", "cm.cart_transform.delete"],
  paymentCustomizations: ["cm.payment_customization.create", "cm.payment_customization.update", "cm.payment_customization.delete", "cm.payment_customization.activate"],
  deliveryCustomizations: ["cm.delivery_customization.create", "cm.delivery_customization.update", "cm.delivery_customization.delete", "cm.delivery_customization.activate"],
  validations: ["cm.validation.create", "cm.validation.update", "cm.validation.delete"],
  // The example loyalty module registers its own actions and topics.
  mod2: ["cm.loyalty.earn", "cm.loyalty.redeem", "cm.loyalty.reverse"],
  ntf2: ["cm.notification.revert", "cm.notification.test_send", "cm.notification.update"],
};
/** Shopify has returns/process and no topic for a return policy or a function change, so functions/update is Archway's own. FIN1's payout topics are queued by the payout.* webhooks and the finance sync. */
const MERGE_FIX_TOPICS: Record<string, string[]> = {
  ret2: ["returns/process"],
  fnh2: ["functions/update"],
  paymentCustomizations: ["payment_customizations/update"],
  deliveryCustomizations: ["delivery_customizations/update"],
  validations: ["validations/update"],
  mod2: ["loyalty/earned", "loyalty/redeemed", "loyalty/reversed"],
  ntf2: ["notifications/revert", "notifications/update"],
  fin1: ["payouts/create", "payouts/update"],
};
const LEVEL_1 = { smcp: ["cm.ucp_platform.register", "cm.ucp_platform.revoke"], whk: ["cm.webhook.update"], set1: ["cm.checkout.settings_update", "cm.customer_account.settings_update"],
  // A notification template is a read surface for the customer's data, so changing one is a person's, with approval.
  mq7f3: ["cm.notification.update", "cm.notification.revert", "cm.function.install"] };
/** Every governed action of m1/v1 (732eb36), by name. A rename or removal fails the checks below. */
const M1V1_ACTIONS = [
  "cm.article.create", "cm.blog.create", "cm.brand.set", "cm.bundle.create", "cm.bundle.delete", "cm.bundle.update", "cm.checkout.recover",
  "cm.collection.create", "cm.collection.delete", "cm.collection.resync", "cm.collection.set_rules", "cm.collection.update", "cm.content.publish",
  "cm.content.unpublish", "cm.customer.create", "cm.customer.update", "cm.customer_account.register_client", "cm.customer_account.update_client",
  "cm.customers.data_request", "cm.customers.record_marketing_consent", "cm.customers.redact", "cm.discount.create", "cm.discount.delete",
  "cm.discount.update", "cm.draft_order.complete", "cm.draft_order.create", "cm.draft_order.delete", "cm.draft_order.update", "cm.file.create",
  "cm.file.delete", "cm.filter.configure", "cm.fulfillment.cancel", "cm.fulfillment.create", "cm.fulfillment.update", "cm.gift_card.disable",
  "cm.gift_card.issue", "cm.gift_card.update", "cm.import.record_run", "cm.inventory.adjust", "cm.inventory.receive_incoming", "cm.inventory.set",
  "cm.inventory.set_threshold", "cm.inventory.transfer_cancel", "cm.inventory.transfer_create", "cm.inventory.transfer_delete",
  "cm.inventory.transfer_receive", "cm.inventory.transfer_ship", "cm.inventory.transfer_update", "cm.key.scope_grant",
  "cm.landing_page.set_sections", "cm.location.create", "cm.location.deactivate", "cm.location.update", "cm.menu.create", "cm.menu.delete",
  "cm.menu.update", "cm.metafield.delete", "cm.metafield.set", "cm.metafield_definition.create", "cm.metafield_definition.delete",
  "cm.metafield_definition.update", "cm.metaobject.create", "cm.metaobject.delete", "cm.metaobject.update", "cm.metaobject.upsert",
  "cm.metaobject_definition.create", "cm.metaobject_definition.delete", "cm.metaobject_definition.update", "cm.order.cancel", "cm.order.close",
  "cm.order.collect_balance", "cm.order.comment_add", "cm.order.edit", "cm.order.import", "cm.order.mark_as_paid", "cm.order.open", "cm.order.release_hold",
  "cm.order.revoke_status_links", "cm.order.update", "cm.page.create", "cm.page.update", "cm.payment.refund", "cm.policy.set", "cm.price.set",
  "cm.product.create", "cm.product.delete", "cm.product.update", "cm.product_media.set", "cm.redirect.create", "cm.redirect.delete",
  "cm.redirect.update", "cm.return.approve", "cm.return.close", "cm.return.decline", "cm.return.receive", "cm.return.request", "cm.return.restock",
  "cm.scheduled_price.create", "cm.scheduled_price.delete", "cm.scheduled_price.update", "cm.selling_plan_group.create",
  "cm.selling_plan_group.delete", "cm.selling_plan_group.update", "cm.shipping_rate.create", "cm.shipping_rate.delete", "cm.shipping_rate.update",
  "cm.shipping_zone.create", "cm.shipping_zone.delete", "cm.shipping_zone.update", "cm.shop.create", "cm.shop.details_update", "cm.shop.disable",
  "cm.shop.domain_set", "cm.shop.secret_set", "cm.shop.settings_update", "cm.shop.update", "cm.subscription.cancel", "cm.subscription.pause",
  "cm.subscription.resume", "cm.subscription.skip", "cm.tax.set_mode", "cm.variant.create", "cm.variant.update", "cm.webhook.subscribe",
  "cm.webhook.unsubscribe",
];
/** Every outbox topic of m1/v1 (732eb36), by name. */
const M1V1_TOPICS = [
  "articles/create", "articles/update", "blogs/create", "bundles/create", "bundles/delete", "bundles/update", "checkouts/abandoned",
  "checkouts/payment_failed", "collections/create", "collections/delete", "collections/update", "customer_account_clients/create",
  "customer_account_clients/update", "customer_addresses/create", "customer_addresses/delete", "customer_addresses/update",
  "customer_sessions/create", "customer_sessions/delete", "customers/create", "customers/data_request", "customers/enable",
  "customers/marketing_consent_update", "customers/redact", "customers/update", "discounts/create", "discounts/delete", "discounts/update",
  "disputes/create", "disputes/update", "draft_orders/create", "draft_orders/delete", "draft_orders/update", "fulfillments/create",
  "fulfillments/update", "gift_cards/create", "gift_cards/disable", "gift_cards/update", "imports/create", "inventory_levels/low_stock",
  "inventory_levels/update", "inventory_transfers/cancel", "inventory_transfers/create", "inventory_transfers/delete",
  "inventory_transfers/receive", "inventory_transfers/ship", "inventory_transfers/update", "keys/scope_grant", "locations/create",
  "locations/deactivate", "locations/update", "menus/create", "menus/delete", "menus/update", "metafield_definitions/create",
  "metafield_definitions/delete", "metafield_definitions/update", "metaobject_definitions/create", "metaobject_definitions/delete",
  "metaobject_definitions/update", "metaobjects/create", "metaobjects/delete", "metaobjects/update", "orders/cancelled", "orders/comment_added",
  "orders/create", "orders/edited", "orders/fulfilled", "orders/paid", "orders/partially_fulfilled", "orders/status_links_revoked",
  "orders/updated", "pages/create", "pages/update", "products/create", "products/delete", "products/update", "redirects/create", "redirects/delete",
  "redirects/update", "refunds/create", "returns/approve", "returns/close", "returns/decline", "returns/receive", "returns/request",
  "returns/restock", "scheduled_prices/create", "scheduled_prices/delete", "scheduled_prices/update", "selling_plan_groups/create",
  "selling_plan_groups/delete", "selling_plan_groups/update", "shipping_rates/create", "shipping_rates/delete", "shipping_rates/update",
  "shipping_zones/create", "shipping_zones/delete", "shipping_zones/update", "shop/create", "shop/disable", "shop/domain_set", "shop/secret_set",
  "shop/update", "staff_notifications/new_order", "subscription_billing_attempts/failure", "subscription_billing_attempts/success",
  "subscription_contracts/cancel", "subscription_contracts/create", "subscription_contracts/update", "webhook_subscriptions/create",
  "webhook_subscriptions/delete",
];

const names = (o: object) => Object.keys(o).sort();
// Executors that need a provider (Stripe for refunds and subscriptions, a rates source for the refresh, Stripe Tax registrations) exist only when it is given.
const executors = names(buildExecutors({ stripe: {}, rates: {}, taxRegistrations: {} } as never));

describe("Governance registry: actions, policy, manifest, executors, routes and topics", () => {
  let app: Hono;
  let shop: Hono;
  let drop: () => Promise<void>;
  before(async () => {
    const t = await testDatabase("mq7aregistry");
    drop = t.drop;
    app = await createApp(t.db, undefined, opsDepsFromEnv({}, t.db)) as unknown as Hono;
    shop = await createShopApp(t.db) as unknown as Hono;
  });
  after(() => drop());

  test("every action has one registration, one policy rule, one manifest entry and one executor", () => {
    const actions = names(ACTIONS);
    // 237 after #35; m1/v1 #63 (REFUNDUI1) adds cm.giftcard.reissue_code; TAXCALC adds cm.order_edit.recalculate_tax and cm.order.clear_line_tax_review.
    // CORESUB1 adds the three subscription draft actions, and the next billing date action. CORESUB3 adds unskip, a new contract (create, atomic create) and the billing attempt.
    // Also: the two bulk discount code actions, the checkout theme and block saves and the five custom pixel actions. SUB-APP-OWNERSHIP1 adds cm.subscription.assign_app.
    // CHECKOUT-LINKS1 adds the three checkout link actions. SHIPPING-S2B adds the three fulfillment service and the three fulfillment request actions.
    // SHIPPING-S3B1 adds the four shipping profile and the three package actions. SHIPPING-S3B2 adds the shipping label purchase and void. GR-19 adds the six platform app actions. The custom domain removal and Console token exchange add cm.shop.domain_remove and cm.session.console_exchange.
    // C2.4C adds the four Console binding and data encryption key actions. D2 adds cm.key.access_set.
    // T2 analytics depth adds the three saved custom report actions (cm.report.create, update, delete).
    // DIGITAL1 adds the four digital download actions (attach and delete a variant file, revoke and reissue an order's grants).
    // T2 bulk operations (db/0894) add a bulk query, a bulk mutation, a cancel and a staged upload.
    // T2 pre-orders & deposits (db/0895) add cm.order.collect_balance.
    // T2 fulfillment, carrier adjustments & inbound shipments (db/0896) add 8 actions.
    // BACKUPS1 (db/0897) adds the two owner-only store backup actions (create a snapshot, set the schedule).
    // ARCHWAY-APP-V1 (db/0900) adds cm.app.install_source and cm.app.upgrade_source (level 1, owner-only).
    // Declarative config-as-code (db/0901) adds cm.config.apply (level 1).
    assert.equal(actions.length, 421);
    assert.deepEqual(names(DEFAULT_RULES), actions);
    assert.deepEqual(names(ACTION_ENTRIES), actions);
    assert.deepEqual(executors, actions);
    assert.deepEqual(actions, [...M1V1_ACTIONS, ...MQ6_ACTIONS, ...Object.values(ADMIN_ACTIONS).flat(), ...Object.values(BUSINESS_DOMAINS).flatMap((l) => l.actions), ...Object.values(MERGE_FIX_ACTIONS).flat(), ...TAXCALC_ACTIONS, ...BASE0B_ACTIONS, ...BASE0F_ACTIONS, ...RECON1_ACTIONS, ...CORESUB1_ACTIONS, ...CORESUB3_ACTIONS, ...SUBAPP1_ACTIONS, ...BULKCODE1_ACTIONS, ...THEME_ACTIONS, ...PIXEL_ACTIONS, ...CHECKOUT_LINKS_ACTIONS, ...SEARCH_ACTIONS, ...S2B_ACTIONS, ...S3B1_ACTIONS, ...S3B2_ACTIONS, ...PLATFORM_APP_ACTIONS, "cm.app.install_source", "cm.app.upgrade_source", "cm.config.apply", "cm.function.delete", "cm.giftcard.reissue_code", "cm.shop.domain_remove", "cm.shop.rotate_storefront_token", "cm.session.console_exchange", ...C24C_ACTIONS, ...D2_ACTIONS, ...MANAGED_SHIPPING_ACTIONS, "cm.privacy.settings_update", "cm.translation.upsert", "cm.translation.delete", "cm.abandoned_checkout.bulk_archive", "cm.abandoned_checkout.update_note", "cm.subscription.billing_cycle_batch", "cm.order.payment_terms", "cm.web_pixel.configure", "cm.market.backup_region_update", "cm.market.set_catalog", "cm.channel.create", "cm.channel.update", "cm.channel.publish", "cm.tax.create_override", "cm.tax.update_override", "cm.tax.delete_override", "cm.order_edit.update_discount", "cm.order_edit.add_shipping_line", "cm.order_edit.update_shipping_line", "cm.order_edit.remove_shipping_line", "cm.fraud.override_evaluation", "cm.landed_cost.waive_gate", "cm.landed_cost.recommit", "cm.orders.capture", "cm.orders.void", "cm.payment.reconciliation_resolve", "cm.payments.stripe_connect.complete", "cm.payments.stripe_connect.disconnect", "cm.payments.stripe_connect.verify", "cm.finance.dispute_evidence.submit", "cm.payments.stripe_connect.start", "cm.payments.paypal_connect.start", "cm.payments.paypal_connect.complete", "cm.payments.paypal_connect.verify", "cm.payments.paypal_connect.disconnect", "cm.payments.create_routing_rule", "cm.payments.retire_routing_rule", "cm.checkout.create_session", "cm.order.send_status_link", "cm.order.send_payment_reminder", "cm.customer.contact", "cm.customer.request_payment_method_update", "cm.email.suppression_remove", ...DIGITAL_ACTIONS, "cm.waitlist.remove", ...BULK_OPERATION_ACTIONS, ...INVENTORY_SHIPMENT_ACTIONS, ...BACKUP_ACTIONS, ...CATALOG_BATCH_ACTIONS, ...PROFILE_AND_OPTION_ACTIONS, ...MERCHANT_BATCH_ACTIONS].sort());
  });

  test("policy levels: 177 actions at level 1 and 244 at level 2, and the merged article actions keep both lanes' levels", () => {
    const byLevel: Record<string, number> = {};
    for (const rule of Object.values(DEFAULT_RULES)) byLevel[rule.level] = (byLevel[rule.level] ?? 0) + 1;
    // #35 had 91 at level 1; m1/v1 #63 adds cm.giftcard.reissue_code at level 1; TAXCALC adds cm.order.clear_line_tax_review at level 1 and cm.order_edit.recalculate_tax at level 2.
    // CORESUB1: the three subscription draft actions and the next billing date action are level 2, as the other contract actions are. CORESUB3's billing attempt is level 2, as a refund.
    // The two bulk discount code actions are level 1, as the other discount actions are. The checkout theme save is level 1.
    // The five custom pixel actions are level 1, and owner-only whatever a shop sets. cm.subscription.assign_app is level 2 and owner-only.
    // The three checkout link actions are level 1: a link can carry a 100%-off code.
    // SHIPPING-S2B: the three fulfillment service actions are level 1, as a location's are; the three fulfillment request actions are level 2, as a hold or a move is.
    // SHIPPING-S3B1: the four shipping profile actions are level 1, as a zone's are; the three package actions are level 2 (a box's size prices nothing on its own).
    // SHIPPING-S3B2: a label purchase is level 1 (it spends the merchant's postage, as a gift card issue spends value); its void, which gives the postage back, is level 2.
    // GR-19's six platform app actions are level 1, as the platform's shop actions are.
    // cm.shop.domain_remove is level 1 and cm.session.console_exchange level 2.
    // C2.4C's four Console binding and data encryption key actions are level 1, as the platform's other shop actions are.
    // D2's cm.key.access_set is level 1, as minting a key is. cm.waitlist.remove (back-in-stock waitlist) is level 2, as a threshold change is.
    // The three saved custom report actions are level 2, as a saved segment is.
    // The four bulk operation actions are level 2: what an operation reads or writes is held to its caller's scopes, and each inner write is governed on its own.
    // Pre-order balance collection (db/0895) is level 2; carrier adjustment (db/0896) is level 1 and the 7 fulfillment/shipment actions are level 2.
    // The two store backup actions (db/0897) are level 1, owner-only, as the custom pixel actions are.
    // ARCHWAY-APP-V1 (db/0900): cm.app.install_source and cm.app.upgrade_source are level 1.
    // Config-as-code (db/0901): cm.config.apply is level 1.
    assert.deepEqual(byLevel, { 1: 177, 2: 244 });
    assert.equal(DEFAULT_RULES["cm.payment.reconciliation_resolve"].level, 1);
    assert.equal(ACTIONS["cm.payment.reconciliation_resolve"].movesMoney, true);
    assert.equal(DEFAULT_RULES["cm.finance.dispute_evidence.submit"].level, 1);
    assert.equal(DEFAULT_RULES["cm.payments.stripe_connect.verify"].level, 1);
    assert.equal(DEFAULT_RULES["cm.fraud.override_evaluation"].level, 1);
    assert.equal(DEFAULT_RULES["cm.landed_cost.waive_gate"].level, 1);
    assert.equal(DEFAULT_RULES["cm.landed_cost.recommit"].level, 1);
    for (const a of Object.values(LEVEL_1).flat()) assert.equal(DEFAULT_RULES[a as keyof typeof DEFAULT_RULES].level, 1, a);
    assert.deepEqual([DEFAULT_RULES["cm.article.update"].level, DEFAULT_RULES["cm.article.delete"].level], [2, 1]);
  });

  test("no method and path has two handlers, and every manifest entry names a route that exists", () => {
    for (const routes of [app.routes, shop.routes]) {
      // A route's middleware is listed beside its handler under the same method and path; only handlers (no `next`) count here.
      const handlers = routes.filter((r) => r.method !== "ALL" && r.handler.length < 2).map((r) => `${r.method} ${r.path}`);
      assert.deepEqual(handlers.filter((k, i) => handlers.indexOf(k) !== i), []);
    }
    const shape = (path: string) => path.replace(/:\w+(?:\{(?:[^{}]|\{[^{}]*\})*\})?/g, ":x");
    // The platform's shop routes are on the dispatching app; every other governed route is on the shop's app.
    const declared = new Set([...app.routes, ...shop.routes].filter((r) => r.method !== "ALL").map((r) => `${r.method} ${shape(r.path)}`));
    // The 532 routes include checkout, the settings index, individual settings pages and the two settings checks,
    // + POST /approvals/:id/close (BASE0B), POST /approvals/:requestId/release-refund-reservation (BASE0F), GET and POST /internal/governance/deliver-outcomes (m1/v1 c20939e4ed),
    // + the Payments check: POST /payments-check/run, GET /payments-check, POST /payments-check/findings/:id/dismiss (m1/v1).
    // 532 after #35; REFUNDUI2 (m1/v1 #63) adds POST /gift-cards/:giftCardId/reissue-code.
    // 535: + POST /redirects/preview and the redirects CSV export (m1/v1 #70).
    // 537: + POST /edit-sessions/:sessionId/recalculate-tax and POST /orders/:id/lines/:lineId/clear-tax-review (PR #39).
    // 538: + POST /collections/preview-rules, a read that takes a body.
    // 539: + GET /products/:productId/activity, a person's read of the ledger about one product.
    // 541: + GET /abandoned-checkouts and GET /abandoned-checkouts/:checkoutId, reads of incomplete and recovered checkouts.
    // 542: + POST /checkouts/cn/:token/discount, the checkout page's discount code box.
    // 544: + POST /discounts/:discountId/redeem-codes and POST /discounts/:discountId/redeem-codes/delete (BULKCODE1).
    // 546: + GET /session and POST /session/sign-out, the Admin's session check and the end of one Admin session.
    // 547: + POST /checkouts/collect, the checkout and thank-you pages' analytics beacon.
    // 549: + GET and PUT /checkout-theme, Settings > Checkout > Customize theme.
    // 557: + GET, PUT and POST /custom-pixels, PATCH and DELETE /custom-pixels/:id, POST /custom-pixels/:id/connect and /disconnect, and
    // GET /checkouts/pixels/:orgId/:pixelId, a custom pixel's sandbox page.
    // 559 adds GET and PUT /checkout-blocks.
    // 560 adds POST /checkouts/blocks for signed checkout and thank-you actions.
    assert.ok(declared.has("POST /checkouts/blocks"));
    // 561 adds the read-only Shopify store profile preview.
    assert.ok(declared.has("POST /admin/v1/orgs/:x/import-jobs/store-profile"));
    // The simulator script and its same-origin relays are 404 outside load tests.
    assert.ok(declared.has("GET /checkout-assets/fake-stripe.js"));
    assert.ok(declared.has("POST /checkout-assets/fake-stripe-update"));
    assert.ok(declared.has("POST /checkout-assets/fake-stripe-confirm"));
    assert.ok(declared.has("POST /webhooks/shipping/:x/:x"));
    assert.ok(declared.has("GET /internal/cron/sync-tracking"));
    // The replay cron retries unprocessed Stripe receipts.
    assert.ok(declared.has("GET /internal/cron/replay-stripe-events"));
    // 566 adds POST /subscription-contracts/:contractId/app, an owner's choice of the app that owns a contract (SUB-APP-OWNERSHIP1).
    assert.ok(declared.has("POST /admin/v1/orgs/:x/subscription-contracts/:x/app"));
    // 576 adds GET and POST /checkout-links, GET, PATCH and DELETE /checkout-links/:id (CHECKOUT-LINKS1), and the public /buy/:spec:
    // GET (HEAD runs it) for UCP's /buy/<variant>:<qty> permalink and a named link, and POST, PUT, PATCH and DELETE, which answer 405.
    for (const route of ["GET /admin/v1/orgs/:x/checkout-links", "POST /admin/v1/orgs/:x/checkout-links", "GET /admin/v1/orgs/:x/checkout-links/:x",
      "PATCH /admin/v1/orgs/:x/checkout-links/:x", "DELETE /admin/v1/orgs/:x/checkout-links/:x", "GET /buy/:x", "POST /buy/:x", "PUT /buy/:x", "PATCH /buy/:x", "DELETE /buy/:x"]) {
      assert.ok(declared.has(route), route);
    }
    // 713 adds GET and POST /search/synonyms, PATCH and DELETE /search/synonyms/:id, GET and POST /search/boosts and DELETE /search/boosts/:id (db/0891).
    for (const route of ["GET /admin/v1/orgs/:x/search/synonyms", "POST /admin/v1/orgs/:x/search/synonyms", "PATCH /admin/v1/orgs/:x/search/synonyms/:x",
      "DELETE /admin/v1/orgs/:x/search/synonyms/:x", "GET /admin/v1/orgs/:x/search/boosts", "POST /admin/v1/orgs/:x/search/boosts", "DELETE /admin/v1/orgs/:x/search/boosts/:x"]) {
      assert.ok(declared.has(route), route);
    }
    assert.ok(declared.has("POST /webhooks/payments/:x/:x"));
    assert.ok(declared.has("POST /webhooks/fraud/:x/:x"));
    assert.ok(declared.has("POST /checkouts/cn/:x/grant"));
    assert.ok(declared.has("POST /checkouts/cn/:x/confirm"));
    assert.ok(declared.has("POST /checkouts/cn/:x/adyen-confirm"));
    assert.ok(declared.has("POST /api/consent"));
    // 587 adds GET and POST /fulfillment-services, GET, PATCH and DELETE /fulfillment-services/:id, and POST /fulfillment-orders/:id/fulfillment-request,
    // /fulfillment-request/accept and /fulfillment-request/reject (SHIPPING-S2B).
    for (const route of ["GET /admin/v1/orgs/:x/fulfillment-services", "POST /admin/v1/orgs/:x/fulfillment-services", "GET /admin/v1/orgs/:x/fulfillment-services/:x",
      "PATCH /admin/v1/orgs/:x/fulfillment-services/:x", "DELETE /admin/v1/orgs/:x/fulfillment-services/:x", "POST /admin/v1/orgs/:x/fulfillment-orders/:x/fulfillment-request",
      "POST /admin/v1/orgs/:x/fulfillment-orders/:x/fulfillment-request/accept", "POST /admin/v1/orgs/:x/fulfillment-orders/:x/fulfillment-request/reject"]) {
      assert.ok(declared.has(route), route);
    }
    // 598 adds GET and POST /shipping-profiles, GET, PATCH and DELETE /shipping-profiles/:id, PUT /shipping-profiles/:id/products, GET and POST
    // /packages and GET, PATCH and DELETE /packages/:id (SHIPPING-S3B1).
    for (const route of ["GET /admin/v1/orgs/:x/shipping-profiles", "POST /admin/v1/orgs/:x/shipping-profiles", "GET /admin/v1/orgs/:x/shipping-profiles/:x",
      "PATCH /admin/v1/orgs/:x/shipping-profiles/:x", "DELETE /admin/v1/orgs/:x/shipping-profiles/:x", "PUT /admin/v1/orgs/:x/shipping-profiles/:x/products",
      "GET /admin/v1/orgs/:x/packages", "POST /admin/v1/orgs/:x/packages", "GET /admin/v1/orgs/:x/packages/:x", "PATCH /admin/v1/orgs/:x/packages/:x",
      "DELETE /admin/v1/orgs/:x/packages/:x"]) {
      assert.ok(declared.has(route), route);
    }
    // 607 adds POST /orders/:id/shipping-labels/rates (a read that takes a body), GET and POST /orders/:id/shipping-labels, POST
    // /returns/:id/shipping-label and POST /shipping-labels/:id/void (SHIPPING-S3B2).
    for (const route of ["POST /admin/v1/orgs/:x/orders/:x/shipping-labels/rates", "GET /admin/v1/orgs/:x/orders/:x/shipping-labels", "POST /admin/v1/orgs/:x/orders/:x/shipping-labels",
      "POST /admin/v1/orgs/:x/returns/:x/shipping-label", "POST /admin/v1/orgs/:x/shipping-labels/:x/void"]) {
      assert.ok(declared.has(route), route);
    }
    // 615 adds the platform app catalogue (GET, POST /admin/v1/platform/apps; GET, PATCH /admin/v1/platform/apps/:handle; POST .../rotate-secret and
    // .../disable) and POST /admin/v1/platform/shops/:orgId/apps/:handle/install and /uninstall (GR-19).
    assert.ok(declared.has("POST /admin/v1/platform/shops/:x/apps/:x/install"));
    assert.ok(declared.has("DELETE /admin/v1/platform/shops/:x/domains/:x"));
    assert.ok(declared.has("GET /internal/tls/ask"));
    assert.ok(declared.has("POST /admin/v1/session/console-exchange"));
    assert.ok(declared.has("GET /admin/v1/platform/usage"));
    // 624 adds GET, POST and DELETE /admin/v1/platform/shops/:orgId/console-binding and POST .../keys/rotate and .../keys/destroy (C2.4C).
    for (const route of ["GET /admin/v1/platform/shops/:x/console-binding", "POST /admin/v1/platform/shops/:x/console-binding", "DELETE /admin/v1/platform/shops/:x/console-binding",
      "POST /admin/v1/platform/shops/:x/keys/rotate", "POST /admin/v1/platform/shops/:x/keys/destroy"]) {
      assert.ok(declared.has(route), route);
    }
    assert.ok(declared.has("POST /admin/v1/orgs/:x/settings-pages/payment-provider/test-connection"));
    assert.ok(declared.has("POST /admin/v1/orgs/:x/fraud-evaluations/:x/override"));
    assert.ok(declared.has("POST /admin/v1/orgs/:x/orders/:x/landed-cost/waive"));
    assert.ok(declared.has("POST /admin/v1/orgs/:x/orders/:x/landed-cost/recommit"));
    for (const verb of ["capture", "void"] as const) {
      assert.ok(declared.has(`POST /admin/v1/orgs/:x/orders/:x/${verb}`));
      assert.equal(DEFAULT_RULES[`cm.orders.${verb}`].level, 1);
    }
    assert.ok(declared.has("POST /admin/v1/orgs/:x/finance/disputes/:x/evidence"));
    assert.ok(declared.has("POST /admin/v1/orgs/:x/payments/stripe-connect/verify"));
    assert.ok(declared.has("GET /admin/v1/orgs/:x/orders/:x/invoice"));
    assert.ok(declared.has("GET /checkout/express/config"));
    assert.ok(declared.has("POST /checkout/express/quote"));
    assert.ok(declared.has("POST /checkout/express/session"));
    for (const verb of ["start", "complete", "verify", "disconnect"]) {
      assert.ok(declared.has(`POST /admin/v1/orgs/:x/payments/paypal-connect/${verb}`));
    }
    for (const suffix of [":x", "partner", "partner/test", "partner/live"]) {
      assert.ok(declared.has(`POST /webhooks/paypal/${suffix}`));
    }
    assert.ok(declared.has("POST /checkouts/cn/:x/tip"));
    assert.ok(declared.has("GET /orders/status/:x/:x/receipt"));
    for (const job of ["cron/sync-tracking", "cron/replay-stripe-events", "cron/sweep-checkouts", "cron/sweep-tax", "cron/reconcile-stripe", "cron/publish-scheduled", "cron/store-backups", "cron/deliver-modules"]) {
      assert.ok(declared.has(`POST /internal/${job}`), job);
    }
    for (const report of ["customer-cohorts", "customer-cohorts.csv", "tax-liability", "tax-liability.csv"]) {
      assert.ok(declared.has(`GET /admin/v1/orgs/:x/reports/${report}`));
    }
    assert.ok(declared.has("POST /admin/v1/orgs/:x/products/bulk-edit"));
    assert.ok(declared.has("POST /admin/v1/orgs/:x/keys/:x/access"));
    for (const route of ["GET /customer-segments", "GET /customer-segments/:x", "GET /customer-segments/:x/members", "POST /customer-segments/preview"]) {
      assert.ok(declared.has(route.replace(" /", " /admin/v1/orgs/:x/")), route);
    }
    for (const route of ["GET /admin/v1/orgs/:x/shipping/managed", "POST /admin/v1/orgs/:x/shipping/managed/enable", "POST /admin/v1/orgs/:x/shipping/managed/disable", "POST /webhooks/shipping/platform/:x"]) {
      assert.ok(declared.has(route), route);
    }
    assert.ok(declared.has("POST /admin/v1/orgs/:x/domains/diagnose"));
    assert.ok(declared.has("POST /admin/v1/orgs/:x/custom-pixels/:x/test"));
    assert.ok(declared.has("GET /admin/v1/orgs/:x/privacy-settings"));
    assert.ok(declared.has("PATCH /admin/v1/orgs/:x/privacy-settings"));
    assert.ok(declared.has("GET /api/privacy-settings"));
    assert.ok(declared.has("GET /admin/v1/orgs/:x/translations"));
    assert.ok(declared.has("PUT /admin/v1/orgs/:x/translations/:x/:x"));
    assert.ok(declared.has("DELETE /admin/v1/orgs/:x/translations/:x/:x"));
    assert.ok(declared.has("POST /admin/v1/orgs/:x/abandoned-checkouts/bulk-archive"));
    assert.ok(declared.has("PATCH /admin/v1/orgs/:x/abandoned-checkouts/:x/note"));
    assert.ok(declared.has("GET /admin/v1/orgs/:x/markets/:x/prices"));
    assert.ok(declared.has("GET /admin/v1/orgs/:x/markets/:x/catalog"));
    assert.ok(declared.has("PUT /admin/v1/orgs/:x/markets/:x/catalog"));
    assert.ok(declared.has("GET /admin/v1/orgs/:x/tax/nexus"));
    assert.ok(declared.has("GET /admin/v1/orgs/:x/tax/overrides"));
    assert.ok(declared.has("POST /admin/v1/orgs/:x/tax/overrides"));
    assert.ok(declared.has("PATCH /admin/v1/orgs/:x/tax/overrides/:x"));
    assert.ok(declared.has("DELETE /admin/v1/orgs/:x/tax/overrides/:x"));
    assert.ok(declared.has("POST /admin/v1/orgs/:x/edit-sessions/:x/shipping-lines"));
    assert.ok(declared.has("PATCH /admin/v1/orgs/:x/edit-sessions/:x/shipping-lines/:x"));
    assert.ok(declared.has("DELETE /admin/v1/orgs/:x/edit-sessions/:x/shipping-lines/:x"));
    assert.ok(declared.has("POST /checkouts/cn/:x/store-credit"));
    for (const route of ["GET /admin/v1/orgs/:x/webhooks/:x/dead-letters", "POST /admin/v1/orgs/:x/webhooks/:x/deliveries/replay"]) {
      assert.ok(declared.has(route), route);
    }
    assert.ok(declared.has("POST /admin/v1/orgs/:x/checkout-sessions"));
    assert.ok(declared.has("GET /admin/v1/orgs/:x/orders/:x/fulfillment-eligibility"));
    assert.ok(declared.has("GET /admin/v1/orgs/:x/orders/:x/post-purchase-offers"));
    assert.ok(declared.has("PUT /admin/v1/orgs/:x/imports/order-metafields"));
    assert.ok(declared.has("POST /admin/v1/orgs/:x/import/canonical-ndjson"));
    // T2 analytics depth adds 16; back-in-stock waitlist adds 3 (db/0892); redeem-codes card adds 2; hosted /account portal adds 16; order metafield import adds 1.
    // T2 bulk operations (db/0894) add 10; pre-orders & deposits (db/0895) add 2; fulfillment, carrier adjustments & inbound shipments (db/0896) add 10; billing + backups + cron (db/0897) add 7.
    for (const route of ["GET /internal/cron/bulk-operations", "POST /bulk-operations/:x/uploads/:x", "GET /bulk-operations/:x/:x/result.jsonl",
      "GET /admin/v1/orgs/:x/bulk-operations", "GET /admin/v1/orgs/:x/bulk-operations/:x", "POST /admin/v1/orgs/:x/bulk-operations/queries",
      "POST /admin/v1/orgs/:x/bulk-operations/mutations", "POST /admin/v1/orgs/:x/bulk-operations/staged-uploads", "POST /admin/v1/orgs/:x/bulk-operations/:x/cancel",
      "GET /admin/v1/orgs/:x/approvals/count",
      "GET /admin/v1/orgs/:x/standard-metafield-definition-templates",
      "POST /admin/v1/orgs/:x/apps/inspect-source",
      "POST /admin/v1/orgs/:x/apps/install-source",
      "POST /admin/v1/orgs/:x/apps/:x/upgrade-source",
      "GET /admin/v1/orgs/:x/config/export",
      "POST /admin/v1/orgs/:x/config/validate",
      "POST /admin/v1/orgs/:x/config/diff",
      "POST /admin/v1/orgs/:x/config/apply",
      "GET /admin/v1/orgs/:x/storefront-token",
      "POST /admin/v1/orgs/:x/storefront-token/rotate",
      "DELETE /admin/v1/orgs/:x/functions/:x",
      "GET /",
      "GET /ready",
      "GET /playground",
      "POST /checkout/:x/complete",
      "POST /checkouts/cn/:x/complete",
      "GET /admin/v1/orgs/:x/payments/reconciliation",
      "POST /admin/v1/orgs/:x/payments/reconciliation/:x/resolve"]) {
      assert.ok(declared.has(route), route);
    }
    assert.equal(declared.size, 843);
    const missing = Object.entries(ACTION_ENTRIES).filter(([, e]) => {
      const path = actionPath(e.path).replace(/\{\w+\}/g, ":x");
      // A route parameter matches any one segment: the Admin GraphQL route is /admin/api/:version/graphql.json, its entries name 2026-10.
      return ![...declared].some((d) => new RegExp(`^${d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll(":x", "[^/]+")}$`).test(`${e.method} ${path}`));
    }).map(([action]) => action);
    assert.deepEqual(missing, []);
  });

  test("230 outbox topics, all emitted, each naming only registered actions; none of m1/v1's is lost", () => {
    const topics = names(EVENT_CATALOGUE);
    assert.equal(topics.length, 230);
    assert.deepEqual(topics, [...M1V1_TOPICS, ...MQ6_TOPICS, ...NOTIFICATION_TRIGGER_TOPICS, ...Object.values(ADMIN_TOPICS).flat(), ...Object.values(BUSINESS_DOMAINS).flatMap((l) => l.topics), ...Object.values(MERGE_FIX_TOPICS).flat(), ...TAXCALC_TOPICS, ...BASE0B_TOPICS, ...BASE0F_TOPICS, ...CORESUB1_TOPICS, ...S2B_TOPICS, "shipping_labels/return_purchased", "shipping_labels/carrier_adjustment", "subscription_contracts/expire", "subscription_billing_cycles/skip", "subscription_billing_cycles/unskip", "marketing/sms_opt_in", "shop/domain_remove", ...C24C_TOPICS, ...D2_TOPICS, "product_publications/update", "collection_publications/update", "back_in_stock/notify", "variants/in_stock", ...REDEEM_CODE_TOPICS, "bulk_operations/finish", ...INVENTORY_SHIPMENT_TOPICS, "markets_backup_region/update", "customers/sms_marketing_consent_update"].sort());
    for (const [topic, def] of Object.entries(EVENT_CATALOGUE)) {
      assert.equal(def.status, "emitted", topic);
      assert.deepEqual(def.emittedBy.filter((a) => !(a in ACTIONS)), [], topic);
    }
    // The topics two lanes both emit name every action that queues them.
    const by = (t: keyof typeof EVENT_CATALOGUE) => [...EVENT_CATALOGUE[t].emittedBy].sort();
    assert.deepEqual(by("articles/update"), ["cm.article.publish", "cm.article.unpublish", "cm.article.update", "cm.import.upsert_record"]);
    assert.deepEqual(by("blogs/update"), ["cm.blog.publish", "cm.blog.unpublish", "cm.blog.update", "cm.import.upsert_record"]);
    assert.ok(by("orders/updated").includes("cm.order_edit.commit") && by("orders/updated").includes("cm.order.bulk_status"));
    assert.deepEqual(["cm.tax.add_registration", "cm.tax.expire_registration", "cm.tax.set_origin"].filter((a) => !by("shop/update").includes(a)), []);
  });
});
