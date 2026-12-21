-- migrate: no-transaction
-- Only short experiment and variant identifiers belong here. Shop copy and cart credentials never do.
-- Commit each short exclusive lock before validating existing rows. Each step is safe to replay.
SET lock_timeout = '5s';

ALTER TABLE base.cm__checkouts ADD COLUMN IF NOT EXISTS checkout_experiments jsonb NOT NULL DEFAULT '{}';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__checkouts'::regclass AND conname = 'cm__checkouts_checkout_experiments_check') THEN
    ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm__checkouts_checkout_experiments_check CHECK (
        jsonb_typeof(checkout_experiments) = 'object'
        AND jsonb_array_length(jsonb_path_query_array(checkout_experiments, '$.keyvalue()')) <= 10
        AND NOT jsonb_path_exists(checkout_experiments, '$.keyvalue() ? (
          !(@.key like_regex "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$") ||
          @.value.type() != "string" ||
          !(@.value like_regex "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")
        )')
      ) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm__checkouts_checkout_experiments_check;

ALTER TABLE base.cm__orders ADD COLUMN IF NOT EXISTS checkout_experiments jsonb NOT NULL DEFAULT '{}';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__orders'::regclass AND conname = 'cm__orders_checkout_experiments_check') THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm__orders_checkout_experiments_check CHECK (
        jsonb_typeof(checkout_experiments) = 'object'
        AND jsonb_array_length(jsonb_path_query_array(checkout_experiments, '$.keyvalue()')) <= 10
        AND NOT jsonb_path_exists(checkout_experiments, '$.keyvalue() ? (
          !(@.key like_regex "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$") ||
          @.value.type() != "string" ||
          !(@.value like_regex "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")
        )')
      ) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm__orders_checkout_experiments_check;

RESET lock_timeout;
