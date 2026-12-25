-- 0877: faster outbox subject scanning and staff order mail fast path.
-- Labels and side effects are unchanged: cm_json_emails, cm_subject_scan and
-- cm_queue_staff_order_mail return the exact same results as db/0090, db/0811 and db/0861.
-- Under high order concurrency, cm__outbox inserts spent >50% of trigger time scanning empty
-- legacy-id/order-number index branches, issuing SPI queries for scalar extraction and
-- single-customer deduplication, running cm_json_emails regexes on non-email keys, and
-- planning an INSERT into cm__outbox even when staff_notification_addresses is empty.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION base.cm_json_emails(p_doc jsonb) RETURNS text[]
LANGUAGE plpgsql IMMUTABLE COST 1000 AS $fn$
DECLARE
  found text[] := ARRAY[]::text[];
  r record;
  val text;
  t text;
BEGIN
  IF p_doc IS NULL OR strpos(lower(p_doc::text), 'email') = 0 THEN
    RETURN found;
  END IF;
  t := jsonb_typeof(p_doc);
  IF t = 'object' THEN
    FOR r IN SELECT key, value FROM jsonb_each(p_doc) LOOP
      t := jsonb_typeof(r.value);
      IF t = 'string' THEN
        IF length(r.key) >= 5 AND right(lower(r.key), 5) = 'email'
           AND (r.key = 'email' OR lower(regexp_replace(r.key, '([a-z0-9])([A-Z])', '\1_\2', 'g')) ~ '(^|_)email$') THEN
          val := btrim(r.value #>> '{}');
          IF length(val) BETWEEN 3 AND 320 THEN
            found := found || lower(val);
          END IF;
        END IF;
      ELSIF t IN ('object', 'array') THEN
        IF strpos(lower(r.value::text), 'email') > 0 THEN
          found := found || base.cm_json_emails(r.value);
        END IF;
      END IF;
    END LOOP;
  ELSIF t = 'array' THEN
    FOR r IN SELECT value FROM jsonb_array_elements(p_doc) WHERE jsonb_typeof(value) IN ('object', 'array') LOOP
      IF strpos(lower(r.value::text), 'email') > 0 THEN
        found := found || base.cm_json_emails(r.value);
      END IF;
    END LOOP;
  END IF;
  RETURN found;
END
$fn$;

CREATE OR REPLACE FUNCTION base.cm_subject_scan(p_org uuid, p_topic text, p_doc jsonb, p_at timestamptz, p_backfill boolean,
  OUT t_customer uuid[], OUT t_order uuid[], OUT t_draft uuid[], OUT t_record uuid[], OUT t_email uuid[], OUT emails text[], OUT customers uuid[], OUT owner uuid)
LANGUAGE plpgsql STABLE AS $fn$
DECLARE
  doc_type text;
  ids uuid[];
  legacy_customer bigint[] := ARRAY[]::bigint[];
  legacy_order bigint[] := ARRAY[]::bigint[];
  legacy_draft bigint[] := ARRAY[]::bigint[];
  order_numbers bigint[] := ARRAY[]::bigint[];
  rec_orders uuid[];
  ref text;
  val text;
  has_ids boolean;
  has_lc boolean;
  has_lo boolean;
  has_on boolean;
  has_ld boolean;
  email_count integer;
  eh uuid;
  only_c uuid;
  multi_c boolean := false;
BEGIN
  t_customer := ARRAY[]::uuid[]; t_order := ARRAY[]::uuid[]; t_draft := ARRAY[]::uuid[]; t_record := ARRAY[]::uuid[]; t_email := ARRAY[]::uuid[];
  emails := ARRAY[]::text[]; customers := ARRAY[]::uuid[];
  IF p_doc IS NULL THEN RETURN; END IF;
  doc_type := jsonb_typeof(p_doc);
  IF doc_type NOT IN ('object', 'array') OR p_doc = '{}'::jsonb OR p_doc = '[]'::jsonb THEN RETURN; END IF;
  emails := base.cm_json_emails(p_doc);
  SELECT coalesce(array_agg(DISTINCT l::uuid), ARRAY[]::uuid[]) INTO ids FROM (
    SELECT lower(j #>> '{}') AS l FROM jsonb_path_query(p_doc, 'strict $.**') j WHERE jsonb_typeof(j) = 'string' AND length(j #>> '{}') = 36) u
    WHERE l ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  IF doc_type = 'object' THEN
    val := p_doc ->> 'customer_id';
    IF val ~ '^[0-9]{1,18}$' THEN legacy_customer := legacy_customer || val::bigint; END IF;
    val := p_doc #>> '{customer,id}';
    IF val ~ '^[0-9]{1,18}$' THEN legacy_customer := legacy_customer || val::bigint; END IF;
    IF p_topic ~ '^(customers|customer_addresses|customer_invites)/' THEN
      val := coalesce(p_doc ->> 'customer_id', p_doc ->> 'id');
      IF val ~ '^[0-9]{1,18}$' THEN legacy_customer := legacy_customer || val::bigint; END IF;
    END IF;
    val := p_doc ->> 'order_id';
    IF val ~ '^[0-9]{1,18}$' THEN legacy_order := legacy_order || val::bigint; END IF;
    val := p_doc #>> '{order,id}';
    IF val ~ '^[0-9]{1,18}$' THEN legacy_order := legacy_order || val::bigint; END IF;
    val := p_doc #>> '{fulfillment_order,order_id}';
    IF val ~ '^[0-9]{1,18}$' THEN legacy_order := legacy_order || val::bigint; END IF;
    val := p_doc #>> '{original_fulfillment_order,order_id}';
    IF val ~ '^[0-9]{1,18}$' THEN legacy_order := legacy_order || val::bigint; END IF;
    IF p_topic ~ '^(orders|refunds)/' THEN
      val := p_doc ->> 'id';
      IF val ~ '^[0-9]{1,18}$' THEN legacy_order := legacy_order || val::bigint; END IF;
    END IF;
    IF p_topic ~ '^draft_orders/' THEN
      val := p_doc ->> 'id';
      IF val ~ '^[0-9]{1,18}$' THEN legacy_draft := legacy_draft || val::bigint; END IF;
    END IF;
    ref := p_doc ->> 'idOrNumber';
    IF ref ~ '^[0-9]{1,9}$' THEN
      order_numbers := ARRAY[ref::bigint];
    ELSIF ref ~ '^[0-9]{10,18}$' THEN
      legacy_order := legacy_order || ref::bigint;
    END IF;
  END IF;
  has_ids := cardinality(ids) > 0;
  has_lc := cardinality(legacy_customer) > 0;
  has_lo := cardinality(legacy_order) > 0;
  has_on := cardinality(order_numbers) > 0;
  has_ld := cardinality(legacy_draft) > 0;
  IF has_ids AND has_lc THEN
    t_customer := ARRAY(SELECT DISTINCT cu.id FROM base.cm__customers cu WHERE cu.org_id = p_org AND (cu.id = ANY (ids) OR cu.legacy_id = ANY (legacy_customer)));
  ELSIF has_ids THEN
    t_customer := ARRAY(SELECT DISTINCT cu.id FROM base.cm__customers cu WHERE cu.org_id = p_org AND cu.id = ANY (ids));
  ELSIF has_lc THEN
    t_customer := ARRAY(SELECT DISTINCT cu.id FROM base.cm__customers cu WHERE cu.org_id = p_org AND cu.legacy_id = ANY (legacy_customer));
  END IF;
  IF has_ids AND NOT has_lo AND NOT has_on THEN
    t_order := ARRAY(SELECT DISTINCT o.customer_id FROM base.cm__orders o WHERE o.org_id = p_org AND o.customer_id IS NOT NULL AND o.id = ANY (ids));
  ELSIF NOT has_ids AND has_lo AND NOT has_on THEN
    t_order := ARRAY(SELECT DISTINCT o.customer_id FROM base.cm__orders o WHERE o.org_id = p_org AND o.customer_id IS NOT NULL AND o.legacy_id = ANY (legacy_order));
  ELSIF NOT has_ids AND NOT has_lo AND has_on THEN
    t_order := ARRAY(SELECT DISTINCT o.customer_id FROM base.cm__orders o WHERE o.org_id = p_org AND o.customer_id IS NOT NULL AND o.number = ANY (order_numbers));
  ELSIF has_ids AND has_lo AND NOT has_on THEN
    t_order := ARRAY(SELECT DISTINCT o.customer_id FROM base.cm__orders o WHERE o.org_id = p_org AND o.customer_id IS NOT NULL AND (o.id = ANY (ids) OR o.legacy_id = ANY (legacy_order)));
  ELSIF has_ids OR has_lo OR has_on THEN
    t_order := ARRAY(SELECT DISTINCT o.customer_id FROM base.cm__orders o WHERE o.org_id = p_org AND o.customer_id IS NOT NULL AND (o.id = ANY (ids) OR o.legacy_id = ANY (legacy_order) OR o.number = ANY (order_numbers)));
  END IF;
  IF has_ids THEN
    rec_orders := ARRAY(
      SELECT fo.order_id FROM base.cm__fulfillment_orders fo WHERE fo.org_id = p_org AND fo.id = ANY (ids)
      UNION SELECT f.order_id FROM base.cm__fulfillments f WHERE f.org_id = p_org AND f.id = ANY (ids)
      UNION SELECT r.order_id FROM base.cm__returns r WHERE r.org_id = p_org AND r.id = ANY (ids)
      UNION SELECT e.order_id FROM base.cm__order_edits e WHERE e.org_id = p_org AND e.id = ANY (ids));
    IF cardinality(rec_orders) > 0 THEN
      t_record := ARRAY(SELECT DISTINCT o.customer_id FROM base.cm__orders o WHERE o.org_id = p_org AND o.customer_id IS NOT NULL AND o.id = ANY (rec_orders));
    END IF;
  END IF;
  IF has_ids OR has_ld THEN
    IF p_backfill AND to_regclass('base.cm__draft_owner_backfill') IS NOT NULL THEN
      t_draft := ARRAY(SELECT DISTINCT w.customer_id FROM base.cm__draft_orders d CROSS JOIN LATERAL (SELECT (coalesce(
          (SELECT ARRAY[b.customer_id] FROM base.cm__draft_owner_backfill b WHERE b.org_id = p_org AND b.draft_id = d.id AND b.at <= p_at ORDER BY b.at DESC LIMIT 1),
          (SELECT ARRAY[b.customer_id] FROM base.cm__draft_owner_backfill b WHERE b.org_id = p_org AND b.draft_id = d.id ORDER BY b.at ASC LIMIT 1),
          ARRAY[d.customer_id]))[1] AS customer_id) w
        WHERE d.org_id = p_org AND (d.id = ANY (ids) OR d.legacy_id = ANY (legacy_draft)) AND w.customer_id IS NOT NULL);
    ELSIF has_ids AND has_ld THEN
      t_draft := ARRAY(SELECT DISTINCT d.customer_id FROM base.cm__draft_orders d WHERE d.org_id = p_org AND d.customer_id IS NOT NULL AND (d.id = ANY (ids) OR d.legacy_id = ANY (legacy_draft)));
    ELSIF has_ids THEN
      t_draft := ARRAY(SELECT DISTINCT d.customer_id FROM base.cm__draft_orders d WHERE d.org_id = p_org AND d.customer_id IS NOT NULL AND d.id = ANY (ids));
    ELSE
      t_draft := ARRAY(SELECT DISTINCT d.customer_id FROM base.cm__draft_orders d WHERE d.org_id = p_org AND d.customer_id IS NOT NULL AND d.legacy_id = ANY (legacy_draft));
    END IF;
  END IF;
  email_count := cardinality(emails);
  IF email_count = 1 OR (email_count = 2 AND emails[1] = emails[2]) THEN
    SELECT h.customer_id INTO eh FROM base.cm__customer_emails h
    WHERE h.org_id = p_org AND h.email = emails[1] AND h.valid_from <= p_at AND (h.valid_to IS NULL OR p_at < h.valid_to)
    ORDER BY h.valid_from DESC LIMIT 1;
    IF eh IS NOT NULL THEN t_email := ARRAY[eh]; END IF;
  ELSIF email_count > 1 THEN
    t_email := ARRAY(SELECT DISTINCT l.customer_id FROM (SELECT DISTINCT e FROM unnest(emails) e) u
      CROSS JOIN LATERAL (
        SELECT h.customer_id FROM base.cm__customer_emails h
        WHERE h.org_id = p_org AND h.email = u.e AND h.valid_from <= p_at AND (h.valid_to IS NULL OR p_at < h.valid_to)
        ORDER BY h.valid_from DESC LIMIT 1
      ) l WHERE l.customer_id IS NOT NULL);
  END IF;
  IF cardinality(t_customer) > 1 THEN
    multi_c := true;
  ELSIF cardinality(t_customer) = 1 THEN
    only_c := t_customer[1];
  END IF;
  IF NOT multi_c THEN
    IF cardinality(t_order) > 1 THEN
      multi_c := true;
    ELSIF cardinality(t_order) = 1 THEN
      IF only_c IS NULL THEN only_c := t_order[1]; ELSIF only_c <> t_order[1] THEN multi_c := true; END IF;
    END IF;
  END IF;
  IF NOT multi_c THEN
    IF cardinality(t_draft) > 1 THEN
      multi_c := true;
    ELSIF cardinality(t_draft) = 1 THEN
      IF only_c IS NULL THEN only_c := t_draft[1]; ELSIF only_c <> t_draft[1] THEN multi_c := true; END IF;
    END IF;
  END IF;
  IF NOT multi_c THEN
    IF cardinality(t_record) > 1 THEN
      multi_c := true;
    ELSIF cardinality(t_record) = 1 THEN
      IF only_c IS NULL THEN only_c := t_record[1]; ELSIF only_c <> t_record[1] THEN multi_c := true; END IF;
    END IF;
  END IF;
  IF NOT multi_c THEN
    IF cardinality(t_email) > 1 THEN
      multi_c := true;
    ELSIF cardinality(t_email) = 1 THEN
      IF only_c IS NULL THEN only_c := t_email[1]; ELSIF only_c <> t_email[1] THEN multi_c := true; END IF;
    END IF;
  END IF;
  IF multi_c THEN
    customers := ARRAY(SELECT DISTINCT c FROM unnest(t_customer || t_order || t_draft || t_record || t_email) c ORDER BY c);
  ELSIF only_c IS NOT NULL THEN
    customers := ARRAY[only_c];
  END IF;
  -- The first tier that names anyone gives the owner if it names exactly one customer.
  owner := CASE WHEN cardinality(t_customer) > 0 THEN CASE WHEN cardinality(t_customer) = 1 THEN t_customer[1] END
    WHEN cardinality(t_order) > 0 THEN CASE WHEN cardinality(t_order) = 1 THEN t_order[1] END
    WHEN cardinality(t_draft) > 0 THEN CASE WHEN cardinality(t_draft) = 1 THEN t_draft[1] END
    WHEN cardinality(t_record) > 0 THEN CASE WHEN cardinality(t_record) = 1 THEN t_record[1] END
    WHEN cardinality(t_email) > 0 THEN CASE WHEN cardinality(t_email) = 1 THEN t_email[1] END END;
END
$fn$;

CREATE OR REPLACE FUNCTION base.cm_queue_staff_order_mail() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  addrs text[];
BEGIN
  SELECT s.staff_notification_addresses INTO addrs FROM base.cm__shops s WHERE s.org_id = NEW.org_id;
  IF addrs IS NULL OR cardinality(addrs) = 0 THEN
    RETURN NEW;
  END IF;
  INSERT INTO base.cm__outbox (org_id, id, topic, payload, email_recipient)
    SELECT NEW.org_id, gen_random_uuid(), 'staff_notifications/new_order',
           jsonb_build_object('id', NEW.payload->>'id'), r.address
    FROM (SELECT DISTINCT lower(trim(a)) AS address
          FROM unnest(addrs) a
          WHERE trim(a) <> '') r;
  RETURN NEW;
END
$fn$;
COMMIT;
