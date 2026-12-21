-- 0500: Settings > Custom data (lane SET2). Applied once, after 0173; never edit it after it is applied. Additive: code that predates it keeps working.
--   * cm__metafield_definitions.pinned_position: Shopify's pinnedPosition (1 is the first pinned definition of its owner type; null is unpinned).
--     The executor numbers pins under a lock on the owner type's definitions, so no unique index is needed (a compacting UPDATE would trip one).
--   * cm__metafield_definitions.unique_values: Shopify's capabilities.uniqueValues; the value write refuses a value another resource of the owner type already holds.
--   * cm__metaobject_definitions.publishable: Shopify's capabilities.publishable; when false every entry is active (no drafts).
-- Replay-safe: every statement below is guarded, so running the file again on a migrated database changes nothing (src/db/schema.test.ts replays every file). The
-- content hash therefore differs from the one first applied; both are pinned in scripts/lib/migration-replay-revisions.ts.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__metafield_definitions
  ADD COLUMN IF NOT EXISTS pinned_position integer CHECK (pinned_position > 0),
  ADD COLUMN IF NOT EXISTS unique_values boolean NOT NULL DEFAULT false;
ALTER TABLE base.cm__metaobject_definitions
  ADD COLUMN IF NOT EXISTS publishable boolean NOT NULL DEFAULT true;
COMMIT;
