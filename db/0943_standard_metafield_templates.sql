-- migrate: deploy=expand
SET LOCAL lock_timeout = '5s';

-- Only explicit activation links a standard template. Existing definitions stay custom.
ALTER TABLE base.cm__metafield_definitions
  ADD COLUMN IF NOT EXISTS standard_template_id text;
