-- 0595 (MQ7B6, MQ7B7): lets a customer's privacy erasure replace `detail` and `note` on cm__gov_receipts with a redacted marker. Replay-safe: running it again leaves the same trigger.
-- The receipts are an append-only log (0006). What an action's receipt says in `detail` can be what the action was asked to do, a customer's name or a note, and `note` is the approver's
-- own words, so erasing that customer has to be able to remove them. Only the redaction code sets `cm.privacy_erasure` ('on', local to its transaction, as for cm__events in 0024).
-- With nothing set, every column of a receipt stays immutable exactly as 0006 made it. With it on, `detail` may only become {"redacted": true} and `note` only '[redacted]':
-- the erasure cannot rewrite a receipt into anything else, and NULL is refused. The setting reads NULL in a session that never set it, so every comparison here is NULL-safe (MQ7B9).
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION base.cm__gov_receipts_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  col text;
  o jsonb := to_jsonb(OLD);
  n jsonb := to_jsonb(NEW);
BEGIN
  FOREACH col IN ARRAY ARRAY['org_id','id','request_id','mode','action','event','decision','requester_id','requester_display','approver_id','params_sha256','created_at'] LOOP
    IF (o -> col) IS DISTINCT FROM (n -> col) THEN
      RAISE EXCEPTION 'immutable_column: %.%', TG_TABLE_NAME, col USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  IF (o -> 'detail') IS DISTINCT FROM (n -> 'detail') AND NOT (current_setting('cm.privacy_erasure', true) IS NOT DISTINCT FROM 'on' AND coalesce((n -> 'detail') = '{"redacted": true}'::jsonb, false)) THEN
    RAISE EXCEPTION 'immutable_column: %.detail', TG_TABLE_NAME USING ERRCODE = 'check_violation';
  END IF;
  IF (o -> 'note') IS DISTINCT FROM (n -> 'note') AND NOT (current_setting('cm.privacy_erasure', true) IS NOT DISTINCT FROM 'on' AND coalesce((n ->> 'note') = '[redacted]', false)) THEN
    RAISE EXCEPTION 'immutable_column: %.note', TG_TABLE_NAME USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS cm__gov_receipts_immutable ON base.cm__gov_receipts;
CREATE TRIGGER cm__gov_receipts_immutable BEFORE UPDATE ON base.cm__gov_receipts
  FOR EACH ROW EXECUTE FUNCTION base.cm__gov_receipts_immutable();

COMMIT;
