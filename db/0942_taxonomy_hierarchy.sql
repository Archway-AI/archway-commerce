-- migrate: no-transaction
-- migrate: deploy=expand
SET lock_timeout = '5s';

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__taxonomy_categories_parent_ix
  ON base.cm__taxonomy_categories (org_id, parent_id, name, id);

RESET lock_timeout;
