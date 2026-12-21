-- 0731: the order in which a Base refund request was written among the order's refunds and edits (TAXREC3). Applied once; never edit it after it is applied. Additive.
--   * cm__gov_requests.write_seq: a number from base.cm__money_write_seq (db/0517), the sequence cm__refunds and cm__order_edits take theirs from. Commerce writes it only for a
--     Base refund request (governance/ledger.ts insertRequest), while it holds the order's lock, so for one order the request's number follows the lock as the other two do. The money
--     timeline (orders/edit-balance.ts) orders the request by it: no clock is compared. Every other request, and a request written before this file, keeps a null number and is placed
--     by time as before.
-- No default: a request that is not a Base refund takes no number. The ALTER waits at most 5 s for the table and adds a nullable column, so no row is rewritten. Replay-safe.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__gov_requests ADD COLUMN IF NOT EXISTS write_seq bigint;
COMMIT;
