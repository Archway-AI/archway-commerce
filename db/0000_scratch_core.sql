-- Scratch-only stand-ins for what base-layer core already provides (schema base, base.orgs,
-- base.refuse_column_change from packages/db/migrations/0020_catalog.sql). Not part of the module:
-- when the module moves into base-layer, this file is dropped and 0001 runs against real core.
BEGIN;
CREATE SCHEMA IF NOT EXISTS base;
CREATE TABLE IF NOT EXISTS base.orgs (id uuid PRIMARY KEY, name text NOT NULL);

DO $migration$
BEGIN
  IF to_regprocedure('base.refuse_column_change()') IS NOT NULL THEN
    RETURN;
  END IF;

CREATE FUNCTION base.refuse_column_change() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  col text;
  o jsonb := to_jsonb(OLD);
  n jsonb := to_jsonb(NEW);
BEGIN
  FOREACH col IN ARRAY TG_ARGV LOOP
    IF (o -> col) IS DISTINCT FROM (n -> col) THEN
      RAISE EXCEPTION 'immutable_column: %.%', TG_TABLE_NAME, col USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  RETURN NEW;
END
$$;
END
$migration$;
COMMIT;
