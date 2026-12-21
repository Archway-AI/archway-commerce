-- 0785 (lane BRANDTHEME1): the checkout theme, Settings > Checkout > Customize theme. Applied once; never edit it after it is applied.
-- Additive and safe to apply before the code that reads it runs: two columns on cm__checkout_settings, with defaults that mean "no theme".
--   * theme: the parsed theme tokens (src/checkout/theme.ts) as JSON, or NULL for the default look. The code parses it again on every read, so a value
--     that does not parse is shown as the default, never as CSS.
--   * theme_version: the version GET /checkout-theme reports and PUT checks (expectedVersion) and bumps. It is its own counter so that a theme save
--     does not make an open checkout settings form stale (that form checks `version`).
-- Row-level security: the table's existing policy covers the new columns.
-- Replay-safe: every statement is guarded, so running the file again changes nothing (src/db/schema.test.ts replays every file).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__checkout_settings
  ADD COLUMN IF NOT EXISTS theme jsonb,
  ADD COLUMN IF NOT EXISTS theme_version integer NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cm__checkout_settings_theme_check') THEN
    ALTER TABLE base.cm__checkout_settings
      ADD CONSTRAINT cm__checkout_settings_theme_check CHECK ((theme IS NULL OR jsonb_typeof(theme) = 'object') AND theme_version >= 0);
  END IF;
END $$;

COMMIT;
