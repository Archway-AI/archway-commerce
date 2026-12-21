-- migrate: no-transaction
-- 0596 (MQ7B10, MQ7B11): who held an email address, and when; and who held the address on a cart or draft when it was written there.
-- An address is reused: a customer changes it, another takes it, an erased person's old address is typed by a stranger. Whose a stored copy is (a draft, a cart, a governed request, an outbox
-- event) is decided by WHO HELD THE ADDRESS WHEN IT WAS WRITTEN, not by who holds it today, and never from an update that failed. cm__customer_emails is that record:
-- one row per customer per address, valid from the moment the customer row held it to the moment it stopped (NULL: still held). A trigger on cm__customers writes it, in the
-- transaction that changes the email, so only an executed create, change or merge is in it (a refused or failed write rolls back and leaves no row). Merging deletes the removed customer's
-- row, which closes its interval; the interval stays under the removed id, and erasure reads the intervals of every id merged into the erased customer.
-- The trigger stamps clock_timestamp(), read once per call, not now() (the transaction's start): it runs after the row lock (an update) or the unique (org_id, email) check (an insert that takes
-- an address another transaction gave up), so its time is after the time of the change it follows, and two changes never get inverted or overlapping intervals (lesson 39).
-- Erasure deletes the erased customer's rows (their old addresses are personal data), and a redacted customer is never recorded.
-- cm_email_holder_at(org, email, at): the customer who held the address at that time (NULL if nobody did).
-- cm_email_belongs(org, email, at, ids): whether the holder at that time is one of `ids`; when nobody held it then, whether the NEXT customer to hold it is (a prospect: a draft or cart made with
-- an address before the account that holds it existed). An address that nobody held before or after belongs to no one.
-- The shop's own, contact and staff addresses are not excluded here: rows ABOUT THE SHOP (its settings, its staff notifications) are never a customer's, by their kind (db/0597,
-- cm_about_shop), and a customer who uses a staff address is a customer like any other.
-- Carts and drafts (MQ7B11): their address is written after the row is made (a cart gets its buyer later) and can change (a draft is edited or given to another customer), so their created_at
-- says nothing about who held it. Each records, when its address is written or changed, the customer who held it at that moment (`email_holder_id`, NULL: nobody did) and the moment
-- (`email_written_at`, NULL: not recorded yet). Erasure takes a cart or draft by that holder, and one with no holder by the prospect rule at that moment.
-- Not a transaction: the triggers are installed first, each in its own short statement (lock_timeout 5s), so the backfills below run while writes go on and record what changes meanwhile.
-- Backfill of the history: batches of 1000 customers in key order, each locked (FOR SHARE: no address change until the batch commits) by one statement and filled by the next, so the
-- second sees any change that committed before the lock. Evidence, in order: the customer's creation (with the address of the order made in the same instant, as checkout and draft
-- completion make a customer with no customers/create event; or the current address when there is no event at all), each customers/create, customers/update and customers/enable event, the
-- current address, and the merge record's removed address. Only intervals BEFORE a customer's first recorded row are added, ending where it starts, and one that would run into a first row of
-- the same address is not added: replaying the file, or a change made between the trigger and the backfill, adds nothing twice.
-- Backfill of carts and drafts: a draft's address was written at the first draft_orders event of the last run of events that carry its current address (its creation if none); a cart's at its
-- last update (a cart has no events; its address is set by an update). Batches of 2000 that commit.
-- Measured at 100k customers, 200k outbox rows and 100k requests: see docs/migrations.md.
SET lock_timeout = '5s';
CREATE TABLE IF NOT EXISTS base.cm__customer_emails (
  org_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  email text NOT NULL,
  valid_from timestamptz NOT NULL,
  valid_to timestamptz,
  PRIMARY KEY (org_id, customer_id, email, valid_from)
);
CREATE INDEX IF NOT EXISTS cm__customer_emails_email_ix ON base.cm__customer_emails (org_id, email, valid_from);
CREATE OR REPLACE FUNCTION base.cm_customer_email_history() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  e text;
  t timestamptz := clock_timestamp();
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE base.cm__customer_emails SET valid_to = t WHERE org_id = OLD.org_id AND customer_id = OLD.id AND valid_to IS NULL;
    RETURN OLD;
  END IF;
  IF NEW.redacted_at IS NOT NULL THEN RETURN NEW; END IF;
  e := lower(btrim(NEW.email));
  IF TG_OP = 'UPDATE' THEN
    IF OLD.redacted_at IS NULL AND lower(btrim(OLD.email)) = e THEN RETURN NEW; END IF;
    UPDATE base.cm__customer_emails SET valid_to = t WHERE org_id = NEW.org_id AND customer_id = NEW.id AND valid_to IS NULL;
    -- A change made after this trigger was installed and before the backfill below reached the customer: the address given up is recorded from the
    -- customer's last change, since the backfill adds only what lies before a customer's first recorded row and no event may carry it.
    IF NOT FOUND AND OLD.redacted_at IS NULL AND length(coalesce(btrim(OLD.email), '')) > 2
       AND NOT EXISTS (SELECT 1 FROM base.cm__customer_emails x WHERE x.org_id = OLD.org_id AND x.customer_id = OLD.id) THEN
      INSERT INTO base.cm__customer_emails (org_id, customer_id, email, valid_from, valid_to)
        VALUES (OLD.org_id, OLD.id, lower(btrim(OLD.email)), least(coalesce(OLD.updated_at, OLD.created_at, t), t), t) ON CONFLICT DO NOTHING;
    END IF;
  END IF;
  INSERT INTO base.cm__customer_emails (org_id, customer_id, email, valid_from, valid_to) VALUES (NEW.org_id, NEW.id, e, t, NULL)
    ON CONFLICT (org_id, customer_id, email, valid_from) DO UPDATE SET valid_to = NULL;
  RETURN NEW;
