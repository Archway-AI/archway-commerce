// The governed actions: one name each, in Base's style under `cm`, with what the policy needs to know about them.
// `movesMoney` is declared here once; Base refuses to let an outside system run such an action, so in base mode Commerce hands it to Base.
// `measure` turns the stored parameters into the one number a rule may compare with a threshold (percent for a price, minor units for a refund).
import type { Params } from "./port.ts";
import { moduleActions } from "../modules/registry.ts";

/**
 * `resumable`: running the executor again for the same request is safe (it finds its own committed work and goes on from there), so a request
 * whose claim has gone stale, or whose run ended with an unknown outcome, may be claimed and run again. Without it a claimed request is never run twice.
 *
 * `oneTime`: the executor answers with a result that is shown once and never stored (a client secret, the data held about a person). Only the person who
 * asked may run it and be shown it: a decider who is someone else approves it, and the requester runs it.
 *
 * `showsOnce`: the executor may return a value shown once and never stored (`ExecResult.once`: a replacement gift card code, a minted key, an app secret,
 * a preview token). An unfinished request for such an action may only be finished by its requester or by an actor allowed to read personal data. An `owner` value requires an owner to run the action.
 *
 * `ownerOnly`: only an owner may ask for it, approve it or run it (custom pixels: code an owner adds runs on the checkout). A staff person
 * and an app are refused; an agent key may ask, and its request runs only once a person who is an owner approved it (run.ts requireOwnerApproval).
 * In base mode, a Base that would run it without a person is refused.
 */
export type ActionDef = {
  movesMoney: boolean; measureUnit?: "percent" | "minor"; resumable?: boolean; oneTime?: true; showsOnce?: true | "owner"; ownerOnly?: true;
  /**
   * Text in this action's stored params that no person typed, so an agent without customer_pii may still read it in an approval or a request (src/governance/pii.ts).
   * Every other string, at any depth, is hidden from that agent: free text is the rule, and a path is listed here only when it is a reference, never words. Numbers,
   * booleans and null are not text and always show. A path is the keys from `params` joined by dots, with `*` for any key and lists not counted (`lines.*`); a parameter
   * the manifest declares as an enum, an id or a date (src/events/manifest.ts) is already safe and needs no entry.
   */
  safe?: readonly string[];
} & (
  | { measure?: undefined; measured?: undefined }
  | { measure: (params: Params) => number | null; measured: string }
);

const PRICE_CHANGE_UNIT = "the price change in percent of the old price";

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function currencyOfParams(params: Params): string | null {
  if (typeof params.currency !== "string") return null;
  const code = params.currency.trim();
  return /^[A-Za-z]{3}$/.test(code) ? code.toUpperCase() : null;
}

/** The size of a price change in percent of the old price. A price that rises from zero has no finite percentage: infinity, over every threshold. */
export function priceChangePercent(params: Params): number | null {
  const from = num(params.fromMinor);
  const to = num(params.toMinor);
  if (from === null || to === null) return null;
  if (from === to) return 0;
  return from === 0 ? Number.POSITIVE_INFINITY : (Math.abs(to - from) / from) * 100;
}

