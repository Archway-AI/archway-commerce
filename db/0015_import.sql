-- 0015: the Shopify importer (lane I). Applied once, after 0014; never edit it after it is applied. Additive: code that does not know these
-- columns or tables neither reads nor writes them. Deploy order: run this file, then deploy.
--
--   * cm__orders.source / source_id: where an imported order came from ('shopify') and its id there. NULL for an order Archway took itself.
--     A rerun of the import finds the order by this pair and writes nothing twice;
--   * cm__redacted_emails: the hash of each redacted customer's email, so an old export cannot bring them back;
--   * cm__import_runs: one row per import run that was recorded (cm.import.record_run): what was read, what each record became, what was refused.
BEGIN;
DO $migration$
BEGIN
  IF to_regclass('base.cm__redacted_emails') IS NOT NULL THEN
    RETURN;
  END IF;

ALTER TABLE base.cm__orders ADD COLUMN source text CHECK (source IS NULL OR source IN ('shopify'));
ALTER TABLE base.cm__orders ADD COLUMN source_id text;
ALTER TABLE base.cm__orders ADD CONSTRAINT cm__orders_source_pair CHECK ((source IS NULL) = (source_id IS NULL));
CREATE UNIQUE INDEX cm__orders_source_ux ON base.cm__orders (org_id, source, source_id) WHERE source_id IS NOT NULL;

CREATE TABLE base.cm__import_runs (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('shopify')),
  format text NOT NULL CHECK (format IN ('csv', 'bulk_jsonl', 'mixed')),
  by text NOT NULL,
  counts jsonb NOT NULL DEFAULT '{}',
  report jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);

-- A person who was redacted (cm.customers.redact) leaves the SHA-256 of their lower-cased email here and nothing else, so that a later import of an old
-- export cannot bring them back. It holds no readable address; the importer and the customer writes refuse an email whose hash is in it.
CREATE TABLE base.cm__redacted_emails (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  email_sha256 text NOT NULL CHECK (email_sha256 ~ '^[0-9a-f]{64}$'),
  redacted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, email_sha256),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);
END
$migration$;
COMMIT;
