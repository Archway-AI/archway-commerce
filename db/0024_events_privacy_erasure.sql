-- 0024: lets a customer's privacy erasure change cm__events. Applied after 0023.
-- Additive in effect: with nothing set, cm__events stays append-only exactly as 0013 made it. Deploy order: run this file, then deploy.
--
--   * Only the redaction code sets `cm.privacy_erasure` ('on', local to its transaction). While it is on, a DELETE is allowed, and an UPDATE is
--     allowed only when it leaves every column but client_id, session_id and context as it was (the ids that say whose browser it was, and the
--     user agent). TRUNCATE is always refused.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $migration$
BEGIN
  -- The 0025 column proves this migration already ran, even if a later file restored the 0013 function.
  IF EXISTS (SELECT 1 FROM pg_attribute
             WHERE attrelid = 'base.cm__webhook_subscriptions'::regclass AND attname = 'failing_since' AND NOT attisdropped) THEN
    RETURN;
  END IF;

  IF pg_get_functiondef(to_regprocedure('base.cm__events_append_only()')) IS DISTINCT FROM $previous$CREATE OR REPLACE FUNCTION base.cm__events_append_only()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  RAISE EXCEPTION 'cm__events is append-only' USING ERRCODE = 'restrict_violation';
END $function$
$previous$ THEN
    RETURN;
  END IF;

CREATE OR REPLACE FUNCTION base.cm__events_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_LEVEL = 'ROW' AND current_setting('cm.privacy_erasure', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    IF TG_OP = 'UPDATE'
       AND (NEW.org_id, NEW.id, NEW.event_id, NEW.name, NEW.source, NEW.occurred_at, NEW.received_at, NEW.data)
           IS NOT DISTINCT FROM (OLD.org_id, OLD.id, OLD.event_id, OLD.name, OLD.source, OLD.occurred_at, OLD.received_at, OLD.data) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'cm__events is append-only' USING ERRCODE = 'restrict_violation';
END $$;
END
$migration$;

COMMIT;
