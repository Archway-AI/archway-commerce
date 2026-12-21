-- 0013: CMS sections, landing pages and the pixel (sprint A5). Applied once, after 0012; never edit it after it is applied. Additive: code that does
-- not know these columns or tables neither reads nor writes them. Deploy order: run this file, then deploy.
--
--   * cm__pages.published: an unpublished page is not served by the Storefront API (default true, so every existing page stays up);
--   * cm__events: the append-only table POST /api/collect writes (browser pixel batches and server-side events); UPDATE, DELETE and TRUNCATE are refused;
--   * cm__server_event_deliveries: one row per outbox row and provider the server-side event port has handled (sent, failed or skipped).
BEGIN;
DO $migration$
BEGIN
  IF to_regclass('base.cm__server_event_deliveries') IS NOT NULL THEN
    RETURN;
  END IF;

ALTER TABLE base.cm__pages ADD COLUMN published boolean NOT NULL DEFAULT true;

CREATE TABLE base.cm__events (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  event_id text NOT NULL,
  name text NOT NULL,
  source text NOT NULL CHECK (source IN ('browser', 'server')),
  client_id text,
  session_id text,
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  context jsonb NOT NULL DEFAULT '{}',
  data jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY (org_id, id),
  -- A retried batch writes each event once; the same event_id from the browser and from the server is two rows (two sources) that dedupe by event_id downstream.
  UNIQUE (org_id, source, event_id),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);
CREATE INDEX cm__events_name_time_ix ON base.cm__events (org_id, name, occurred_at);

CREATE FUNCTION base.cm__events_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'cm__events is append-only' USING ERRCODE = 'restrict_violation';
END $$;
CREATE TRIGGER cm__events_no_change BEFORE UPDATE OR DELETE ON base.cm__events FOR EACH ROW EXECUTE FUNCTION base.cm__events_append_only();
CREATE TRIGGER cm__events_no_truncate BEFORE TRUNCATE ON base.cm__events FOR EACH STATEMENT EXECUTE FUNCTION base.cm__events_append_only();

CREATE TABLE base.cm__server_event_deliveries (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  outbox_id uuid NOT NULL,
  provider text NOT NULL,
  event_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('sent', 'failed', 'skipped')),
  attempts integer NOT NULL DEFAULT 1,
  last_error text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, outbox_id, provider),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);
END
$migration$;
COMMIT;
