-- migrate: deploy=expand
SET LOCAL lock_timeout = '5s';

-- Existing rows have no historical creation or edit dates. Record their first observation.
ALTER TABLE base.cm__discount_codes
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

CREATE OR REPLACE FUNCTION base.cm_discount_version_date() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := greatest(OLD.updated_at, clock_timestamp());
  RETURN NEW;
END
$$;

CREATE OR REPLACE TRIGGER cm_discount_version_date
BEFORE UPDATE OF version ON base.cm__discount_codes
FOR EACH ROW WHEN (NEW.version IS DISTINCT FROM OLD.version)
EXECUTE FUNCTION base.cm_discount_version_date();
