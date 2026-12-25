-- 0878: sharded usage counters for uncapped discount codes (SCALE-DISCOUNT-USES1).
-- High-concurrency checkouts sharing a sitewide uncapped promo code (usage_limit IS NULL) previously
-- serialized on a single UPDATE base.cm__discount_codes row, holding FOR NO KEY UPDATE across stock
-- reservation and COMMIT while bloating the small cm__discount_codes heap table and causing MultiXact
-- contention against cm__order_discounts foreign-key checks and cart_codes / shop_pricing reads.
--
-- Uncapped first-code discounts now increment one of 64 per-discount counter shards in
-- base.cm__discount_code_use_shards under a per-shard shared advisory lock, leaving
-- cm__discount_codes untouched during checkout. Admin edits that add a usage_limit or delete the
-- discount acquire all 64 shard exclusive advisory locks in shard order and drain shards back
-- into cm__discount_codes.used_count. Capped codes (usage_limit IS NOT NULL) continue updating
-- cm__discount_codes.used_count directly so the table CHECK constraint enforces exact atomic limits.
--
-- Additive and rolling-upgrade safe: pre-0878 uses stay in cm__discount_codes.used_count; readers sum
-- cm__discount_codes.used_count + sum(shards.used_count), and decrements fall back to
-- cm__discount_codes.used_count when no positive shard row holds the count.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__discount_codes SET (fillfactor = 50);

CREATE TABLE IF NOT EXISTS base.cm__discount_code_use_shards (
  org_id uuid NOT NULL,
  discount_id uuid NOT NULL,
  shard smallint NOT NULL CHECK (shard >= 0 AND shard < 64),
  used_count integer NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  PRIMARY KEY (org_id, discount_id, shard),
  FOREIGN KEY (org_id, discount_id) REFERENCES base.cm__discount_codes (org_id, id)
) WITH (fillfactor = 20);

-- Counts one use (+1) or returns one (-1) for a discount code.
-- Uncapped first-code discounts use sharded counters in base.cm__discount_code_use_shards under a shared
-- advisory lock; capped first-code discounts update base.cm__discount_codes directly (enforcing CHECK);
-- bulk redeem codes update base.cm__discount_redeem_codes directly.
CREATE OR REPLACE FUNCTION base.cm_count_discount_code_use(
  p_org_id uuid,
  p_code text,
  p_delta integer,
  p_shard smallint DEFAULT 0
) RETURNS boolean
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_code text := upper(p_code);
  v_shard smallint := (abs(coalesce(p_shard, 0)) % 64)::smallint;
  v_id uuid;
  v_limit integer;
BEGIN
  IF p_delta NOT IN (1, -1) THEN
    RAISE EXCEPTION 'invalid discount use delta: %', p_delta USING ERRCODE = '22023';
  END IF;

  SELECT d.id, d.usage_limit
    INTO v_id, v_limit
    FROM base.cm__discount_codes d
   WHERE d.org_id = p_org_id AND d.code = v_code;

  IF v_id IS NOT NULL THEN
    IF v_limit IS NULL THEN
      PERFORM pg_advisory_xact_lock_shared(hashtextextended('cm__discount_use:' || p_org_id::text || ':' || v_id::text || ':' || v_shard::text, 0));

      -- Re-read under a fresh READ COMMITTED snapshot after acquiring the shared advisory lock
      -- so an admin update adding usage_limit or deleting the discount is always observed.
      SELECT d.usage_limit
        INTO v_limit
        FROM base.cm__discount_codes d
       WHERE d.org_id = p_org_id AND d.id = v_id;

      IF NOT FOUND THEN
        RETURN false;
      END IF;

      IF v_limit IS NULL THEN
        IF p_delta = 1 THEN
          UPDATE base.cm__discount_code_use_shards
             SET used_count = used_count + 1
           WHERE org_id = p_org_id AND discount_id = v_id AND shard = v_shard;
          IF NOT FOUND THEN
            INSERT INTO base.cm__discount_code_use_shards (org_id, discount_id, shard, used_count)
            VALUES (p_org_id, v_id, v_shard, 1)
            ON CONFLICT (org_id, discount_id, shard)
            DO UPDATE SET used_count = base.cm__discount_code_use_shards.used_count + 1;
          END IF;
          RETURN true;
        ELSE
          -- Prefer the checkout's deterministic shard, then any positive shard, then cm__discount_codes.used_count.
          UPDATE base.cm__discount_code_use_shards
             SET used_count = used_count - 1
           WHERE org_id = p_org_id AND discount_id = v_id AND shard = v_shard AND used_count > 0;
          IF FOUND THEN
            RETURN true;
          END IF;

          UPDATE base.cm__discount_code_use_shards s
             SET used_count = s.used_count - 1
           WHERE (s.org_id, s.discount_id, s.shard) = (
             SELECT x.org_id, x.discount_id, x.shard
               FROM base.cm__discount_code_use_shards x
              WHERE x.org_id = p_org_id AND x.discount_id = v_id AND x.used_count > 0
              ORDER BY x.shard
              LIMIT 1
                FOR NO KEY UPDATE SKIP LOCKED
           );
          IF FOUND THEN
            RETURN true;
          END IF;

          UPDATE base.cm__discount_code_use_shards s
             SET used_count = s.used_count - 1
           WHERE (s.org_id, s.discount_id, s.shard) = (
             SELECT x.org_id, x.discount_id, x.shard
               FROM base.cm__discount_code_use_shards x
              WHERE x.org_id = p_org_id AND x.discount_id = v_id AND x.used_count > 0
              ORDER BY x.shard
              LIMIT 1
                FOR NO KEY UPDATE
           );
          IF FOUND THEN
            RETURN true;
          END IF;

          UPDATE base.cm__discount_codes
             SET used_count = used_count - 1, version = version + 1
           WHERE org_id = p_org_id AND id = v_id AND used_count > 0;
          RETURN FOUND;
        END IF;
      END IF;
    END IF;

    IF p_delta = 1 THEN
      UPDATE base.cm__discount_codes
         SET used_count = used_count + 1, version = version + 1
       WHERE org_id = p_org_id AND id = v_id;
    ELSE
      UPDATE base.cm__discount_codes
         SET used_count = used_count - 1, version = version + 1
       WHERE org_id = p_org_id AND id = v_id AND used_count > 0;
    END IF;
    RETURN FOUND;
  END IF;

  IF p_delta = 1 THEN
    UPDATE base.cm__discount_redeem_codes
       SET used_count = used_count + 1
     WHERE org_id = p_org_id AND code = v_code;
  ELSE
    UPDATE base.cm__discount_redeem_codes
       SET used_count = used_count - 1
     WHERE org_id = p_org_id AND code = v_code AND used_count > 0;
  END IF;
  RETURN FOUND;
