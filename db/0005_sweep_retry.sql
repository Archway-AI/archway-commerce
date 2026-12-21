-- 0005: the sweeper remembers when to look at a checkout again (review fix round 2, R6). Applied once, after 0004; never edit it after it
-- is applied. Additive and nullable: code that does not know the column neither reads nor writes it. Deploy order: run this file, then deploy.
--
-- A checkout whose Stripe state could not be established (Stripe slow or down, the call timed out) gets `sweep_retry_at`: the sweeper
-- skips it until then, so one slow row cannot take the whole run on every pass and starve the rows behind it. The checkout stays open and
-- keeps its hold; only the order in which the sweeper looks is affected.
BEGIN;
ALTER TABLE base.cm__checkouts ADD COLUMN IF NOT EXISTS sweep_retry_at timestamptz;

-- The sweeper also reads `close_requested_at`, which db/0004_money_r2.sql adds (the order lane owns that file and its index). IF NOT EXISTS
-- makes this file safe in a tree where 0004 is not there yet; where it is, 0004 has run first (numeric order) and this line does nothing.
ALTER TABLE base.cm__checkouts ADD COLUMN IF NOT EXISTS close_requested_at timestamptz;
COMMIT;
