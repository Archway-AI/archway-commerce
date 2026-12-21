-- Match the purchased-card mapping installed by integration migration 0032.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS base.cm__order_gift_cards (
  org_id uuid NOT NULL REFERENCES base.orgs(id),
  id uuid NOT NULL,
  order_id uuid NOT NULL,
  order_line_id uuid NOT NULL,
  /** 1..quantity: which unit of the line this card is. */
  unit_index integer NOT NULL CHECK (unit_index > 0),
  gift_card_id uuid NOT NULL,
  code text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, order_line_id, unit_index),
  UNIQUE (org_id, gift_card_id),
  FOREIGN KEY (org_id, order_id, order_line_id) REFERENCES base.cm__order_lines(org_id, order_id, id),
  FOREIGN KEY (org_id, gift_card_id) REFERENCES base.cm__gift_cards(org_id, id)
);

COMMIT;
