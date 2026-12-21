CREATE TABLE IF NOT EXISTS base.cm__reconcile_schedule (
  org_id uuid PRIMARY KEY REFERENCES base.cm__shops(org_id) ON DELETE CASCADE,
  attempted_at timestamptz NOT NULL
);
