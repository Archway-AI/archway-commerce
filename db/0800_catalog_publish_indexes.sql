-- migrate: no-transaction
-- The next publication time must be an index probe even for large shops.
SET lock_timeout = '5s';
DROP INDEX CONCURRENTLY IF EXISTS base.cm__products_publish_ix;
CREATE INDEX CONCURRENTLY cm__products_publish_ix ON base.cm__products (org_id, published_at) WHERE published_at IS NOT NULL;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__collections_publish_ix;
CREATE INDEX CONCURRENTLY cm__collections_publish_ix ON base.cm__collections (org_id, published_at) WHERE published_at IS NOT NULL;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__pages_publish_ix;
CREATE INDEX CONCURRENTLY cm__pages_publish_ix ON base.cm__pages (org_id, published_at) WHERE published_at IS NOT NULL;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__products_indirect_ix;
CREATE INDEX CONCURRENTLY cm__products_indirect_ix ON base.cm__products (org_id)
  WHERE status = 'unlisted' OR (combined_listing_parent_id IS NOT NULL AND status <> 'active');
RESET lock_timeout;
