-- 0884: email suppression list (T1-NOTIF-BOUNCES). A hard bounce or spam complaint reported by Resend (Svix-signed) or Amazon SES (SNS)
-- suppresses the address for that shop, so deliverEmails stops mailing it and the shop's sender reputation is protected.
-- Only a per-org HMAC-SHA256 of the lower-cased address is stored (src/email/suppressions.ts suppressionHash), never the address, keyed by an
-- HKDF key derived from the deployment secret ARCHWAY_SECRETS_KEY (info "email-suppression:<orgId>"), so a row survives a GDPR erasure and cannot
-- be reversed or dictionary-tested without that secret. The newly triggered notification topics (orders/link_sent, orders/payment_reminder,
-- gift_cards/receipt, customers/contacted, customers/email_changed, customers/marketing_confirmed,
-- customer_payment_methods/update_requested) are claimed by the scheduled low-volume claim next to checkouts/payment_failed, so the
-- partial email claim indexes of db/0867 are unchanged and stay in step with EMAIL_TOPICS.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS base.cm__email_suppressions (
  org_id uuid NOT NULL REFERENCES base.orgs(id),
  email_hash text NOT NULL,
  reason text NOT NULL CHECK (reason IN ('hard_bounce', 'complaint', 'manual')),
  provider text NOT NULL,
  provider_event_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, email_hash)
);

DO $rls$
DECLARE
  writer_role name;
BEGIN
  IF (SELECT relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = 'base.cm__products'::regclass) THEN
    ALTER TABLE ONLY base.cm__email_suppressions ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ONLY base.cm__email_suppressions FORCE ROW LEVEL SECURITY;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__email_suppressions'::regclass AND polname = 'tenant_org') THEN
      CREATE POLICY tenant_org ON base.cm__email_suppressions
        USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
        WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
    END IF;
  END IF;
  FOR writer_role IN
    SELECT DISTINCT grantee FROM information_schema.role_table_grants
      WHERE table_schema = 'base' AND table_name = 'cm__products' AND privilege_type = 'UPDATE'
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON base.cm__email_suppressions TO %I', writer_role);
  END LOOP;
END
$rls$;

COMMIT;
