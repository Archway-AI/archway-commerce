BEGIN;

ALTER TABLE base.cm__shops ADD COLUMN IF NOT EXISTS staff_notification_addresses text[] NOT NULL DEFAULT '{}';
-- These delivery-only fields never enter webhook payloads. A gift code is sealed
-- before insertion and the email deliverer clears the ciphertext on completion.
ALTER TABLE base.cm__outbox ADD COLUMN IF NOT EXISTS email_recipient text, ADD COLUMN IF NOT EXISTS email_envelope text;

DO $migration$
BEGIN
  IF to_regprocedure('base.cm_queue_staff_order_mail()') IS NOT NULL THEN
    RETURN;
  END IF;

CREATE FUNCTION base.cm_queue_staff_order_mail() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO base.cm__outbox (org_id, id, topic, payload, email_recipient)
    SELECT NEW.org_id, gen_random_uuid(), 'staff_notifications/new_order',
           jsonb_build_object('id', NEW.payload->>'id'), r.address
    FROM (SELECT DISTINCT lower(trim(a)) AS address
          FROM base.cm__shops s CROSS JOIN LATERAL unnest(s.staff_notification_addresses) a
          WHERE s.org_id = NEW.org_id AND trim(a) <> '') r;
  RETURN NEW;
END
$$;
CREATE TRIGGER cm_queue_staff_order_mail AFTER INSERT ON base.cm__outbox
  FOR EACH ROW WHEN (NEW.topic = 'orders/create' AND coalesce(NEW.payload->>'imported', '') <> 'true')
  EXECUTE FUNCTION base.cm_queue_staff_order_mail();
END
$migration$;

COMMIT;
