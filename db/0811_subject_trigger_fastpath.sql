-- 0811 (SCALE-SUBJECT-TRIGGER1): the db/0623 subject labels, computed once per document. The labels are unchanged: same customers, owner and addresses for every row.
-- Under load the 0623 triggers read each outbox payload twice (cm_outbox_labels, then cm_subject_owner) and each request's documents up to six times, ran cm_json_emails up to
-- three times per document, and ran all five lookups of cm_subject_tiers even when the document named no id, legacy id, order number or address.
-- cm_subject_scan reads a document once: its addresses, its tiers, the customers they name and its owner. A lookup runs only when the document holds a key of its kind; the lookups
-- themselves are 0623's (on PostgreSQL 18 their OR is a BitmapOr of exact index probes, and an empty key array searches nothing). cm_subject_tiers, cm_subject_customers and
-- cm_subject_owner keep their signatures and read the scan. A request's update scans only the documents it changed, plus, while it has no owner, those the owner is looked for in. cm_json_emails no longer calls itself for a scalar.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- As db/0623's, but it calls itself only for an object or an array: a number, boolean or null inside one holds no address, and the call for it returned nothing.
-- Preserve later fast-path definitions such as 0877 on replay.
DO $install_emails$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = to_regprocedure('base.cm_json_emails(jsonb)') AND prosrc LIKE '%strpos(lower(p_doc::text)%') THEN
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
      ELSIF jsonb_typeof(r.value) IN ('object', 'array') THEN
        found := found || base.cm_json_emails(r.value);
      END IF;
    END LOOP;
  ELSIF jsonb_typeof(p_doc) = 'array' THEN
    FOR r IN SELECT value FROM jsonb_array_elements(p_doc) WHERE jsonb_typeof(value) IN ('object', 'array') LOOP
      found := found || base.cm_json_emails(r.value);
    END LOOP;
  END IF;
  RETURN found;
END
$fn$;
  END IF;
END
$install_emails$;
-- 0811 introduces this signature. Preserve later definitions such as 0861 on replay.
DO $install$
BEGIN
  IF to_regprocedure('base.cm_subject_scan(uuid, text, jsonb, timestamptz, boolean)') IS NULL THEN
CREATE OR REPLACE FUNCTION base.cm_subject_scan(p_org uuid, p_topic text, p_doc jsonb, p_at timestamptz, p_backfill boolean,
  OUT t_customer uuid[], OUT t_order uuid[], OUT t_draft uuid[], OUT t_record uuid[], OUT t_email uuid[], OUT emails text[], OUT customers uuid[], OUT owner uuid)
LANGUAGE plpgsql STABLE AS $fn$
DECLARE
  ids uuid[];
  legacy_customer bigint[];
  legacy_order bigint[];
  legacy_draft bigint[];
  order_numbers bigint[];
  ref text;
