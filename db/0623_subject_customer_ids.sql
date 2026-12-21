-- migrate: no-transaction
-- 0597 (MQ7B7, MQ7B10): who a governed request and an outbox event are about, recorded when the row is written.
-- MQ7B10: an email in a row is resolved to the customer who held it WHEN THE ROW WAS WRITTEN (db/0596, cm__customer_emails), not to today's holder; the shop's own and staff addresses label no one; and each row
-- also records its OWNER (`subject_owner_id`): the one customer it is about by id (a customer, then an order, a draft, a record of an order), else the holder of its address then, else NULL (more than one, or nobody).
-- An erasure wipes every personal field of a row it owns, and only the erased person's own values from a row it merely names.
-- Erasure used to find copies of a person by their CURRENT email and ids, so a request written under an old email, or an event with no customer id in it
-- (draft_orders/create), kept the person's data. Each row now carries `subject_customer_ids`: the customers its parameters, outcome or payload name, by id,
-- by legacy id, by an order number a held request names (`idOrNumber`), or by the email they held when the row was written, read from a STRUCTURED email field only (a key
-- `email`, or ending in `_email`, in snake_case or camelCase): an address that only appears in free text, such as a note, labels nobody. Erasure reads that array (and the ids of customers merged into the erased one), and keeps the
-- email and order matching only as a fallback for rows this file could not label.
-- The label is set by a trigger, so no write site has to remember it: BEFORE INSERT on cm__outbox, BEFORE INSERT OR UPDATE OF params, outcome, execution_result on cm__gov_requests
-- (an update keeps the ids it had and adds those the new text names). An empty array means "computed, names nobody"; NULL means "not computed yet" (the backfill below).
-- MQ7B11: rows ABOUT THE SHOP are no customer's, by their kind (cm_about_shop): the shop's settings, details, keys, webhooks, apps, locations and delivery zones, and the staff notice of a removed
-- webhook. They label nobody and carry no addresses for erasure to match, whatever address the shop used then or uses now. A row is labelled at the moment it is written
-- (clock_timestamp(), as the history of 0596 is), and what an update adds (a held request's outcome, written when it runs) at the moment of the update. The backfill resolves a draft to
-- the customer it had WHEN THE ROW WAS WRITTEN, from the draft requests that ran (their answer holds the draft's id and customer then), not to the draft's customer today.
-- Not a transaction: CREATE INDEX CONCURRENTLY cannot be in one, so the file runs a statement at a time and every statement is safe to repeat. A half-built index is dropped
-- first and the build waits for older transactions with no lock_timeout (as 0592 does). Edited in place until it lands on m1/v1.
-- Backfill (the procedure at the end): batches of 2000 rows by primary key, each committed on its own, so no statement holds a long lock or one huge transaction. Rows whose text names a surviving id,
-- legacy id or order number, a fulfilment order, fulfilment, return or edit of one, or whose structured email field is a current customer's email, are labelled. A request or event that
-- names only an email the customer no longer has (an old address, nothing else) stays labelled "nobody": it cannot be told from here. Erasure still finds it through `subject_emails` when the
-- address is in the customer's own history or is a merged-away customer's `removed_email`. The loop can be stopped and run again (a labelled row is skipped).
SET lock_timeout = '5s';
ALTER TABLE base.cm__outbox ADD COLUMN IF NOT EXISTS subject_customer_ids uuid[];
ALTER TABLE base.cm__gov_requests ADD COLUMN IF NOT EXISTS subject_customer_ids uuid[];
-- The structured email values of the row (see cm_json_emails), set by the same triggers: erasure finds a row by an address through this column's GIN index, not by reading every row's text.
ALTER TABLE base.cm__outbox ADD COLUMN IF NOT EXISTS subject_emails text[];
ALTER TABLE base.cm__outbox ADD COLUMN IF NOT EXISTS subject_owner_id uuid;
ALTER TABLE base.cm__gov_requests ADD COLUMN IF NOT EXISTS subject_owner_id uuid;
ALTER TABLE base.cm__gov_requests ADD COLUMN IF NOT EXISTS subject_emails text[];
-- Replaying this file must not put back the functions db/0811 replaced: once 0811 has run (cm_subject_scan) and each function below exists, they are kept.
DO $install$
BEGIN
  IF to_regprocedure('base.cm_subject_scan(uuid, text, jsonb, timestamptz, boolean)') IS NOT NULL AND to_regprocedure('base.cm_json_emails(jsonb)') IS NOT NULL
     AND to_regprocedure('base.cm_about_shop(text)') IS NOT NULL AND to_regprocedure('base.cm_subject_tiers(uuid, text, jsonb, timestamptz, boolean)') IS NOT NULL
     AND to_regprocedure('base.cm_subject_customers(uuid, text, jsonb, timestamptz, boolean)') IS NOT NULL
     AND to_regprocedure('base.cm_subject_owner(uuid, text, jsonb[], timestamptz, boolean)') IS NOT NULL
     AND to_regprocedure('base.cm_outbox_labels(uuid, text, jsonb, text, timestamptz, boolean)') IS NOT NULL
     AND to_regprocedure('base.cm_outbox_subjects()') IS NOT NULL AND to_regprocedure('base.cm_gov_request_subjects()') IS NOT NULL THEN
    RETURN;
  END IF;
-- The values of the structured email fields of a document (any depth): lower case, trimmed. A string in any other key, a note for one, is not an email field.
CREATE OR REPLACE FUNCTION base.cm_json_emails(p_doc jsonb) RETURNS text[]
LANGUAGE plpgsql IMMUTABLE COST 1000 AS $fn$
DECLARE
  found text[] := ARRAY[]::text[];
  r record;
BEGIN
  IF jsonb_typeof(p_doc) = 'object' THEN
    FOR r IN SELECT key, value FROM jsonb_each(p_doc) LOOP
      IF jsonb_typeof(r.value) = 'string' THEN
        IF lower(regexp_replace(r.key, '([a-z0-9])([A-Z])', '\1_\2', 'g')) ~ '(^|_)email$' AND length(btrim(r.value #>> '{}')) BETWEEN 3 AND 320 THEN
          found := found || lower(btrim(r.value #>> '{}'));
        END IF;
      ELSE
        found := found || base.cm_json_emails(r.value);
      END IF;
    END LOOP;
  ELSIF jsonb_typeof(p_doc) = 'array' THEN
    FOR r IN SELECT value FROM jsonb_array_elements(p_doc) LOOP
      found := found || base.cm_json_emails(r.value);
    END LOOP;
  END IF;
  RETURN found;
END
$fn$;
-- Whether a request's action or an event's topic is about the shop itself: such a row is no customer's, whatever addresses it carries.
CREATE OR REPLACE FUNCTION base.cm_about_shop(p_kind text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $fn$
  SELECT coalesce(p_kind ~ '^(cm\.(shop|staff_preference|key|webhook|location|local_delivery|app)\.|shop/|locations/|app/)' OR p_kind IN ('staff_notifications/webhook_removed',
    'cm.checkout.settings_update', 'cm.customer_account.settings_update', 'cm.customer_account.register_client', 'cm.customer_account.update_client'), false)
$fn$;
-- The customers a document names, in tiers by what names them: (customer) a customer, by id or legacy id; (order) an order, by id, legacy id or number; (draft) a draft; (record) a fulfilment order,
-- fulfilment, return or edit of an order; (email) the customer who held a structured email of it at p_at. Each tier lists the customers they point at.
-- p_backfill: the row was written before this file, so a draft is resolved to the customer it had at p_at (base.cm__draft_owner_backfill, built below from the draft requests that ran:
-- the last one that ran at or before p_at, else the first), and to its customer today only when no request recorded one. A row written live is labelled when it is written, when the
-- draft's customer IS the one it had then.
CREATE OR REPLACE FUNCTION base.cm_subject_tiers(p_org uuid, p_topic text, p_doc jsonb, p_at timestamptz, p_backfill boolean,
  OUT t_customer uuid[], OUT t_order uuid[], OUT t_draft uuid[], OUT t_record uuid[], OUT t_email uuid[])
LANGUAGE plpgsql STABLE AS $fn$
DECLARE
  emails text[];
  ids uuid[];
  legacy_customer bigint[];
  legacy_order bigint[];
  legacy_draft bigint[];
  order_numbers bigint[];
  ref text;
BEGIN
  t_customer := ARRAY[]::uuid[]; t_order := ARRAY[]::uuid[]; t_draft := ARRAY[]::uuid[]; t_record := ARRAY[]::uuid[]; t_email := ARRAY[]::uuid[];
  IF p_doc IS NULL OR jsonb_typeof(p_doc) IN ('null', 'string', 'number', 'boolean') THEN RETURN; END IF;
  emails := base.cm_json_emails(p_doc);
  -- Every uuid in the document, once.
  SELECT coalesce(array_agg(DISTINCT l::uuid), ARRAY[]::uuid[]) INTO ids FROM (
    SELECT lower(v #>> '{}') AS l FROM jsonb_path_query(p_doc, 'strict $.**') v WHERE jsonb_typeof(v) = 'string' AND length(v #>> '{}') = 36) u
    WHERE l ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  -- Legacy ids an event names: by the key it uses for each kind of record.
  -- Only digits are legacy ids, so the comparison is on the bigint column (and its index), never on a text cast of it.
  legacy_customer := ARRAY(SELECT x::bigint FROM unnest(ARRAY[p_doc ->> 'customer_id', p_doc #>> '{customer,id}',
    CASE WHEN p_topic ~ '^(customers|customer_addresses|customer_invites)/' THEN coalesce(p_doc ->> 'customer_id', p_doc ->> 'id') END]) x WHERE x ~ '^[0-9]{1,18}$');
  legacy_order := ARRAY(SELECT x::bigint FROM unnest(ARRAY[p_doc ->> 'order_id', p_doc #>> '{order,id}', p_doc #>> '{fulfillment_order,order_id}', p_doc #>> '{original_fulfillment_order,order_id}',
    CASE WHEN p_topic ~ '^(orders|refunds)/' THEN p_doc ->> 'id' END]) x WHERE x ~ '^[0-9]{1,18}$');
  legacy_draft := ARRAY(SELECT x::bigint FROM unnest(ARRAY[CASE WHEN p_topic ~ '^draft_orders/' THEN p_doc ->> 'id' END]) x WHERE x ~ '^[0-9]{1,18}$');
  -- A held request names its order by number or legacy id (`idOrNumber`), as orderRefMatch reads it: 1 to 9 digits are a number, 10 to 18 a legacy id.
  ref := CASE WHEN jsonb_typeof(p_doc) = 'object' THEN p_doc ->> 'idOrNumber' END;
  order_numbers := CASE WHEN ref ~ '^[0-9]{1,9}$' THEN ARRAY[ref::bigint] ELSE ARRAY[]::bigint[] END;
  IF ref ~ '^[0-9]{10,18}$' THEN legacy_order := legacy_order || ref::bigint; END IF;
  t_customer := ARRAY(SELECT DISTINCT cu.id FROM base.cm__customers cu WHERE cu.org_id = p_org AND (cu.id = ANY (ids) OR cu.legacy_id = ANY (legacy_customer)));
  t_order := ARRAY(SELECT DISTINCT o.customer_id FROM base.cm__orders o WHERE o.org_id = p_org AND o.customer_id IS NOT NULL AND (o.id = ANY (ids) OR o.legacy_id = ANY (legacy_order) OR o.number = ANY (order_numbers)));
  t_record := ARRAY(SELECT DISTINCT o.customer_id FROM base.cm__orders o WHERE o.org_id = p_org AND o.customer_id IS NOT NULL AND o.id IN (
      SELECT fo.order_id FROM base.cm__fulfillment_orders fo WHERE fo.org_id = p_org AND fo.id = ANY (ids)
      UNION SELECT f.order_id FROM base.cm__fulfillments f WHERE f.org_id = p_org AND f.id = ANY (ids)
      UNION SELECT r.order_id FROM base.cm__returns r WHERE r.org_id = p_org AND r.id = ANY (ids)
      UNION SELECT e.order_id FROM base.cm__order_edits e WHERE e.org_id = p_org AND e.id = ANY (ids)));
  IF p_backfill AND to_regclass('base.cm__draft_owner_backfill') IS NOT NULL THEN
    t_draft := ARRAY(SELECT DISTINCT w.customer_id FROM base.cm__draft_orders d CROSS JOIN LATERAL (SELECT (coalesce(
        (SELECT ARRAY[b.customer_id] FROM base.cm__draft_owner_backfill b WHERE b.org_id = p_org AND b.draft_id = d.id AND b.at <= p_at ORDER BY b.at DESC LIMIT 1),
        (SELECT ARRAY[b.customer_id] FROM base.cm__draft_owner_backfill b WHERE b.org_id = p_org AND b.draft_id = d.id ORDER BY b.at ASC LIMIT 1),
        ARRAY[d.customer_id]))[1] AS customer_id) w
      WHERE d.org_id = p_org AND (d.id = ANY (ids) OR d.legacy_id = ANY (legacy_draft)) AND w.customer_id IS NOT NULL);
  ELSE
    t_draft := ARRAY(SELECT DISTINCT d.customer_id FROM base.cm__draft_orders d WHERE d.org_id = p_org AND d.customer_id IS NOT NULL AND (d.id = ANY (ids) OR d.legacy_id = ANY (legacy_draft)));
  END IF;
  t_email := ARRAY(SELECT DISTINCT base.cm_email_holder_at(p_org, e, p_at) FROM unnest(emails) e WHERE base.cm_email_holder_at(p_org, e, p_at) IS NOT NULL);
END
$fn$;
CREATE OR REPLACE FUNCTION base.cm_subject_customers(p_org uuid, p_topic text, p_doc jsonb, p_at timestamptz, p_backfill boolean) RETURNS uuid[]
LANGUAGE sql STABLE AS $fn$
  SELECT coalesce((SELECT array_agg(DISTINCT c) FROM (SELECT unnest(t.t_customer || t.t_order || t.t_draft || t.t_record || t.t_email) c) u), ARRAY[]::uuid[])
  FROM base.cm_subject_tiers(p_org, p_topic, p_doc, p_at, p_backfill) t
$fn$;
-- The customer a row is about by its own references: the first of its documents, and in it the first tier that names anyone, if that tier names exactly one customer; else NULL.
CREATE OR REPLACE FUNCTION base.cm_subject_owner(p_org uuid, p_topic text, p_docs jsonb[], p_at timestamptz, p_backfill boolean) RETURNS uuid
LANGUAGE plpgsql STABLE AS $fn$
DECLARE
  d jsonb;
  t record;
BEGIN
  FOREACH d IN ARRAY p_docs LOOP
    SELECT * INTO t FROM base.cm_subject_tiers(p_org, p_topic, d, p_at, p_backfill);
    IF cardinality(t.t_customer) > 0 THEN RETURN CASE WHEN cardinality(t.t_customer) = 1 THEN t.t_customer[1] END; END IF;
    IF cardinality(t.t_order) > 0 THEN RETURN CASE WHEN cardinality(t.t_order) = 1 THEN t.t_order[1] END; END IF;
    IF cardinality(t.t_draft) > 0 THEN RETURN CASE WHEN cardinality(t.t_draft) = 1 THEN t.t_draft[1] END; END IF;
    IF cardinality(t.t_record) > 0 THEN RETURN CASE WHEN cardinality(t.t_record) = 1 THEN t.t_record[1] END; END IF;
    IF cardinality(t.t_email) > 0 THEN RETURN CASE WHEN cardinality(t.t_email) = 1 THEN t.t_email[1] END; END IF;
  END LOOP;
  RETURN NULL;
END
$fn$;
-- The customers an outbox row is about: what its payload names, and (for a gift card email) the recipient, which is a customer id there.
CREATE OR REPLACE FUNCTION base.cm_outbox_labels(p_org uuid, p_topic text, p_payload jsonb, p_recipient text, p_at timestamptz, p_backfill boolean) RETURNS uuid[]
LANGUAGE sql STABLE AS $fn$
  SELECT base.cm_subject_customers(p_org, p_topic, p_payload, p_at, p_backfill)
    || CASE WHEN p_recipient ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN ARRAY[p_recipient::uuid] ELSE ARRAY[]::uuid[] END
$fn$;
CREATE OR REPLACE FUNCTION base.cm_outbox_subjects() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  t timestamptz;
BEGIN
  IF base.cm_about_shop(NEW.topic) THEN
    NEW.subject_customer_ids := ARRAY[]::uuid[];
    NEW.subject_owner_id := NULL;
    NEW.subject_emails := ARRAY[]::text[];
    RETURN NEW;
  END IF;
  -- Who it is about is recorded once, when the row is written, at that moment. The addresses follow the payload, so an erasure that scrubs the payload scrubs them too.
  IF TG_OP = 'INSERT' THEN
    t := clock_timestamp();
    NEW.subject_customer_ids := base.cm_outbox_labels(NEW.org_id, NEW.topic, NEW.payload, NEW.email_recipient, t, false);
    NEW.subject_owner_id := base.cm_subject_owner(NEW.org_id, NEW.topic, ARRAY[NEW.payload], t, false);
  END IF;
  NEW.subject_emails := base.cm_json_emails(NEW.payload);
  RETURN NEW;
END
$fn$;
CREATE OR REPLACE FUNCTION base.cm_gov_request_subjects() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  t timestamptz;
  -- A row that was never labelled (written before this file) is labelled from scratch, at the time it was written: the backfill below.
  backfill boolean := TG_OP = 'UPDATE' AND OLD.subject_emails IS NULL;
BEGIN
  IF base.cm_about_shop(NEW.action) THEN
    NEW.subject_customer_ids := ARRAY[]::uuid[];
    NEW.subject_owner_id := NULL;
    NEW.subject_emails := ARRAY[]::text[];
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' OR backfill THEN
    t := CASE WHEN backfill THEN NEW.created_at ELSE clock_timestamp() END;
    NEW.subject_customer_ids := coalesce((SELECT array_agg(DISTINCT x) FROM unnest(base.cm_subject_customers(NEW.org_id, NULL, NEW.params, t, backfill)
        || base.cm_subject_customers(NEW.org_id, NULL, NEW.outcome, t, backfill) || base.cm_subject_customers(NEW.org_id, NULL, NEW.execution_result, t, backfill)) x), ARRAY[]::uuid[]);
    NEW.subject_owner_id := base.cm_subject_owner(NEW.org_id, NULL, ARRAY[NEW.params, NEW.outcome, NEW.execution_result], t, backfill);
  ELSE
    -- An update keeps the ids it had and adds those the new text names, resolved now: a held request's outcome is written when it runs, after an address in it may have changed hands.
    t := clock_timestamp();
    NEW.subject_customer_ids := coalesce((SELECT array_agg(DISTINCT x) FROM unnest(coalesce(OLD.subject_customer_ids, ARRAY[]::uuid[])
        || CASE WHEN NEW.params IS DISTINCT FROM OLD.params THEN base.cm_subject_customers(NEW.org_id, NULL, NEW.params, t, false) ELSE ARRAY[]::uuid[] END
        || CASE WHEN NEW.outcome IS DISTINCT FROM OLD.outcome THEN base.cm_subject_customers(NEW.org_id, NULL, NEW.outcome, t, false) ELSE ARRAY[]::uuid[] END
        || CASE WHEN NEW.execution_result IS DISTINCT FROM OLD.execution_result THEN base.cm_subject_customers(NEW.org_id, NULL, NEW.execution_result, t, false) ELSE ARRAY[]::uuid[] END) x),
      ARRAY[]::uuid[]);
    NEW.subject_owner_id := coalesce(OLD.subject_owner_id, base.cm_subject_owner(NEW.org_id, NULL, ARRAY[NEW.params, NEW.outcome, NEW.execution_result], t, false));
  END IF;
  NEW.subject_emails := base.cm_json_emails(NEW.params) || base.cm_json_emails(NEW.outcome) || base.cm_json_emails(NEW.execution_result);
  RETURN NEW;
END
$fn$;
END
$install$;
CREATE OR REPLACE TRIGGER cm__outbox_subjects BEFORE INSERT OR UPDATE OF payload ON base.cm__outbox FOR EACH ROW EXECUTE FUNCTION base.cm_outbox_subjects();
CREATE OR REPLACE TRIGGER cm__gov_requests_subjects BEFORE INSERT OR UPDATE OF params, outcome, execution_result ON base.cm__gov_requests FOR EACH ROW EXECUTE FUNCTION base.cm_gov_request_subjects();
-- The signatures before MQ7B11 (no p_backfill), on a database that ran an earlier copy of this file.
DROP FUNCTION IF EXISTS base.cm_outbox_labels(uuid, text, jsonb, text, timestamptz);
DROP FUNCTION IF EXISTS base.cm_subject_owner(uuid, text, jsonb[], timestamptz);
DROP FUNCTION IF EXISTS base.cm_subject_customers(uuid, text, jsonb, timestamptz);
DROP FUNCTION IF EXISTS base.cm_subject_tiers(uuid, text, jsonb, timestamptz);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'base' AND c.relname = 'cm__outbox_subjects_gin' AND (NOT i.indisvalid OR NOT i.indisready)) THEN
    DROP INDEX base.cm__outbox_subjects_gin;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'base' AND c.relname = 'cm__gov_requests_subjects_gin' AND (NOT i.indisvalid OR NOT i.indisready)) THEN
    DROP INDEX base.cm__gov_requests_subjects_gin;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'base' AND c.relname = 'cm__outbox_subject_emails_gin' AND (NOT i.indisvalid OR NOT i.indisready)) THEN
    DROP INDEX base.cm__outbox_subject_emails_gin;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'base' AND c.relname = 'cm__gov_requests_subject_emails_gin' AND (NOT i.indisvalid OR NOT i.indisready)) THEN
    DROP INDEX base.cm__gov_requests_subject_emails_gin;
  END IF;
END $$;
-- Who each draft belonged to, and from when: one row per draft request that ran (create, update, completion), from its answer, which holds the draft's id and customer as they were
-- after it ran. Read by cm_subject_tiers during the backfill only; dropped after it.
CREATE UNLOGGED TABLE IF NOT EXISTS base.cm__draft_owner_backfill (org_id uuid NOT NULL, draft_id uuid NOT NULL, at timestamptz NOT NULL, customer_id uuid);
TRUNCATE base.cm__draft_owner_backfill;
INSERT INTO base.cm__draft_owner_backfill (org_id, draft_id, at, customer_id)
  SELECT g.org_id, (d.doc ->> 'id')::uuid, coalesce(g.first_run_at, g.decided_at, g.created_at),
    CASE WHEN d.doc ->> 'customerId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (d.doc ->> 'customerId')::uuid END
  FROM base.cm__gov_requests g CROSS JOIN LATERAL (SELECT coalesce(g.outcome #> '{detail,body,draftOrder}', g.execution_result #> '{body,draftOrder}') AS doc) d
  WHERE g.action LIKE 'cm.draft\_order.%' AND d.doc ->> 'id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
CREATE INDEX IF NOT EXISTS cm__draft_owner_backfill_ix ON base.cm__draft_owner_backfill (org_id, draft_id, at);
RESET lock_timeout;
-- Backfill, in batches of 2000 rows that each commit (a procedure can COMMIT; the runner calls it outside a transaction, as this file is not in one), keyed by the primary key so each batch starts
-- where the last ended. A row is "not yet labelled" while subject_emails is NULL, so the loop can be stopped and started again. The procedure is dropped afterwards.
CREATE OR REPLACE PROCEDURE base.cm_backfill_subjects() LANGUAGE plpgsql AS $p$
DECLARE
  n integer;
  last_org uuid := '00000000-0000-0000-0000-000000000000';
  last_id uuid := '00000000-0000-0000-0000-000000000000';
BEGIN
  LOOP
    WITH b AS (SELECT org_id, id FROM base.cm__outbox WHERE (org_id, id) > (last_org, last_id) ORDER BY org_id, id LIMIT 2000),
    u AS (UPDATE base.cm__outbox o SET
          subject_customer_ids = CASE WHEN base.cm_about_shop(o.topic) THEN ARRAY[]::uuid[] ELSE coalesce(o.subject_customer_ids, base.cm_outbox_labels(o.org_id, o.topic, o.payload, o.email_recipient, o.created_at, true)) END,
          subject_owner_id = CASE WHEN base.cm_about_shop(o.topic) THEN NULL ELSE coalesce(o.subject_owner_id, base.cm_subject_owner(o.org_id, o.topic, ARRAY[o.payload], o.created_at, true)) END,
          subject_emails = CASE WHEN base.cm_about_shop(o.topic) THEN ARRAY[]::text[] ELSE base.cm_json_emails(o.payload) END
          FROM b WHERE o.org_id = b.org_id AND o.id = b.id AND o.subject_emails IS NULL RETURNING 1)
    SELECT count(*), (SELECT org_id FROM b ORDER BY org_id DESC, id DESC LIMIT 1), (SELECT id FROM b ORDER BY org_id DESC, id DESC LIMIT 1) INTO n, last_org, last_id FROM u;
    EXIT WHEN last_id IS NULL;
    COMMIT;
  END LOOP;
  last_org := '00000000-0000-0000-0000-000000000000';
  last_id := '00000000-0000-0000-0000-000000000000';
  LOOP
    WITH b AS (SELECT org_id, id FROM base.cm__gov_requests WHERE (org_id, id) > (last_org, last_id) ORDER BY org_id, id LIMIT 2000),
    u AS (UPDATE base.cm__gov_requests g SET params = g.params FROM b WHERE g.org_id = b.org_id AND g.id = b.id AND g.subject_emails IS NULL RETURNING 1)
    SELECT count(*), (SELECT org_id FROM b ORDER BY org_id DESC, id DESC LIMIT 1), (SELECT id FROM b ORDER BY org_id DESC, id DESC LIMIT 1) INTO n, last_org, last_id FROM u;
    EXIT WHEN last_id IS NULL;
    COMMIT;
  END LOOP;
END
$p$;
CALL base.cm_backfill_subjects();
DROP PROCEDURE base.cm_backfill_subjects();
DROP TABLE IF EXISTS base.cm__draft_owner_backfill;
-- The indexes are built after the backfill: one build over finished rows is much cheaper than four GIN indexes kept up to date through every batch.
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__outbox_subjects_gin ON base.cm__outbox USING gin (subject_customer_ids);
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__gov_requests_subjects_gin ON base.cm__gov_requests USING gin (subject_customer_ids);
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__outbox_subject_emails_gin ON base.cm__outbox USING gin (subject_emails);
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__gov_requests_subject_emails_gin ON base.cm__gov_requests USING gin (subject_emails);
