-- 0006: governance (lane G1). Applied after 0005. Additive only: four new tables and nothing
-- else, so it can be applied before the new code is deployed (the old code does not know these tables). Deploy order: run this file, then deploy.
--
-- Commerce runs its governed actions through one port with two deciders. In standalone mode (the default) Commerce decides with a policy kept
-- in code, optionally overridden per org in cm__gov_policy. In base mode Base decides and these tables are only Commerce's own ledger of what
-- it asked, what Base answered and what it did. The same checks run in both modes; only the decider changes.
--
--   cm__gov_keys      who may call the admin API besides the shared ARCHWAY_ADMIN_TOKEN: a person (owner or staff) or an agent acting for one
--                     person. Only the sha256 of a key is stored. The shared token is not a row: in standalone mode it acts as the owner.
--   cm__gov_policy    one optional row per org: the rules that replace the defaults in code (src/governance/policy.ts).
--   cm__gov_requests  one row per governed action that was allowed or needs approval: the stored action, who asked, who decided, the outcome.
--                     `claimed_at` is set by the one caller that runs the action, so an action runs at most once.
--   cm__gov_receipts  append-only log of every step (denied, requested, approved, rejected, executed, failed). Same triggers as the other
--                     append-only tables: UPDATE is refused by base.refuse_column_change, DELETE and TRUNCATE by base.cm__refuse_delete (0003).
BEGIN;
DO $migration$
BEGIN
  IF to_regclass('base.cm__gov_receipts') IS NOT NULL THEN
    RETURN;
  END IF;

CREATE TABLE IF NOT EXISTS base.cm__gov_keys (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('person','agent')),
  role text NOT NULL CHECK (role IN ('owner','staff','agent')),
  display text NOT NULL CHECK (length(display) BETWEEN 1 AND 200),
  -- An agent acts for one named person. A person acts for no one.
  on_behalf_of uuid,
  key_sha256 text NOT NULL UNIQUE,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, on_behalf_of) REFERENCES base.cm__gov_keys (org_id, id),
  CHECK ((kind = 'person' AND role IN ('owner','staff') AND on_behalf_of IS NULL) OR (kind = 'agent' AND role = 'agent' AND on_behalf_of IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS base.cm__gov_policy (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  rules jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  PRIMARY KEY (org_id)
);

CREATE TABLE IF NOT EXISTS base.cm__gov_requests (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  action text NOT NULL,
  -- The action's parameters, as JSON, exactly as the executor will read them. params_sha256 is the digest of their canonical form.
  params jsonb NOT NULL,
  params_sha256 text NOT NULL,
  moves_money boolean NOT NULL,
  level smallint NOT NULL CHECK (level BETWEEN 0 AND 3),
  requester jsonb NOT NULL,
  requester_id text NOT NULL,
  idempotency_key text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','approved','rejected','executed','failed','expired')),
  -- Who runs the action once it is approved. Commerce runs everything that moves no money. In base mode Base runs what moves money.
  executor text NOT NULL CHECK (executor IN ('commerce','base')),
  -- Why it is approved: the policy allows it, the owner asked for it directly, or a person approved it.
  approval text CHECK (approval IN ('policy','self_owner','person')),
  approver_id text,
  decision_note text,
  decided_at timestamptz,
  reason text NOT NULL,
  claimed_at timestamptz,
  outcome jsonb,
  base_request_id text,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS cm__gov_requests_status_ix ON base.cm__gov_requests (org_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS base.cm__gov_receipts (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  -- Null for a denied action: nothing was requested.
  request_id uuid,
  mode text NOT NULL CHECK (mode IN ('standalone','base')),
  action text NOT NULL,
  event text NOT NULL CHECK (event IN ('denied','requested','approved','rejected','executed','failed','expired')),
  decision text CHECK (decision IN ('allow','needs_approval','deny')),
  requester_id text NOT NULL,
  requester_display text NOT NULL,
  approver_id text,
  note text,
  params_sha256 text NOT NULL,
  detail jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, request_id) REFERENCES base.cm__gov_requests (org_id, id)
);
CREATE INDEX IF NOT EXISTS cm__gov_receipts_request_ix ON base.cm__gov_receipts (org_id, request_id, created_at);
CREATE TRIGGER cm__gov_receipts_immutable BEFORE UPDATE ON base.cm__gov_receipts
  FOR EACH ROW EXECUTE FUNCTION base.refuse_column_change('org_id','id','request_id','mode','action','event','decision','requester_id','requester_display','approver_id','note','params_sha256','detail','created_at');
CREATE TRIGGER cm__gov_receipts_append_only BEFORE DELETE OR TRUNCATE ON base.cm__gov_receipts
  FOR EACH STATEMENT EXECUTE FUNCTION base.cm__refuse_delete();
END
$migration$;

COMMIT;
