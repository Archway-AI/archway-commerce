-- migrate: deploy=expand
-- 0891: search merchandising. Synonym groups (a search for any term of a group also finds the products that match the others) and product boosts
-- (the products a merchant pins to the top of the relevance-sorted results for one normalized query). Both are tenant tables read by the
-- Storefront `search` and `predictiveSearch` fields and edited under /admin/v1/orgs/:orgId/search/*.
-- Additive: two new tables, no change to an existing table. The Storefront never caches `search` or `predictiveSearch` (src/http/catalog-cache.ts),
-- so a rule change needs no catalog-version trigger: the next search reads it.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS base.cm__search_synonyms (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  name text NOT NULL,
  terms text[] NOT NULL CHECK (cardinality(terms) BETWEEN 2 AND 20),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id)
);

CREATE TABLE IF NOT EXISTS base.cm__search_boosts (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  query_normalized text NOT NULL,
  product_ids uuid[] NOT NULL CHECK (cardinality(product_ids) BETWEEN 1 AND 20),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, query_normalized)
);

-- On an existing tenant deployment, enforce the policy in the same transaction.
-- On a fresh installation, db/activation/tenant_rls.sql activates all tenant tables together.
DO $rls$
DECLARE
  tbl text;
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'base' AND c.relname = 'cm__orders' AND c.relforcerowsecurity
  ) THEN
    FOREACH tbl IN ARRAY ARRAY['cm__search_synonyms', 'cm__search_boosts'] LOOP
      EXECUTE format('ALTER TABLE ONLY base.%I ENABLE ROW LEVEL SECURITY', tbl);
      EXECUTE format('ALTER TABLE ONLY base.%I FORCE ROW LEVEL SECURITY', tbl);
      IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = ('base.' || tbl)::regclass AND polname = 'tenant_org') THEN
        EXECUTE format($policy$
          CREATE POLICY tenant_org ON base.%I
            USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
            WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
        $policy$, tbl);
      END IF;
    END LOOP;
  END IF;
END;
$rls$;

-- Grants follow cm__products: a role that reads products reads the rules, one that updates products edits them. Nothing stays open to PUBLIC.
DO $grants$
DECLARE
  r name;
BEGIN
  REVOKE ALL ON TABLE base.cm__search_synonyms, base.cm__search_boosts FROM PUBLIC;
  FOR r IN
    SELECT DISTINCT grantee FROM information_schema.role_table_grants
      WHERE table_schema = 'base' AND table_name = 'cm__products' AND privilege_type = 'SELECT'
  LOOP
    EXECUTE format('GRANT SELECT ON base.cm__search_synonyms, base.cm__search_boosts TO %I', r);
  END LOOP;
  FOR r IN
    SELECT DISTINCT grantee FROM information_schema.role_table_grants
      WHERE table_schema = 'base' AND table_name = 'cm__products' AND privilege_type = 'UPDATE'
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON base.cm__search_synonyms, base.cm__search_boosts TO %I', r);
  END LOOP;
END
$grants$;

COMMIT;
