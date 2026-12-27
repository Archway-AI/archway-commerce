-- migrate: deploy=expand
-- Existing native registrations can still derive a filename and timestamp from their URL and creation time.
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__files
  ADD COLUMN IF NOT EXISTS filename text,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz,
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;
