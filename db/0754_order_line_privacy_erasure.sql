-- 0754 (lane ERASURE2): lets a customer's privacy erasure empty cm__order_lines.attributes, the words typed on a line (an engraving). Replay-safe.
-- Order lines are a snapshot that 0001 freezes column by column (base.refuse_column_change). The function below freezes the same columns, with one
-- way out: with `cm.privacy_erasure` on (only the redaction code sets it, local to its transaction, as for cm__events in 0024 and receipts in
-- 0621), `attributes` may become [] and nothing else. Every other column is refused with the flag on as with it off, and so is any other new
-- value of `attributes`. The setting reads NULL in a session that never set it, so the comparison is NULL-safe. The shared
-- base.refuse_column_change is not touched: other tables use it.
-- When the words may go is the redaction code's rule (src/customer/privacy.ts): only on an order that is fulfilled or cancelled.
-- Deploy order: run this file, then deploy.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION base.cm__order_lines_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  col text;
  o jsonb := to_jsonb(OLD);
  n jsonb := to_jsonb(NEW);
BEGIN
  FOREACH col IN ARRAY ARRAY['org_id','id','order_id','variant_id','product_id','product_title','variant_title','sku','quantity','unit_price_minor','discount_minor','tax_minor','requires_shipping'] LOOP
    IF (o -> col) IS DISTINCT FROM (n -> col) THEN
      RAISE EXCEPTION 'immutable_column: %.%', TG_TABLE_NAME, col USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  IF (o -> 'attributes') IS DISTINCT FROM (n -> 'attributes') AND NOT (current_setting('cm.privacy_erasure', true) IS NOT DISTINCT FROM 'on' AND coalesce((n -> 'attributes') = '[]'::jsonb, false)) THEN
    RAISE EXCEPTION 'immutable_column: %.attributes', TG_TABLE_NAME USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS cm__order_lines_immutable ON base.cm__order_lines;
CREATE TRIGGER cm__order_lines_immutable BEFORE UPDATE ON base.cm__order_lines
  FOR EACH ROW EXECUTE FUNCTION base.cm__order_lines_immutable();

COMMIT;
