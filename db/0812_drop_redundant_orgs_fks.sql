-- migrate: no-transaction
-- Each child below has a validated, enforced composite FK mapping org_id to
-- the same org_id on its parent. Every referencing column is NOT NULL and
-- each delete action is NO ACTION or RESTRICT. Following decreasing BFS
-- depths reaches a retained org_id -> base.orgs(id) FK within three edges.
-- Removing these probes together preserves strict reachability for all 141 anchored tables
-- at 0811. The other 21 tables are outside this proof and unchanged.
SET lock_timeout = '5s';

ALTER TABLE base.cm__agent_checkouts DROP CONSTRAINT IF EXISTS cm__agent_checkouts_org_id_fkey;
ALTER TABLE base.cm__agent_payment_attempts DROP CONSTRAINT IF EXISTS cm__agent_payment_attempts_org_id_fkey;
ALTER TABLE base.cm__app_auth_codes DROP CONSTRAINT IF EXISTS cm__app_auth_codes_org_id_fkey;
ALTER TABLE base.cm__app_installations DROP CONSTRAINT IF EXISTS cm__app_installations_org_id_fkey;
ALTER TABLE base.cm__app_tokens DROP CONSTRAINT IF EXISTS cm__app_tokens_org_id_fkey;
ALTER TABLE base.cm__auth_codes DROP CONSTRAINT IF EXISTS cm__auth_codes_org_id_fkey;
ALTER TABLE base.cm__bundle_components DROP CONSTRAINT IF EXISTS cm__bundle_components_org_id_fkey;
ALTER TABLE base.cm__cart_lines DROP CONSTRAINT IF EXISTS cm__cart_lines_org_id_fkey;
ALTER TABLE base.cm__checkouts DROP CONSTRAINT IF EXISTS cm__checkouts_org_id_fkey;
ALTER TABLE base.cm__customer_addresses DROP CONSTRAINT IF EXISTS cm__customer_addresses_org_id_fkey;
ALTER TABLE base.cm__customer_comments DROP CONSTRAINT IF EXISTS cm__customer_comments_org_id_fkey;
ALTER TABLE base.cm__customer_consents DROP CONSTRAINT IF EXISTS cm__customer_consents_org_id_fkey;
ALTER TABLE base.cm__customer_invites DROP CONSTRAINT IF EXISTS cm__customer_invites_org_id_fkey;
ALTER TABLE base.cm__customer_merges DROP CONSTRAINT IF EXISTS cm__customer_merges_org_id_fkey;
ALTER TABLE base.cm__customer_payment_methods DROP CONSTRAINT IF EXISTS cm__customer_payment_methods_org_id_fkey;
ALTER TABLE base.cm__customer_tokens DROP CONSTRAINT IF EXISTS cm__customer_tokens_org_id_fkey;
ALTER TABLE base.cm__disputes DROP CONSTRAINT IF EXISTS cm__disputes_org_id_fkey;
ALTER TABLE base.cm__fulfillment_events DROP CONSTRAINT IF EXISTS cm__fulfillment_events_org_id_fkey;
ALTER TABLE base.cm__fulfillment_holds DROP CONSTRAINT IF EXISTS cm__fulfillment_holds_org_id_fkey;
ALTER TABLE base.cm__fulfillment_lines DROP CONSTRAINT IF EXISTS cm__fulfillment_lines_org_id_fkey;
ALTER TABLE base.cm__fulfillment_order_lines DROP CONSTRAINT IF EXISTS cm__fulfillment_order_lines_org_id_fkey;
ALTER TABLE base.cm__fulfillment_order_moves DROP CONSTRAINT IF EXISTS cm__fulfillment_order_moves_org_id_fkey;
ALTER TABLE base.cm__fulfillment_orders DROP CONSTRAINT IF EXISTS cm__fulfillment_orders_org_id_fkey;
ALTER TABLE base.cm__fulfillments DROP CONSTRAINT IF EXISTS cm__fulfillments_org_id_fkey;
ALTER TABLE base.cm__gift_card_ledger DROP CONSTRAINT IF EXISTS cm__gift_card_ledger_org_id_fkey;
ALTER TABLE base.cm__gov_outcome_outbox DROP CONSTRAINT IF EXISTS cm__gov_outcome_outbox_org_id_fkey;
ALTER TABLE base.cm__inventory_adjustments DROP CONSTRAINT IF EXISTS cm__inventory_adjustments_org_id_fkey;
ALTER TABLE base.cm__inventory_levels DROP CONSTRAINT IF EXISTS cm__inventory_levels_org_id_fkey;
ALTER TABLE base.cm__inventory_reservations DROP CONSTRAINT IF EXISTS cm__inventory_reservations_org_id_fkey;
ALTER TABLE base.cm__inventory_transfer_lines DROP CONSTRAINT IF EXISTS cm__inventory_transfer_lines_org_id_fkey;
ALTER TABLE base.cm__inventory_transfers DROP CONSTRAINT IF EXISTS cm__inventory_transfers_org_id_fkey;
ALTER TABLE base.cm__local_delivery_settings DROP CONSTRAINT IF EXISTS cm__local_delivery_settings_org_id_fkey;
ALTER TABLE base.cm__local_delivery_zones DROP CONSTRAINT IF EXISTS cm__local_delivery_zones_org_id_fkey;
ALTER TABLE base.cm__metaobjects DROP CONSTRAINT IF EXISTS cm__metaobjects_org_id_fkey;
ALTER TABLE base.cm__order_discounts DROP CONSTRAINT IF EXISTS cm__order_discounts_org_id_fkey;
ALTER TABLE base.cm__order_edit_sessions DROP CONSTRAINT IF EXISTS cm__order_edit_sessions_org_id_fkey;
ALTER TABLE base.cm__order_edits DROP CONSTRAINT IF EXISTS cm__order_edits_org_id_fkey;
ALTER TABLE base.cm__order_gift_cards DROP CONSTRAINT IF EXISTS cm__order_gift_cards_org_id_fkey;
ALTER TABLE base.cm__order_lines DROP CONSTRAINT IF EXISTS cm__order_lines_org_id_fkey;
ALTER TABLE base.cm__order_risk_assessments DROP CONSTRAINT IF EXISTS cm__order_risk_assessments_org_id_fkey;
ALTER TABLE base.cm__payment_attempts DROP CONSTRAINT IF EXISTS cm__payment_attempts_org_id_fkey;
ALTER TABLE base.cm__payment_transactions DROP CONSTRAINT IF EXISTS cm__payment_transactions_org_id_fkey;
ALTER TABLE base.cm__privacy_requests DROP CONSTRAINT IF EXISTS cm__privacy_requests_org_id_fkey;
ALTER TABLE base.cm__purchase_order_lines DROP CONSTRAINT IF EXISTS cm__purchase_order_lines_org_id_fkey;
ALTER TABLE base.cm__purchase_orders DROP CONSTRAINT IF EXISTS cm__purchase_orders_org_id_fkey;
ALTER TABLE base.cm__refund_lines DROP CONSTRAINT IF EXISTS cm__refund_lines_org_id_fkey;
ALTER TABLE base.cm__refund_plans DROP CONSTRAINT IF EXISTS cm__refund_plans_org_id_fkey;
ALTER TABLE base.cm__refunds DROP CONSTRAINT IF EXISTS cm__refunds_org_id_fkey;
ALTER TABLE base.cm__return_exchange_lines DROP CONSTRAINT IF EXISTS cm__return_exchange_lines_org_id_fkey;
ALTER TABLE base.cm__return_lines DROP CONSTRAINT IF EXISTS cm__return_lines_org_id_fkey;
ALTER TABLE base.cm__return_settlements DROP CONSTRAINT IF EXISTS cm__return_settlements_org_id_fkey;
ALTER TABLE base.cm__returns DROP CONSTRAINT IF EXISTS cm__returns_org_id_fkey;
ALTER TABLE base.cm__store_credit_entries DROP CONSTRAINT IF EXISTS cm__store_credit_entries_org_id_fkey;
ALTER TABLE base.cm__subscription_billing_attempts DROP CONSTRAINT IF EXISTS cm__subscription_billing_attempts_org_id_fkey;
ALTER TABLE base.cm__subscription_contracts DROP CONSTRAINT IF EXISTS cm__subscription_contracts_org_id_fkey;
ALTER TABLE base.cm__subscription_cycle_charge_attempts DROP CONSTRAINT IF EXISTS cm__subscription_cycle_charge_attempts_org_id_fkey;
ALTER TABLE base.cm__subscription_cycle_charges DROP CONSTRAINT IF EXISTS cm__subscription_cycle_charges_org_id_fkey;
ALTER TABLE base.cm__subscription_discounts DROP CONSTRAINT IF EXISTS cm__subscription_discounts_org_id_fkey;
ALTER TABLE base.cm__ucp_cart_origins DROP CONSTRAINT IF EXISTS cm__ucp_cart_origins_org_id_fkey;
ALTER TABLE base.cm__variants DROP CONSTRAINT IF EXISTS cm__variants_org_id_fkey;

RESET lock_timeout;
