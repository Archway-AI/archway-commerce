// The standalone decider's rules: what each action needs, as data. The defaults are the spec's autonomy levels (§8): L0 observe, L1 propose
// (a person approves), L2 act and notify, L3 act silently. An org may replace the rule of any action in cm__gov_policy (one jsonb row).
// A row that does not parse is refused whole and every governed action is denied until it is fixed: a policy nobody can read allows nothing.
//
//   level      the action's level
//   over       when the action's measured size crosses the threshold (`> above` in the measure's raw unit, or `>= atOrAboveMajor`
//              major units scaled to the currency's minor units), the level is `over.level` instead (a price rise of more than 10 percent,
//              a refund of 50 major units or more)
//   twoPeople  the person an agent acts for may not approve it, so the approval is a second person's, and the owner's own direct request
//              is not self-approved
import { minorUnitsForMajor } from "../format.ts";
import { actionDef, ACTIONS, currencyOfParams, isAction } from "./actions.ts";
import type { ActionName } from "./actions.ts";
import type { Actor, Decision, Level, Params } from "./port.ts";
import { moduleActions } from "../modules/registry.ts";
import { isOwnerPerson } from "./port.ts";
import { EVIDENCE_ACTION, RECONCILIATION_RESOLVE_ACTION, isAuthorizationWrite, isRoutingWrite, ASSIGN_CONTRACT_APP_REASON, refusesContractAppAssigner, refusesSubscriptionActor, subscriptionRefusalReason } from "./person-only.ts";

export type OverRule = { above: number; level: Level } | { atOrAboveMajor: number; level: Level };
export type Rule = { level: Level; over?: OverRule; twoPeople?: boolean };
export type Rules = Record<ActionName, Rule>;

