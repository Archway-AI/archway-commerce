BEGIN;
DO $migration$
BEGIN
  IF to_regclass('base.cm__gift_card_guesses') IS NOT NULL THEN
    RETURN;
  END IF;

ALTER TABLE base.cm__gift_card_ledger
  DROP CONSTRAINT cm__gift_card_ledger_amount_minor_check,
  DROP CONSTRAINT cm__gift_card_ledger_kind_check,
  DROP CONSTRAINT cm__gift_card_ledger_check,
  ADD CHECK ((kind IN ('issue','release','refund') AND amount_minor > 0)
          OR (kind IN ('redeem','pending') AND amount_minor < 0)
          OR (kind = 'commit' AND amount_minor = 0));
CREATE INDEX cm__gift_card_ledger_ref_ix ON base.cm__gift_card_ledger (org_id,ref_type,ref_id);

ALTER TABLE base.cm__payment_transactions
  ADD COLUMN provider text NOT NULL DEFAULT 'stripe',
  ADD COLUMN gift_card_id uuid,
  ADD FOREIGN KEY (org_id,gift_card_id) REFERENCES base.cm__gift_cards(org_id,id),
  ADD CHECK ((provider = 'stripe' AND gift_card_id IS NULL) OR (provider = 'gift_card' AND gift_card_id IS NOT NULL));
CREATE TRIGGER cm__payment_tender_immutable BEFORE UPDATE ON base.cm__payment_transactions
  FOR EACH ROW EXECUTE FUNCTION base.refuse_column_change('provider','gift_card_id');
ALTER TABLE base.cm__refunds ADD COLUMN gift_transaction_id uuid,
  ADD FOREIGN KEY (org_id,gift_transaction_id) REFERENCES base.cm__payment_transactions(org_id,id);
ALTER TABLE base.cm__checkouts ADD COLUMN gift_card_minor bigint NOT NULL DEFAULT 0 CHECK (gift_card_minor >= 0),
  ADD COLUMN tax_calculation_id text, ADD COLUMN tax_transaction_id text, ADD COLUMN gift_delivery_address jsonb;

-- A single counter per scoped key, reused in the next window. Only failed code lookups consume guesses.
CREATE TABLE base.cm__gift_card_guesses (
  org_id uuid NOT NULL REFERENCES base.orgs(id), key_hash text NOT NULL,
  window_start timestamptz NOT NULL, failures integer NOT NULL DEFAULT 0,
  PRIMARY KEY(org_id,key_hash)
);
CREATE INDEX cm__gift_card_guesses_expiry_ix ON base.cm__gift_card_guesses(org_id,window_start);
END
$migration$;
COMMIT;
