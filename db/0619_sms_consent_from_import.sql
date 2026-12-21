-- 0591: one SMS consent model (MQ7B merge of lanes IMP and CUS). Applied once, after 0590; never edit it after it is applied.
-- IMP (0285) kept the latest SMS decision of an imported customer as a jsonb snapshot, cm__customers.sms_marketing_consent. CUS (0581) keeps it
-- as a history row in cm__customer_consents (channel sms) and copies the latest onto the customer's sms_marketing_* columns. Reads and writes now
-- use CUS's. This copies a snapshot that has no decision of CUS's yet into the history and the columns. NOT_SUBSCRIBED, REDACTED and INVALID are
-- states, not decisions, and are left out. The jsonb column stays (additive only) and is no longer read or written.
BEGIN;
SET LOCAL lock_timeout = '5s';
WITH snap AS (
  SELECT org_id, id AS customer_id, lower(sms_marketing_consent->>'marketingState') AS state,
         COALESCE((sms_marketing_consent->>'consentUpdatedAt')::timestamptz, updated_at) AS at
    FROM base.cm__customers
   WHERE sms_marketing_consent IS NOT NULL AND sms_marketing_state = 'not_subscribed' AND sms_consent_at IS NULL
     AND lower(sms_marketing_consent->>'marketingState') IN ('subscribed', 'unsubscribed', 'pending')
), hist AS (
  INSERT INTO base.cm__customer_consents (org_id, id, customer_id, channel, state, source, opt_in_level, consented_at)
  SELECT org_id, gen_random_uuid(), customer_id, 'sms', state, 'import', 'UNKNOWN', at FROM snap
  RETURNING customer_id
)
UPDATE base.cm__customers c SET sms_marketing_state = s.state, sms_opt_in_level = 'UNKNOWN', sms_consent_source = 'import', sms_consent_at = s.at
  FROM snap s WHERE c.org_id = s.org_id AND c.id = s.customer_id;
COMMIT;
