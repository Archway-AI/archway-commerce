-- 0284: what the Shopify-style admin needs the engine to keep (lane AUX2). Applied once, after 0283; never edit it after it is applied. (Lane AUX2 named it 0130.)
-- Additive: cost per item on a variant (Shopify InventoryItem.unitCost) and per-staff preferences (saved views). Order timeline comments
-- are 0092's cm__order_comments (lane GAP); AUX2's own copy of that table was dropped at the merge.
-- Every table carries org_id, and every foreign key carries it on both sides.
BEGIN;
ALTER TABLE base.cm__variants ADD COLUMN IF NOT EXISTS cost_minor bigint CHECK (cost_minor IS NULL OR cost_minor >= 0);

CREATE TABLE IF NOT EXISTS base.cm__staff_preferences (
  org_id uuid NOT NULL REFERENCES base.orgs(id),
  principal_id uuid NOT NULL,
  key text NOT NULL CHECK (key ~ '^[a-z][a-z0-9_.:-]{0,63}$'),
  value jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, principal_id, key)
);
COMMIT;
