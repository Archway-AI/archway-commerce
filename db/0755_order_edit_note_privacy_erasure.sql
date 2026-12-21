-- 0755 (lane ERASURE2): lets a customer's privacy erasure replace cm__order_edits.note, staff's free words about an edit, with a redacted marker. Replay-safe.
-- The edit history stays append-only as 0010 made it (the same columns, base.refuse_column_change): with `cm.privacy_erasure` on (only the
-- redaction code sets it, local to its transaction, as in 0024, 0621 and 0754), `note` may become '[redacted]' and nothing else. `changes`, the
-- price difference and every other column named below are refused with the flag on as with it off. The setting reads NULL in a session that
-- never set it, so the comparison is NULL-safe. The delete and truncate guard of 0010 is untouched.
-- Deploy order: run this file, then deploy.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION base.cm__order_edits_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  col text;
  o jsonb := to_jsonb(OLD);
  n jsonb := to_jsonb(NEW);
BEGIN
  FOREACH col IN ARRAY ARRAY['org_id','id','order_id','actor','changes','price_difference_minor','created_at'] LOOP
    IF (o -> col) IS DISTINCT FROM (n -> col) THEN
      RAISE EXCEPTION 'immutable_column: %.%', TG_TABLE_NAME, col USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  IF (o -> 'note') IS DISTINCT FROM (n -> 'note') AND NOT (current_setting('cm.privacy_erasure', true) IS NOT DISTINCT FROM 'on' AND coalesce((n ->> 'note') = '[redacted]', false)) THEN
    RAISE EXCEPTION 'immutable_column: %.note', TG_TABLE_NAME USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS cm__order_edits_immutable ON base.cm__order_edits;
CREATE TRIGGER cm__order_edits_immutable BEFORE UPDATE ON base.cm__order_edits
  FOR EACH ROW EXECUTE FUNCTION base.cm__order_edits_immutable();

COMMIT;
