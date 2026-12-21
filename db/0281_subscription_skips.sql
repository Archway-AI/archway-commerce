CREATE TABLE IF NOT EXISTS base.cm__subscription_skips (
  org_id uuid NOT NULL,
  request_id text NOT NULL,
  contract_id uuid NOT NULL,
  skipped_at timestamptz NOT NULL,
  next_billing_at timestamptz NOT NULL,
  resumes_at timestamptz NOT NULL,
  completed_at timestamptz,
  PRIMARY KEY (org_id, request_id),
  FOREIGN KEY (org_id, contract_id) REFERENCES base.cm__subscription_contracts (org_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS cm__subscription_skips_pending_ux
  ON base.cm__subscription_skips (org_id, contract_id) WHERE completed_at IS NULL;
CREATE INDEX IF NOT EXISTS cm__subscription_skips_resume_ix
  ON base.cm__subscription_skips (org_id, contract_id, resumes_at);