END
$fn$;
CREATE OR REPLACE FUNCTION base.cm_email_holder_at(p_org uuid, p_email text, p_at timestamptz) RETURNS uuid LANGUAGE sql STABLE AS $fn$
  SELECT h.customer_id FROM base.cm__customer_emails h
  WHERE h.org_id = p_org AND h.email = lower(btrim(p_email)) AND h.valid_from <= p_at AND (h.valid_to IS NULL OR p_at < h.valid_to)
  ORDER BY h.valid_from DESC LIMIT 1
$fn$;
CREATE OR REPLACE FUNCTION base.cm_email_belongs(p_org uuid, p_email text, p_at timestamptz, p_ids uuid[]) RETURNS boolean LANGUAGE sql STABLE AS $fn$
  SELECT CASE WHEN p_email IS NULL THEN false ELSE coalesce(
    (SELECT h.customer_id = ANY (p_ids) FROM base.cm__customer_emails h WHERE h.org_id = p_org AND h.email = lower(btrim(p_email)) AND h.valid_from <= p_at AND (h.valid_to IS NULL OR p_at < h.valid_to)
       ORDER BY h.valid_from DESC LIMIT 1),
    (SELECT h.customer_id = ANY (p_ids) FROM base.cm__customer_emails h WHERE h.org_id = p_org AND h.email = lower(btrim(p_email)) AND h.valid_from > p_at
       ORDER BY h.valid_from ASC LIMIT 1),
    false) END
