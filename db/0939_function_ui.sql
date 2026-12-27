-- migrate: deploy=expand
SET LOCAL lock_timeout = '5s';

-- Existing Functions use the app root for both links and allow creation.
ALTER TABLE base.cm__functions
  ADD COLUMN IF NOT EXISTS description text,
  ADD COLUMN IF NOT EXISTS ui jsonb NOT NULL DEFAULT '{"enableCreate":true,"paths":{"create":"/","details":"/"}}'::jsonb;
