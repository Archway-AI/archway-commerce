-- 0011: returns, gift cards and abandoned-checkout reminders (lane R, sprint A7). Applied after 0009 (0010 belongs to another lane and
-- this file does not depend on it). Additive: code that does not know these tables and columns neither reads nor writes them.
-- Deploy order: run this file, then deploy. The application computes the hashes.
--
--   cm__returns, cm__return_lines   a customer's request to send goods back, in Shopify's states (requested, open = approved, declined,
--                                   closed). A line records how many units were asked for, received and put back on the shelf. A refund
--                                   is not stored here: it is a governed cm.payment.refund request that names the return in its params.
--   cm__gift_cards                  one row per card. Only the sha256 of the code is stored, and the last characters for display.
--                                   `balance_minor` is the one number the database refuses to let go below zero.
--   cm__gift_card_ledger            append-only: every change of a balance is a row (the issue, each redemption), with the balance after it.
--   cm__carts.gift_card_ids         the cards a shopper put on a cart, by id: the code itself is never kept on a cart.
--   cm__outbox_abandoned_cart_ux    one abandoned-checkout reminder per cart, whatever starts the job twice.
BEGIN;
DO $migration$
BEGIN
  IF to_regclass('base.cm__gift_card_ledger') IS NOT NULL THEN
    RETURN;
  END IF;
SET LOCAL lock_timeout = '5s';

-- Returns --------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS base.cm__returns (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  order_id uuid NOT NULL,
  -- 1, 2, 3 ... within the order: the return is named `#<order number>-R<number>`.
  number integer NOT NULL CHECK (number > 0),
  status text NOT NULL CHECK (status IN ('requested', 'open', 'declined', 'closed')),
  note text,
  requested_by text NOT NULL CHECK (length(requested_by) BETWEEN 1 AND 200),
  decline_reason text CHECK (decline_reason IN ('final_sale', 'return_period_ended', 'other')),
  decline_note text,
  requested_at timestamptz NOT NULL DEFAULT now(),
  approved_at timestamptz,
  declined_at timestamptz,
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  UNIQUE (org_id, order_id, number),
  UNIQUE (org_id, order_id, id),
  FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders (org_id, id),
  CHECK ((status = 'declined') = (decline_reason IS NOT NULL AND declined_at IS NOT NULL)),
  CHECK ((status IN ('open', 'closed')) = (approved_at IS NOT NULL)),
  CHECK ((status = 'closed') = (closed_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS cm__returns_order_ix ON base.cm__returns (org_id, order_id, number);
CREATE INDEX IF NOT EXISTS cm__returns_status_ix ON base.cm__returns (org_id, status, requested_at DESC);

CREATE TABLE IF NOT EXISTS base.cm__return_lines (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  return_id uuid NOT NULL,
  order_id uuid NOT NULL,
  order_line_id uuid NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  -- Shopify's ReturnReason.
  reason text NOT NULL CHECK (reason IN ('color', 'defective', 'not_as_described', 'other', 'size_too_large', 'size_too_small', 'style', 'unknown', 'unwanted', 'wrong_item')),
  customer_note text,
  received_quantity integer NOT NULL DEFAULT 0 CHECK (received_quantity >= 0),
  restocked_quantity integer NOT NULL DEFAULT 0 CHECK (restocked_quantity >= 0),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, return_id, order_line_id),
  FOREIGN KEY (org_id, order_id, return_id) REFERENCES base.cm__returns (org_id, order_id, id),
  FOREIGN KEY (org_id, order_id, order_line_id) REFERENCES base.cm__order_lines (org_id, order_id, id),
  CHECK (received_quantity <= quantity),
  CHECK (restocked_quantity <= received_quantity)
);
CREATE INDEX IF NOT EXISTS cm__return_lines_order_line_ix ON base.cm__return_lines (org_id, order_line_id);

-- Gift cards -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS base.cm__gift_cards (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  -- sha256 of the code in its normal form (upper case, without spaces and dashes). The code itself is shown once, when the card is issued.
  code_sha256 text NOT NULL CHECK (code_sha256 ~ '^[0-9a-f]{64}$'),
  last_characters text NOT NULL CHECK (length(last_characters) = 4),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  initial_minor bigint NOT NULL CHECK (initial_minor > 0),
  -- What is left. Every change of it is a row of cm__gift_card_ledger in the same transaction; the database refuses a negative balance.
  balance_minor bigint NOT NULL CHECK (balance_minor >= 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  note text,
  expires_at timestamptz,
  disabled_at timestamptz,
  issued_by text NOT NULL CHECK (length(issued_by) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  UNIQUE (org_id, code_sha256),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id),
  CHECK (balance_minor <= initial_minor),
  CHECK ((status = 'disabled') = (disabled_at IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS base.cm__gift_card_ledger (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  gift_card_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('issue', 'redeem')),
  -- Plus for money put on the card, minus for money taken off it.
  amount_minor bigint NOT NULL CHECK (amount_minor <> 0),
  balance_after_minor bigint NOT NULL CHECK (balance_after_minor >= 0),
  -- What caused it: the governance request that issued the card, the checkout or order that spent it.
  ref_type text,
  ref_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, gift_card_id) REFERENCES base.cm__gift_cards (org_id, id),
  CHECK ((kind = 'issue' AND amount_minor > 0) OR (kind = 'redeem' AND amount_minor < 0)),
  CHECK ((ref_type IS NULL) = (ref_id IS NULL))
);
-- One spend per card and cause: a retried redemption cannot take the money twice.
CREATE UNIQUE INDEX IF NOT EXISTS cm__gift_card_ledger_once ON base.cm__gift_card_ledger (org_id, gift_card_id, kind, ref_type, ref_id) WHERE ref_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS cm__gift_card_ledger_card_ix ON base.cm__gift_card_ledger (org_id, gift_card_id, created_at, id);
CREATE TRIGGER cm__gift_card_ledger_immutable BEFORE UPDATE ON base.cm__gift_card_ledger
  FOR EACH ROW EXECUTE FUNCTION base.refuse_column_change('org_id','id','gift_card_id','kind','amount_minor','balance_after_minor','ref_type','ref_id','created_at');
CREATE TRIGGER cm__gift_card_ledger_append_only BEFORE DELETE OR TRUNCATE ON base.cm__gift_card_ledger
  FOR EACH STATEMENT EXECUTE FUNCTION base.cm__refuse_delete();

-- The gift cards on a cart, by id and in the order the shopper entered them.
ALTER TABLE base.cm__carts ADD COLUMN IF NOT EXISTS gift_card_ids uuid[] NOT NULL DEFAULT '{}';

-- Abandoned checkouts --------------------------------------------------------------------
-- The reminder is an outbox row (topic checkouts/abandoned) with the cart's id in its payload. At most one per cart.
CREATE UNIQUE INDEX IF NOT EXISTS cm__outbox_abandoned_cart_ux ON base.cm__outbox (org_id, (payload ->> 'cartId')) WHERE topic = 'checkouts/abandoned';

END
$migration$;
COMMIT;