/** Refunds under 50 major units (50 JPY, 50.00 USD, 50.000 KWD) are level 2; 50 major units or more are level 1. */
export const DEFAULT_RULES: Rules = {
  ...Object.fromEntries(Object.entries(moduleActions).map(([name, action]) => [name, { level: action.level }])) as Record<keyof typeof moduleActions, Rule>,
  "cm.order.comment_add": { level: 2 },
  "cm.location.create": { level: 2 },
  "cm.location.update": { level: 2 },
  "cm.location.deactivate": { level: 1 },
  "cm.location.activate": { level: 2 },
  "cm.location.set_default": { level: 1 },
  "cm.shop.details_update": { level: 1 },
  "cm.order.mark_as_paid": { level: 1 },
  "cm.order.collect_balance": { level: 2 },
  "cm.shop.domain_remove": { level: 1 },
  "cm.shop.console_bind": { level: 1 },
  "cm.shop.console_unbind": { level: 1 },
  "cm.shop.key_rotate": { level: 1 },
  "cm.shop.keys_destroy": { level: 1 },
  "cm.shop.domain_set": { level: 1 },
  "cm.shop.create": { level: 1 },
  "cm.shop.disable": { level: 1 },
  "cm.shop.settings_update": { level: 1 },
  "cm.shop.rotate_storefront_token": { level: 2 },
  "cm.shop.secret_set": { level: 1 },
  "cm.product.create": { level: 2 },
  "cm.product.update": { level: 2 },
  "cm.product.delete": { level: 1 },
  "cm.product.duplicate": { level: 2 },
  "cm.product_media.reorder": { level: 2 },
  "cm.variant.append_media": { level: 2 },
  "cm.variant.detach_media": { level: 2 },
  "cm.variant.bulk_create": { level: 2 },
  "cm.variant.bulk_delete": { level: 1 },
  "cm.variant.bulk_reorder": { level: 2 },
  "cm.collection.duplicate": { level: 2 },
  "cm.variant.create": { level: 2 },
  "cm.variant.update": { level: 2 },
  "cm.price.set": { level: 2, over: { above: 10, level: 1 } },
  "cm.inventory.set": { level: 2 },
  "cm.product_options.edit": { level: 2 },
  "cm.inventory.toggle_activation": { level: 1 },
  "cm.shipping_profile.configure": { level: 1 },
  "cm.inventory.activate": { level: 2 },
  "cm.inventory.item_update": { level: 2 },
  "cm.inventory.adjust": { level: 2 },
  "cm.inventory.move": { level: 2 },
  "cm.inventory.receive_incoming": { level: 2 },
  "cm.inventory.set_threshold": { level: 2 },
  "cm.inventory.transfer_create": { level: 2 },
  "cm.inventory.transfer_update": { level: 2 },
  "cm.draft_order.bulk": { level: 1 },
  "cm.saved_search.manage": { level: 2 },
  "cm.discount.bulk": { level: 1 },
  "cm.selling_plan_group.set_membership": { level: 1 },
  "cm.inventory.transfer_ready": { level: 2 },
  "cm.inventory.transfer_ship": { level: 2 },
  "cm.inventory.transfer_receive": { level: 2 },
  "cm.inventory.transfer_cancel": { level: 2 },
  "cm.inventory.transfer_delete": { level: 1 },
  "cm.inventory_shipment.update": { level: 2 },
  "cm.inventory_shipment.delete": { level: 1 },
  "cm.inventory_shipment.create_in_transit": { level: 2 },
  "cm.inventory_shipment.create": { level: 2 },
  "cm.inventory_shipment.ship": { level: 2 },
  "cm.inventory_shipment.receive": { level: 2 },
  "cm.waitlist.remove": { level: 2 },
  "cm.purchase_order.create": { level: 2 },
  "cm.purchase_order.update": { level: 2 },
  "cm.purchase_order.order": { level: 2 },
  "cm.purchase_order.receive": { level: 2 },
  "cm.purchase_order.close": { level: 2 },
  "cm.purchase_order.delete": { level: 1 },
  "cm.bundle.create": { level: 2 },
  "cm.bundle.update": { level: 2 },
  "cm.bundle.delete": { level: 1 },
  "cm.collection.create": { level: 2 },
  "cm.collection.update": { level: 2 },
  "cm.collection.delete": { level: 1 },
  "cm.page.create": { level: 2 },
  "cm.page.update": { level: 2 },
  "cm.menu.create": { level: 2 },
  "cm.menu.update": { level: 2 },
  "cm.redirect.create": { level: 2 },
  "cm.redirect.update": { level: 2 },
  "cm.redirect.bulk_delete": { level: 1 },
  "cm.redirect.delete": { level: 2 },
  "cm.metafield_definition.create": { level: 2 },
  "cm.metafield_definition.update": { level: 2 },
  "cm.metafield_definition.pin": { level: 2 },
  "cm.metafield_definition.unpin": { level: 2 },
  "cm.metafield.set": { level: 2 },
  "cm.metafield.delete": { level: 2 },
  "cm.metaobject_definition.create": { level: 2 },
  "cm.metaobject_definition.update": { level: 2 },
  "cm.metaobject.create": { level: 2 },
  "cm.metaobject.update": { level: 2 },
  "cm.metaobject.upsert": { level: 2 },
  "cm.file.batch": { level: 2 },
  "cm.file.create": { level: 2 },
  "cm.brand.set": { level: 2 },
  "cm.collection.set_rules": { level: 2 },
  "cm.collection.reorder_products": { level: 2 },
  "cm.filter.configure": { level: 2 },
  "cm.menu.delete": { level: 1 },
  "cm.metafield_definition.delete": { level: 1 },
  "cm.metaobject_definition.delete": { level: 1 },
  "cm.metaobject.delete": { level: 1 },
  "cm.file.delete": { level: 1 },
  "cm.digital_asset.attach": { level: 2 },
  "cm.digital_asset.delete": { level: 2 },
  "cm.digital_grant.revoke": { level: 2 },
  "cm.digital_grant.reissue": { level: 2 },
  "cm.bulk_operation.run_query": { level: 2 },
  "cm.bulk_operation.run_mutation": { level: 2 },
  "cm.bulk_operation.cancel": { level: 2 },
  "cm.staged_upload.create": { level: 2 },
  "cm.backup.create": { level: 1 },
  "cm.backup.schedule_set": { level: 1 },
  "cm.collection.resync": { level: 1 },
  "cm.customers.data_request": { level: 1 },
  "cm.customers.redact": { level: 1 },
  "cm.customers.record_marketing_consent": { level: 1 },
  "cm.customer_account.register_client": { level: 1 },
  "cm.customer_account.update_client": { level: 1 },
  // A market, its prices and its rate decide what shoppers in a country pay: a person approves each change. The refresh only stores what the rates source says.
  "cm.market.create": { level: 1 },
  "cm.market.update": { level: 1 },
  "cm.market.backup_region_update": { level: 1 },
  "cm.market.delete": { level: 1 },
  "cm.market.set_prices": { level: 1 },
  "cm.market.remove_prices": { level: 1 },
  "cm.market.set_catalog": { level: 1 },
  "cm.channel.create": { level: 1 },
  "cm.channel.update": { level: 1 },
  "cm.channel.publish": { level: 1 },
  "cm.exchange_rate.set": { level: 1 },
  "cm.exchange_rate.refresh": { level: 2 },
  "cm.ucp_platform.register": { level: 1 },
  "cm.ucp_platform.revoke": { level: 1 },
  "cm.discount.create": { level: 1 },
  "cm.discount.update": { level: 1 },
  "cm.discount.delete": { level: 1 },
  "cm.discount.redeem_codes_add": { level: 1 },
  "cm.discount.redeem_codes_delete": { level: 1 },
  "cm.shipping_zone.create": { level: 1 },
  "cm.shipping_zone.update": { level: 1 },
  "cm.shipping_zone.delete": { level: 1 },
  // A profile decides what a product's shipping costs, as a zone does; a package only how big a live-rate parcel is.
  "cm.shipping_profile.create": { level: 1 },
  "cm.shipping_profile.update": { level: 1 },
  "cm.shipping_profile.delete": { level: 1 },
  "cm.shipping_profile.set_products": { level: 1 },
  "cm.package.create": { level: 2 },
  "cm.package.update": { level: 2 },
  "cm.package.delete": { level: 2 },
  // A label spends the merchant's postage: a person approves a staff or agent purchase, as a gift card issue or a return approval. A void gives it back.
  "cm.shipping.managed_enable": { level: 1 },
  "cm.shipping.managed_disable": { level: 1 },
  "cm.shipping.managed_wallet_add": { level: 1 },
  "cm.domain.add": { level: 1 },
  "cm.domain.verify": { level: 1 },
  "cm.domain.remove": { level: 1 },
  "cm.shipping_label.buy": { level: 1 },
  "cm.shipping_label.void": { level: 2 },
  "cm.shipping_label.record_adjustment": { level: 1 },
  "cm.shipping_rate.create": { level: 1 },
  "cm.shipping_rate.update": { level: 1 },
  "cm.shipping_rate.delete": { level: 1 },
  "cm.scheduled_price.create": { level: 2, over: { above: 10, level: 1 } },
  "cm.scheduled_price.update": { level: 2, over: { above: 10, level: 1 } },
  "cm.scheduled_price.delete": { level: 2, over: { above: 10, level: 1 } },
  "cm.tax.set_mode": { level: 1 },
  "cm.tax.add_registration": { level: 1 },
  "cm.tax.expire_registration": { level: 1 },
  "cm.tax.set_origin": { level: 1 },
  "cm.tax.create_override": { level: 1 },
  "cm.tax.update_override": { level: 1 },
  "cm.tax.delete_override": { level: 1 },
  "cm.fulfillment.create": { level: 2 },
  "cm.fulfillment.update": { level: 2 },
  "cm.fulfillment.cancel": { level: 2 },
  "cm.fulfillment_event.create": { level: 2 },
  "cm.fulfillment.sync_tracking": { level: 2 },
  // A template renders a customer's name, address and phone for staff, so what it may contain is a person's call: only a person asks (an agent has no tool for it), and staff ask an owner. Resetting only restores the built-in one.
  "cm.packing_slip_template.set": { level: 1 },
  "cm.packing_slip_template.reset": { level: 2 },
  "cm.local_delivery.settings_set": { level: 2 },
  "cm.local_delivery.zone_create": { level: 2 },
  "cm.local_delivery.zone_update": { level: 2 },
  "cm.local_delivery.zone_delete": { level: 2 },
  "cm.fulfillment_order.move": { level: 2 },
  "cm.fulfillment_order.hold": { level: 2 },
  "cm.fulfillment_order.release_hold": { level: 2 },
  "cm.fulfillment_order.reschedule": { level: 2 },
  // A service's callback URL is where fulfilment requests (customer addresses) go: an agent proposes one, a person approves. Its location can hold stock.
  "cm.fulfillment_service.create": { level: 1 },
  "cm.fulfillment_service.update": { level: 1 },
  "cm.fulfillment_service.delete": { level: 1 },
  "cm.fulfillment_order.submit_request": { level: 2 },
  "cm.fulfillment_order.accept_request": { level: 2 },
  "cm.fulfillment_order.reject_request": { level: 2 },
  "cm.fulfillment_order.submit_cancellation_request": { level: 2 },
  "cm.fulfillment_order.accept_cancellation_request": { level: 2 },
  "cm.fulfillment_order.reject_cancellation_request": { level: 2 },
  "cm.fulfillment_order.close": { level: 2 },
  "cm.order.payment_terms": { level: 1 },
  "cm.order.update": { level: 2 },
  "cm.order.edit": { level: 1 },
  "cm.orders.capture": { level: 1 },
  "cm.orders.void": { level: 1 },
  "cm.order.cancel": { level: 1 },
  "cm.order_edit.begin": { level: 2 },
  "cm.order_edit.add_variant": { level: 2 },
  "cm.order_edit.add_custom_item": { level: 2 },
  "cm.order_edit.set_quantity": { level: 2 },
  "cm.order_edit.add_discount": { level: 2 },
  "cm.order_edit.update_discount": { level: 2 },
  "cm.order_edit.remove_discount": { level: 2 },
  "cm.order_edit.add_shipping_line": { level: 2 },
  "cm.order_edit.update_shipping_line": { level: 2 },
  "cm.order_edit.remove_shipping_line": { level: 2 },
  "cm.order_edit.discard": { level: 2 },
  "cm.order_edit.recalculate_tax": { level: 2 },
  "cm.order_edit.commit": { level: 1 },
  "cm.order_edit.send_payment_link": { level: 1 },
  "cm.order_edit.mark_paid": { level: 1 },
  "cm.order.assess_risk": { level: 2 },
  "cm.fraud.override_evaluation": { level: 1 },
  "cm.landed_cost.waive_gate": { level: 1 },
  "cm.landed_cost.recommit": { level: 1 },
  "cm.shop.set_risk_policy": { level: 1 },
  "cm.order.close": { level: 2 },
  "cm.order.open": { level: 2 },
  "cm.order.revoke_status_links": { level: 2 },
  "cm.draft_order.create": { level: 2 },
  "cm.draft_order.update": { level: 2 },
  "cm.draft_order.delete": { level: 1 },
  "cm.draft_order.complete": { level: 1 },
  // Gift cards: issuing is level 1 (a person approves value being put on a card), the rest of a card's care is level 1 or 2 by how hard it is to undo.
  "cm.gift_card.issue": { level: 1 },
  "cm.giftcard.reissue_code": { level: 1 },
  "cm.gift_card.update": { level: 2 },
  "cm.gift_card.disable": { level: 1 },
  // Returns and exchanges: logging a request, taking goods in, putting them back and closing are level 2; approving, creating an open exchange,
  // declining and editing the shop's return policy are level 1. Exchange balance charges match refund thresholds (level 2 under 50.00, level 1 over).
  "cm.return.request": { level: 2 },
  "cm.return.create": { level: 1 },
  "cm.return.approve": { level: 1 },
  "cm.return.decline": { level: 1 },
  "cm.return.receive": { level: 2 },
  "cm.return.restock": { level: 2 },
  "cm.return.process": { level: 2 },
  "cm.return.dispose": { level: 2 },
  "cm.return.remove": { level: 2 },
  "cm.return.delivery_create": { level: 2 },
  "cm.return.delivery_update": { level: 2 },
  "cm.return.cancel": { level: 2 },
  "cm.return.close": { level: 2 },
  "cm.return.reopen": { level: 2 },
  "cm.return.settle_exchange": { level: 2, over: { above: 4999, level: 1 } },
  "cm.return_policy.set": { level: 1 },
  "cm.order.release_hold": { level: 1 },
  "cm.checkout.recover": { level: 2 },
  // The Payments check run: reads Stripe and writes findings and review flags, never money. An owner starts it from the admin.
  "cm.reconcile.run": { level: 2 },
  // Closing a finding by hand hides a difference from the alert: an owner does it, and the request records who and why.
  "cm.reconcile.dismiss": { level: 2 },
  "cm.content.publish": { level: 2 },
  "cm.content.unpublish": { level: 1 },
  "cm.landing_page.set_sections": { level: 2 },
  "cm.webhook.subscribe": { level: 1 },
  "cm.webhook.unsubscribe": { level: 2 },
  // Pointing a subscription at another address sends the shop's events there, so it is decided as subscribing is.
  "cm.webhook.update": { level: 1 },
  "cm.webhook.send_test": { level: 2 },
  "cm.email.send_test": { level: 2 },
  "cm.finance.dispute_evidence.submit": { level: 1 },
  "cm.media.test_connection": { level: 2 },
  "cm.payments.paypal_connect.complete": { level: 1 },
  "cm.payments.stripe_connect.complete": { level: 1 },
  "cm.payments.paypal_connect.disconnect": { level: 1 },
  "cm.payments.stripe_connect.disconnect": { level: 1 },
  "cm.payments.paypal_connect.start": { level: 1 },
  "cm.payments.stripe_connect.start": { level: 1 },
  "cm.payments.create_routing_rule": { level: 1 },
  "cm.payments.retire_routing_rule": { level: 1 },
  "cm.payments.paypal_connect.verify": { level: 1 },
  "cm.payments.stripe_connect.verify": { level: 1 },
  "cm.payments.test_connection": { level: 2 },
  "cm.webhook.retry_delivery": { level: 2 },
  "cm.webhook.replay_deliveries": { level: 2 },
  "cm.payment.refund": { level: 2, over: { atOrAboveMajor: 50, level: 1 } },
  "cm.payment.reconciliation_resolve": { level: 1 },
  // A selling plan changes what shoppers are offered and at what price, so a person approves it (as for discounts). A customer managing their own
  // subscription is act-and-notify; deleting a group is a person's decision.
  "cm.selling_plan_group.create": { level: 1 },
  "cm.selling_plan_group.update": { level: 1 },
  "cm.selling_plan_group.delete": { level: 1 },
  "cm.subscription.cancel": { level: 2 },
  "cm.subscription.fail": { level: 2 },
  "cm.subscription.select_delivery": { level: 2 },
  "cm.subscription.pause": { level: 2 },
  "cm.subscription.resume": { level: 2 },
  "cm.subscription.skip": { level: 2 },
  "cm.subscription.draft_open": { level: 2 },
  "cm.subscription.draft_edit": { level: 2 },
  "cm.subscription.draft_commit": { level: 2 },
  "cm.subscription.set_next_billing_date": { level: 2 },
  "cm.subscription.unskip": { level: 2 },
  "cm.subscription.billing_cycle_batch": { level: 2 },
  "cm.subscription.billing_attempt_create": { level: 2 },
  "cm.subscription.create": { level: 2 },
  "cm.subscription.atomic_create": { level: 2 },
  "cm.subscription.assign_app": { level: 2 },
  // Importer: customers and media are catalog-grade writes; historical orders put money records into the books, so a person approves them.
  "cm.customer_segment.create": { level: 2 },
  "cm.customer_segment.update": { level: 2 },
  "cm.customer_segment.delete": { level: 2 },
  "cm.report.create": { level: 2 },
  "cm.report.update": { level: 2 },
  "cm.report.delete": { level: 2 },
  "cm.customer.create": { level: 2 },
  "cm.customer.update": { level: 2 },
  // Customer depth: an address is contact data kept for the customer, a catalog-grade write (level 2).
  "cm.customer.address_create": { level: 2 },
  "cm.customer.address_update": { level: 2 },
  "cm.customer.address_delete": { level: 2 },
  "cm.customer.address_set_default": { level: 2 },
  // Recording a customer's SMS decision sends nothing and is kept as history, like email consent (level 1 for the privacy actions only).
  "cm.customer.sms_consent_update": { level: 2 },
  // A tax exemption record changes no price by itself (docs/customers-admin.md), so it is a catalog-grade write like the `taxExempt` flag in cm.customer.update.
  // An invitation is an email to a customer in the shop's name, so a person approves it (level 1; the owner acting directly is self-approved).
  "cm.customer.send_invite": { level: 1 },
  // A merge deletes a customer and cannot be undone, so a person approves it (level 1; the owner acting directly is self-approved).
  "cm.customer.merge": { level: 1 },
  // Same threshold as a refund: a person approves an amount over 49.99 (4999 minor units); a smaller one is done and reported.
  "cm.customer.store_credit_credit": { level: 2, over: { above: 4999, level: 1 } },
  "cm.customer.store_credit_debit": { level: 2, over: { above: 4999, level: 1 } },
  // A staff comment is an internal note: it is never shown to the customer.
  "cm.customer.comment_add": { level: 2 },
  "cm.customer.tax_exemptions_add": { level: 2 },
  "cm.customer.tax_exemptions_remove": { level: 2 },
  "cm.order.import": { level: 1 },
  "cm.product_media.set": { level: 2 },
  "cm.import.record_run": { level: 2 },
  "cm.import.start": { level: 2 },
  "cm.import.upsert_record": { level: 1 },
  "cm.gift_card.import": { level: 1 },
  // Blogs and articles are content writes (level 2). A shop policy is what the shopper is bound by, so a person approves it (level 1).
  "cm.page.delete": { level: 1 },
  "cm.blog.update": { level: 2 },
  "cm.blog.delete": { level: 1 },
  "cm.blog.publish": { level: 2 },
  "cm.blog.unpublish": { level: 1 },
  "cm.article.update": { level: 2 },
  "cm.article.delete": { level: 1 },
  "cm.article.publish": { level: 2 },
  "cm.article.unpublish": { level: 1 },
  "cm.content.preview": { level: 2 },
  "cm.blog.create": { level: 2 },
  "cm.article.create": { level: 2 },
  "cm.policy.set": { level: 1 },
  // The store name, email and address appear in every email and on invoices, so a person approves a change (level 1), as for a policy.
  "cm.shop.update": { level: 1 },
  // Ending a request Base holds is level 1 and only an owner may ask (close-request.ts): a person decides that the other side will never be told.
  "cm.approval.close": { level: 1 },
  "cm.approval.release_refund_reservation": { level: 1 },
  // A person states a figure that later refunds' tax reversals rely on: a second person approves it, unless the owner asks.
  "cm.order.clear_line_tax_review": { level: 1 },
  "cm.checkout.settings_update": { level: 1 },
  "cm.privacy.settings_update": { level: 1 },
  "cm.translation.upsert": { level: 2 },
  "cm.translation.delete": { level: 2 },
  "cm.abandoned_checkout.bulk_archive": { level: 2 },
  "cm.abandoned_checkout.update_note": { level: 2 },
  "cm.order.send_status_link": { level: 1 },
  "cm.order.send_payment_reminder": { level: 1 },
  "cm.customer.contact": { level: 1 },
  "cm.customer.request_payment_method_update": { level: 1 },
  "cm.email.suppression_remove": { level: 2 },
  "cm.customer_account.settings_update": { level: 1 },
  // The checkout theme is what every shopper sees on checkout, status pages and emails: an agent proposes it, a person approves.
  "cm.checkout.blocks_set": { level: 1 },
  // A checkout link can carry a 100%-off code to anyone who opens it: an agent proposes one, a person approves.
  "cm.checkout_link.create": { level: 1 },
  "cm.checkout_link.update": { level: 1 },
  "cm.checkout_link.delete": { level: 1 },
  // Search synonyms and boosts change what a shopper finds, not what anyone is charged: an agent may make them, as it may edit a collection.
  "cm.search.synonym_create": { level: 2 },
  "cm.search.synonym_update": { level: 2 },
  "cm.search.synonym_delete": { level: 2 },
  "cm.search.boost_upsert": { level: 2 },
  "cm.search.boost_delete": { level: 2 },
  // Server-to-server checkout sessions create a live-priced cart (no custom discount override) and hosted checkout URL.
  "cm.checkout.create_session": { level: 2 },
  "cm.checkout.theme_set": { level: 1 },
  "cm.web_pixel.configure": { level: 2 },
  "cm.pixel.create": { level: 1 },
  "cm.pixel.update": { level: 1 },
  "cm.pixel.connect": { level: 1 },
  "cm.pixel.disconnect": { level: 1 },
  "cm.pixel.delete": { level: 1 },
  // A scope opens customers' personal data to an agent: level 1, and only an owner can ask (key-scopes.ts).
  "cm.key.scope_grant": { level: 1 },
  // A key is a way into the shop: minting or revoking one is level 1 and only an owner may ask (key-admin.ts). An article edit is a content write
  // (level 2); deleting one is not undoable (level 1). A timeline comment and a person's own saved view change nothing a customer sees (level 2).
  "cm.session.console_exchange": { level: 2 },
  "cm.key.mint": { level: 1 },
  "cm.key.revoke": { level: 1 },
  // Setting what a staff key reaches is level 1 and only an owner may ask (key-admin.ts).
  "cm.key.access_set": { level: 1 },
  "cm.staff_preference.set": { level: 2 },
  "cm.staff_preference.delete": { level: 2 },
  // Bulk tags/status, product options/variants sync, and store timezone/name settings.
  "cm.tags.bulk_update": { level: 2 },
  "cm.product.bulk_edit": { level: 2, over: { above: 10, level: 1 } },
  "cm.product.bulk_status": { level: 2 },
  "cm.order.bulk_status": { level: 2 },
  // It can reprice the variants it keeps, so it takes cm.price.set's limit, measured on its largest price change.
  "cm.product_options.set": { level: 2, over: { above: 10, level: 1 } },
  // Functions: installing, enabling and disabling a Wasm function are act-and-notify (level 2).
  // A function's message becomes the discount title buyers read and its input query reads the cart, so installing one is a person's.
  "cm.function.install": { level: 1 },
  "cm.function.enable": { level: 2 },
  "cm.function.disable": { level: 2 },
  "cm.function.delete": { level: 1 },
  "cm.cart_transform.create": { level: 2 },
  "cm.cart_transform.delete": { level: 2 },
  "cm.payment_customization.create": { level: 2 },
  "cm.payment_customization.update": { level: 2 },
  "cm.payment_customization.delete": { level: 2 },
  "cm.payment_customization.activate": { level: 2 },
  "cm.delivery_customization.create": { level: 2 },
  "cm.delivery_customization.update": { level: 2 },
  "cm.delivery_customization.delete": { level: 2 },
  "cm.delivery_customization.activate": { level: 2 },
  "cm.validation.create": { level: 2 },
  "cm.validation.update": { level: 2 },
  "cm.validation.delete": { level: 2 },
  // Notification templates. A template renders a customer's email, name, address and status link into their mail, so it is a read surface
  // (lesson 20): changing or reverting one is a person's (person-only: agent keys are refused, staff ask an owner).
  "cm.notification.update": { level: 1 },
  "cm.notification.revert": { level: 1 },
  // A sample of a template mailed to the signed-in person who asks for it: an outbound send, so a write, never a read.
  "cm.notification.test_send": { level: 2 },
  // Apps: the owner's consent on the install screen is the approval, so each step is act and notify (level 2). The routes still ask an owner.
  "cm.app.create": { level: 2 },
  "cm.app.install_source": { level: 1 },
  "cm.app.upgrade_source": { level: 1 },
  "cm.app.update": { level: 2 },
  "cm.app.install": { level: 2 },
  "cm.app.uninstall": { level: 2 },
  "cm.app.rotate_secret": { level: 2 },
  "cm.app.webhook_subscribe": { level: 2 },
  "cm.app.webhook_unsubscribe": { level: 2 },
  "cm.app.webhook_update": { level: 2 },
  // Platform apps (GR-19): like the platform's shop actions, level 1 and asked for only by the platform credential.
  "cm.platform_app.create": { level: 1 },
  "cm.platform_app.update": { level: 1 },
  "cm.platform_app.rotate_secret": { level: 1 },
  "cm.platform_app.disable": { level: 1 },
  "cm.platform_app.install": { level: 1 },
  "cm.platform_app.uninstall": { level: 1 },
  "cm.config.apply": { level: 1 },
};

