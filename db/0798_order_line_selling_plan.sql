-- The public plan number at the time of sale survives later edits and removal of the catalog plan.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__order_lines ADD COLUMN IF NOT EXISTS selling_plan_id bigint;
COMMIT;
