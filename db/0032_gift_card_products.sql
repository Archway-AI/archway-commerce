-- 0032: gift cards sold as products (lane EDGEFIX, GIFT-11). Applied once, after 0031; never edit it after it is applied. (Lane EDGEFIX named it 0101.) Additive.
--
--   * cm__order_gift_cards: the gift card issued for one unit of a gift card product line when its order was paid. One row per line and unit, so a
--     replayed payment event cannot issue a card twice. `code` is the card's code in the form shown to the buyer: the buyer is shown it on the thank-you
--     page and in the confirmation email, and the order shows it to staff. (cm__gift_cards keeps only the code's hash.)
BEGIN;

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
