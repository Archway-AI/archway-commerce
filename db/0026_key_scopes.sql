-- 0026: scopes on gov keys (lane HARD). Applied once, after 0025; never edit it after it is applied. Additive: code that does not know the column
-- neither reads nor writes it, and a key with no scope is exactly what every key was before.
--
--   * cm__gov_keys.scopes: what an agent key may do beyond the default. `customer_pii` lets an agent read customers' personal data (email, name,
--     phone, address); without it an agent's admin reads come back with those fields empty. Granted only by the governed action cm.key.scope_grant.
BEGIN;

ALTER TABLE base.cm__gov_keys
  ADD COLUMN IF NOT EXISTS scopes text[] NOT NULL DEFAULT '{}' CHECK (scopes <@ ARRAY['customer_pii']::text[]);

COMMIT;
