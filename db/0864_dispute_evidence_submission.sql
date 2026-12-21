-- migrate: no-transaction
-- migrate: deploy=expand
SET lock_timeout = '5s';

ALTER TABLE base.cm__disputes
  ADD COLUMN IF NOT EXISTS evidence_sent_on timestamptz,
  ADD COLUMN IF NOT EXISTS evidence_submission_count integer NOT NULL DEFAULT 0;

DO $check$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_constraint
                 WHERE conrelid = 'base.cm__disputes'::regclass AND conname = 'cm__disputes_evidence_submission_count_ck') THEN
    ALTER TABLE base.cm__disputes ADD CONSTRAINT cm__disputes_evidence_submission_count_ck
      CHECK (evidence_submission_count >= 0) NOT VALID;
  END IF;
END $check$;

ALTER TABLE base.cm__disputes VALIDATE CONSTRAINT cm__disputes_evidence_submission_count_ck;

DO $repair$
DECLARE
  spec record;
  idx regclass;
  staged regclass;
BEGIN
  FOR spec IN SELECT * FROM (VALUES
    ('cm__disputes_provider_lookup_ix', 'cm__disputes', 'org_id, payment_provider, provider_dispute_id',
      $p$provider_dispute_id IS NOT NULL$p$)
  ) AS expected(name, tbl, keys, predicate) LOOP
    idx := to_regclass('base.' || spec.name);
    staged := to_regclass('base.' || spec.name || '_invalid');
    IF staged IS NOT NULL AND (idx IS NOT NULL OR EXISTS (
      SELECT FROM pg_index WHERE indexrelid = staged AND indisvalid AND indisready
    )) THEN
      RAISE EXCEPTION 'Unexpected index in repair slot %', staged;
    END IF;
    IF coalesce(idx, staged) IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT FROM pg_index
        WHERE indexrelid = coalesce(idx, staged) AND indrelid = ('base.' || spec.tbl)::regclass
          AND NOT indisunique
          AND strpos(pg_get_indexdef(indexrelid), ' USING btree (' || spec.keys || ')') > 0
          AND coalesce(pg_get_expr(indpred, indrelid, true), '') = spec.predicate
      ) THEN
        RAISE EXCEPTION 'Unexpected definition for %', coalesce(idx, staged);
      END IF;
      IF EXISTS (SELECT FROM pg_index WHERE indexrelid = idx AND indisvalid AND indisready) THEN
        CONTINUE;
      END IF;
      IF idx IS NOT NULL THEN
        EXECUTE format('ALTER INDEX base.%I RENAME TO %I', spec.name, spec.name || '_invalid');
      END IF;
    END IF;
  END LOOP;
END $repair$;

DROP INDEX CONCURRENTLY IF EXISTS base.cm__disputes_provider_lookup_ix_invalid;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__disputes_provider_lookup_ix
  ON base.cm__disputes (org_id, payment_provider, provider_dispute_id)
  WHERE provider_dispute_id IS NOT NULL;

RESET lock_timeout;
