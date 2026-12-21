-- migrate: no-transaction
-- migrate: deploy=expand
-- 0868: per-resource staff scopes on gov keys. Applied once, after 0866; never edit it after it is applied.
--
--   * cm__gov_keys.permission_mode: 'legacy_all' (the default, and every key that exists today) keeps a staff key's reach exactly as it was:
--     every resource its role opens. 'scoped' limits a staff person's key to the resource scopes it holds (src/governance/staff-scopes.ts).
--   * cm__gov_keys.scopes: admits the per-resource staff scopes beside customer_pii and finance (0716). The previous release writes only those two,
--     so it keeps working against the wider check. The new check is added NOT VALID and validated before the old one is dropped.
SET lock_timeout = '5s';

ALTER TABLE base.cm__gov_keys
  ADD COLUMN IF NOT EXISTS permission_mode text NOT NULL DEFAULT 'legacy_all';

DO $check$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_constraint
                 WHERE conrelid = 'base.cm__gov_keys'::regclass AND conname = 'cm__gov_keys_permission_mode_ck') THEN
    ALTER TABLE base.cm__gov_keys ADD CONSTRAINT cm__gov_keys_permission_mode_ck
      CHECK (permission_mode IN ('legacy_all', 'scoped')) NOT VALID;
  END IF;
END $check$;

ALTER TABLE base.cm__gov_keys VALIDATE CONSTRAINT cm__gov_keys_permission_mode_ck;

DO $check$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_constraint
                 WHERE conrelid = 'base.cm__gov_keys'::regclass AND conname = 'cm__gov_keys_scopes_ck') THEN
    ALTER TABLE base.cm__gov_keys ADD CONSTRAINT cm__gov_keys_scopes_ck
      CHECK (scopes <@ ARRAY[
        'read_orders', 'write_orders', 'read_fulfillments', 'write_fulfillments', 'read_products', 'write_products',
        'read_inventory', 'write_inventory', 'read_customers', 'write_customers', 'read_discounts', 'write_discounts',
        'read_content', 'write_content', 'read_reports', 'read_settings', 'write_settings', 'read_apps', 'write_apps',
        'customer_pii', 'finance'
      ]::text[]) NOT VALID;
  END IF;
END $check$;

ALTER TABLE base.cm__gov_keys VALIDATE CONSTRAINT cm__gov_keys_scopes_ck;

ALTER TABLE base.cm__gov_keys DROP CONSTRAINT IF EXISTS cm__gov_keys_scopes_check;

RESET lock_timeout;
