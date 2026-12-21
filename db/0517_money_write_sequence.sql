-- 0517: the order in which refunds and order edits were written (INV3, FABLE-INV2 B2). Applied once; never edit it after it is applied. Additive: no code reads or writes the new column.
--   * base.cm__money_write_seq: one sequence (cache 1, so a number is never handed out ahead of its turn), shared by the two tables below.
--   * cm__refunds.write_seq and cm__order_edits.write_seq: the sequence's next number, taken by the column default when the row is inserted. Both writers insert while they hold the
--     order's lock (an edit commit, a refund's first step), so for one order the numbers follow the lock: a row with the lower number was written before the one with the higher.
--     Neither created_at can say that: a refund's is the transaction's start on the database clock (the transaction may then wait for the lock), an edit's is the application's clock,
--     and a refund's id is the governed request's, made before the lock and, for a held request, hours before it. The invariant unit_refunded_after_an_edit_removed_it
--     (scripts/check-invariants-mq7f2.sql) reads these numbers to count only the refunds written after the edit that cut a line, and never compares two clocks.
--   * Rows that exist when this file runs keep a null number: they were written before every numbered row, and the invariant treats a null as the lowest number.
-- Not a transaction counter: a rolled-back insert leaves a gap, which no reader minds; only the order of two numbers counts. Do not give the sequence a cache.
-- Replay-safe: every statement is guarded or repeatable (src/db/schema.test.ts replays every file). The ALTERs wait at most 5 s for the table (lock_timeout) and add a column with no default,
-- so no row is rewritten; the default is set after, and only new rows read it.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE SEQUENCE IF NOT EXISTS base.cm__money_write_seq;
ALTER TABLE base.cm__refunds ADD COLUMN IF NOT EXISTS write_seq bigint;
ALTER TABLE base.cm__order_edits ADD COLUMN IF NOT EXISTS write_seq bigint;
ALTER TABLE base.cm__refunds ALTER COLUMN write_seq SET DEFAULT nextval('base.cm__money_write_seq');
ALTER TABLE base.cm__order_edits ALTER COLUMN write_seq SET DEFAULT nextval('base.cm__money_write_seq');
COMMIT;
