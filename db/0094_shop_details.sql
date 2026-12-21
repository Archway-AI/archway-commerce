BEGIN;
ALTER TABLE base.cm__shops
  ADD COLUMN IF NOT EXISTS contact_email text,
  ADD COLUMN IF NOT EXISTS address jsonb,
  ADD COLUMN IF NOT EXISTS money_format text NOT NULL DEFAULT '${{amount}}',
  ADD COLUMN IF NOT EXISTS order_number_format_prefix text NOT NULL DEFAULT '#',
  ADD COLUMN IF NOT EXISTS order_number_format_suffix text NOT NULL DEFAULT '';

ALTER TABLE base.cm__orders ADD COLUMN IF NOT EXISTS display_name text;
-- The name printed on a receipt stays the same after the merchant changes the format.
DO $migration$
BEGIN
  IF to_regprocedure('base.cm__set_order_display_name()') IS NOT NULL THEN
    RETURN;
  END IF;

CREATE FUNCTION base.cm__set_order_display_name() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.display_name IS NULL THEN
    SELECT s.order_number_format_prefix || NEW.number::text || s.order_number_format_suffix
      INTO NEW.display_name FROM base.cm__shops s WHERE s.org_id = NEW.org_id;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER cm__order_display_name BEFORE INSERT ON base.cm__orders
  FOR EACH ROW EXECUTE FUNCTION base.cm__set_order_display_name();
END
$migration$;
COMMIT;
