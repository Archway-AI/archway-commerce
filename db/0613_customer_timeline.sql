-- 0585: the customer timeline (lane CUS, unit 7). Applied once, after 0584; never edit it after it is applied.
-- Staff comments on a customer, and the function that finds a customer's outbox events (indexed by 0592). Same pattern as the order timeline (0092).
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TABLE IF NOT EXISTS base.cm__customer_comments (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  customer_id uuid NOT NULL,
  author text NOT NULL,
  message text NOT NULL CHECK (length(trim(message)) > 0 AND length(message) <= 5000),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, customer_id) REFERENCES base.cm__customers (org_id, id)
);
CREATE INDEX IF NOT EXISTS cm__customer_comments_customer_ix ON base.cm__customer_comments (org_id, customer_id, created_at, id);

-- The legacy id of the customer an outbox event is about, or NULL for an event that is not on a customer's timeline.
-- Consent changes are read from cm__customer_consents and comments from their own table, so they are not listed here.
-- 0590 redefines this function: a replay of this file leaves 0590's body.
DO $do$ BEGIN
  IF to_regprocedure('base.cm_timeline_customer_id(text,jsonb)') IS NULL THEN
    CREATE FUNCTION base.cm_timeline_customer_id(topic text, payload jsonb)
    RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$
      SELECT CASE
        WHEN topic IN ('customers/create', 'customers/update', 'customers/enable') THEN payload ->> 'id'
        WHEN topic IN ('customers/data_request', 'customers/redact') THEN payload #>> '{customer,id}'
        WHEN topic LIKE 'customer_addresses/%' OR topic IN ('customer_sessions/create', 'customer_invites/create') THEN payload ->> 'customer_id'
        WHEN topic = 'customers/merge' THEN substring(payload ->> 'customer_kept' FROM '[0-9]+$')
      END
    $$;
  END IF;
END $do$;
-- The index that finds a customer's events on cm__outbox is built CONCURRENTLY by 0592: a plain CREATE INDEX here would hold SHARE on cm__outbox,
-- which every governed write and every checkout inserts into, until COMMIT (MQ7B4).
COMMIT;
