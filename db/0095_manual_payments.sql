BEGIN;
DO $migration$
BEGIN
  IF to_regclass('base.cm__manual_payment_once') IS NOT NULL THEN
    RETURN;
  END IF;

ALTER TABLE base.cm__orders
  ADD COLUMN manual_payment boolean NOT NULL DEFAULT false,
  ADD COLUMN manual_paid_edit_minor bigint NOT NULL DEFAULT 0,
  ADD CHECK (manual_paid_edit_minor = 0 OR manual_payment),
  ADD CHECK (NOT manual_payment OR (draft_order_id IS NOT NULL AND checkout_id IS NULL
    AND stripe_checkout_session_id = 'manual_' || id::text AND stripe_payment_intent_id IS NULL
    AND stripe_charge_id IS NULL AND stripe_invoice_id IS NULL AND stripe_amount_total_minor = 0));

ALTER TABLE base.cm__order_lines ADD COLUMN manual_paid_quantity integer CHECK (manual_paid_quantity >= 0);

ALTER TABLE base.cm__payment_transactions
  DROP CONSTRAINT cm__payment_transactions_kind_check,
  ADD CHECK (kind IN ('authorization','capture','sale','void','refund','dispute','manual')),
  DROP CONSTRAINT cm__payment_transactions_check,
  ADD CHECK ((provider = 'stripe' AND gift_card_id IS NULL AND kind <> 'manual')
    OR (provider = 'gift_card' AND gift_card_id IS NOT NULL AND kind <> 'manual')
    OR (provider = 'manual' AND gift_card_id IS NULL AND kind = 'manual' AND status = 'succeeded'));
CREATE UNIQUE INDEX cm__manual_payment_once ON base.cm__payment_transactions (org_id, order_id) WHERE kind = 'manual';
END
$migration$;
COMMIT;