const coreActions = {
  "cm.order.comment_add": { movesMoney: false },
  "cm.location.create": { movesMoney: false },
  "cm.location.update": { movesMoney: false },
  "cm.location.deactivate": { movesMoney: false },
  "cm.location.activate": { movesMoney: false },
  "cm.location.set_default": { movesMoney: false },
  "cm.shop.details_update": { movesMoney: false },
  "cm.order.mark_as_paid": { movesMoney: true, resumable: true, measure: (p) => num(Number(p.amountMinor)), measured: "the outstanding balance in minor units" },
  // A pre-order's remaining balance (db/0895): charged off session to the saved card, or a payment link. Each attempt's Stripe key names the
  // schedule and the attempt, so a resumed run asks Stripe the same question and charges once.
  "cm.order.collect_balance": { movesMoney: true, resumable: true },
  "cm.shop.domain_remove": { movesMoney: false },
  // Console store bindings (db/0849) and per-shop data encryption keys (db/0850): the platform credential's.
  "cm.shop.console_bind": { movesMoney: false },
  "cm.shop.console_unbind": { movesMoney: false },
  "cm.shop.key_rotate": { movesMoney: false },
  "cm.shop.keys_destroy": { movesMoney: false },
  "cm.shop.domain_set": { movesMoney: false },
  "cm.shop.create": { movesMoney: false, showsOnce: "owner" },
  "cm.shop.disable": { movesMoney: false },
  "cm.shop.settings_update": { movesMoney: false },
  "cm.shop.rotate_storefront_token": { movesMoney: false, showsOnce: "owner" },
  "cm.config.apply": { movesMoney: false },
  "cm.shop.secret_set": { movesMoney: false },
  "cm.product.create": { movesMoney: false },
  "cm.product.update": { movesMoney: false },
  "cm.product.delete": { movesMoney: false },
  "cm.product.duplicate": { movesMoney: false },
  "cm.product_media.reorder": { movesMoney: false },
  "cm.variant.append_media": { movesMoney: false },
  "cm.variant.detach_media": { movesMoney: false },
  "cm.variant.bulk_create": { movesMoney: false },
  "cm.variant.bulk_delete": { movesMoney: false },
  "cm.variant.bulk_reorder": { movesMoney: false },
  "cm.collection.duplicate": { movesMoney: false },
  "cm.variant.create": { movesMoney: false },
  "cm.variant.update": { movesMoney: false },
  "cm.price.set": { movesMoney: false, measure: priceChangePercent, measureUnit: "percent", measured: PRICE_CHANGE_UNIT },
  "cm.inventory.set": { movesMoney: false },
  "cm.product_options.edit": { movesMoney: false },
  "cm.inventory.toggle_activation": { movesMoney: false },
  "cm.shipping_profile.configure": { movesMoney: false },
  "cm.inventory.activate": { movesMoney: false },
  "cm.inventory.item_update": { movesMoney: false },
  "cm.inventory.adjust": { movesMoney: false },
  "cm.inventory.move": { movesMoney: false },
  "cm.inventory.receive_incoming": { movesMoney: false },
  "cm.inventory.set_threshold": { movesMoney: false },
  "cm.inventory.transfer_create": { movesMoney: false },
  "cm.inventory.transfer_update": { movesMoney: false },
  "cm.draft_order.bulk": { movesMoney: false },
  "cm.saved_search.manage": { movesMoney: false },
  "cm.discount.bulk": { movesMoney: false },
  "cm.selling_plan_group.set_membership": { movesMoney: false },
  "cm.inventory.transfer_ready": { movesMoney: false },
  "cm.inventory.transfer_ship": { movesMoney: false },
  "cm.inventory.transfer_receive": { movesMoney: false },
  "cm.inventory.transfer_cancel": { movesMoney: false },
  "cm.inventory.transfer_delete": { movesMoney: false },
  "cm.inventory_shipment.update": { movesMoney: false },
  "cm.inventory_shipment.delete": { movesMoney: false },
  "cm.inventory_shipment.create_in_transit": { movesMoney: false },
  "cm.inventory_shipment.create": { movesMoney: false },
  "cm.inventory_shipment.ship": { movesMoney: false },
  "cm.inventory_shipment.receive": { movesMoney: false },
  "cm.waitlist.remove": { movesMoney: false },
  "cm.purchase_order.create": { movesMoney: false },
  "cm.purchase_order.update": { movesMoney: false },
  "cm.purchase_order.order": { movesMoney: false },
  "cm.purchase_order.receive": { movesMoney: false },
  "cm.purchase_order.close": { movesMoney: false },
  "cm.purchase_order.delete": { movesMoney: false },
  "cm.bundle.create": { movesMoney: false },
  "cm.bundle.update": { movesMoney: false },
  "cm.bundle.delete": { movesMoney: false },
  "cm.collection.create": { movesMoney: false },
  "cm.collection.update": { movesMoney: false },
  "cm.collection.delete": { movesMoney: false },
  "cm.page.create": { movesMoney: false },
  "cm.page.update": { movesMoney: false },
  "cm.menu.create": { movesMoney: false },
  "cm.menu.update": { movesMoney: false },
  "cm.redirect.create": { movesMoney: false },
  "cm.redirect.update": { movesMoney: false },
  "cm.redirect.bulk_delete": { movesMoney: false },
  "cm.redirect.delete": { movesMoney: false },
  "cm.metafield_definition.create": { movesMoney: false },
  "cm.metafield_definition.update": { movesMoney: false },
  "cm.metafield_definition.pin": { movesMoney: false },
  "cm.metafield_definition.unpin": { movesMoney: false },
  "cm.metafield.set": { movesMoney: false },
  "cm.metafield.delete": { movesMoney: false },
  "cm.metaobject_definition.create": { movesMoney: false },
  "cm.metaobject_definition.update": { movesMoney: false },
  "cm.metaobject.create": { movesMoney: false },
  "cm.metaobject.update": { movesMoney: false },
  "cm.metaobject.upsert": { movesMoney: false },
  "cm.file.batch": { movesMoney: false },
  "cm.file.create": { movesMoney: false },
  "cm.brand.set": { movesMoney: false },
  "cm.collection.set_rules": { movesMoney: false },
  "cm.collection.reorder_products": { movesMoney: false },
  "cm.filter.configure": { movesMoney: false },
  "cm.menu.delete": { movesMoney: false },
  "cm.metafield_definition.delete": { movesMoney: false },
  "cm.metaobject_definition.delete": { movesMoney: false },
  "cm.metaobject.delete": { movesMoney: false },
  "cm.file.delete": { movesMoney: false },
  // Digital downloads (db/0890): files on a variant, and the grants of a paid order.
  "cm.digital_asset.attach": { movesMoney: false },
  "cm.digital_asset.delete": { movesMoney: false },
  "cm.digital_grant.revoke": { movesMoney: false },
  "cm.digital_grant.reissue": { movesMoney: false },
  // Bulk operations (db/0894): a bulk query or mutation, its cancel, and the staged upload a bulk mutation reads.
  "cm.bulk_operation.run_query": { movesMoney: false },
  "cm.bulk_operation.run_mutation": { movesMoney: false },
  "cm.bulk_operation.cancel": { movesMoney: false },
  "cm.staged_upload.create": { movesMoney: false },
  // Store backups (db/0897): a snapshot of the whole shop's exported data and its schedule are the owner's.
  "cm.backup.create": { movesMoney: false, ownerOnly: true },
  "cm.backup.schedule_set": { movesMoney: false, ownerOnly: true },
  "cm.collection.resync": { movesMoney: false },
  // Customer accounts (A3): privacy requests, marketing consent and the OAuth clients of storefronts.
  "cm.customers.data_request": { movesMoney: false, oneTime: true },
  "cm.customers.redact": { movesMoney: false },
  "cm.customers.record_marketing_consent": { movesMoney: false },
  "cm.customer_account.register_client": { movesMoney: false, oneTime: true },
  "cm.customer_account.update_client": { movesMoney: false },
  // Markets: where the shop sells and in what currency. None moves money itself: they decide what a later checkout charges.
  "cm.market.create": { movesMoney: false },
  "cm.market.update": { movesMoney: false },
  "cm.market.backup_region_update": { movesMoney: false },
  "cm.market.delete": { movesMoney: false },
  "cm.market.set_prices": { movesMoney: false },
  "cm.market.remove_prices": { movesMoney: false },
  "cm.market.set_catalog": { movesMoney: false },
  // Sales channels: where the catalog is published. None moves money.
  "cm.channel.create": { movesMoney: false },
  "cm.channel.update": { movesMoney: false },
  "cm.channel.publish": { movesMoney: false },
  "cm.exchange_rate.set": { movesMoney: false },
  "cm.exchange_rate.refresh": { movesMoney: false },
  // Agent platforms (UCP): the apps a shop approves to sign requests, and revoking one.
  "cm.ucp_platform.register": { movesMoney: false },
  "cm.ucp_platform.revoke": { movesMoney: false },
  // Pricing (lane P): discounts, shipping zones and rates, scheduled prices (measured as a price change: variant price to sale price), the tax mode.
  "cm.discount.create": { movesMoney: false },
  "cm.discount.update": { movesMoney: false },
  "cm.discount.delete": { movesMoney: false },
  // A code discount's extra codes (BULKCODE1): up to 250 added in one call, or deleted by id.
  "cm.discount.redeem_codes_add": { movesMoney: false },
  "cm.discount.redeem_codes_delete": { movesMoney: false },
  "cm.shipping_zone.create": { movesMoney: false },
  "cm.shipping_zone.update": { movesMoney: false },
  "cm.shipping_zone.delete": { movesMoney: false },
  // Shipping profiles and packages (db/0831): which zones price which products, and the boxes live-rate parcels are packed in.
  "cm.shipping_profile.create": { movesMoney: false },
  "cm.shipping_profile.update": { movesMoney: false },
  "cm.shipping_profile.delete": { movesMoney: false },
  "cm.shipping_profile.set_products": { movesMoney: false },
  "cm.package.create": { movesMoney: false },
  "cm.package.update": { movesMoney: false },
  "cm.package.delete": { movesMoney: false },
  // Shipping labels (db/0833). Postage is charged to the merchant's own label provider account (ShipEngine or EasyPost, BYOK), never through
  // Commerce's payment rails: not a money action. Both are idempotent on the label's reference, so a request may run again.
  "cm.shipping.managed_enable": { movesMoney: false, ownerOnly: true },
  "cm.shipping.managed_disable": { movesMoney: false, ownerOnly: true, resumable: true },
  // Funds the merchant's own EasyPost wallet from a card or bank account already tokenized at Stripe. The references are never kept: the ledger redacts them (no `safe` entry).
  "cm.shipping.managed_wallet_add": { movesMoney: false, ownerOnly: true },
  // Self-serve custom domains (db/0885). Verify only reads DNS and stamps the row, so it may run again; so may remove, which finds the row gone.
  "cm.domain.add": { movesMoney: false, ownerOnly: true },
  "cm.domain.verify": { movesMoney: false, ownerOnly: true, resumable: true },
  "cm.domain.remove": { movesMoney: false, ownerOnly: true, resumable: true },
  "cm.shipping_label.buy": { movesMoney: false, resumable: true, safe: ["rateId", "shipmentId", "carrierCode", "serviceCode"] },
  "cm.shipping_label.void": { movesMoney: false, resumable: true },
  // A carrier charge or credit on a bought label (db/0896): one ledger entry per request or carrier reference, so a second run records nothing more.
  "cm.shipping_label.record_adjustment": { movesMoney: true, resumable: true },
  "cm.shipping_rate.create": { movesMoney: false },
  "cm.shipping_rate.update": { movesMoney: false },
  "cm.shipping_rate.delete": { movesMoney: false },
  "cm.scheduled_price.create": { movesMoney: false, measure: priceChangePercent, measureUnit: "percent", measured: PRICE_CHANGE_UNIT },
  "cm.scheduled_price.update": { movesMoney: false, measure: priceChangePercent, measureUnit: "percent", measured: PRICE_CHANGE_UNIT },
  "cm.scheduled_price.delete": { movesMoney: false, measure: priceChangePercent, measureUnit: "percent", measured: PRICE_CHANGE_UNIT },
  "cm.tax.set_mode": { movesMoney: false },
  "cm.tax.add_registration": { movesMoney: false },
  "cm.tax.expire_registration": { movesMoney: false },
  "cm.tax.set_origin": { movesMoney: false },
  "cm.tax.create_override": { movesMoney: false },
  "cm.tax.update_override": { movesMoney: false },
  "cm.tax.delete_override": { movesMoney: false },
  // Orders and fulfilment (lane O). An order edit records a price difference and moves no money; completing a draft order makes an order that
  // takes money (its payment link), so it is a money action, measured by the draft's total. A payment link and a draft's completion are resumable: both look
  // for the session an earlier try made (its metadata names the request) before they ask Stripe for another, so a claim that went stale can be taken over.
  "cm.fulfillment.create": { movesMoney: false, resumable: true },
  "cm.fulfillment.update": { movesMoney: false },
  "cm.fulfillment.cancel": { movesMoney: false },
  // Fulfilment orders: where an order ships from, and holding it.
  "cm.fulfillment_event.create": { movesMoney: false },
  "cm.fulfillment.sync_tracking": { movesMoney: false },
  "cm.packing_slip_template.set": { movesMoney: false },
  "cm.packing_slip_template.reset": { movesMoney: false },
  "cm.local_delivery.settings_set": { movesMoney: false },
  "cm.local_delivery.zone_create": { movesMoney: false },
  "cm.local_delivery.zone_update": { movesMoney: false },
  "cm.local_delivery.zone_delete": { movesMoney: false },
  "cm.fulfillment_order.move": { movesMoney: false },
  "cm.fulfillment_order.hold": { movesMoney: false },
  "cm.fulfillment_order.release_hold": { movesMoney: false },
  "cm.fulfillment_order.reschedule": { movesMoney: false },
  // Fulfilment services (db/0830): a 3PL's registration and the fulfilment requests a merchant sends it.
  "cm.fulfillment_service.create": { movesMoney: false },
  "cm.fulfillment_service.update": { movesMoney: false },
  "cm.fulfillment_service.delete": { movesMoney: false },
  "cm.fulfillment_order.submit_request": { movesMoney: false },
  "cm.fulfillment_order.accept_request": { movesMoney: false },
  "cm.fulfillment_order.reject_request": { movesMoney: false },
  "cm.fulfillment_order.submit_cancellation_request": { movesMoney: false },
  "cm.fulfillment_order.accept_cancellation_request": { movesMoney: false },
  "cm.fulfillment_order.reject_cancellation_request": { movesMoney: false },
  "cm.fulfillment_order.close": { movesMoney: false },
  "cm.order.payment_terms": { movesMoney: false },
  "cm.order.update": { movesMoney: false },
  "cm.order.edit": { movesMoney: false },
  "cm.orders.capture": { movesMoney: true, resumable: true },
  "cm.orders.void": { movesMoney: true, resumable: true },
  "cm.order.cancel": { movesMoney: false },
  "cm.order.close": { movesMoney: false },
  "cm.order.open": { movesMoney: false },
  // Ends every order-status link already sent for one order (L1). Nothing moves: it only closes a way in to the order page.
  "cm.order.revoke_status_links": { movesMoney: false },
  // Staged order edits. Staging changes nothing on the order. A commit changes what the customer owes, and collecting an increase opens
  // a payment link or records a payment, so those are money actions, measured by the amount they settle or leave (minor units).
  "cm.order_edit.begin": { movesMoney: false },
  "cm.order_edit.add_variant": { movesMoney: false },
  "cm.order_edit.add_custom_item": { movesMoney: false },
  "cm.order_edit.set_quantity": { movesMoney: false },
  "cm.order_edit.add_discount": { movesMoney: false },
  "cm.order_edit.update_discount": { movesMoney: false },
  "cm.order_edit.remove_discount": { movesMoney: false },
  "cm.order_edit.add_shipping_line": { movesMoney: false },
  "cm.order_edit.update_shipping_line": { movesMoney: false },
  "cm.order_edit.remove_shipping_line": { movesMoney: false },
  "cm.order_edit.discard": { movesMoney: false },
  "cm.order_edit.recalculate_tax": { movesMoney: false },
  "cm.order_edit.commit": { movesMoney: true, measure: (p) => num(p.balanceMinor), measured: "the size of the balance the commit leaves, in minor units" },
  "cm.order_edit.send_payment_link": { movesMoney: true, resumable: true, measure: (p) => num(p.owedMinor), measured: "what the order owes now, in minor units" },
  "cm.order_edit.mark_paid": { movesMoney: true, measure: (p) => num(p.owedMinor), measured: "what the order owes now, in minor units" },
  // Order risk: a fresh assessment reads Stripe's signals and our own order history; it holds the order when the shop's setting says so.
  "cm.order.assess_risk": { movesMoney: false },
  "cm.fraud.override_evaluation": { movesMoney: false },
  "cm.landed_cost.waive_gate": { movesMoney: false },
  "cm.landed_cost.recommit": { movesMoney: false },
  "cm.shop.set_risk_policy": { movesMoney: false },
  "cm.draft_order.create": { movesMoney: false },
  "cm.draft_order.update": { movesMoney: false },
  "cm.draft_order.delete": { movesMoney: false },
  "cm.draft_order.complete": { movesMoney: true, resumable: true, measure: (p) => num(p.totalMinor), measureUnit: "minor", measured: "the draft order's total in minor units" },
  // Gift cards (lane R). Issuing creates stored value that a shopper later spends as money, so it is a money action and is treated like a refund
  // (Base runs it in base mode). Updating a note or expiry and disabling a card create or move no value. No other action creates stored value:
  // there is no gift card adjustment, refund to a gift card or store credit yet; a new one must be added here as movesMoney: true.
  "cm.gift_card.issue": { movesMoney: true, showsOnce: true },
  "cm.giftcard.reissue_code": { movesMoney: false, oneTime: true, showsOnce: "owner" },
  "cm.gift_card.update": { movesMoney: false },
  "cm.gift_card.disable": { movesMoney: false },
  // Returns and exchanges. Return lifecycle actions do not move money; refunds go through `cm.payment.refund`,
  // and collecting a positive exchange balance goes through `cm.return.settle_exchange` (movesMoney: true, measured by amountMinor).
  "cm.return.request": { movesMoney: false, safe: ["idOrNumber"] },
  "cm.return.create": { movesMoney: false },
  "cm.return.approve": { movesMoney: false },
  "cm.return.decline": { movesMoney: false },
  "cm.return.receive": { movesMoney: false },
  "cm.return.restock": { movesMoney: false },
  "cm.return.process": { movesMoney: false },
  "cm.return.dispose": { movesMoney: false },
  "cm.return.remove": { movesMoney: false },
  "cm.return.delivery_create": { movesMoney: false },
  "cm.return.delivery_update": { movesMoney: false },
  "cm.return.cancel": { movesMoney: false },
  "cm.return.close": { movesMoney: false },
  "cm.return.reopen": { movesMoney: false },
  "cm.return.settle_exchange": { movesMoney: true, measure: (p) => num(p.amountMinor), measured: "the exchange balance charged in minor units", resumable: true },
  "cm.return_policy.set": { movesMoney: false },
  "cm.order.release_hold": { movesMoney: false, safe: ["idOrNumber"] },
  "cm.checkout.recover": { movesMoney: false },
  // Run the Payments check now (src/reconcile/run.ts). Resumable: a run that stopped at its time budget is carried on by the same call again.
  "cm.reconcile.run": { movesMoney: false, resumable: true },
  // An owner closes a finding by hand and says why (src/reconcile/dismiss.ts). The reason is free text, so a held request hides it.
  "cm.reconcile.dismiss": { movesMoney: false },
  // Sections and landing pages (lane M): publishing a page or section, and a landing page's ordered sections.
  "cm.content.publish": { movesMoney: false },
  "cm.content.unpublish": { movesMoney: false },
  "cm.landing_page.set_sections": { movesMoney: false },
  // Doors for apps and agents (lane X): a webhook subscription sends every matching event to an address the caller names.
  "cm.webhook.subscribe": { movesMoney: false },
  "cm.webhook.unsubscribe": { movesMoney: false },
  // Changing a subscription (webhookSubscriptionUpdate), the "Send test notification" button, and putting one delivery back in the queue.
  "cm.webhook.update": { movesMoney: false },
  "cm.webhook.send_test": { movesMoney: false },
  // Archway Commerce settings checks: they reach the shop's providers and change nothing.
  "cm.email.send_test": { movesMoney: false },
  "cm.finance.dispute_evidence.submit": { movesMoney: false, resumable: true },
  "cm.media.test_connection": { movesMoney: false },
  "cm.payments.paypal_connect.complete": { movesMoney: false, ownerOnly: true, oneTime: true },
  "cm.payments.stripe_connect.complete": { movesMoney: false, oneTime: true },
  "cm.payments.paypal_connect.disconnect": { movesMoney: false, ownerOnly: true, resumable: true },
  "cm.payments.stripe_connect.disconnect": { movesMoney: false, resumable: true },
  "cm.payments.paypal_connect.start": { movesMoney: false, ownerOnly: true, oneTime: true },
  "cm.payments.stripe_connect.start": { movesMoney: false, oneTime: true },
  "cm.payments.create_routing_rule": { movesMoney: false },
  "cm.payments.retire_routing_rule": { movesMoney: false },
  "cm.payments.paypal_connect.verify": { movesMoney: false, ownerOnly: true, resumable: true },
  "cm.payments.stripe_connect.verify": { movesMoney: false, resumable: true },
  "cm.payments.test_connection": { movesMoney: false },
  "cm.webhook.retry_delivery": { movesMoney: false },
  "cm.webhook.replay_deliveries": { movesMoney: false },
  "cm.payment.refund": { movesMoney: true, measure: (p) => num(p.amountMinor), measureUnit: "minor", measured: "the refund's amount in currency minor units", resumable: true, showsOnce: true, safe: ["idOrNumber"] },
  "cm.payment.reconciliation_resolve": { movesMoney: true, resumable: true, safe: ["operationId", "providerReferenceId"] },
  // Subscriptions (lane S): selling plan groups, and what a customer or staff does to a subscription contract. None of them moves money by itself:
  // cancel, pause and skip stop future charges, resume lets them go on, and every charge is Stripe's own renewal.
  "cm.selling_plan_group.create": { movesMoney: false },
  "cm.selling_plan_group.update": { movesMoney: false },
  "cm.selling_plan_group.delete": { movesMoney: false },
  "cm.subscription.cancel": { movesMoney: false },
  "cm.subscription.fail": { movesMoney: false },
  "cm.subscription.select_delivery": { movesMoney: false },
  "cm.subscription.pause": { movesMoney: false },
  "cm.subscription.resume": { movesMoney: false },
  "cm.subscription.skip": { movesMoney: false, resumable: true },
  // A contract's draft (CORE-SUB-1 phase 2): opening and editing one changes only the draft. Committing it changes what Stripe bills from the next
  // cycle (the lines and the delivery price the draft holds); like a pause or a resume it charges nothing by itself.
  "cm.subscription.draft_open": { movesMoney: false },
  "cm.subscription.draft_edit": { movesMoney: false },
  "cm.subscription.draft_commit": { movesMoney: false },
  // Billing (CORE-SUB-1 phase 3). Moving the next billing date moves when Stripe charges, not what.
  "cm.subscription.set_next_billing_date": { movesMoney: false },
  // An unskip that died is run again by the same request once its claim is stale: it finds its marked skip by its request id (contracts.ts unskipContract).
  "cm.subscription.unskip": { movesMoney: false, resumable: true },
  // A billing attempt (CORE-SUB-2 item 4) pays a cycle's open Stripe invoice: it moves money, so Base runs it in base mode, as a refund.
  "cm.subscription.billing_cycle_batch": { movesMoney: false },
  "cm.subscription.billing_attempt_create": { movesMoney: true },
  // A new contract charges nothing when it is made: its Stripe subscription is on trial until its next billing date.
  "cm.subscription.create": { movesMoney: false },
  "cm.subscription.atomic_create": { movesMoney: false },
  // Which app owns a contract (db/0807): an owner's choice, which lets that app change the contract and no other. Nothing is billed.
  "cm.subscription.assign_app": { movesMoney: false },
  // Shopify importer (lane I). Importing an order records history: no payment is taken or refunded, no stock moves, no mail is sent.
  "cm.customer_segment.create": { movesMoney: false },
  "cm.customer_segment.update": { movesMoney: false },
  "cm.customer_segment.delete": { movesMoney: false },
  "cm.report.create": { movesMoney: false },
  "cm.report.update": { movesMoney: false },
  "cm.report.delete": { movesMoney: false },
  "cm.customer.create": { movesMoney: false },
  "cm.customer.update": { movesMoney: false },
  // Customer depth: the address book. Staff keep a customer's addresses; no money moves.
  "cm.customer.address_create": { movesMoney: false },
  "cm.customer.address_update": { movesMoney: false },
  "cm.customer.address_delete": { movesMoney: false },
  "cm.customer.address_set_default": { movesMoney: false },
  "cm.customer.sms_consent_update": { movesMoney: false },
  "cm.customer.send_invite": { movesMoney: false },
  "cm.customer.merge": { movesMoney: false },
  // Store credit is money the shop owes a customer, so both actions move money. The measure is the amount in minor units.
  "cm.customer.store_credit_credit": { movesMoney: true, measure: (p) => num(p.amountMinor), measured: "the store credit added, in minor units" },
  "cm.customer.store_credit_debit": { movesMoney: true, measure: (p) => num(p.amountMinor), measured: "the store credit taken, in minor units" },
  "cm.customer.comment_add": { movesMoney: false },
  "cm.customer.tax_exemptions_add": { movesMoney: false },
  "cm.customer.tax_exemptions_remove": { movesMoney: false },
  "cm.order.import": { movesMoney: false },
  "cm.product_media.set": { movesMoney: false },
  "cm.import.record_run": { movesMoney: false },
  "cm.import.start": { movesMoney: false },
  "cm.import.upsert_record": { movesMoney: false },
  "cm.gift_card.import": { movesMoney: true },
  // Blogs, articles and shop policies (the pilot store).
  "cm.page.delete": { movesMoney: false },
  "cm.blog.update": { movesMoney: false },
  "cm.blog.delete": { movesMoney: false },
  "cm.blog.publish": { movesMoney: false },
  "cm.blog.unpublish": { movesMoney: false },
  "cm.article.update": { movesMoney: false },
  "cm.article.delete": { movesMoney: false },
  "cm.article.publish": { movesMoney: false },
  "cm.article.unpublish": { movesMoney: false },
  "cm.content.preview": { movesMoney: false, showsOnce: true },
  "cm.blog.create": { movesMoney: false },
  "cm.article.create": { movesMoney: false },
  "cm.policy.set": { movesMoney: false },
  // Store details after setup: name, email, time zone, address. No money moves.
  "cm.shop.update": { movesMoney: false },
  // Ending a request that Base still holds, here, when this server no longer takes Base's decisions (BASE0B). An owner asks, with a reason: no money moves.
  "cm.approval.close": { movesMoney: false },
  "cm.approval.release_refund_reservation": { movesMoney: false },
  // A person says what tax a line's original sale holds, when the engine could not read it back (TAXCALC5). It sets what later credits reverse.
  "cm.order.clear_line_tax_review": { movesMoney: false },
  "cm.checkout.settings_update": { movesMoney: false },
  "cm.privacy.settings_update": { movesMoney: false },
  // Translations of storefront content (db/0887): Shopify's translationsRegister and translationsRemove for one resource and locale.
  "cm.translation.upsert": { movesMoney: false },
  "cm.translation.delete": { movesMoney: false },
  "cm.abandoned_checkout.bulk_archive": { movesMoney: false },
  "cm.abandoned_checkout.update_note": { movesMoney: false },
  // Notifications asked for one at a time (src/email/triggers.ts), and the owner's clearing of a suppressed address (src/email/suppressions.ts).
  "cm.order.send_status_link": { movesMoney: false },
  "cm.order.send_payment_reminder": { movesMoney: false },
  "cm.customer.contact": { movesMoney: false },
  "cm.customer.request_payment_method_update": { movesMoney: false },
  "cm.email.suppression_remove": { movesMoney: false },
  "cm.customer_account.settings_update": { movesMoney: false },
  "cm.checkout.blocks_set": { movesMoney: false },
  // Named checkout links (/buy/<slug>): fixed lines and an optional discount code. A link makes a cart; checkout takes the money.
  "cm.checkout_link.create": { movesMoney: false },
  "cm.checkout_link.update": { movesMoney: false },
  "cm.checkout_link.delete": { movesMoney: false },
  // Storefront search merchandising: synonym groups and the products pinned to the top of a query's results.
  "cm.search.synonym_create": { movesMoney: false },
  "cm.search.synonym_update": { movesMoney: false },
  "cm.search.synonym_delete": { movesMoney: false },
  "cm.search.boost_upsert": { movesMoney: false },
  "cm.search.boost_delete": { movesMoney: false },
  // Server-to-server checkout session creation: creates a priced cart and hosted checkout URL; checkout takes the money.
  "cm.checkout.create_session": { movesMoney: false },
  "cm.checkout.theme_set": { movesMoney: false },
  // Custom pixels and the GTM pixel: code that runs on the checkout, in a sandbox. Only an owner adds, changes, connects or removes one.
  "cm.web_pixel.configure": { movesMoney: false },
  "cm.pixel.create": { movesMoney: false, ownerOnly: true },
  "cm.pixel.update": { movesMoney: false, ownerOnly: true },
  "cm.pixel.connect": { movesMoney: false, ownerOnly: true },
  "cm.pixel.disconnect": { movesMoney: false, ownerOnly: true },
  "cm.pixel.delete": { movesMoney: false, ownerOnly: true },
  // Keys: widening what an agent key may read. No money moves; an owner asks, and it is level 1.
  "cm.key.scope_grant": { movesMoney: false },
  // The admin's own stores. Minting a key makes a credential, revoking ends one: no money moves, an owner asks, and a person approves (level 1).
  "cm.session.console_exchange": { movesMoney: false, showsOnce: "owner" },
  "cm.key.mint": { movesMoney: false, showsOnce: "owner" },
  "cm.key.revoke": { movesMoney: false },
  // A staff key's permission mode and resource scopes (db/0868): no money moves, an owner asks.
  "cm.key.access_set": { movesMoney: false },
  "cm.staff_preference.set": { movesMoney: false },
  "cm.staff_preference.delete": { movesMoney: false },
  // Admin polish: bulk tags/status, product option-and-variant sync, shop settings (timezone).
  "cm.tags.bulk_update": { movesMoney: false },
  "cm.product.bulk_edit": {
    movesMoney: false, measureUnit: "percent", measured: PRICE_CHANGE_UNIT,
    measure: (params: Params) => params.maxPriceChangePercent === "infinity" ? Infinity : num(params.maxPriceChangePercent),
  },
  "cm.product.bulk_status": { movesMoney: false },
  "cm.order.bulk_status": { movesMoney: false },
  "cm.product_options.set": { movesMoney: false, measure: priceChangePercent, measureUnit: "percent", measured: PRICE_CHANGE_UNIT },
  // Functions: Shopify-compatible Wasm functions (install, enable, disable). None moves money directly.
  "cm.function.install": { movesMoney: false, resumable: true },
  "cm.function.enable": { movesMoney: false, resumable: true },
  "cm.function.disable": { movesMoney: false, resumable: true },
  "cm.function.delete": { movesMoney: false },
  "cm.cart_transform.create": { movesMoney: false, resumable: true },
  "cm.cart_transform.delete": { movesMoney: false, resumable: true },
  "cm.payment_customization.create": { movesMoney: false, resumable: true },
  "cm.payment_customization.update": { movesMoney: false, resumable: true },
  "cm.payment_customization.delete": { movesMoney: false, resumable: true },
  "cm.payment_customization.activate": { movesMoney: false, resumable: true },
  "cm.delivery_customization.create": { movesMoney: false, resumable: true },
  "cm.delivery_customization.update": { movesMoney: false, resumable: true },
  "cm.delivery_customization.delete": { movesMoney: false, resumable: true },
  "cm.delivery_customization.activate": { movesMoney: false, resumable: true },
  "cm.validation.create": { movesMoney: false, resumable: true },
  "cm.validation.update": { movesMoney: false, resumable: true },
  "cm.validation.delete": { movesMoney: false, resumable: true },
  // Notification templates: merchant overrides and revert to defaults. No money moves.
  "cm.notification.update": { movesMoney: false },
  "cm.notification.revert": { movesMoney: false },
  "cm.notification.test_send": { movesMoney: false },
  // Apps: making an app, changing it, installing it (granting scopes), uninstalling it, rotating its client secret, and the webhook
  // subscriptions an installed app makes with its own token. No money moves.
  "cm.app.create": { movesMoney: false, showsOnce: "owner" },
  "cm.app.install_source": { movesMoney: false, showsOnce: "owner" },
  "cm.app.upgrade_source": { movesMoney: false, showsOnce: "owner" },
  "cm.app.update": { movesMoney: false },
  "cm.app.install": { movesMoney: false, showsOnce: "owner" },
  "cm.app.uninstall": { movesMoney: false },
  "cm.app.rotate_secret": { movesMoney: false, showsOnce: "owner" },
  "cm.app.webhook_subscribe": { movesMoney: false },
  "cm.app.webhook_unsubscribe": { movesMoney: false },
  "cm.app.webhook_update": { movesMoney: false },
  // Platform apps (GR-19): the platform credential registers a first-party app once and installs it on many shops. The client secret and a first
  // install's access token are shown once.
  "cm.platform_app.create": { movesMoney: false, showsOnce: "owner" },
  "cm.platform_app.update": { movesMoney: false },
  "cm.platform_app.rotate_secret": { movesMoney: false, showsOnce: "owner" },
  "cm.platform_app.disable": { movesMoney: false },
  "cm.platform_app.install": { movesMoney: false, showsOnce: "owner" },
  "cm.platform_app.uninstall": { movesMoney: false },
} as const satisfies Record<string, ActionDef>;

for (const name of Object.keys(moduleActions)) {
  if (Object.hasOwn(coreActions, name)) throw new Error(`Module action already registered: ${name}`);
}
const moduleActionDefs = Object.fromEntries(Object.entries(moduleActions).map(([name, action]) => [name, { movesMoney: action.movesMoney, resumable: true }])) as Record<keyof typeof moduleActions, ActionDef>;
export const ACTIONS = { ...coreActions, ...moduleActionDefs };

export type ActionName = keyof typeof ACTIONS;
export const actionDef = (name: ActionName): ActionDef => ACTIONS[name];
export const isAction = (name: string): name is ActionName => Object.hasOwn(ACTIONS, name);

/** Only an owner may ask for, approve or run it (`ownerOnly`). */
export const isOwnerOnly = (name: string): boolean => isAction(name) && actionDef(name).ownerOnly === true;
