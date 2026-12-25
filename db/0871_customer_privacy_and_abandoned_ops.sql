-- migrate: no-transaction
-- migrate: deploy=expand
-- 0871: Customer privacy settings (cookie banner, data sharing opt-out page, checkout email marketing toggle)
-- and abandoned checkout operational metadata (archive state, staff notes, blocked reason).
-- Both tables are additive with forced tenant RLS and zero changes to existing hot-path checkout rows.
SET lock_timeout = '5s';

DO $privacy_abandoned$
DECLARE
  new_privacy boolean := to_regclass('base.cm__privacy_settings') IS NULL;
  new_abandoned boolean := to_regclass('base.cm__abandoned_checkout_ops') IS NULL;
  grantee name;
BEGIN
  CREATE TABLE IF NOT EXISTS base.cm__privacy_settings (
    org_id uuid PRIMARY KEY REFERENCES base.cm__shops (org_id),
    banner_enabled boolean NOT NULL DEFAULT false,
    banner_regions text[] NOT NULL DEFAULT ARRAY['EEA', 'UK']::text[],
    banner_position text NOT NULL DEFAULT 'bottom_bar' CHECK (banner_position IN ('bottom_bar', 'bottom_left', 'bottom_right', 'center_modal')),
    banner_theme text NOT NULL DEFAULT 'light' CHECK (banner_theme IN ('light', 'dark', 'custom')),
    banner_bg_hex text NOT NULL DEFAULT '#ffffff' CHECK (length(banner_bg_hex) <= 64),
    banner_text_hex text NOT NULL DEFAULT '#111827' CHECK (length(banner_text_hex) <= 64),
    banner_button_hex text NOT NULL DEFAULT '#111827' CHECK (length(banner_button_hex) <= 64),
    banner_heading text NOT NULL DEFAULT 'We value your privacy' CHECK (length(banner_heading) <= 160),
    banner_body text NOT NULL DEFAULT 'We use cookies to improve your browsing experience and analyze traffic.' CHECK (length(banner_body) <= 1000),
    banner_accept_label text NOT NULL DEFAULT 'Accept all' CHECK (length(banner_accept_label) BETWEEN 1 AND 60),
    banner_decline_label text NOT NULL DEFAULT 'Decline' CHECK (length(banner_decline_label) BETWEEN 1 AND 60),
    banner_preferences_label text NOT NULL DEFAULT 'Preferences' CHECK (length(banner_preferences_label) BETWEEN 1 AND 60),
    opt_out_enabled boolean NOT NULL DEFAULT false,
    opt_out_regions text[] NOT NULL DEFAULT ARRAY['US_CA', 'US_CO', 'US_CT', 'US_VA', 'US_UT']::text[],
    opt_out_heading text NOT NULL DEFAULT 'Your privacy choices' CHECK (length(opt_out_heading) <= 160),
    opt_out_body text NOT NULL DEFAULT 'Manage whether your personal information may be shared for targeted advertising.' CHECK (length(opt_out_body) <= 2000),
    opt_out_page_slug text NOT NULL DEFAULT 'do-not-sell' CHECK (length(opt_out_page_slug) BETWEEN 1 AND 64),
    checkout_email_marketing_enabled boolean NOT NULL DEFAULT true,
    version integer NOT NULL DEFAULT 1,
    updated_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS base.cm__abandoned_checkout_ops (
    org_id uuid NOT NULL REFERENCES base.cm__shops (org_id),
    checkout_id uuid NOT NULL,
    archived_at timestamptz,
    staff_note text CHECK (staff_note IS NULL OR length(staff_note) <= 2000),
    blocked_reason text CHECK (blocked_reason IS NULL OR length(blocked_reason) <= 300),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, checkout_id),
    FOREIGN KEY (org_id, checkout_id) REFERENCES base.cm__checkouts (org_id, id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS cm__abandoned_checkout_ops_archived_ix
    ON base.cm__abandoned_checkout_ops (org_id, archived_at)
    WHERE archived_at IS NOT NULL;

  ALTER TABLE ONLY base.cm__privacy_settings ENABLE ROW LEVEL SECURITY;
  ALTER TABLE ONLY base.cm__privacy_settings FORCE ROW LEVEL SECURITY;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__privacy_settings'::regclass AND polname = 'tenant_org') THEN
    CREATE POLICY tenant_org ON base.cm__privacy_settings
      USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
  END IF;

  ALTER TABLE ONLY base.cm__abandoned_checkout_ops ENABLE ROW LEVEL SECURITY;
  ALTER TABLE ONLY base.cm__abandoned_checkout_ops FORCE ROW LEVEL SECURITY;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__abandoned_checkout_ops'::regclass AND polname = 'tenant_org') THEN
    CREATE POLICY tenant_org ON base.cm__abandoned_checkout_ops
      USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
  END IF;

  REVOKE ALL ON TABLE base.cm__privacy_settings, base.cm__abandoned_checkout_ops FROM PUBLIC;
  IF new_privacy THEN
    FOR grantee IN
      SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'base.cm__privacy_settings'::regclass AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE base.cm__privacy_settings FROM %I', grantee);
    END LOOP;
  END IF;
  IF new_abandoned THEN
    FOR grantee IN
      SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'base.cm__abandoned_checkout_ops'::regclass AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE base.cm__abandoned_checkout_ops FROM %I', grantee);
    END LOOP;
  END IF;

  FOR grantee IN
    SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'base.cm__gov_keys'::regclass AND a.privilege_type = 'UPDATE' AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE base.cm__privacy_settings TO %I', grantee);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__abandoned_checkout_ops TO %I', grantee);
  END LOOP;
END
$privacy_abandoned$;

RESET lock_timeout;