$fn$;
-- MQ7B10 excluded the shop's CURRENT addresses here; an address the shop used earlier then went to the next customer who held it. Rows about the shop are excluded by kind instead (0597).
DROP FUNCTION IF EXISTS base.cm_org_own_email(uuid, text);
CREATE OR REPLACE TRIGGER cm__customers_email_history AFTER INSERT OR UPDATE OF email OR DELETE ON base.cm__customers FOR EACH ROW EXECUTE FUNCTION base.cm_customer_email_history();
-- Carts and drafts: who held the address when it was written there.
ALTER TABLE base.cm__carts ADD COLUMN IF NOT EXISTS email_holder_id uuid;
ALTER TABLE base.cm__carts ADD COLUMN IF NOT EXISTS email_written_at timestamptz;
ALTER TABLE base.cm__draft_orders ADD COLUMN IF NOT EXISTS email_holder_id uuid;
ALTER TABLE base.cm__draft_orders ADD COLUMN IF NOT EXISTS email_written_at timestamptz;
-- Set when the address is written or changed (compared lower-cased and trimmed: a save that writes the same address again keeps the first record), not on every update of the row.
CREATE OR REPLACE FUNCTION base.cm_cart_email_holder() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  t timestamptz;
BEGIN
  IF TG_OP = 'INSERT' OR lower(btrim(NEW.buyer_email)) IS DISTINCT FROM lower(btrim(OLD.buyer_email)) THEN
    t := clock_timestamp();
    NEW.email_written_at := t;
    NEW.email_holder_id := CASE WHEN NEW.buyer_email IS NULL THEN NULL ELSE base.cm_email_holder_at(NEW.org_id, NEW.buyer_email, t) END;
  END IF;
  RETURN NEW;
END
$fn$;
CREATE OR REPLACE FUNCTION base.cm_draft_email_holder() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  t timestamptz;
BEGIN
  IF TG_OP = 'INSERT' OR lower(btrim(NEW.email)) IS DISTINCT FROM lower(btrim(OLD.email)) THEN
    t := clock_timestamp();
    NEW.email_written_at := t;
    NEW.email_holder_id := CASE WHEN NEW.email IS NULL THEN NULL ELSE base.cm_email_holder_at(NEW.org_id, NEW.email, t) END;
  END IF;
  RETURN NEW;
END
$fn$;
CREATE OR REPLACE TRIGGER cm__carts_email_holder BEFORE INSERT OR UPDATE OF buyer_email ON base.cm__carts FOR EACH ROW EXECUTE FUNCTION base.cm_cart_email_holder();
CREATE OR REPLACE TRIGGER cm__draft_orders_email_holder BEFORE INSERT OR UPDATE OF email ON base.cm__draft_orders FOR EACH ROW EXECUTE FUNCTION base.cm_draft_email_holder();
-- The backfills read the events once, into session tables keyed for the batches (a scan of the outbox per batch would read it a hundred times at 100k customers).
DROP TABLE IF EXISTS pg_temp.cm_bf_customer_events;
CREATE TEMP TABLE cm_bf_customer_events AS
  SELECT o.org_id, (o.payload ->> 'id')::bigint AS legacy_id, lower(btrim(o.payload ->> 'email')) AS email, o.created_at AS at
  FROM base.cm__outbox o
  WHERE o.topic IN ('customers/create', 'customers/update', 'customers/enable') AND o.payload ->> 'id' ~ '^[0-9]{1,18}$' AND length(btrim(coalesce(o.payload ->> 'email', ''))) > 2;
CREATE INDEX ON pg_temp.cm_bf_customer_events (org_id, legacy_id);
-- The address a customer was made with, when an order was made in the same instant for them (checkout and draft completion make the customer and the order together, with one clock), and
-- when: the database's time of that order's orders/create event (written in the same transaction), since created_at is the application's clock.
DROP TABLE IF EXISTS pg_temp.cm_bf_order_created;
CREATE TEMP TABLE cm_bf_order_created AS
  SELECT o.org_id, (o.payload ->> 'id')::bigint AS legacy_id, min(o.created_at) AS at FROM base.cm__outbox o
  WHERE o.topic = 'orders/create' AND o.payload ->> 'id' ~ '^[0-9]{1,18}$' GROUP BY 1, 2;
