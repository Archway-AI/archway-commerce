-- migrate: no-transaction
-- migrate: deploy=expand
-- An unprocessed approved return can be canceled without losing its approval timestamp.
-- The separate decline and closure checks in 0011 remain in force.
SET lock_timeout = '5s';

ALTER TABLE base.cm__returns
  DROP CONSTRAINT IF EXISTS cm__returns_status_check,
  DROP CONSTRAINT IF EXISTS cm__returns_check1,
  DROP CONSTRAINT IF EXISTS cm__returns_approval_check,
  ADD CONSTRAINT cm__returns_status_check
    CHECK (status IN ('requested', 'open', 'declined', 'closed', 'canceled')) NOT VALID,
  ADD CONSTRAINT cm__returns_approval_check
    CHECK ((status IN ('open', 'closed', 'canceled')) = (approved_at IS NOT NULL)) NOT VALID;

ALTER TABLE base.cm__returns VALIDATE CONSTRAINT cm__returns_status_check;
ALTER TABLE base.cm__returns VALIDATE CONSTRAINT cm__returns_approval_check;
RESET lock_timeout;
