-- migrate: no-transaction
SET lock_timeout = '5s';

DO $repair$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index
    WHERE indexrelid = to_regclass('base.cm__refunds_paypal_pending_ix')
      AND NOT (indisvalid AND indisready)
  ) THEN
    ALTER INDEX base.cm__refunds_paypal_pending_ix RENAME TO cm__refunds_paypal_pending_ix_invalid;
  END IF;
END
$repair$;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__refunds_paypal_pending_ix_invalid;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__refunds_paypal_pending_ix
  ON base.cm__refunds (org_id, provider_account_id, merchant_account_id, created_at)
  WHERE payment_provider = 'paypal' AND status = 'pending' AND provider_refund_id IS NOT NULL;

DO $backfill$
DECLARE
  shop_org uuid;
BEGIN
  FOR shop_org IN SELECT org_id FROM base.cm__shops ORDER BY org_id LOOP
    PERFORM set_config('app.org_id', shop_org::text, true);

    UPDATE base.cm__provider_operations AS op
    SET next_due_at = now(),
        updated_at = now()
    WHERE op.org_id = shop_org
      AND op.payment_provider = 'paypal'
      AND op.operation = 'refund'
      AND op.state = 'confirmed'
      AND op.next_due_at IS NULL
      AND op.remote_id IS NOT NULL
      AND (
        EXISTS (
          SELECT 1
          FROM base.cm__refunds AS r
          WHERE r.org_id = op.org_id
            AND r.payment_provider = 'paypal'
            AND r.provider_account_id = op.provider_account_id
            AND r.merchant_account_id = op.merchant_account_id
            AND r.status = 'pending'
            AND (
              r.provider_refund_id = op.remote_id
              OR r.id::text = op.operation_key
            )
        )
        OR (
          EXISTS (
            SELECT 1
            FROM base.cm__payment_snapshots AS resp
            WHERE resp.org_id = op.org_id
              AND resp.id = left(encode(sha256(convert_to('["paypal:response",' || to_json(op.request_digest)::text || ']', 'UTF8')), 'hex'), 32)::uuid
              AND resp.money->'value'->>'status' = 'pending'
          )
          AND NOT EXISTS (
            SELECT 1
            FROM base.cm__payment_snapshots AS term
            WHERE term.org_id = op.org_id
              AND term.id IN (
                left(encode(sha256(convert_to('["paypal:settlement",' || to_json(op.request_digest)::text || ',"succeeded"]', 'UTF8')), 'hex'), 32)::uuid,
                left(encode(sha256(convert_to('["paypal:settlement",' || to_json(op.request_digest)::text || ',"failed"]', 'UTF8')), 'hex'), 32)::uuid
              )
          )
          AND NOT EXISTS (
            SELECT 1
            FROM base.cm__refunds AS done
            WHERE done.org_id = op.org_id
              AND done.payment_provider = 'paypal'
              AND done.provider_account_id = op.provider_account_id
              AND done.merchant_account_id = op.merchant_account_id
              AND done.status IN ('succeeded', 'failed')
              AND (
                done.provider_refund_id = op.remote_id
                OR done.id::text = op.operation_key
              )
          )
        )
      );
  END LOOP;
  PERFORM set_config('app.org_id', '', true);
END
$backfill$;

RESET lock_timeout;
