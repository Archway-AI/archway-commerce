-- 0590: the customers/merge webhook payload now uses Shopify's key names (lane CUS). Applied once, after 0589; never edit it after it is applied.
-- The timeline function reads the kept customer from the new key and still reads the old one, so events written before this change keep the same
-- value (the function is IMMUTABLE and cm__outbox_customer_timeline_ix is built on it, so an old row must not change its value).
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE OR REPLACE FUNCTION base.cm_timeline_customer_id(topic text, payload jsonb)
RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE
    WHEN topic IN ('customers/create', 'customers/update', 'customers/enable') THEN payload ->> 'id'
    WHEN topic IN ('customers/data_request', 'customers/redact') THEN payload #>> '{customer,id}'
    WHEN topic LIKE 'customer_addresses/%' OR topic IN ('customer_sessions/create', 'customer_invites/create') THEN payload ->> 'customer_id'
    WHEN topic = 'customers/merge' THEN substring(COALESCE(payload ->> 'admin_graphql_api_customer_kept_id', payload ->> 'customer_kept') FROM '[0-9]+$')
  END
$$;
COMMIT;