export class PolicyError extends Error {}

const level = (value: unknown, where: string): Level => {
  if (value === 0 || value === 1 || value === 2 || value === 3) return value;
  throw new PolicyError(`${where}: level must be 0, 1, 2 or 3`);
};

/** Reads the jsonb a cm__gov_policy row holds. Throws PolicyError on anything it does not understand, an unknown action included. */
export function parseOverrides(raw: unknown): Partial<Rules> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new PolicyError("the rules must be a JSON object keyed by action name");
  const out: Partial<Rules> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (!isAction(name)) throw new PolicyError(`${name} is not a governed action`);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new PolicyError(`${name}: the rule must be an object`);
    const { level: l, over, twoPeople, ...rest } = value as Record<string, unknown>;
    if (Object.keys(rest).length) throw new PolicyError(`${name}: unknown field ${Object.keys(rest)[0]}`);
    const rule: Rule = { level: level(l, name) };
    if (over !== undefined) {
      if (!over || typeof over !== "object" || Array.isArray(over)) throw new PolicyError(`${name}: over must be an object`);
      const def = actionDef(name);
      if (!def.measure) throw new PolicyError(`${name}: has no size to compare, so it takes no "over"`);
      const o = over as Record<string, unknown>;
      const { above, atOrAboveMajor, level: overLevel, ...overRest } = o;
      if (Object.keys(overRest).length) throw new PolicyError(`${name}: unknown field over.${Object.keys(overRest)[0]}`);
      const hasAbove = Object.hasOwn(o, "above");
      const hasMajor = Object.hasOwn(o, "atOrAboveMajor");
      if (hasAbove === hasMajor) throw new PolicyError(`${name}: over must set exactly one of "above" or "atOrAboveMajor"`);
      const parsedOverLevel = level(overLevel, `${name} over`);
      if (hasMajor) {
        if (def.measureUnit !== "minor") throw new PolicyError(`${name}: over.atOrAboveMajor is only valid for currency minor-unit actions`);
        if (typeof atOrAboveMajor !== "number" || !Number.isFinite(atOrAboveMajor) || atOrAboveMajor < 0) {
          throw new PolicyError(`${name}: over.atOrAboveMajor must be a finite number of at least 0`);
        }
        rule.over = { atOrAboveMajor, level: parsedOverLevel };
      } else {
        if (typeof above !== "number" || !Number.isFinite(above) || above < 0) {
          throw new PolicyError(`${name}: over.above must be a finite number of at least 0`);
        }
        rule.over = { above, level: parsedOverLevel };
      }
    }
    if (twoPeople !== undefined) {
      if (typeof twoPeople !== "boolean") throw new PolicyError(`${name}: twoPeople must be true or false`);
      rule.twoPeople = twoPeople;
    }
    out[name] = rule;
  }
  return out;
}