DROP TABLE IF EXISTS pg_temp.cm_bf_customer_created;
CREATE TEMP TABLE cm_bf_customer_created AS
  SELECT DISTINCT ON (c.org_id, c.id) c.org_id, c.id AS customer_id, lower(btrim(o.email)) AS email, coalesce(oc.at, c.created_at) AS at
  FROM base.cm__customers c JOIN base.cm__orders o ON o.org_id = c.org_id AND o.customer_id = c.id AND o.created_at = c.created_at
    LEFT JOIN pg_temp.cm_bf_order_created oc ON oc.org_id = o.org_id AND oc.legacy_id = o.legacy_id
  WHERE c.redacted_at IS NULL AND length(btrim(coalesce(o.email, ''))) > 2
  ORDER BY c.org_id, c.id, o.legacy_id;
CREATE INDEX ON pg_temp.cm_bf_customer_created (org_id, customer_id);
DROP TABLE IF EXISTS pg_temp.cm_bf_draft_events;
CREATE TEMP TABLE cm_bf_draft_events AS
  SELECT o.org_id, (o.payload ->> 'id')::bigint AS legacy_id, lower(btrim(o.payload ->> 'email')) AS email, o.created_at AS at
  FROM base.cm__outbox o WHERE o.topic LIKE 'draft\_orders/%' AND o.payload ->> 'id' ~ '^[0-9]{1,18}$';
CREATE INDEX ON pg_temp.cm_bf_draft_events (org_id, legacy_id, at);
CREATE OR REPLACE PROCEDURE base.cm_backfill_customer_emails() LANGUAGE plpgsql AS $p$
DECLARE
  orgs uuid[];
  ids uuid[];
  last_org uuid := '00000000-0000-0000-0000-000000000000';
  last_id uuid := '00000000-0000-0000-0000-000000000000';
