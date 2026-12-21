-- 0172 (placeholder number, lane OPS): scheduled publishing for collections and pages, and the record of what has been announced as live. Applied once,
-- after 0171; never edit it after it is applied. Additive: code that does not know the columns or the table neither reads nor writes them.
-- Deploy order: run this file, then deploy.
--
--   * cm__collections.published_at, cm__pages.published_at: null (every existing row) means published now. A time in the future hides the row from the
--     Storefront API, the listings and the sitemaps until it passes. Products and articles already have the column (db/0001_core.sql).
--   * cm__publish_announcements: one row per scheduled item that /internal/cron/publish-scheduled has told the storefront about, so a run announces
--     each go-live once. The key includes published_at, so an item that is rescheduled and goes live again is announced again.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__collections ADD COLUMN IF NOT EXISTS published_at timestamptz;
ALTER TABLE base.cm__pages ADD COLUMN IF NOT EXISTS published_at timestamptz;

CREATE TABLE IF NOT EXISTS base.cm__publish_announcements (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  resource_type text NOT NULL CHECK (resource_type IN ('product', 'collection', 'page', 'article')),
  resource_id uuid NOT NULL,
  published_at timestamptz NOT NULL,
  announced_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, resource_type, resource_id, published_at)
);

COMMIT;
