-- migrate: no-transaction
-- refunds/create: one row per refund (src/orders/refund-webhook.ts). The row is step 1's (`id` the order's numeric id); `refundId` names the
-- refund (a governed request's id, or a cm__refunds row), and every path that can see a refund being created queues it: the first one wins.
-- Rows written before `refundId` (one per Stripe refund, kept unique by cm__outbox_refund_notice_ux) stay outside this index.
-- cm__outbox grows, so the index is built CONCURRENTLY, as db/0510 builds its own. A file with no transaction can stop part way (a cancel, a
-- lock_timeout, duplicates that leave the build INVALID) and is run again from its first statement, so it first drops any index of this name
-- with DROP INDEX CONCURRENTLY IF EXISTS, which takes no lock that stops writes to cm__outbox (a plain DROP INDEX queues an ACCESS EXCLUSIVE
-- lock, and every order, refund and webhook write waits behind it; MQ7F3). The runner records the file only after its last statement, so a
-- valid index is dropped only when the file did not finish, and is built again at once; refund-webhook.ts inserts with a bare ON CONFLICT
-- DO NOTHING, which needs no index meanwhile. Both statements wait for older transactions: the drop under the session's lock_timeout (the
-- file fails and is run again), the build with none.
SET lock_timeout = '5s';
DROP INDEX CONCURRENTLY IF EXISTS base.cm__outbox_refund_once_ux;
RESET lock_timeout;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__outbox_refund_once_ux ON base.cm__outbox (org_id, (payload ->> 'refundId')) WHERE topic = 'refunds/create' AND payload ? 'refundId';
