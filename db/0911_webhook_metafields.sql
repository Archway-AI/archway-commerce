-- migrate: deploy=expand
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__webhook_subscriptions
  ADD COLUMN IF NOT EXISTS metafield_identifiers jsonb NOT NULL DEFAULT '[]'::jsonb;
