-- migrate: deploy=expand
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__shops
  ADD COLUMN IF NOT EXISTS backup_region char(2),
  ADD COLUMN IF NOT EXISTS backup_region_version integer NOT NULL DEFAULT 1;

-- Earlier assignments have no recorded time. Use the owning market's creation date for those.
ALTER TABLE base.cm__market_countries ADD COLUMN IF NOT EXISTS created_at timestamptz;
ALTER TABLE base.cm__market_countries ALTER COLUMN created_at SET DEFAULT now();