BEGIN
  t_customer := ARRAY[]::uuid[]; t_order := ARRAY[]::uuid[]; t_draft := ARRAY[]::uuid[]; t_record := ARRAY[]::uuid[]; t_email := ARRAY[]::uuid[];
  emails := ARRAY[]::text[]; customers := ARRAY[]::uuid[];
  IF p_doc IS NULL OR jsonb_typeof(p_doc) NOT IN ('object', 'array') OR p_doc = '{}'::jsonb OR p_doc = '[]'::jsonb THEN RETURN; END IF;
  emails := base.cm_json_emails(p_doc);
  SELECT coalesce(array_agg(DISTINCT l::uuid), ARRAY[]::uuid[]) INTO ids FROM (
    SELECT lower(v #>> '{}') AS l FROM jsonb_path_query(p_doc, 'strict $.**') v WHERE jsonb_typeof(v) = 'string' AND length(v #>> '{}') = 36) u
    WHERE l ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  legacy_customer := ARRAY(SELECT x::bigint FROM unnest(ARRAY[p_doc ->> 'customer_id', p_doc #>> '{customer,id}',
    CASE WHEN p_topic ~ '^(customers|customer_addresses|customer_invites)/' THEN coalesce(p_doc ->> 'customer_id', p_doc ->> 'id') END]) x WHERE x ~ '^[0-9]{1,18}$');
  legacy_order := ARRAY(SELECT x::bigint FROM unnest(ARRAY[p_doc ->> 'order_id', p_doc #>> '{order,id}', p_doc #>> '{fulfillment_order,order_id}', p_doc #>> '{original_fulfillment_order,order_id}',
    CASE WHEN p_topic ~ '^(orders|refunds)/' THEN p_doc ->> 'id' END]) x WHERE x ~ '^[0-9]{1,18}$');
  legacy_draft := ARRAY(SELECT x::bigint FROM unnest(ARRAY[CASE WHEN p_topic ~ '^draft_orders/' THEN p_doc ->> 'id' END]) x WHERE x ~ '^[0-9]{1,18}$');
  ref := CASE WHEN jsonb_typeof(p_doc) = 'object' THEN p_doc ->> 'idOrNumber' END;
  order_numbers := CASE WHEN ref ~ '^[0-9]{1,9}$' THEN ARRAY[ref::bigint] ELSE ARRAY[]::bigint[] END;
  IF ref ~ '^[0-9]{10,18}$' THEN legacy_order := legacy_order || ref::bigint; END IF;
  IF cardinality(ids) > 0 OR cardinality(legacy_customer) > 0 THEN
    t_customer := ARRAY(SELECT DISTINCT cu.id FROM base.cm__customers cu WHERE cu.org_id = p_org AND (cu.id = ANY (ids) OR cu.legacy_id = ANY (legacy_customer)));
  END IF;
  IF cardinality(ids) > 0 OR cardinality(legacy_order) > 0 OR cardinality(order_numbers) > 0 THEN
    t_order := ARRAY(SELECT DISTINCT o.customer_id FROM base.cm__orders o WHERE o.org_id = p_org AND o.customer_id IS NOT NULL AND (o.id = ANY (ids) OR o.legacy_id = ANY (legacy_order) OR o.number = ANY (order_numbers)));
  END IF;
  IF cardinality(ids) > 0 THEN
    t_record := ARRAY(SELECT DISTINCT o.customer_id FROM base.cm__orders o WHERE o.org_id = p_org AND o.customer_id IS NOT NULL AND o.id IN (
        SELECT fo.order_id FROM base.cm__fulfillment_orders fo WHERE fo.org_id = p_org AND fo.id = ANY (ids)
        UNION SELECT f.order_id FROM base.cm__fulfillments f WHERE f.org_id = p_org AND f.id = ANY (ids)
        UNION SELECT r.order_id FROM base.cm__returns r WHERE r.org_id = p_org AND r.id = ANY (ids)
        UNION SELECT e.order_id FROM base.cm__order_edits e WHERE e.org_id = p_org AND e.id = ANY (ids)));
  END IF;
  IF cardinality(ids) > 0 OR cardinality(legacy_draft) > 0 THEN
    IF p_backfill AND to_regclass('base.cm__draft_owner_backfill') IS NOT NULL THEN
      t_draft := ARRAY(SELECT DISTINCT w.customer_id FROM base.cm__draft_orders d CROSS JOIN LATERAL (SELECT (coalesce(
          (SELECT ARRAY[b.customer_id] FROM base.cm__draft_owner_backfill b WHERE b.org_id = p_org AND b.draft_id = d.id AND b.at <= p_at ORDER BY b.at DESC LIMIT 1),
          (SELECT ARRAY[b.customer_id] FROM base.cm__draft_owner_backfill b WHERE b.org_id = p_org AND b.draft_id = d.id ORDER BY b.at ASC LIMIT 1),
          ARRAY[d.customer_id]))[1] AS customer_id) w
        WHERE d.org_id = p_org AND (d.id = ANY (ids) OR d.legacy_id = ANY (legacy_draft)) AND w.customer_id IS NOT NULL);
    ELSE
      t_draft := ARRAY(SELECT DISTINCT d.customer_id FROM base.cm__draft_orders d WHERE d.org_id = p_org AND d.customer_id IS NOT NULL AND (d.id = ANY (ids) OR d.legacy_id = ANY (legacy_draft)));
    END IF;
  END IF;
  -- Each address is resolved once: the holder is not looked up a second time to filter out nobody.
  IF cardinality(emails) > 0 THEN
    t_email := ARRAY(SELECT DISTINCT h FROM unnest(ARRAY(SELECT base.cm_email_holder_at(p_org, e, p_at) FROM (SELECT DISTINCT e FROM unnest(emails) e) u)) h WHERE h IS NOT NULL);
  END IF;
  customers := ARRAY(SELECT DISTINCT c FROM unnest(t_customer || t_order || t_draft || t_record || t_email) c ORDER BY c);
  -- The first tier that names anyone gives the owner if it names exactly one customer.
  owner := CASE WHEN cardinality(t_customer) > 0 THEN CASE WHEN cardinality(t_customer) = 1 THEN t_customer[1] END
    WHEN cardinality(t_order) > 0 THEN CASE WHEN cardinality(t_order) = 1 THEN t_order[1] END
    WHEN cardinality(t_draft) > 0 THEN CASE WHEN cardinality(t_draft) = 1 THEN t_draft[1] END
    WHEN cardinality(t_record) > 0 THEN CASE WHEN cardinality(t_record) = 1 THEN t_record[1] END
    WHEN cardinality(t_email) > 0 THEN CASE WHEN cardinality(t_email) = 1 THEN t_email[1] END END;
END
$fn$;
  END IF;
END
$install$;
CREATE OR REPLACE FUNCTION base.cm_subject_tiers(p_org uuid, p_topic text, p_doc jsonb, p_at timestamptz, p_backfill boolean,
  OUT t_customer uuid[], OUT t_order uuid[], OUT t_draft uuid[], OUT t_record uuid[], OUT t_email uuid[])
LANGUAGE sql STABLE AS $fn$
  SELECT s.t_customer, s.t_order, s.t_draft, s.t_record, s.t_email FROM base.cm_subject_scan(p_org, p_topic, p_doc, p_at, p_backfill) s
$fn$;
CREATE OR REPLACE FUNCTION base.cm_subject_customers(p_org uuid, p_topic text, p_doc jsonb, p_at timestamptz, p_backfill boolean) RETURNS uuid[]
LANGUAGE sql STABLE AS $fn$
  SELECT s.customers FROM base.cm_subject_scan(p_org, p_topic, p_doc, p_at, p_backfill) s
$fn$;
-- The owner is that of the first document that names anyone (NULL if it names more than one customer in its first tier).
CREATE OR REPLACE FUNCTION base.cm_subject_owner(p_org uuid, p_topic text, p_docs jsonb[], p_at timestamptz, p_backfill boolean) RETURNS uuid
LANGUAGE plpgsql STABLE AS $fn$
DECLARE
  d jsonb;
  s record;
BEGIN
  FOREACH d IN ARRAY p_docs LOOP
    SELECT * INTO s FROM base.cm_subject_scan(p_org, p_topic, d, p_at, p_backfill);
    IF cardinality(s.customers) > 0 THEN RETURN s.owner; END IF;
  END LOOP;
  RETURN NULL;
END
$fn$;
CREATE OR REPLACE FUNCTION base.cm_outbox_subjects() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  s record;
BEGIN
  IF base.cm_about_shop(NEW.topic) THEN
    NEW.subject_customer_ids := ARRAY[]::uuid[];
    NEW.subject_owner_id := NULL;
    NEW.subject_emails := ARRAY[]::text[];
    RETURN NEW;
  END IF;
  -- Who it is about is recorded once, when the row is written, at that moment. The addresses follow the payload, so an erasure that scrubs the payload scrubs them too.
  IF TG_OP = 'INSERT' THEN
    SELECT * INTO s FROM base.cm_subject_scan(NEW.org_id, NEW.topic, NEW.payload, clock_timestamp(), false);
    -- A gift card email's recipient is a customer id (cm_outbox_labels).
    NEW.subject_customer_ids := s.customers
      || CASE WHEN NEW.email_recipient ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN ARRAY[NEW.email_recipient::uuid] ELSE ARRAY[]::uuid[] END;
    NEW.subject_owner_id := s.owner;
    NEW.subject_emails := s.emails;
  ELSE
    NEW.subject_emails := base.cm_json_emails(NEW.payload);
  END IF;
  RETURN NEW;
END
$fn$;
CREATE OR REPLACE FUNCTION base.cm_gov_request_subjects() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  t timestamptz;
  -- A row that was never labelled (written before db/0623) is labelled from scratch, at the time it was written.
  backfill boolean := TG_OP = 'UPDATE' AND OLD.subject_emails IS NULL;
  docs jsonb[] := ARRAY[NEW.params, NEW.outcome, NEW.execution_result];
  changed boolean[] := ARRAY[true, true, true];
  want_owner boolean := true;
  found uuid[] := ARRAY[]::uuid[];
  owner uuid;
  emails text[] := ARRAY[]::text[];
  s record;
BEGIN
  IF base.cm_about_shop(NEW.action) THEN
    NEW.subject_customer_ids := ARRAY[]::uuid[];
    NEW.subject_owner_id := NULL;
    NEW.subject_emails := ARRAY[]::text[];
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' OR backfill THEN
    t := CASE WHEN backfill THEN NEW.created_at ELSE clock_timestamp() END;
  ELSE
    -- An update keeps the ids it had and adds those the changed text names, resolved now: a held request's outcome is written when it runs, after an address in it may have changed hands.
    -- While it has no owner, the owner is looked for again in all its documents.
    t := clock_timestamp();
    changed := ARRAY[NEW.params IS DISTINCT FROM OLD.params, NEW.outcome IS DISTINCT FROM OLD.outcome, NEW.execution_result IS DISTINCT FROM OLD.execution_result];
    found := coalesce(OLD.subject_customer_ids, ARRAY[]::uuid[]);
    owner := OLD.subject_owner_id;
    want_owner := owner IS NULL;
  END IF;
  FOR i IN 1..3 LOOP
    -- A missing document names nobody and holds no address.
    CONTINUE WHEN docs[i] IS NULL;
    IF changed[i] OR want_owner THEN
      SELECT * INTO s FROM base.cm_subject_scan(NEW.org_id, NULL, docs[i], t, backfill);
      IF changed[i] THEN found := found || s.customers; END IF;
      IF want_owner AND cardinality(s.customers) > 0 THEN
        owner := s.owner;
        want_owner := false;
      END IF;
      emails := emails || s.emails;
    ELSE
      emails := emails || base.cm_json_emails(docs[i]);
    END IF;
  END LOOP;
  NEW.subject_customer_ids := ARRAY(SELECT DISTINCT x FROM unnest(found) x ORDER BY x);
  NEW.subject_owner_id := owner;
  NEW.subject_emails := emails;
  RETURN NEW;
END
$fn$;
COMMIT;
