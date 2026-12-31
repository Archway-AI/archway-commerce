import type pg from "pg";

export const exceptions: Record<string, string> = {
  cm__shops: "Shop directory for authentication, platform listing and cron enumeration",
  cm__schema_migrations: "Global migration ledger",
  cm__reconcile_schedule: "Cross-shop cron rotation, read and written with no org bound",
  cm__shop_cron_schedule: "Cross-shop cron rotation, read and written with no org bound",
};

/**
 * Platform tables: no org column at all, so no shop's rows and no tenant policy. Activation's tenant loop never selects them (it takes tables with
 * org_id); tenant_rls.sql forces row-level security on each with the platform policies below instead: every session reads, only a session bound to
 * the platform org inserts or updates, and nothing deletes (no DELETE policy).
 */
export const platformTables: Record<string, string> = {
  cm__platform_apps: "Platform app catalogue (GR-19, db/0846): holds no secret and no shop's data; written only by the platform credential",
};

const PLATFORM_ORG_CHECK = /^\(\( SELECT base\.archway_org_id\(\) AS archway_org_id\) = '00000000-0000-8000-8000-000000000001'::uuid\)$/i;
const LEGACY_PLATFORM_ORG_CHECK = /^\(\( SELECT \(NULLIF\(current_setting\('app\.org_id'::text, true\), ''::text\)\)::uuid AS "nullif"\) = '00000000-0000-8000-8000-000000000001'::uuid\)$/i;

const TENANT_ORG_CHECK = /^\(org_id = \( SELECT base\.archway_org_id\(\) AS archway_org_id\)\)$/i;
const LEGACY_TENANT_ORG_CHECK = /^\(org_id = \( SELECT \(NULLIF\(current_setting\('app\.org_id'::text, true\), ''::text\)\)::uuid AS "nullif"\)\)$/i;

export type PolicyGapOptions = {
  /** Allow pre-0944 raw `current_setting('app.org_id', true)` expressions when testing frozen historical migrations before 0944 runs. */
  allowLegacyExpression?: boolean;
};

/** The forced policies a platform table carries: a read for everyone, an insert and an update for the platform org only, and no delete. */
function platformPolicyGaps(name: string, policies: Table["policies"], opts: PolicyGapOptions = {}): string[] {
  const matchesPlatform = (expr: string) =>
    PLATFORM_ORG_CHECK.test(expr) || (opts.allowLegacyExpression === true && LEGACY_PLATFORM_ORG_CHECK.test(expr));
  const shape = policies.map(({ name, command, permissive, roles, using, check }) => ({
    name, command, permissive, roles: roles.join(), using, check: check !== null && matchesPlatform(check) ? "platform org" : check,
  }));
  const expected = [
    { name: "platform_apps_read", command: "r", permissive: true, roles: "0", using: "true", check: null },
    { name: "platform_apps_update", command: "w", permissive: true, roles: "0", using: "true", check: "platform org" },
    { name: "platform_apps_write", command: "a", permissive: true, roles: "0", using: null, check: "platform org" },
  ];
  return JSON.stringify(shape) === JSON.stringify(expected) ? [] : [`${name}: wrong platform policies ${JSON.stringify(shape)}`];
}

type Table = {
  name: string;
  orgColumns: string[];
  enabled: boolean;
  forced: boolean;
  policies: { name: string; command: string; permissive: boolean; roles: string[]; using: string | null; check: string | null }[];
};

export async function inventory(db: pg.Pool | pg.Client): Promise<Table[]> {
  const { rows } = await db.query<Table>(`
    select c.relname as name, c.relrowsecurity as enabled, c.relforcerowsecurity as forced,
      array(select a.attname || ':' || format_type(a.atttypid, a.atttypmod)
        from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
          and a.attname ~ '(^org(_|anization_)|^tenant_|_org_id$)'
        order by a.attnum) as "orgColumns",
      coalesce((select json_agg(json_build_object(
        'name', p.polname, 'command', p.polcmd, 'permissive', p.polpermissive, 'roles', p.polroles,
        'using', pg_get_expr(p.polqual, p.polrelid),
        'check', pg_get_expr(p.polwithcheck, p.polrelid)) order by p.polname)
        from pg_policy p where p.polrelid = c.oid), '[]'::json) as policies
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'base' and starts_with(c.relname, 'cm__') and c.relkind in ('r', 'p')
    order by c.relname`);
  return rows;
}

export function policyGaps(tables: Table[], opts: PolicyGapOptions = {}) {
  return tables.flatMap(({ name, orgColumns, enabled, forced, policies }) => {
    if (Object.hasOwn(exceptions, name)) {
      return enabled || forced || policies.length ? [`${name}: unexpected policy`] : [];
    }
    if (Object.hasOwn(platformTables, name)) {
      if (orgColumns.length) return [`${name}: a platform table has no org column`];
      if (!enabled || !forced) return [`${name}: needs forced RLS with the platform policies`];
      return platformPolicyGaps(name, policies, opts);
    }
    if (!orgColumns.includes("org_id:uuid")) return [`${name}: expected an org_id uuid column or an exception`];
    if (!enabled || !forced || policies.length !== 1) return [`${name}: needs one forced RLS policy`];
    const [policy] = policies;
    const using = policy.using ?? "";
    const matchesOrg = TENANT_ORG_CHECK.test(using)
      || (opts.allowLegacyExpression === true && LEGACY_TENANT_ORG_CHECK.test(using));
    if (policy.name !== "tenant_org" || policy.command !== "*" || !policy.permissive || policy.roles.join() !== "0"
      || !matchesOrg || policy.check !== policy.using) {
      return [`${name}: wrong tenant policy`];
    }
    return [];
  });
}
