BEGIN;

CREATE TABLE IF NOT EXISTS base.cm__import_jobs (
  org_id uuid NOT NULL REFERENCES base.cm__shops (org_id),
  id uuid NOT NULL,
  mode text NOT NULL CHECK (mode IN ('shopify', 'files')),
  dry_run boolean NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  stage text NOT NULL DEFAULT 'queued',
  attempt integer NOT NULL DEFAULT 0,
  completed integer NOT NULL DEFAULT 0,
  total integer,
  report jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  CHECK (completed >= 0 AND (total IS NULL OR completed <= total))
);
CREATE INDEX IF NOT EXISTS cm__import_jobs_recent ON base.cm__import_jobs (org_id, created_at DESC);

COMMIT;
