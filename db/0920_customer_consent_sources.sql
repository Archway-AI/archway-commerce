-- migrate: no-transaction
-- migrate: deploy=expand
SET lock_timeout = '5s';

ALTER TABLE base.cm__customer_consents ADD COLUMN IF NOT EXISTS source_location_id uuid;

-- All three states are already valid for SMS. Email pending is distinct from
-- an opt-out and never grants permission to send marketing.
ALTER TABLE base.cm__customer_consents
  DROP CONSTRAINT IF EXISTS cm__customer_consents_state_check,
  ADD CONSTRAINT cm__customer_consents_state_check CHECK (state IN ('subscribed', 'unsubscribed', 'pending')) NOT VALID;
ALTER TABLE base.cm__customer_consents VALIDATE CONSTRAINT cm__customer_consents_state_check;

-- A merge can still rehome the history. Source is immutable even if the
-- original location has since disappeared.
CREATE OR REPLACE TRIGGER cm__customer_consents_immutable BEFORE UPDATE ON base.cm__customer_consents
  FOR EACH ROW EXECUTE FUNCTION base.refuse_column_change('org_id','id','channel','state','source','consented_at','opt_in_level','source_location_id');
RESET lock_timeout;
