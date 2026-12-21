-- 0786 (lane BRANDTHEME1): structured email copy, the four plain-text pieces a shop may change in a default notification while custom bodies are
-- off. Applied once; never edit it after it is applied.
-- Additive and safe to apply before the code that reads it runs: four nullable text columns on the template and on its version history, where NULL
-- means "the default wording". An engine that does not know them ignores them.
--   * heading, intro_text, cta_label, footer_text: plain text (src/notifications/copy.ts checks it on every write). The default body reads each as a
--     value and the body engine escapes it, so a value here is never template source and never markup.
-- Row-level security: both tables' existing policies cover the new columns.
-- Replay-safe: every statement is guarded, so running the file again changes nothing (src/db/schema.test.ts replays every file).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__notification_templates
  ADD COLUMN IF NOT EXISTS heading text,
  ADD COLUMN IF NOT EXISTS intro_text text,
  ADD COLUMN IF NOT EXISTS cta_label text,
  ADD COLUMN IF NOT EXISTS footer_text text;

ALTER TABLE base.cm__notification_template_versions
  ADD COLUMN IF NOT EXISTS heading text,
  ADD COLUMN IF NOT EXISTS intro_text text,
  ADD COLUMN IF NOT EXISTS cta_label text,
  ADD COLUMN IF NOT EXISTS footer_text text;

COMMIT;
