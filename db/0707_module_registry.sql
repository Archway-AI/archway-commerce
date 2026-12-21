-- No index on base.cm__outbox: a plain CREATE INDEX would hold ShareLock for its whole scan and block checkouts that enqueue events.
-- The foreign keys below lock only briefly, and lock_timeout makes the migration fail instead of queueing writers behind it.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS base.cm__module_deliveries (
  org_id uuid NOT NULL,
  module text NOT NULL,
  subscription text NOT NULL,
  outbox_id uuid NOT NULL,
  next_attempt_at timestamptz,
  PRIMARY KEY (org_id, module, subscription, outbox_id),
  FOREIGN KEY (org_id, outbox_id) REFERENCES base.cm__outbox (org_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS base.cm__module_action_results (
  org_id uuid NOT NULL,
  request_id uuid NOT NULL,
  body jsonb NOT NULL,
  PRIMARY KEY (org_id, request_id),
  FOREIGN KEY (org_id, request_id) REFERENCES base.cm__gov_requests (org_id, id) ON DELETE CASCADE
);

COMMIT;
