-- 0583: customer account invitations (lane CUS, unit 5). Applied once, after 0582; never edit it after it is applied.
-- The account state (Shopify's CustomerState: DISABLED, INVITED, ENABLED, DECLINED) is not stored: a customer who proved their email by signing in
-- is ENABLED (email_verified_at), one with an invitation on record is INVITED (account_invited_at), the rest are DISABLED. DECLINED is never
-- produced, because Archway's invitation has no decline link.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__customers ADD COLUMN IF NOT EXISTS account_invited_at timestamptz;

-- One row per invitation asked for: the subject and message the staff member chose, and whether an email could be queued. Nothing here is a secret.
CREATE TABLE IF NOT EXISTS base.cm__customer_invites (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  customer_id uuid NOT NULL,
  request_id text NOT NULL,
  subject text,
  custom_message text,
  -- queued: handed to the email path (the outbox row customer_invites/create). not_configured: no sender is set up, so nothing was queued.
  email_status text NOT NULL CHECK (email_status IN ('queued', 'not_configured')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, customer_id) REFERENCES base.cm__customers (org_id, id)
);
CREATE INDEX IF NOT EXISTS cm__customer_invites_customer_ix ON base.cm__customer_invites (org_id, customer_id, created_at);
COMMIT;
