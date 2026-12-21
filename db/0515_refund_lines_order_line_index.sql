-- migrate: no-transaction
-- 0515: an index on cm__refund_lines (org_id, order_line_id) (INV2, FABLE-INV1 P3-4). Applied once; never edit it after it is applied. Additive: no column, no row changes.
-- The primary key of cm__refund_lines is (org_id, refund_id, order_line_id), which no query that starts from an order line can use. The cross-row invariants
-- (scripts/check-invariants.sql, unit_refunded_or_returned_once and its lane files) and the refund-balance reads of an order line ask for the refund lines of one line,
-- and without this index each such question scans the whole table. The table grows with every line refund.
-- Built CONCURRENTLY, so it blocks no writes; a file with no transaction can stop part way, is not recorded, and starts again from its first statement.
-- A half-built index (an earlier build stopped part way) or one with another definition is dropped; a valid one with this definition stays and nothing is rebuilt.
-- lock_timeout is the session's for the drop and is reset before the build, which has to wait for older transactions.
SET lock_timeout = '5s';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'base' AND c.relname = 'cm__refund_lines_order_line_ix'
               AND (NOT i.indisvalid OR NOT i.indisready OR pg_catalog.pg_get_indexdef(i.indexrelid) NOT LIKE '%(org_id, order_line_id)%')) THEN
    DROP INDEX base.cm__refund_lines_order_line_ix;
  END IF;
END $$;
RESET lock_timeout;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__refund_lines_order_line_ix ON base.cm__refund_lines (org_id, order_line_id);
