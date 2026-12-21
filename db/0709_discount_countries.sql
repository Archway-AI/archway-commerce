-- Free shipping "Selected countries": the destination countries a free-shipping discount covers (ISO 3166 alpha-2, upper case). Empty is every country. Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__discount_codes ADD COLUMN IF NOT EXISTS countries text[] NOT NULL DEFAULT '{}';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__discount_codes'::regclass AND conname = 'cm__discount_codes_countries_check') THEN
    ALTER TABLE base.cm__discount_codes ADD CONSTRAINT cm__discount_codes_countries_check CHECK (cardinality(countries) = 0 OR kind = 'free_shipping');
  END IF;
END $$;
COMMIT;