export const rulesWith = (overrides: Partial<Rules>): Rules => ({ ...DEFAULT_RULES, ...overrides });

/** The size an action's rule compares, or null when the action has none or the parameters do not say. */
export const measureOf = (action: ActionName, params: Params): number | null => actionDef(action).measure?.(params) ?? null;

/** The threshold in the measure's own unit (scaling `atOrAboveMajor` into currency minor units) and whether equality triggers `over.level`. */
export function thresholdMinorFor(over: OverRule, currency?: string | null): { limit: number; inclusive: boolean } {
  if ("atOrAboveMajor" in over) {
    return { limit: minorUnitsForMajor(over.atOrAboveMajor, currency ?? "USD"), inclusive: true };
  }
  return { limit: over.above, inclusive: false };
}

/** The level this very request has: the rule's own, or its `over` level when the measured size meets or crosses the limit. */
export function levelOf(rule: Rule, measure: number | null, currency?: string | null): Level {
  if (!rule.over || measure === null) return rule.level;
  const { limit, inclusive } = thresholdMinorFor(rule.over, currency);
  return (inclusive ? measure >= limit : measure > limit) ? rule.over.level : rule.level;
}

/** Whether the person an agent acts for may approve the agent's request (not when the rule says `twoPeople`). */
export const delegatorMayApprove = (rule: Rule): boolean => !rule.twoPeople;

