-- migrate: no-transaction
-- SCALE-OUTBOX-CLAIM1: narrow claim indexes for the email and storefront deliverers, and a fan-out index for webhook subscriptions.
--
-- cm__outbox_pending_ix (db/0001) indexes every row whose delivered_at is null. Most outbox topics (orders/paid, inventory_levels/*,
-- subscription_contracts/* ...) are read only by fanOut and never get a delivered_at, so that index grows with the table and every
-- email or storefront claim walked all of it. Each index below holds only the rows its claimer can take: a row leaves it when it is
-- delivered or out of tries. cm__outbox_pending_ix stays: db/0001 uses it as the sentinel that the core schema exists.
--
-- The predicates are spelled exactly as the claim queries spell them (src/email/deliver.ts deliverEmailsOnce, src/webhooks/outbox.ts
-- deliverOutboxOnce), with literal topics and MAX_ATTEMPTS, so the planner proves the partial predicate under any plan, generic or custom.
-- src/webhooks/outbox-claim-perf.test.ts holds the topic lists and the 12 here to EMAIL_TOPICS, STOREFRONT_TOPICS and MAX_ATTEMPTS.
-- Imported email rows (payload.imported = 'true') are never mailed and never delivered, so they are left out of the email indexes; a
-- shop/update row without a policy is never sent to the storefront, so it is left out of the storefront index.
--
-- cm__outbox grows, so each index is built CONCURRENTLY, after DROP INDEX CONCURRENTLY IF EXISTS of the same name (db/0715): a run that
-- stopped part way can leave an INVALID index, and the runner records the file only after its last statement, so a valid index is
-- dropped only when the file did not finish. The drops wait under lock_timeout; the builds wait for older transactions with none.
SET lock_timeout = '5s';
DROP INDEX CONCURRENTLY IF EXISTS base.cm__outbox_email_org_claim_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__outbox_email_claim_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__outbox_storefront_claim_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__outbox_org_topic_created_ix;
RESET lock_timeout;

-- deliverEmails bound to one shop (onlyOrgId).
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__outbox_email_org_claim_ix ON base.cm__outbox (org_id, next_attempt_at, created_at, id)
  WHERE delivered_at IS NULL AND attempts < 12
    AND topic IN ('orders/create', 'orders/edited', 'refunds/create', 'fulfillments/create', 'fulfillments/update', 'checkouts/abandoned', 'disputes/create', 'orders/cancelled', 'returns/receive', 'gift_cards/create', 'draft_orders/update', 'staff_notifications/new_order', 'customer_invites/create', 'staff_notifications/webhook_removed')
    AND COALESCE(payload ->> 'imported', '') <> 'true';

-- deliverEmails across shops (the cron route of a multi-shop deployment).
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__outbox_email_claim_ix ON base.cm__outbox (next_attempt_at, created_at, id)
  WHERE delivered_at IS NULL AND attempts < 12
    AND topic IN ('orders/create', 'orders/edited', 'refunds/create', 'fulfillments/create', 'fulfillments/update', 'checkouts/abandoned', 'disputes/create', 'orders/cancelled', 'returns/receive', 'gift_cards/create', 'draft_orders/update', 'staff_notifications/new_order', 'customer_invites/create', 'staff_notifications/webhook_removed')
    AND COALESCE(payload ->> 'imported', '') <> 'true';

-- deliverOutbox, bound to one shop or not: pending storefront rows are few, so a cross-shop claim reads this whole index and sorts it.
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__outbox_storefront_claim_ix ON base.cm__outbox (org_id, next_attempt_at, created_at, id)
  WHERE delivered_at IS NULL AND attempts < 12
    AND topic IN ('products/create', 'products/update', 'products/delete', 'collections/create', 'collections/update', 'collections/delete', 'metaobjects/create', 'metaobjects/update', 'metaobjects/delete', 'shop/update', 'pages/create', 'pages/update', 'articles/update', 'pages/delete', 'blogs/create', 'blogs/update', 'blogs/delete', 'articles/create', 'articles/delete', 'menus/create', 'menus/update', 'menus/delete')
    AND (topic <> 'shop/update' OR payload ? 'policy');

-- fanOut (src/events/webhooks.ts): each subscription's (org_id, topic) and the outbox rows created since it and within the window.
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__outbox_org_topic_created_ix ON base.cm__outbox (org_id, topic, created_at);