END
$fn$;

-- Pre-locks the counter row(s) that an expired checkout retake or async settlement failure will update
-- later in the same transaction, preserving (discount uses -> inventory_levels) lock order.
CREATE OR REPLACE FUNCTION base.cm_lock_discount_code_uses(
  p_org_id uuid,
  p_codes text[],
  p_shard smallint DEFAULT 0
) RETURNS uuid[]
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_shard smallint := (abs(coalesce(p_shard, 0)) % 64)::smallint;
  v_code text;
  v_id uuid;
  v_limit integer;
  v_base_uses integer;
  v_shard_uses integer;
  v_locked uuid[] := '{}';
BEGIN
  IF p_codes IS NULL OR cardinality(p_codes) = 0 THEN
    RETURN v_locked;
  END IF;

  FOREACH v_code IN ARRAY p_codes LOOP
    v_code := upper(v_code);
    SELECT d.id, d.usage_limit, d.used_count
      INTO v_id, v_limit, v_base_uses
      FROM base.cm__discount_codes d
     WHERE d.org_id = p_org_id AND d.code = v_code;

    IF v_id IS NOT NULL THEN
      IF v_limit IS NULL THEN
        PERFORM pg_advisory_xact_lock_shared(hashtextextended('cm__discount_use:' || p_org_id::text || ':' || v_id::text || ':' || v_shard::text, 0));
        SELECT d.usage_limit, d.used_count
          INTO v_limit, v_base_uses
          FROM base.cm__discount_codes d
         WHERE d.org_id = p_org_id AND d.id = v_id;

        IF NOT FOUND THEN
          CONTINUE;
        END IF;

        IF v_limit IS NULL THEN
          INSERT INTO base.cm__discount_code_use_shards (org_id, discount_id, shard, used_count)
          VALUES (p_org_id, v_id, v_shard, 0)
          ON CONFLICT (org_id, discount_id, shard) DO NOTHING;

          SELECT s.used_count
            INTO v_shard_uses
            FROM base.cm__discount_code_use_shards s
           WHERE s.org_id = p_org_id AND s.discount_id = v_id AND s.shard = v_shard
             FOR NO KEY UPDATE;

          -- Rolling upgrade safety: if this checkout's use lives on cm__discount_codes.used_count
          -- from before db/0878, lock cm__discount_codes before stock too.
          IF coalesce(v_shard_uses, 0) = 0 AND v_base_uses > 0 THEN
            PERFORM 1 FROM base.cm__discount_codes d
             WHERE d.org_id = p_org_id AND d.id = v_id
               FOR NO KEY UPDATE;
          END IF;
          v_locked := array_append(v_locked, v_id);
          CONTINUE;
        END IF;
      END IF;

      SELECT d.id INTO v_id
        FROM base.cm__discount_codes d
       WHERE d.org_id = p_org_id AND d.id = v_id
         FOR NO KEY UPDATE;
      IF FOUND THEN
        v_locked := array_append(v_locked, v_id);
      END IF;
    ELSE
      SELECT r.id INTO v_id
        FROM base.cm__discount_redeem_codes r
       WHERE r.org_id = p_org_id AND r.code = v_code
         FOR NO KEY UPDATE;
      IF FOUND THEN
        v_locked := array_append(v_locked, v_id);
      END IF;
    END IF;
  END LOOP;

  RETURN v_locked;
END
$fn$;

DO $rls$
DECLARE
  writer_role name;
BEGIN
  IF (SELECT relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = 'base.cm__products'::regclass) THEN
    ALTER TABLE ONLY base.cm__discount_code_use_shards ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ONLY base.cm__discount_code_use_shards FORCE ROW LEVEL SECURITY;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__discount_code_use_shards'::regclass AND polname = 'tenant_org') THEN
      CREATE POLICY tenant_org ON base.cm__discount_code_use_shards
        USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
        WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
    END IF;
  END IF;
  FOR writer_role IN
    SELECT DISTINCT grantee FROM information_schema.role_table_grants
      WHERE table_schema = 'base' AND table_name = 'cm__products' AND privilege_type = 'UPDATE'
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON base.cm__discount_code_use_shards TO %I', writer_role);
    EXECUTE format('GRANT EXECUTE ON FUNCTION base.cm_count_discount_code_use(uuid, text, integer, smallint) TO %I', writer_role);
    EXECUTE format('GRANT EXECUTE ON FUNCTION base.cm_lock_discount_code_uses(uuid, text[], smallint) TO %I', writer_role);
  END LOOP;
END
$rls$;

COMMIT;