/**
 * The other governed actions a request does as well as its own, whose policies apply to it too. Moving a credential edits both the destination and the
 * secret. Committing a subscription draft pauses, resumes or cancels the contract, or moves its next billing date, when the draft says so; what the
 * parameters say is what runs (subscriptions/drafts.ts sameCommit).
 */
export function affectedActions(action: string, params: Params): ActionName[] {
  if (action === "cm.inventory_shipment.create_in_transit") return ["cm.inventory_shipment.create", "cm.inventory_shipment.ship"];
  if (action === "cm.selling_plan_group.set_membership") return ["cm.selling_plan_group.update", (params.body as { kind?: unknown })?.kind === "variant" ? "cm.variant.update" : "cm.product.update"];
  if (action === "cm.draft_order.bulk") {
    return (params.body as { operation?: unknown })?.operation === "delete" ? ["cm.draft_order.delete"] : ["cm.tags.bulk_update", "cm.draft_order.update"];
  }
  if (action === "cm.file.batch") return [(params.body as { operation?: unknown })?.operation === "delete" ? "cm.file.delete" : "cm.file.create"];
  if (action === "cm.discount.bulk") return [(params.body as { operation?: unknown })?.operation === "delete" ? "cm.discount.delete" : "cm.discount.update"];
  if (action === "cm.inventory.item_update") return ["cm.variant.update"];
  if (action === "cm.collection.duplicate") {
    const copy = (params.body as { copyPublications?: unknown } | undefined)?.copyPublications;
    return copy === false ? ["cm.collection.create"] : ["cm.collection.create", "cm.channel.publish"];
  }
  if (action === "cm.product.duplicate") {
    const effects: ActionName[] = ["cm.product.create", "cm.variant.create"];
    if ((params.body as { includeTranslations?: unknown } | undefined)?.includeTranslations === true) effects.push("cm.translation.upsert");
    return effects;
  }
  if (action === "cm.product_media.reorder") return ["cm.product_media.set"];
  if (action === "cm.variant.append_media" || action === "cm.variant.detach_media") return ["cm.product_media.set", "cm.variant.update"];
  if (action === "cm.variant.bulk_create") {
    const replace = (params.body as { replaceId?: unknown } | undefined)?.replaceId;
    return replace == null ? ["cm.variant.create"] : ["cm.variant.create", "cm.product.delete"];
  }
  if (action === "cm.variant.bulk_delete") return ["cm.variant.update", "cm.product.delete"];
  if (action === "cm.variant.bulk_reorder") return ["cm.variant.update"];
  if (action === "cm.product_options.edit") {
    const operation = (params.body as { operation?: unknown } | undefined)?.operation;
    const effects: ActionName[] = ["cm.product_options.set", "cm.variant.update"];
    if (operation === "create") effects.push("cm.variant.create");
    if (operation === "delete") effects.push("cm.product.delete");
    return effects;
  }
  if (action === "cm.shipping_profile.configure") {
    const effects: ActionName[] = [params.id ? "cm.shipping_profile.update" : "cm.shipping_profile.create"];
    const body = params.body as { associate?: unknown[]; dissociate?: unknown[]; zones?: unknown[] } | undefined;
    if (body?.associate?.length || body?.dissociate?.length) effects.push("cm.shipping_profile.set_products");
    if (body?.zones?.length) effects.push("cm.shipping_zone.create", "cm.shipping_rate.create");
    return effects;
  }
  if (action === "cm.inventory.transfer_ready") {
    return [params.id ? "cm.inventory.transfer_update" : "cm.inventory.transfer_create", "cm.inventory.transfer_ship"];
  }
  if (action === "cm.inventory.toggle_activation") return ["cm.inventory.activate", "cm.inventory.adjust"];
  if (action === "cm.inventory.activate") return ["cm.inventory.adjust"];
  if (action === "cm.product.bulk_edit" && measureOf(action, params) !== null) return ["cm.price.set"];
  if (action === "cm.shop.secret_set") return params.destinationSettings === undefined ? [] : ["cm.shop.settings_update"];
  if (action !== "cm.subscription.draft_commit") return [];
  const status: ActionName[] = params.contractStatus === "cancelled" ? ["cm.subscription.cancel"] : params.contractStatus === "paused" ? ["cm.subscription.pause"]
    : params.contractStatus === "active" ? ["cm.subscription.resume"] : [];
  return params.nextBillingAt === undefined ? status : [...status, "cm.subscription.set_next_billing_date"];
}

