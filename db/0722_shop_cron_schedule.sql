CREATE TABLE IF NOT EXISTS base.cm__shop_cron_schedule (
  org_id uuid NOT NULL REFERENCES base.cm__shops(org_id) ON DELETE CASCADE,
  job text NOT NULL,
  attempted_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, job)
);
