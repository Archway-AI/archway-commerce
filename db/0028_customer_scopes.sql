-- 0028: the scopes an OAuth client is registered for and a grant holds (M8). Applied once, after 0027; never edit it after it is applied. (Lane SF2 named it 0024.)
-- M8: OAuth grants follow the request. A client is registered for a set of scopes (default: all three, as before), a grant is the scopes the
-- client asked for that it is registered for, and the grant is kept on the access/refresh token row so a refresh keeps it and the account API can enforce it.
BEGIN;
ALTER TABLE base.cm__customer_account_clients ADD COLUMN IF NOT EXISTS scopes text NOT NULL DEFAULT 'openid email customer-account-api:full';
ALTER TABLE base.cm__customer_tokens ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT 'openid email customer-account-api:full';
COMMIT;
