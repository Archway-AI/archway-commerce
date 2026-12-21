-- migrate: no-transaction
-- Commit the constraint replacement before VALIDATE scans the ledger.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint
             WHERE conrelid = 'base.cm__publish_announcements'::regclass
               AND conname = 'cm__publish_announcements_resource_type_check') THEN
    -- The old writers sometimes stamped an immediate publication just after its write.
    -- Read the candidates before taking the ledger's exclusive lock.
    CREATE TEMP TABLE pg_temp.publish_announcement_backfill ON COMMIT DROP AS
    SELECT org_id, kind, id, published_at
    FROM (
      SELECT org_id, 'blog' AS kind, id, published_at, created_at, updated_at FROM base.cm__blogs
      UNION ALL
      SELECT org_id, 'article', id, published_at, created_at, updated_at FROM base.cm__articles
      UNION ALL
      SELECT org_id, 'page', id, published_at, created_at, updated_at FROM base.cm__pages WHERE published
    ) AS content
    WHERE published_at > now() - interval '48 hours' AND published_at <= now()
      AND published_at > greatest(created_at, updated_at);

    ALTER TABLE base.cm__publish_announcements
      DROP CONSTRAINT cm__publish_announcements_resource_type_check,
      ADD CONSTRAINT cm__publish_announcements_kind_check
        CHECK (resource_type IN ('product', 'collection', 'page', 'blog', 'article')) NOT VALID;

    INSERT INTO base.cm__publish_announcements (org_id, resource_type, resource_id, published_at)
    SELECT org_id, kind, id, published_at FROM pg_temp.publish_announcement_backfill
    ON CONFLICT DO NOTHING;
  END IF;
END $$;

ALTER TABLE base.cm__publish_announcements
  VALIDATE CONSTRAINT cm__publish_announcements_kind_check;
