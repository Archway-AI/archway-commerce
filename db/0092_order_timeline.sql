BEGIN;
CREATE TABLE IF NOT EXISTS base.cm__order_comments (
  org_id uuid NOT NULL,
  id uuid NOT NULL,
  order_id uuid NOT NULL,
  author text NOT NULL,
  message text NOT NULL CHECK (length(trim(message)) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders (org_id, id)
);
CREATE INDEX IF NOT EXISTS cm__order_comments_order_ix ON base.cm__order_comments (org_id, order_id, created_at, id);

-- Link existing events to the order. A return or fulfillment has its own id.
DO $migration$
BEGIN
  IF to_regprocedure('base.cm_timeline_order_id(text, jsonb)') IS NOT NULL THEN
    RETURN;
  END IF;

CREATE FUNCTION base.cm_timeline_order_id(topic text, payload jsonb)
RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE
    WHEN topic = 'orders/edited' THEN payload #>> '{order,id}'
    WHEN topic = 'orders/comment_added' THEN NULL
    WHEN topic LIKE 'orders/%' OR topic = 'refunds/create' THEN payload ->> 'id'
    WHEN topic LIKE 'fulfillments/%' AND payload -> 'imported' = 'true'::jsonb THEN payload ->> 'id'
    WHEN topic LIKE 'fulfillments/%' OR topic LIKE 'returns/%' THEN payload ->> 'order_id'
  END
$$;
END
$migration$;
CREATE INDEX IF NOT EXISTS cm__outbox_order_timeline_ix
  ON base.cm__outbox (org_id, base.cm_timeline_order_id(topic, payload), created_at, id)
  WHERE base.cm_timeline_order_id(topic, payload) IS NOT NULL;
COMMIT;
