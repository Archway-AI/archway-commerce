-- migrate: deploy=expand
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__discount_codes ADD COLUMN IF NOT EXISTS tags text[] NOT NULL DEFAULT '{}';
