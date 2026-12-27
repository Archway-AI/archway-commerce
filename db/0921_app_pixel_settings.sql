-- migrate: deploy=expand
SET LOCAL lock_timeout = '5s';
-- A source extension can be installed without an app-created pixel binding.
-- Deleting the binding keeps the merchant's copy of the extension disconnected.
ALTER TABLE base.cm__custom_pixels
  ADD COLUMN IF NOT EXISTS web_pixel_id uuid,
  ADD COLUMN IF NOT EXISTS web_pixel_settings jsonb;
