-- migrate: deploy=expand
SET LOCAL lock_timeout = '5s';

-- An empty set makes a definition applicable to every resource of its owner type.
ALTER TABLE base.cm__metafield_definitions
  ADD COLUMN IF NOT EXISTS category_ids text[] NOT NULL DEFAULT '{}'::text[];