BEGIN
  LOOP
    SELECT array_agg(b.org_id ORDER BY b.org_id, b.id), array_agg(b.id ORDER BY b.org_id, b.id) INTO orgs, ids
      FROM (SELECT c.org_id, c.id FROM base.cm__customers c WHERE (c.org_id, c.id) > (last_org, last_id) ORDER BY c.org_id, c.id LIMIT 1000 FOR SHARE) b;
    EXIT WHEN ids IS NULL;
    last_org := orgs[cardinality(orgs)];
    last_id := ids[cardinality(ids)];
    INSERT INTO base.cm__customer_emails (org_id, customer_id, email, valid_from, valid_to)
    WITH batch AS (SELECT t.org_id, t.id FROM unnest(orgs, ids) AS t(org_id, id)),
    holders AS (
      SELECT c.org_id, c.id AS customer_id, c.legacy_id, lower(btrim(c.email)) AS current_email, c.created_at, c.updated_at, NULL::timestamptz AS ended
        FROM base.cm__customers c JOIN batch b ON b.org_id = c.org_id AND b.id = c.id WHERE c.redacted_at IS NULL
      UNION ALL
      SELECT m.org_id, m.removed_customer_id, m.removed_legacy_id, lower(btrim(m.removed_email)), NULL::timestamptz, NULL::timestamptz, m.created_at
        FROM base.cm__customer_merges m JOIN batch b ON b.org_id = m.org_id AND b.id = m.kept_customer_id
        JOIN base.cm__customers k ON k.org_id = m.org_id AND k.id = m.kept_customer_id AND k.redacted_at IS NULL
    ),
    -- What is recorded already (by an earlier run, or by the trigger since it was installed) is kept; only what came before it is added.
    firstrow AS (
      SELECT DISTINCT ON (x.org_id, x.customer_id) x.org_id, x.customer_id, x.email, x.valid_from
      FROM base.cm__customer_emails x JOIN holders h ON h.org_id = x.org_id AND h.customer_id = x.customer_id
      ORDER BY x.org_id, x.customer_id, x.valid_from
    ),
    ev AS (
      SELECT h.org_id, h.customer_id, e.email, e.at, 1 AS ord FROM holders h JOIN pg_temp.cm_bf_customer_events e ON e.org_id = h.org_id AND e.legacy_id = h.legacy_id
      UNION ALL
      -- The creation: with the address of the order made with it, or, when no event says anything, the first address recorded for it (the one it gave up, when it
      -- changed address after the trigger was installed), else the address it has now. A customer exists before any event about it, so its creation is placed
      -- no later than its first event, and sorts before an event of the same instant.
      SELECT h.org_id, h.customer_id,
        coalesce(cr.email, CASE WHEN fe.at IS NULL THEN coalesce(fr.email, h.current_email) END),
        least(coalesce(cr.at, h.created_at, to_timestamp(0)), fe.at), 0
      FROM holders h LEFT JOIN pg_temp.cm_bf_customer_created cr ON cr.org_id = h.org_id AND cr.customer_id = h.customer_id
        LEFT JOIN LATERAL (SELECT min(e.at) AS at FROM pg_temp.cm_bf_customer_events e WHERE e.org_id = h.org_id AND e.legacy_id = h.legacy_id) fe ON true
        LEFT JOIN firstrow fr ON fr.org_id = h.org_id AND fr.customer_id = h.customer_id
    ),
    seq AS (SELECT ev.*, lag(email) OVER (PARTITION BY org_id, customer_id ORDER BY at, ord) AS prev FROM ev WHERE length(coalesce(email, '')) > 2),
    firsts AS (SELECT org_id, customer_id, email, at, ord, lead(at) OVER (PARTITION BY org_id, customer_id ORDER BY at, ord) AS next_at FROM seq WHERE prev IS DISTINCT FROM email),
    computed AS (
      SELECT f.org_id, f.customer_id, f.email, f.at AS valid_from,
        CASE WHEN f.next_at IS NOT NULL THEN f.next_at
             WHEN h.ended IS NOT NULL THEN greatest(f.at, h.ended)
             WHEN f.email = h.current_email THEN NULL
             ELSE greatest(f.at, h.updated_at) END AS valid_to
      FROM firsts f JOIN holders h ON h.org_id = f.org_id AND h.customer_id = f.customer_id
      UNION ALL
      -- a current address that the last evidence does not carry
      SELECT h.org_id, h.customer_id, h.current_email, greatest(l.at, h.updated_at), NULL::timestamptz
      FROM holders h JOIN (SELECT DISTINCT ON (org_id, customer_id) org_id, customer_id, email, at FROM firsts ORDER BY org_id, customer_id, at DESC, ord DESC) l
        ON l.org_id = h.org_id AND l.customer_id = h.customer_id
      WHERE h.ended IS NULL AND l.email <> h.current_email
    )
    SELECT c.org_id, c.customer_id, c.email, c.valid_from, CASE WHEN f.valid_from IS NULL THEN c.valid_to ELSE least(coalesce(c.valid_to, f.valid_from), f.valid_from) END
    FROM computed c LEFT JOIN firstrow f ON f.org_id = c.org_id AND f.customer_id = c.customer_id
    WHERE f.valid_from IS NULL OR (c.valid_from < f.valid_from AND NOT (c.email = f.email AND coalesce(c.valid_to, 'infinity') >= f.valid_from))
    ON CONFLICT DO NOTHING;
    COMMIT;
  END LOOP;
END
$p$;
CALL base.cm_backfill_customer_emails();
DROP PROCEDURE base.cm_backfill_customer_emails();
CREATE OR REPLACE PROCEDURE base.cm_backfill_email_holders() LANGUAGE plpgsql AS $p$
DECLARE
  n integer;
  last_org uuid := '00000000-0000-0000-0000-000000000000';
  last_id uuid := '00000000-0000-0000-0000-000000000000';