/** The rule for a request: its action's, made as strict as that of every other action it does (affectedActions). One approval covers them all. */
export function ruleFor(rules: Rules, action: ActionName, params: Params): Rule {
  // Apply both thresholds independently, including a shop's stricter price rule.
  if (action === "cm.product.bulk_edit") {
    const change = measureOf(action, params);
    if (change !== null) {
      const batch = rules[action], price = rules["cm.price.set"];
      return {
        level: Math.min(levelOf(batch, change), levelOf(price, change)) as Level,
        twoPeople: Boolean(batch.twoPeople || price.twoPeople),
      };
    }
  }
  const others = affectedActions(action, params).map((name) => rules[name]);
  if (!others.length) return rules[action];
  const all = [rules[action], ...others];
  return { level: Math.min(...all.map((r) => r.level)) as Level, twoPeople: all.some((r) => r.twoPeople) };
}

export const OWNER_ONLY_REASON = "Only an owner can add, change, connect, disconnect or delete a custom pixel";

/** The decision for one action, by one actor, under these rules. Pure: reads nothing. */
export function evaluate(rules: Rules, action: string, params: Params, actor: Actor, currency?: string | null): Decision {
  if (!isAction(action)) return { decision: "deny", reason: `${action} is not a governed action`, level: 0, movesMoney: false, code: "unknown_action" };
  const movesMoney = ACTIONS[action].movesMoney;
  if (action === "cm.approval.release_refund_reservation" && !isOwnerPerson(actor)) {
    return { decision: "deny", reason: "Only an owner can release a Base refund reservation", level: 1, movesMoney, code: "owner_only" };
  }
  if ((action === "cm.landed_cost.waive_gate" || action === "cm.landed_cost.recommit") && (actor.kind !== "person" || actor.app)) {
    return { decision: "deny", reason: "Only a person can change a landed cost gate", level: 1, movesMoney, code: "person_only" };
  }
  if (action === EVIDENCE_ACTION && !isOwnerPerson(actor)) {
    return { decision: "deny", reason: "Submitting dispute evidence requires a shop owner key", level: 1, movesMoney, code: "owner_only" };
  }
  if (isAuthorizationWrite(action) && (actor.kind !== "person" || actor.app)) {
    return { decision: "deny", reason: "Only a person can capture or void an authorization", level: 1, movesMoney, code: "person_only" };
  }
  if (isRoutingWrite(action) && (actor.kind !== "person" || actor.app)) {
    return { decision: "deny", reason: "Only a person can change payment routing", level: 1, movesMoney, code: "person_only" };
  }
  if (action === RECONCILIATION_RESOLVE_ACTION && (actor.kind !== "person" || actor.app)) {
    return { decision: "deny", reason: "Only a person can resolve a payment reconciliation item", level: 1, movesMoney, code: "person_only" };
  }
  if (action === "cm.fraud.override_evaluation" && (actor.kind !== "person" || actor.app)) {
    return { decision: "deny", reason: "Only a person can override a fraud evaluation", level: 1, movesMoney, code: "person_only" };
  }
  if (action === "cm.order.clear_line_tax_review" && (actor.kind !== "person" || actor.app)) {
    return { decision: "deny", reason: "Only a person can clear a line's tax review", level: 1, movesMoney, code: "person_only" };
  }
  if (refusesSubscriptionActor(action, actor)) return { decision: "deny", reason: subscriptionRefusalReason(action), level: 1, movesMoney, code: "person_only" };
  if (refusesContractAppAssigner(action, actor)) return { decision: "deny", reason: ASSIGN_CONTRACT_APP_REASON, level: 2, movesMoney, code: "owner_only" };
  // The run reads Stripe, which is rate-limited, and the row it leaves says an owner started it: only an owner starts one (the daily cron is not an actor).
  if (action === "cm.reconcile.run" && !isOwnerPerson(actor)) {
    return { decision: "deny", reason: "Only an owner can run the Payments check now", level: 2, movesMoney, code: "owner_only" };
  }
  if (action === "cm.reconcile.dismiss" && !isOwnerPerson(actor)) {
    return { decision: "deny", reason: "Only an owner can dismiss a Payments check finding", level: 2, movesMoney, code: "owner_only" };
  }
  if (action === "cm.shop.rotate_storefront_token" && !isOwnerPerson(actor)) {
    return { decision: "deny", reason: "Only a shop owner can rotate the storefront access token", level: 2, movesMoney, code: "owner_only" };
  }
  // Custom pixels: an owner's own, or an agent key's that an owner approves. A staff person and an app never.
  const ownerOnly = actionDef(action).ownerOnly === true;
  if (ownerOnly && !isOwnerPerson(actor) && (actor.kind !== "agent" || actor.app)) {
    return { decision: "deny", reason: OWNER_ONLY_REASON, level: 1, movesMoney, code: "owner_only" };
  }
  const rule = ruleFor(rules, action, params);
  const configured = levelOf(rule, measureOf(action, params), currencyOfParams(params) ?? currency ?? null);
  // A human owner can release a Base hold even under an observe-only close rule. Keep any second-person requirement.
  const ownerRecovery = action === "cm.approval.close" && actor.role === "owner" && actor.kind === "person";
  const l = configured === 0 && ownerRecovery ? 1 : configured;
  // Which of the actions it also does made the request stricter than its own rule.
  const because = affectedActions(action, params).filter((name) => rules[name].level < rules[action].level && rules[name].level === l);
  const as = because.length ? ` (as ${because.join(" and ")}, which it does too)` : "";
  if (l === 0) return { decision: "deny", reason: `${action} is observe-only (level 0) under this org's policy${as}`, level: l, movesMoney, code: "observe_only" };
  // Before the owner's self-approval too: a caller that asked for a person gets one whatever the level and whoever holds the key.
  if (ownerOnly && actor.kind === "agent") return { decision: "needs_approval", reason: `${action} is an owner's: an owner must approve an agent's request`, level: 1, movesMoney };
  if (actor.requireApproval) return { decision: "needs_approval", reason: `${action} is level ${l}, but the caller asked for a person to approve it${approvalNote(action, actor)}`, level: 1, movesMoney };
  if (l >= 2) return { decision: "allow", reason: `${action} is level ${l}: act${l === 2 ? " and notify" : " silently"}`, level: l, movesMoney, approval: "policy" };
  if (actor.role === "owner" && actor.kind === "person" && !rule.twoPeople) {
    return { decision: "allow", reason: `${action} is level 1; the owner acts directly, so it is self-approved by the owner`, level: l, movesMoney, approval: "self_owner" };
  }
  return { decision: "needs_approval", reason: `${action} is level 1${as}: a person must approve it${approvalNote(action, actor)}`, level: l, movesMoney };
}

/**
 * What a person approving needs to know that the action's name does not say. An agent's webhook subscription is sent every event with customers' personal data emptied unless its key holds
 * the customer_pii scope (src/events/webhooks.ts); a person turns it on for the subscription afterwards, once they have seen where it goes.
 */
const approvalNote = (action: string, actor: Actor): string =>
  action === "cm.webhook.subscribe" && actor.kind === "agent" ? ". Unless this key holds the customer_pii scope, each event sent to it has customers' personal data removed; a person can turn that on for the subscription" : "";
