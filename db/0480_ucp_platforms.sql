-- 0480 (lane SMCP): the platforms (agent apps) a shop has approved to sign UCP requests, and which of them created each UCP cart.
-- Applied once, after 0173; never edit it after it is applied. Additive: code that does not know the tables neither reads nor writes them.
-- Deploy order: run this file, then deploy.
--
--   * cm__ucp_platforms: a registry of pre-approved platforms (UCP signatures, "profile_not_trusted"). The shop keeps each platform's PUBLIC keys itself, so
--     verifying a signature never fetches the platform's profile (no outbound request, nothing for an attacker to point at). `profile_url` is what the
--     platform names in UCP-Agent / meta.ucp-agent.profile; it is matched exactly. Only public JWKs are stored: the registration refuses a key with a private member.
--   * cm__ucp_cart_origins: which platform created a cart through UCP create_cart with a verified signature. Written once, when the cart is made, and never
--     changed. get_order reads it through the order's checkout to decide which platform may see an order: only the one that made the cart.
-- Replay-safe: every statement below is guarded, so running the file again on a migrated database changes nothing (src/db/schema.test.ts replays every file). The
-- content hash therefore differs from the one first applied; both are pinned in scripts/lib/migration-replay-revisions.ts.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS base.cm__ucp_platforms (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  profile_url text NOT NULL CHECK (profile_url ~ '^https://[^[:space:]]+$' AND length(profile_url) <= 2048),
  keys jsonb NOT NULL CHECK (jsonb_typeof(keys) = 'array' AND jsonb_array_length(keys) BETWEEN 1 AND 10),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  PRIMARY KEY (org_id, id),
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))
);
-- One active platform per profile address, so a signature names exactly one platform. A revoked row stays for the audit trail and frees the address.
CREATE UNIQUE INDEX IF NOT EXISTS cm__ucp_platforms_active_profile ON base.cm__ucp_platforms (org_id, profile_url) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS base.cm__ucp_cart_origins (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  cart_id uuid NOT NULL,
  platform_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, cart_id),
  FOREIGN KEY (org_id, cart_id) REFERENCES base.cm__carts (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, platform_id) REFERENCES base.cm__ucp_platforms (org_id, id)
);
CREATE INDEX IF NOT EXISTS cm__ucp_cart_origins_platform ON base.cm__ucp_cart_origins (org_id, platform_id);

COMMIT;
