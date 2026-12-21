-- 0581: SMS marketing consent next to email consent (lane CUS, unit 3). Applied once, after 0580; never edit it after it is applied.
-- The history table cm__customer_consents now holds both channels. A row is still never edited: a change of mind is a new row. The customer row
-- keeps the latest SMS decision for reads (Shopify's Customer.smsMarketingConsent), as it does for email.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__customer_consents
  DROP CONSTRAINT IF EXISTS cm__customer_consents_channel_check,
  DROP CONSTRAINT IF EXISTS cm__customer_consents_state_check,
  ADD COLUMN IF NOT EXISTS opt_in_level text CHECK (opt_in_level IS NULL OR opt_in_level IN ('SINGLE_OPT_IN', 'CONFIRMED_OPT_IN', 'UNKNOWN')),
  ADD CONSTRAINT cm__customer_consents_channel_check CHECK (channel IN ('email', 'sms')),
  ADD CONSTRAINT cm__customer_consents_state_check CHECK (
    (channel = 'email' AND state IN ('subscribed', 'unsubscribed'))
    OR (channel = 'sms' AND state IN ('subscribed', 'unsubscribed', 'pending')));
-- 0587 redefines this trigger again: a replay of this file finds opt_in_level in it and leaves it.
DO $do$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'base.cm__customer_consents'::regclass AND tgname = 'cm__customer_consents_immutable'
                   AND pg_get_triggerdef(oid) LIKE '%opt_in_level%') THEN
    DROP TRIGGER IF EXISTS cm__customer_consents_immutable ON base.cm__customer_consents;
    CREATE TRIGGER cm__customer_consents_immutable BEFORE UPDATE ON base.cm__customer_consents
      FOR EACH ROW EXECUTE FUNCTION base.refuse_column_change('org_id','id','customer_id','channel','state','source','consented_at','opt_in_level');
  END IF;
END $do$;

ALTER TABLE base.cm__customers
  ADD COLUMN IF NOT EXISTS sms_marketing_state text NOT NULL DEFAULT 'not_subscribed' CHECK (sms_marketing_state IN ('not_subscribed', 'pending', 'subscribed', 'unsubscribed')),
  ADD COLUMN IF NOT EXISTS sms_opt_in_level text CHECK (sms_opt_in_level IS NULL OR sms_opt_in_level IN ('SINGLE_OPT_IN', 'CONFIRMED_OPT_IN', 'UNKNOWN')),
  ADD COLUMN IF NOT EXISTS sms_consent_source text,
  ADD COLUMN IF NOT EXISTS sms_consent_at timestamptz;
COMMIT;
