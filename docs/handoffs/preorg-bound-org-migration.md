# Handoff: Add `base.cm_bound_org()` Guards to Remaining `cm_preorg_*` Lookups

## Why This Migration Is Held

Migrations `db/0862_stripe_connect_standard.sql`, `db/0865_paypal_complete_payments.sql`, and `db/0870_archway_shipping_managed.sql` added three `SECURITY DEFINER` pre-org webhook lookup functions without the `bound uuid := base.cm_bound_org()` session-scope guard used by `db/0749_rls_lookups.sql` and `db/0840_preorg_checkout_handle_lookup.sql`:

1. `base.cm_preorg_stripe_connect_account(p_merchant_ref text, p_live boolean)` (`db/0862`)
2. `base.cm_preorg_paypal_merchant(p_merchant_ref text, p_live boolean)` (`db/0865`)
3. `base.cm_preorg_shipping_account_org(p_provider text, p_mode text, p_external_account_id text)` (`db/0870`)

Without the `bound IS NULL OR org_id = bound` predicate, a session that is already bound to shop `A` (`app.org_id = A`) can call any of these three `SECURITY DEFINER` functions and read back shop `B`'s `org_id` / account identifiers for a matching external provider ref. All earlier `cm_preorg_*` functions (`db/0749`, `db/0840`) return empty / `NULL` when called from a session bound to a different shop.

**Migration numbering note:** This migration is intentionally held as a handoff document rather than committed at `db/0945` so it does not collide with Codex's active `market-localizations355` migration batch (`db/1235+`). Assign the next free sequential migration number (e.g. `db/1236_preorg_bound_org_guards.sql`) once the active batch lands.

---

## Ready-to-Number SQL Migration

Save as `db/<NEXT_NUMBER>_preorg_bound_org_guards.sql`:

```sql
-- migrate: deploy=expand
-- Add base.cm_bound_org() session-scope guards to the three post-0856 SECURITY DEFINER
-- pre-org provider lookups so an org-bound session only ever sees its own shop's rows,
-- matching db/0749_rls_lookups.sql and db/0840_preorg_checkout_handle_lookup.sql.
-- Replay-safe and additive (CREATE OR REPLACE preserves existing EXECUTE grants to serving roles).
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION base.cm_preorg_stripe_connect_account(p_merchant_ref text, p_live boolean)
RETURNS TABLE (org_id uuid, account_id uuid, merchant_account_id uuid, auth_mode text, retired_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  bound uuid := base.cm_bound_org();
BEGIN
  PERFORM base.cm_require_all_rows('base.cm__payment_accounts');
  PERFORM base.cm_require_all_rows('base.cm__payment_merchant_accounts');
  RETURN QUERY
    SELECT a.org_id, a.id, m.id, a.auth_mode, a.retired_at
    FROM base.cm__payment_accounts a
    JOIN base.cm__payment_merchant_accounts m
      ON m.org_id = a.org_id
     AND m.payment_provider = 'stripe'
     AND m.provider_account_id = a.id
     AND m.external_ref = p_merchant_ref
    WHERE a.payment_provider = 'stripe'
      AND a.live = p_live
      AND a.merchant_ref = p_merchant_ref
      AND (bound IS NULL OR a.org_id = bound);
END
$fn$;

REVOKE ALL ON FUNCTION base.cm_preorg_stripe_connect_account(text, boolean) FROM PUBLIC;

CREATE OR REPLACE FUNCTION base.cm_preorg_paypal_merchant(p_merchant_ref text, p_live boolean)
RETURNS TABLE (org_id uuid, account_id uuid, merchant_account_id uuid, auth_mode text, retired_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  bound uuid := base.cm_bound_org();
BEGIN
  PERFORM base.cm_require_all_rows('base.cm__payment_accounts');
  PERFORM base.cm_require_all_rows('base.cm__payment_merchant_accounts');
  RETURN QUERY
    SELECT a.org_id, a.id, m.id, a.auth_mode, a.retired_at
    FROM base.cm__payment_accounts a
    JOIN base.cm__payment_merchant_accounts m
      ON m.org_id = a.org_id
     AND m.payment_provider = 'paypal'
     AND m.provider_account_id = a.id
     AND m.external_ref = p_merchant_ref
    WHERE a.payment_provider = 'paypal'
      AND a.live = p_live
      AND a.merchant_ref = p_merchant_ref
      AND (bound IS NULL OR a.org_id = bound);
END
$fn$;

REVOKE ALL ON FUNCTION base.cm_preorg_paypal_merchant(text, boolean) FROM PUBLIC;

CREATE OR REPLACE FUNCTION base.cm_preorg_shipping_account_org(p_provider text, p_mode text, p_external_account_id text)
RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  bound uuid := base.cm_bound_org();
  found_org uuid;
  past uuid[];
BEGIN
  PERFORM base.cm_require_all_rows('base.cm__shipping_accounts');
  SELECT a.org_id INTO found_org
  FROM base.cm__shipping_accounts a
  WHERE a.provider = p_provider
    AND a.mode = p_mode
    AND a.external_account_id = p_external_account_id
    AND a.status <> 'disconnected'
    AND (bound IS NULL OR a.org_id = bound);
  IF FOUND THEN
    RETURN found_org;
  END IF;
  SELECT array_agg(DISTINCT a.org_id) INTO past
  FROM base.cm__shipping_accounts a
  WHERE a.provider = p_provider
    AND a.mode = p_mode
    AND a.external_account_id = p_external_account_id
    AND (bound IS NULL OR a.org_id = bound);
  RETURN CASE WHEN cardinality(past) = 1 THEN past[1] END;
END
$fn$;

REVOKE ALL ON FUNCTION base.cm_preorg_shipping_account_org(text, text, text) FROM PUBLIC;

COMMIT;
```

