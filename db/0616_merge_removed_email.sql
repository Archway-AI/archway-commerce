-- 0588: a customer merge keeps the merged-away customer's email until the kept customer is redacted (lane CUS). Applied once, after 0587; never edit it after it is applied.
-- Why: the merged-away customer's row is deleted, but their email still sits in carts, sign-in codes and provider payloads. When the kept customer is erased,
-- that email is a personal detail of the same person: it is added to the redacted emails and scrubbed in those places, and this column is cleared.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__customer_merges ADD COLUMN IF NOT EXISTS removed_email text;
COMMIT;
