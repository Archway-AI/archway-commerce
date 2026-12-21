-- A checkout's gift card hold ends once: committed into a sale or released, never both and never twice. finishTender reads the ledger first,
-- and this index is what holds when two writers read before either wrote.
BEGIN;
CREATE UNIQUE INDEX IF NOT EXISTS cm__gift_card_ledger_closed_once ON base.cm__gift_card_ledger (org_id, gift_card_id, ref_type, ref_id)
  WHERE kind IN ('commit','release') AND ref_id IS NOT NULL;
COMMIT;