BEGIN
  LOOP
    WITH b AS (SELECT org_id, id FROM base.cm__carts WHERE (org_id, id) > (last_org, last_id) ORDER BY org_id, id LIMIT 2000),
    u AS (UPDATE base.cm__carts c SET email_written_at = c.updated_at, email_holder_id = base.cm_email_holder_at(c.org_id, c.buyer_email, c.updated_at)
          FROM b WHERE c.org_id = b.org_id AND c.id = b.id AND c.email_written_at IS NULL AND c.buyer_email IS NOT NULL RETURNING 1)
    SELECT count(*), (SELECT org_id FROM b ORDER BY org_id DESC, id DESC LIMIT 1), (SELECT id FROM b ORDER BY org_id DESC, id DESC LIMIT 1) INTO n, last_org, last_id FROM u;
    EXIT WHEN last_id IS NULL;
    COMMIT;
  END LOOP;
  last_org := '00000000-0000-0000-0000-000000000000';
  last_id := '00000000-0000-0000-0000-000000000000';
  LOOP
    WITH b AS (SELECT org_id, id FROM base.cm__draft_orders WHERE (org_id, id) > (last_org, last_id) ORDER BY org_id, id LIMIT 2000),
    w AS (
      SELECT d.org_id, d.id, coalesce(
        (SELECT min(e.at) FROM pg_temp.cm_bf_draft_events e WHERE e.org_id = d.org_id AND e.legacy_id = d.legacy_id AND e.email = lower(btrim(d.email))
           AND e.at > coalesce((SELECT max(x.at) FROM pg_temp.cm_bf_draft_events x WHERE x.org_id = d.org_id AND x.legacy_id = d.legacy_id AND x.email IS DISTINCT FROM lower(btrim(d.email))), '-infinity')),
        d.created_at) AS at
      FROM base.cm__draft_orders d JOIN b ON b.org_id = d.org_id AND b.id = d.id WHERE d.email_written_at IS NULL AND d.email IS NOT NULL
    ),
    u AS (UPDATE base.cm__draft_orders d SET email_written_at = w.at, email_holder_id = base.cm_email_holder_at(d.org_id, d.email, w.at)
          FROM w WHERE d.org_id = w.org_id AND d.id = w.id AND d.email_written_at IS NULL RETURNING 1)
    SELECT count(*), (SELECT org_id FROM b ORDER BY org_id DESC, id DESC LIMIT 1), (SELECT id FROM b ORDER BY org_id DESC, id DESC LIMIT 1) INTO n, last_org, last_id FROM u;
    EXIT WHEN last_id IS NULL;
    COMMIT;
  END LOOP;
END
$p$;
CALL base.cm_backfill_email_holders();
DROP PROCEDURE base.cm_backfill_email_holders();
DROP TABLE IF EXISTS pg_temp.cm_bf_customer_events;
DROP TABLE IF EXISTS pg_temp.cm_bf_customer_created;
DROP TABLE IF EXISTS pg_temp.cm_bf_order_created;
DROP TABLE IF EXISTS pg_temp.cm_bf_draft_events;
-- Erasure finds a cart or draft by its holder. A half-built index (a stopped earlier run) is dropped first; the build waits for older transactions with no lock_timeout, as 0592 does.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'base' AND c.relname = 'cm__carts_email_holder_ix' AND (NOT i.indisvalid OR NOT i.indisready)) THEN
    DROP INDEX base.cm__carts_email_holder_ix;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'base' AND c.relname = 'cm__draft_orders_email_holder_ix' AND (NOT i.indisvalid OR NOT i.indisready)) THEN
    DROP INDEX base.cm__draft_orders_email_holder_ix;
  END IF;
END $$;
RESET lock_timeout;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__carts_email_holder_ix ON base.cm__carts (org_id, email_holder_id) WHERE email_holder_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__draft_orders_email_holder_ix ON base.cm__draft_orders (org_id, email_holder_id) WHERE email_holder_id IS NOT NULL;
