-- Resolve referenced records once per document. With a plan cached before autoanalyze,
-- an IN subquery can probe all four tables again for every order in the shop.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- Preserve later fast-path definitions such as 0877 on replay.
DO $install$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = to_regprocedure('base.cm_subject_scan(uuid, text, jsonb, timestamptz, boolean)') AND prosrc LIKE '%rec_orders uuid[]%') THEN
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
    t_record := ARRAY(SELECT DISTINCT o.customer_id FROM base.cm__orders o WHERE o.org_id = p_org AND o.customer_id IS NOT NULL AND o.id = ANY (ARRAY(
        SELECT fo.order_id FROM base.cm__fulfillment_orders fo WHERE fo.org_id = p_org AND fo.id = ANY (ids)
        UNION SELECT f.order_id FROM base.cm__fulfillments f WHERE f.org_id = p_org AND f.id = ANY (ids)
        UNION SELECT r.order_id FROM base.cm__returns r WHERE r.org_id = p_org AND r.id = ANY (ids)
        UNION SELECT e.order_id FROM base.cm__order_edits e WHERE e.org_id = p_org AND e.id = ANY (ids))));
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
COMMIT;