---

## Ready-to-Add PG18 Regression Test

Add to `src/db/tenant-rls.test.ts` alongside the existing `cm_preorg_*` tests:

```ts
test("Stripe Connect, PayPal, and managed shipping pre-org lookups respect the bound org when app.org_id is set", async (t) => {
  const admin = await testDatabase("rls_preorg_bound_org");
  const { roleDb } = await makeAppRole(t, admin, { grantAll: true });
  const a = await seedShop(admin.db);
  const b = await seedShop(admin.db);

  const stripeAcctId = randomUUID();
  const stripeMerchantId = randomUUID();
  await admin.pool.query(
    "insert into base.cm__payment_accounts (org_id, id, payment_provider, merchant_ref, live, auth_mode) values ($1, $2, 'stripe', 'acct_bound_a', false, 'connect_standard')",
    [a.orgId, stripeAcctId],
  );
  await admin.pool.query(
    "insert into base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id, external_ref) values ($1, 'stripe', $2, $3, 'acct_bound_a')",
    [a.orgId, stripeAcctId, stripeMerchantId],
  );

  const paypalAcctId = randomUUID();
  const paypalMerchantId = randomUUID();
  await admin.pool.query(
    "insert into base.cm__payment_accounts (org_id, id, payment_provider, merchant_ref, live, auth_mode) values ($1, $2, 'paypal', 'seller_bound_a', false, 'oauth_partner')",
    [a.orgId, paypalAcctId],
  );
  await admin.pool.query(
    "insert into base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id, external_ref) values ($1, 'paypal', $2, $3, 'seller_bound_a')",
    [a.orgId, paypalAcctId, paypalMerchantId],
  );

  await admin.pool.query(
    "insert into base.cm__shipping_accounts (org_id, provider, external_account_id, mode) values ($1, 'easypost_managed', 'user_bound_a', 'test')",
    [a.orgId],
  );

  // Unbound (pre-org webhook dispatch): all three resolve shop A.
  assert.equal((await roleDb.pool.query("select org_id from base.cm_preorg_stripe_connect_account('acct_bound_a', false)")).rows[0]?.org_id, a.orgId);
  assert.equal((await roleDb.pool.query("select org_id from base.cm_preorg_paypal_merchant('seller_bound_a', false)")).rows[0]?.org_id, a.orgId);
  assert.equal((await roleDb.pool.query("select base.cm_preorg_shipping_account_org('easypost_managed', 'test', 'user_bound_a') as org")).rows[0]?.org, a.orgId);

  // Bound to shop A: all three resolve shop A.
  await withTx(roleDb.db, async (tx) => {
    assert.equal((await tx.execute<{ org_id: string }>(sql`select org_id from base.cm_preorg_stripe_connect_account('acct_bound_a', false)`)).rows[0]?.org_id, a.orgId);
    assert.equal((await tx.execute<{ org_id: string }>(sql`select org_id from base.cm_preorg_paypal_merchant('seller_bound_a', false)`)).rows[0]?.org_id, a.orgId);
    assert.equal((await tx.execute<{ org: string | null }>(sql`select base.cm_preorg_shipping_account_org('easypost_managed', 'test', 'user_bound_a') as org`)).rows[0]?.org, a.orgId);
  }, { orgId: a.orgId });

  // Bound to shop B: all three return empty / NULL (no cross-tenant leakage).
  await withTx(roleDb.db, async (tx) => {
    assert.deepEqual((await tx.execute(sql`select org_id from base.cm_preorg_stripe_connect_account('acct_bound_a', false)`)).rows, []);
    assert.deepEqual((await tx.execute(sql`select org_id from base.cm_preorg_paypal_merchant('seller_bound_a', false)`)).rows, []);
    assert.equal((await tx.execute<{ org: string | null }>(sql`select base.cm_preorg_shipping_account_org('easypost_managed', 'test', 'user_bound_a') as org`)).rows[0]?.org, null);
  }, { orgId: b.orgId });

  // PUBLIC still has no EXECUTE privilege on any of the three functions.
  for (const sig of [
    "base.cm_preorg_stripe_connect_account(text, boolean)",
    "base.cm_preorg_paypal_merchant(text, boolean)",
    "base.cm_preorg_shipping_account_org(text, text, text)",
  ]) {
    const { rows } = await admin.pool.query<{ allowed: boolean }>(
      "select has_function_privilege('public', $1, 'EXECUTE') as allowed",
      [sig],
    );
    assert.equal(rows[0]?.allowed, false, sig);
  }
});
```

---

## Verification Checklist When Numbered

1. Check `pnpm check:guardrails` (verifies lock safety, `REVOKE ... FROM PUBLIC`, and `cm_preorg_*` activation script listing — all 3 functions are already listed in `db/activation/grant_app_role.sql` and `db/activation/revoke_public_lookups.sql`).
2. Run `node --test src/db/tenant-rls.test.ts src/db/preorg.test.ts`.
3. Verify `node scripts/check-migration-order.ts "$base"` passes against the PR base branch.
