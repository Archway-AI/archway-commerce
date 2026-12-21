-- migrate: no-transaction
SET lock_timeout = '2s';

CREATE OR REPLACE FUNCTION base.cm_gift_card_application_key() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.application_key := NEW.id;
  ELSIF NEW.code_sha256 IS DISTINCT FROM OLD.code_sha256 THEN
    NEW.application_key := gen_random_uuid();
  END IF;
  RETURN NEW;
END $$;

-- Older builds can issue or reissue cards as soon as this metadata change commits.
DO $$
BEGIN
  ALTER TABLE base.cm__gift_cards ADD COLUMN IF NOT EXISTS application_key uuid;
  CREATE OR REPLACE TRIGGER cm__gift_card_application_key
    BEFORE INSERT OR UPDATE OF code_sha256 ON base.cm__gift_cards
    FOR EACH ROW EXECUTE FUNCTION base.cm_gift_card_application_key();
END $$;

-- Snapshot historical reissues once. A reissue after trigger installation already has a key.
DO $$
DECLARE
  last_org uuid;
  last_id uuid;
BEGIN
  SELECT org_id, id INTO last_org, last_id FROM base.cm__gift_cards
  WHERE application_key IS NULL ORDER BY org_id, id LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;

  DROP TABLE IF EXISTS pg_temp.cm_reissued_cards;
  CREATE TEMP TABLE cm_reissued_cards AS
    SELECT DISTINCT org_id, params->>'id' AS card_id
    FROM base.cm__gov_requests
    WHERE action = 'cm.giftcard.reissue_code' AND executor = 'commerce'
      AND (status = 'executed' OR execution_result IS NOT NULL);
  CREATE INDEX ON cm_reissued_cards (org_id, card_id);

  LOOP
    WITH batch AS (
      SELECT org_id, id FROM base.cm__gift_cards
      WHERE application_key IS NULL AND (org_id, id) >= (last_org, last_id)
      ORDER BY org_id, id LIMIT 500
    ), filled AS (
      UPDATE base.cm__gift_cards AS card
      SET application_key = CASE WHEN EXISTS (
        SELECT FROM pg_temp.cm_reissued_cards r WHERE r.org_id = card.org_id AND r.card_id = card.id::text
      ) THEN gen_random_uuid() ELSE card.id END
      FROM batch
      WHERE (card.org_id, card.id) = (batch.org_id, batch.id) AND card.application_key IS NULL
    )
    SELECT org_id, id INTO last_org, last_id FROM batch ORDER BY org_id DESC, id DESC LIMIT 1;
    EXIT WHEN NOT FOUND;
    COMMIT;
  END LOOP;
  DROP TABLE pg_temp.cm_reissued_cards;
END $$;

-- Validate under a lock compatible with writers. SET NOT NULL can then use the validated proof.
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_attribute WHERE attrelid = 'base.cm__gift_cards'::regclass
               AND attname = 'application_key' AND NOT attnotnull) THEN
    IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'base.cm__gift_cards'::regclass
                     AND conname = 'cm__gift_cards_key_present') THEN
      ALTER TABLE base.cm__gift_cards ADD CONSTRAINT cm__gift_cards_key_present
        CHECK (application_key IS NOT NULL) NOT VALID;
    END IF;
    COMMIT;
    ALTER TABLE base.cm__gift_cards VALIDATE CONSTRAINT cm__gift_cards_key_present;
    COMMIT;
    ALTER TABLE base.cm__gift_cards ALTER COLUMN application_key SET NOT NULL;
    ALTER TABLE base.cm__gift_cards DROP CONSTRAINT cm__gift_cards_key_present;
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_index WHERE indexrelid = to_regclass('base.cm__gift_cards_application_key')
               AND (NOT indisvalid OR NOT indisready)) THEN
    DROP INDEX base.cm__gift_cards_application_key;
  END IF;
END $$;
RESET lock_timeout;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__gift_cards_application_key
  ON base.cm__gift_cards (org_id, application_key);
