import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { adminRoutes } from "../admin/routes.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { govRequests } from "../db/schema.ts";
import { createKey, ROLE_PRESETS } from "../governance/keys.ts";
import { configExecutors } from "./routes.ts";
import {
  applyCommerceConfigV1,
  exportCommerceConfigV1,
  planCommerceConfigV1,
  shippingRateOperationKey,
} from "./service.ts";
import {
  buildCommerceConfigV1Envelope,
  COMMERCE_APP_SLUG,
  COMMERCE_CONFIG_V1_SCHEMA_ID,
  COMMERCE_CONFIG_V1_SCHEMA_VERSION,
  ConfigAdapterError,
  createCommerceConfigAdapter,
  isConfigAdapterError,
  CONFIG_ADAPTER_CONTRACT_VERSION,
} from "./config-adapter.ts";
import type {
  ApplyResult,
  CommerceConfigDiffPayload,
  CommerceConfigDocument,
  CommerceConfigV1DiffPlan,
  CommerceConfigV1Envelope,
  ConfigPlanEnvelope,
  ConfigPrincipal,
  TenantContext,
} from "./config-adapter.ts";
import {
  CONFIG_ADAPTER_CONFORMANCE_INVARIANT_IDS,
  runConfigAdapterConformanceSuite,
} from "./config-adapter-conformance.ts";
import type { ConfigAdapterSurfaceCheck } from "./config-adapter-conformance.ts";
import { parseTheme } from "../checkout/theme.ts";
import { checkoutDefaults } from "../shop/preferences.ts";

function defaultCheckoutSettingsWithoutVersion() {
  const { version: _drop, ...rest } = checkoutDefaults;
  return {
    ...rest,
    emailMarketingPreselectCountries: [...rest.emailMarketingPreselectCountries],
    orderActions: { ...rest.orderActions },
  };
}

function buildSeedResources(label: string) {
  return {
    shop: {
      name: `Northwind ${label}`,
      email: `orders@${label}.northwind.example`,
      contactEmail: `support@${label}.northwind.example`,
      ianaTimezone: "America/Toronto",
      address: {
        address1: "100 Harbor Way",
        city: "Halifax",
        countryCode: "CA",
        provinceCode: "NS",
        zip: "B3J 1Z1",
      },
      unitSystem: "METRIC_SYSTEM" as const,
      weightUnit: "GRAMS" as const,
      orderNumberFormatPrefix: "#",
      orderNumberFormatSuffix: "",
    },
    brand: {
      slogan: `Crafted goods (${label})`,
      shortDescription: `Storefront catalog for ${label}`,
      logoUrl: null,
      squareLogoUrl: null,
      coverUrl: null,
    },
    checkoutTheme: parseTheme({
      accentColor: "#1F4B99",
    }),
    checkoutSettings: {
      ...defaultCheckoutSettingsWithoutVersion(),
      shippingPhone: "OPTIONAL" as const,
      tippingEnabled: false,
    },
    checkoutBlocks: [],
    policies: [
      { type: "PRIVACY_POLICY" as const, body: `<p>Privacy policy for ${label}.</p>` },
      { type: "REFUND_POLICY" as const, body: `<p>30-day refunds for ${label}.</p>` },
    ],
    notifications: {
      order_confirmation: {
        enabled: true,
        subject: `Order confirmed - ${label}`,
        heading: `Thanks for shopping ${label}`,
        introText: null,
        ctaLabel: null,
        footerText: `Support ${label}`,
      },
    },
    shippingRates: {
      zones: [
        {
          name: "Domestic",
          countries: ["CA"],
          regions: [],
          active: true,
          rates: [
            {
              name: "Standard",
              kind: "flat" as const,
              amountMinor: "700",
              minWeightGrams: null,
              maxWeightGrams: null,
              minSubtotalMinor: null,
              maxSubtotalMinor: null,
              freeOverMinor: "10000",
              active: true,
            },
          ],
        },
        {
          name: "Temporary Zone",
          countries: ["US"],
          regions: [],
          active: true,
          rates: [
            {
              name: "Cross Border",
              kind: "flat" as const,
              amountMinor: "1500",
              minWeightGrams: null,
              maxWeightGrams: null,
              minSubtotalMinor: null,
              maxSubtotalMinor: null,
              freeOverMinor: null,
              active: true,
            },
          ],
        },
      ],
    },
    markets: [
      {
        handle: "united-states",
        name: "United States",
        regions: ["US"],
        baseCurrency: "USD",
        roundingEnabled: true,
        enabled: true,
      },
    ],
    exchangeRates: [{ quoteCurrency: "USD", rate: "0.74" }],
  };
}

function makeHttpSurfaceCheck(
  httpApp: ReturnType<typeof adminRoutes>,
  keyByOrgAndRole: ReadonlyMap<string, string>,
): ConfigAdapterSurfaceCheck<CommerceConfigDocument, CommerceConfigDiffPayload> {
  const tokenFor = (ctx: TenantContext): string => {
    const bucket =
      ctx.principal.actorKind === "agent"
        ? "agent"
        : !ctx.principal.canWrite
          ? "readonly"
          : ctx.principal.canApplyDestructive
            ? "owner"
            : "staff";
    const key = keyByOrgAndRole.get(`${ctx.tenantId}:${bucket}`);
    assert.ok(key, `Missing bearer key for ${ctx.tenantId}:${bucket}`);
    return key;
  };

  const headersFor = (ctx: TenantContext): Record<string, string> => ({
    authorization: `Bearer ${tokenFor(ctx)}`,
    "content-type": "application/json",
    ...(ctx.idempotencyKey ? { "idempotency-key": ctx.idempotencyKey } : {}),
  });

  const exportViaHttp = async (ctx: TenantContext): Promise<CommerceConfigV1Envelope> => {
    const res = await httpApp.request(`/admin/v1/orgs/${ctx.tenantId}/config/export`, {
      method: "GET",
      headers: headersFor(ctx),
    });
    assert.equal(res.status, 200, `HTTP export failed with status ${res.status}`);
    const body = (await res.json()) as { config: CommerceConfigV1Envelope };
    return body.config;
  };

  return {
    async validate(ctx, input) {
      const res = await httpApp.request(`/admin/v1/orgs/${ctx.tenantId}/config/validate`, {
        method: "POST",
        headers: headersFor(ctx),
        body: JSON.stringify({ config: input }),
      });
      const body = (await res.json()) as { valid?: boolean; code?: string };
      if (res.status === 200 && body.valid === true) {
        return { rejected: false };
      }
      return {
        rejected: true,
        ...(typeof body.code === "string" ? { code: body.code } : {}),
        statusCode: res.status,
      };
    },

    async export(ctx) {
      return exportViaHttp(ctx);
    },

    async plan(ctx, desired, options) {
      const res = await httpApp.request(`/admin/v1/orgs/${ctx.tenantId}/config/diff`, {
        method: "POST",
        headers: headersFor(ctx),
        body: JSON.stringify({ config: desired, prune: options?.prune === true }),
      });
      const body = (await res.json()) as {
        code?: string;
        plan?: CommerceConfigV1DiffPlan;
      };
      if (res.status !== 200 || !body.plan) {
        const code =
          body.code === "SECRET_DETECTED" || body.code === "UNSUPPORTED_SCHEMA_VERSION"
            ? body.code
            : "VALIDATION_FAILED";
        throw new ConfigAdapterError(code, "HTTP config diff rejected input.", {
          statusCode: res.status,
        });
      }
      const p = body.plan;
      return {
        tenantId: ctx.tenantId,
        schema: p.schema,
        configVersion: p.schema_version,
        observedRevision: p.base_revision,
        desiredContentSha256: p.desired_content_sha256,
        planHash: p.plan_hash,
        prune: p.prune,
        hasChanges: p.has_changes,
        destructiveCount: p.summary.delete,
        raw: { desired, plan: p },
      } satisfies ConfigPlanEnvelope<CommerceConfigDiffPayload>;
    },

    async apply(ctx, plan, options) {
      const dryRun = options?.dryRun === true;
      const res = await httpApp.request(`/admin/v1/orgs/${ctx.tenantId}/config/apply`, {
        method: "POST",
        headers: headersFor(ctx),
        body: JSON.stringify({
          config: plan.raw.desired,
          dry_run: dryRun,
          prune: plan.prune,
          authorize_destructive: options?.authorizeDestructive === true,
          expected_revision: plan.observedRevision,
          plan_hash: plan.planHash,
          ...(ctx.idempotencyKey ? { idempotency_key: ctx.idempotencyKey } : {}),
        }),
      });
      const body = (await res.json()) as {
        code?: string;
        receipt?: {
          applied: boolean;
          dry_run: boolean;
          idempotent_replay: boolean;
          before_revision: string;
          after_revision: string;
          plan_hash: string;
        };
        config?: CommerceConfigV1Envelope;
      };
      if (res.status !== 200 || !body.receipt || !body.config) {
        const code =
          body.code === "DESTRUCTIVE_NOT_AUTHORIZED"
            ? "DESTRUCTIVE_NOT_AUTHORIZED"
            : body.code === "STALE_PLAN"
              ? "STALE_PLAN"
              : body.code === "IDEMPOTENCY_CONFLICT"
                ? "IDEMPOTENCY_CONFLICT"
                : body.code === "SECRET_DETECTED"
                  ? "SECRET_DETECTED"
                  : body.code === "UNSUPPORTED_SCHEMA_VERSION"
                    ? "UNSUPPORTED_SCHEMA_VERSION"
                    : res.status === 403
                      ? "WRITE_FORBIDDEN"
                      : "VALIDATION_FAILED";
        throw new ConfigAdapterError(code, "HTTP config apply failed.", {
          statusCode: res.status,
        });
      }
      return {
        applied: body.receipt.applied,
        dryRun: body.receipt.dry_run,
        idempotentReplay: body.receipt.idempotent_replay,
        beforeRevision: body.receipt.before_revision,
        afterRevision: body.receipt.after_revision,
        planHash: body.receipt.plan_hash,
        effectiveConfig: body.config,
      } satisfies ApplyResult<CommerceConfigDocument>;
    },
  };
}

describe("Archway Commerce ConfigAdapter (`archway.config-adapter.v1`) on live PostgreSQL 18 + FORCE RLS", () => {
  test("passes all 9/9 canonical conformance invariants (report.partial === false) with HTTP surface parity under NOBYPASSRLS FORCE RLS", async (t) => {
    const { admin, app } = await restrictedTestDatabase(t, "config_conformance", { max: 8 });

    // Verify FORCE ROW LEVEL SECURITY is enabled on all config-managed tables including cm__config_apply_receipts
    const rlsTables = [
      "cm__config_apply_receipts",
      "cm__checkout_settings",
      "cm__checkout_blocks",
      "cm__shop_policies",
      "cm__notification_templates",
      "cm__shipping_zones",
      "cm__shipping_rates",
      "cm__markets",
      "cm__exchange_rates",
    ];
    for (const tbl of rlsTables) {
      const { rows } = await admin.pool.query<{ rls: boolean; forced: boolean }>(
        `SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'base' AND c.relname = $1`,
        [tbl],
      );
      assert.deepEqual(rows[0], { rls: true, forced: true }, `FORCE RLS must be enabled on base.${tbl}`);
    }

    const adapter = createCommerceConfigAdapter({
      db: app.db,
      now: () => new Date("2026-12-26T18:00:00.000Z"),
    });
    const httpApp = adminRoutes(app.db, {});

    const ownerPrincipal: ConfigPrincipal = {
      actorId: "usr_commerce_owner",
      actorKind: "person",
      role: "owner",
      canWrite: true,
      canApplyDestructive: true,
    };

    const baseA = adapter.validate(buildCommerceConfigV1Envelope(buildSeedResources("alpha")));
    const baseB = adapter.validate(buildCommerceConfigV1Envelope(buildSeedResources("beta")));

    const desiredConfig = adapter.validate(
      buildCommerceConfigV1Envelope({
        ...buildSeedResources("alpha"),
        shop: {
          ...buildSeedResources("alpha").shop,
          name: "Northwind Alpha Flagship",
        },
        brand: {
          ...buildSeedResources("alpha").brand,
          slogan: "Built for coastal weather",
        },
        checkoutTheme: parseTheme({
          accentColor: "#0F766E",
        }),
        checkoutSettings: {
          ...defaultCheckoutSettingsWithoutVersion(),
          shippingPhone: "REQUIRED",
          tippingEnabled: true,
        },
        policies: [
          ...buildSeedResources("alpha").policies,
          { type: "SHIPPING_POLICY", body: "<p>Ships within 2 business days.</p>" },
        ],
        exchangeRates: [
          { quoteCurrency: "EUR", rate: "0.68" },
          { quoteCurrency: "USD", rate: "0.75" },
        ],
      }),
    );

    const concurrentDesiredConfig = adapter.validate(
      buildCommerceConfigV1Envelope({
        ...buildSeedResources("alpha"),
        shop: {
          ...buildSeedResources("alpha").shop,
          name: "Northwind Alpha Concurrent",
        },
        brand: {
          ...buildSeedResources("alpha").brand,
          slogan: "Concurrent release",
        },
      }),
    );

    const destructiveDesiredConfig = adapter.validate(
      buildCommerceConfigV1Envelope({
        ...buildSeedResources("alpha"),
        policies: [{ type: "PRIVACY_POLICY", body: "<p>Privacy policy for alpha.</p>" }],
        shippingRates: {
          zones: [buildSeedResources("alpha").shippingRates.zones[0]!],
        },
      }),
    );

    const report = await runConfigAdapterConformanceSuite({
      async setup() {
        const shopA = await seedShop(admin.db);
        const shopB = await seedShop(admin.db);
        const shopClean = await seedShop(admin.db);

        const keys = new Map<string, string>();
        for (const orgId of [shopA.orgId, shopB.orgId, shopClean.orgId]) {
          const ownerKey = await createKey(admin.db, {
            orgId,
            kind: "person",
            role: "owner",
            display: "Owner",
          });
          const staffKey = await createKey(admin.db, {
            orgId,
            kind: "person",
            role: "staff",
            display: "Staff",
          });
          const readonlyKey = await createKey(admin.db, {
            orgId,
            kind: "person",
            role: "staff",
            display: "ReadOnly",
            access: ROLE_PRESETS.support_readonly,
          });
          const agentKey = await createKey(admin.db, {
            orgId,
            kind: "agent",
            display: "Agent",
            onBehalfOf: ownerKey.id,
          });
          keys.set(`${orgId}:owner`, ownerKey.key);
          keys.set(`${orgId}:staff`, staffKey.key);
          keys.set(`${orgId}:readonly`, readonlyKey.key);
          keys.set(`${orgId}:agent`, agentKey.key);
        }

        const ctxA: TenantContext = {
          tenantId: shopA.orgId,
          principal: ownerPrincipal,
          surface: "http",
        };
        const ctxB: TenantContext = {
          tenantId: shopB.orgId,
          principal: ownerPrincipal,
          surface: "http",
        };

        const seedPlanA = await adapter.plan(ctxA, baseA, { prune: false });
        await adapter.apply(ctxA, seedPlanA, { dryRun: false });

        const seedPlanB = await adapter.plan(ctxB, baseB, { prune: false });
        await adapter.apply(ctxB, seedPlanB, { dryRun: false });

        return {
          adapter,
          tenantAId: shopA.orgId,
          tenantBId: shopB.orgId,
          cleanTenantId: shopClean.orgId,
          desiredConfig,
          concurrentDesiredConfig,
          destructiveDesiredConfig,
          surfaceCheck: makeHttpSurfaceCheck(httpApp, keys),
        };
      },
    });

    assert.equal(report.passed, true, JSON.stringify(report.results, null, 2));
    assert.equal(report.partial, false);
    assert.equal(report.appSlug, COMMERCE_APP_SLUG);
    assert.equal(report.schema, COMMERCE_CONFIG_V1_SCHEMA_ID);
    assert.equal(report.configVersion, COMMERCE_CONFIG_V1_SCHEMA_VERSION);
    assert.equal(report.results.length, CONFIG_ADAPTER_CONFORMANCE_INVARIANT_IDS.length);
    assert.equal(report.results.length, 9);
    for (const entry of report.results) {
      assert.equal(entry.ok, true, `Invariant ${entry.id} failed: ${entry.error ?? ""}`);
      assert.notEqual(entry.skipped, true, `Invariant ${entry.id} must not be skipped`);
    }

    // Direct NOBYPASSRLS verification: unbound connection sees 0 rows on forced-RLS config tables
    assert.equal(
      (await app.pool.query(`SELECT * FROM base.cm__config_apply_receipts`)).rowCount,
      0,
    );
    assert.equal((await app.pool.query(`SELECT * FROM base.cm__shop_policies`)).rowCount, 0);
  });

  test("enforces negative security guards: HTTP destructive auth, stale-plan rejection, direct FORCE RLS isolation, idempotency conflict, lone surrogates, and zero-echo error details", async (t) => {
    const { admin, app } = await restrictedTestDatabase(t, "config_negative", { max: 6 });

    const adapter = createCommerceConfigAdapter({
      db: app.db,
      now: () => new Date("2026-12-26T18:00:00.000Z"),
    });
    const httpApp = adminRoutes(app.db, {});

    const shopA = await seedShop(admin.db);
    const shopB = await seedShop(admin.db);

    const ownerA = await createKey(admin.db, {
      orgId: shopA.orgId,
      kind: "person",
      role: "owner",
      display: "Owner A",
    });
    const staffA = await createKey(admin.db, {
      orgId: shopA.orgId,
      kind: "person",
      role: "staff",
      display: "Staff A",
    });
    const readonlyA = await createKey(admin.db, {
      orgId: shopA.orgId,
      kind: "person",
      role: "staff",
      display: "ReadOnly A",
      access: ROLE_PRESETS.support_readonly,
    });
    const agentA = await createKey(admin.db, {
      orgId: shopA.orgId,
      kind: "agent",
      display: "Agent A",
      onBehalfOf: ownerA.id,
    });

    const ownerPrincipal: ConfigPrincipal = {
      actorId: "usr_owner_canary_123",
      actorKind: "person",
      role: "owner_role_canary",
      canWrite: true,
      canApplyDestructive: true,
    };
    const ctxA: TenantContext = {
      tenantId: shopA.orgId,
      principal: ownerPrincipal,
      surface: "http",
    };
    const ctxB: TenantContext = {
      tenantId: shopB.orgId,
      principal: ownerPrincipal,
      surface: "http",
    };

    const baseA = adapter.validate(buildCommerceConfigV1Envelope(buildSeedResources("neg-a")));
    const baseB = adapter.validate(buildCommerceConfigV1Envelope(buildSeedResources("neg-b")));

    await adapter.apply(ctxA, await adapter.plan(ctxA, baseA), { dryRun: false });
    await adapter.apply(ctxB, await adapter.plan(ctxB, baseB), { dryRun: false });

    // 1. Direct NOBYPASSRLS FORCE RLS cross-tenant isolation
    const isolated = await withTx(
      app.db,
      async (tx) => {
        const seen = await tx.execute(`SELECT org_id FROM base.cm__shop_policies`);
        const delOther = await tx.execute(
          `DELETE FROM base.cm__shop_policies WHERE org_id = '${shopB.orgId}'::uuid RETURNING org_id`,
        );
        return {
          seenOrgIds: (seen.rows as Array<{ org_id: string }>).map((r) => r.org_id),
          deletedOther: delOther.rows.length,
        };
      },
      { orgId: shopA.orgId },
    );
    assert.ok(isolated.seenOrgIds.length >= 2);
    assert.ok(isolated.seenOrgIds.every((id) => id === shopA.orgId));
    assert.equal(isolated.deletedOther, 0);

    // 2. HTTP destructive authorization matrix
    const destructiveCfg = adapter.validate(
      buildCommerceConfigV1Envelope({
        ...buildSeedResources("neg-a"),
        policies: [{ type: "PRIVACY_POLICY", body: "<p>Privacy policy for neg-a.</p>" }],
      }),
    );
    const destPlan = await adapter.plan(ctxA, destructiveCfg, { prune: true });
    assert.equal(destPlan.destructiveCount, 1);

    const callApply = (bearer: string, extraBody: Record<string, unknown>) =>
      httpApp.request(`/admin/v1/orgs/${shopA.orgId}/config/apply`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bearer}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          config: destructiveCfg,
          dry_run: false,
          prune: true,
          expected_revision: destPlan.observedRevision,
          plan_hash: destPlan.planHash,
          ...extraBody,
        }),
      });

    // Unconfirmed owner -> 403 DESTRUCTIVE_NOT_AUTHORIZED
    const resUnconfirmed = await callApply(ownerA.key, {});
    assert.equal(resUnconfirmed.status, 403);
    assert.equal(((await resUnconfirmed.json()) as { code: string }).code, "DESTRUCTIVE_NOT_AUTHORIZED");

    // Staff attempting authorize_destructive: true -> 403 DESTRUCTIVE_NOT_AUTHORIZED
    const resStaff = await callApply(staffA.key, { authorize_destructive: true });
    assert.equal(resStaff.status, 403);
    assert.equal(((await resStaff.json()) as { code: string }).code, "DESTRUCTIVE_NOT_AUTHORIZED");

    // Agent attempting authorize_destructive: true -> 403 DESTRUCTIVE_NOT_AUTHORIZED
    const resAgent = await callApply(agentA.key, { authorize_destructive: true });
    assert.equal(resAgent.status, 403);
    assert.equal(((await resAgent.json()) as { code: string }).code, "DESTRUCTIVE_NOT_AUTHORIZED");

    // Read-only scoped staff rejected on both dry_run: true and dry_run: false
    const resReadonlyDry = await callApply(readonlyA.key, { dry_run: true });
    assert.equal(resReadonlyDry.status, 403);
    const resReadonlyLive = await callApply(readonlyA.key, { dry_run: false, prune: false });
    assert.equal(resReadonlyLive.status, 403);

    // Dry-run destructive preview succeeds without mutating DB
    const resDry = await callApply(ownerA.key, { dry_run: true });
    assert.equal(resDry.status, 200);
    assert.equal((await adapter.export(ctxA)).resources.policies?.length, 2);

    // 3. Idempotency replay + destructive replay guard + conflict
    const idempKey = `idem-${randomUUID()}`;
    const idempCtx: TenantContext = { ...ctxA, idempotencyKey: idempKey };
    const applied = await adapter.apply(idempCtx, destPlan, {
      dryRun: false,
      authorizeDestructive: true,
    });
    assert.equal(applied.applied, true);
    assert.equal(applied.idempotentReplay, false);

    // Replaying destructive idempotency key without authorizeDestructive fails closed with 403
    await assert.rejects(
      () => adapter.apply(idempCtx, destPlan, { dryRun: false, authorizeDestructive: false }),
      (err: unknown) => {
        assert.ok(isConfigAdapterError(err));
        assert.equal(err.code, "DESTRUCTIVE_NOT_AUTHORIZED");
        assert.equal(err.statusCode, 403);
        return true;
      },
    );

    // Replaying with authorizeDestructive: true succeeds as idempotent replay
    const replayed = await adapter.apply(idempCtx, destPlan, {
      dryRun: false,
      authorizeDestructive: true,
    });
    assert.equal(replayed.idempotentReplay, true);
    assert.equal(replayed.afterRevision, applied.afterRevision);

    // Different payload under same idempotency key fails with 409 IDEMPOTENCY_CONFLICT
    const altCfg = adapter.validate(
      buildCommerceConfigV1Envelope({
        ...buildSeedResources("neg-a"),
        shop: { ...buildSeedResources("neg-a").shop, name: "Different Shop Name" },
      }),
    );
    const altPlan = await adapter.plan(ctxA, altCfg);
    await assert.rejects(
      () => adapter.apply(idempCtx, altPlan, { dryRun: false }),
      (err: unknown) => {
        assert.ok(isConfigAdapterError(err));
        assert.equal(err.code, "IDEMPOTENCY_CONFLICT");
        assert.equal(err.statusCode, 409);
        return true;
      },
    );

    // 4. Stale-plan rejection + zero-echo assertions
    const staleErr = await adapter
      .apply(ctxA, destPlan, { dryRun: false, authorizeDestructive: true })
      .then(
        () => null,
        (err: unknown) => err,
      );
    assert.ok(isConfigAdapterError(staleErr));
    assert.equal(staleErr.code, "STALE_PLAN");
    assert.equal(staleErr.statusCode, 409);
    assert.equal(staleErr.cause, undefined);
    const staleDump = JSON.stringify({
      message: staleErr.message,
      details: staleErr.details ?? null,
    });
    assert.ok(!staleDump.includes(shopA.orgId));
    assert.ok(!staleDump.includes(destPlan.planHash));
    assert.ok(!staleDump.includes(destPlan.observedRevision));

    // 5. Lone UTF-16 surrogate rejection (adapter + HTTP)
    const surrogatePayload = {
      ...baseA,
      resources: {
        ...baseA.resources,
        brand: {
          ...baseA.resources.brand,
          slogan: "bad-\uD800-slogan",
        },
      },
    };
    assert.throws(
      () => adapter.validate(surrogatePayload),
      (err: unknown) => {
        assert.ok(isConfigAdapterError(err));
        assert.equal(err.code, "VALIDATION_FAILED");
        assert.equal(err.statusCode, 422);
        return true;
      },
    );

    // 6. Zero-echo secret + cross-tenant sanitization
    const syntheticSecret = ["r", "e", "_", "live", "_CommerceNeg99887766"].join("");
    const secretField = "customSecretApiKeyField";
    let secretErr: unknown = null;
    try {
      adapter.validate({
        ...baseA,
        resources: {
          ...baseA.resources,
          [secretField]: syntheticSecret,
        },
      });
    } catch (err) {
      secretErr = err;
    }
    assert.ok(isConfigAdapterError(secretErr));
    assert.equal(secretErr.code, "SECRET_DETECTED");
    assert.equal(secretErr.statusCode, 422);
    assert.equal(secretErr.cause, undefined);
    const secretDump = JSON.stringify({
      message: secretErr.message,
      details: secretErr.details ?? null,
    });
    assert.ok(!secretDump.includes(syntheticSecret));
    assert.ok(!secretDump.includes(secretField));

    let tenantErr: unknown = null;
    try {
      await adapter.apply(ctxB, altPlan, { dryRun: false });
    } catch (err) {
      tenantErr = err;
    }
    assert.ok(isConfigAdapterError(tenantErr));
    assert.equal(tenantErr.code, "TENANT_MISMATCH");
    assert.equal(tenantErr.statusCode, 403);
    assert.equal(tenantErr.cause, undefined);
    const tenantDump = JSON.stringify({
      message: tenantErr.message,
      details: tenantErr.details ?? null,
    });
    assert.ok(!tenantDump.includes(shopA.orgId));
    assert.ok(!tenantDump.includes(shopB.orgId));
    assert.ok(!tenantDump.includes(ownerPrincipal.actorId));
    assert.ok(!tenantDump.includes(ownerPrincipal.role));

    // Invalid statusCode outside 400..599 falls back cleanly to canonical statusCode
    const boundedErr = new ConfigAdapterError("VALIDATION_FAILED", "bad", { statusCode: 200 });
    assert.equal(boundedErr.statusCode, 422);
    assert.equal(adapter.contractVersion, CONFIG_ADAPTER_CONTRACT_VERSION);
  });

  test("commits config mutations, receipts, and governance execution results atomically in a single transaction", async (t) => {
    const { admin, app } = await restrictedTestDatabase(t, "config_atomic_tx", { max: 6 });
    const adapter = createCommerceConfigAdapter({
      db: app.db,
      now: () => new Date("2026-12-26T18:00:00.000Z"),
    });
    const shop = await seedShop(admin.db);
    const owner = await createKey(admin.db, {
      orgId: shop.orgId,
      kind: "person",
      role: "owner",
      display: "Owner Atomic",
    });
    const ownerPrincipal: ConfigPrincipal = {
      actorId: owner.id,
      actorKind: "person",
      role: "owner",
      canWrite: true,
      canApplyDestructive: true,
    };
    const ctx: TenantContext = {
      tenantId: shop.orgId,
      principal: ownerPrincipal,
      surface: "http",
    };

    const baseline = adapter.validate(buildCommerceConfigV1Envelope(buildSeedResources("atomic")));
    await adapter.apply(ctx, await adapter.plan(ctx, baseline), { dryRun: false });

    const nextDoc = adapter.validate(
      buildCommerceConfigV1Envelope({
        ...buildSeedResources("atomic"),
        shop: { ...buildSeedResources("atomic").shop, name: "Atomic Rollback Target" },
      }),
    );
    const nextPlan = await adapter.plan(ctx, nextDoc);

    // Intercept tx.update(govRequests) inside the single shared transaction to prove config + receipts roll back atomically when storeExecutionResult fails.
    let interceptedGovernanceWrite = false;
    const failingDb = new Proxy(app.db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return (cb: (tx: unknown) => Promise<unknown>, config?: unknown) =>
            target.transaction(async (realTx) => {
              const wrappedTx = new Proxy(realTx, {
                get(txTarget, txProp, txReceiver) {
                  if (txProp === "update") {
                    return (table: unknown) => {
                      if (table === govRequests) {
                        interceptedGovernanceWrite = true;
                        throw new Error("Simulated governance executionResult write failure");
                      }
                      return txTarget.update(table as Parameters<typeof txTarget.update>[0]);
                    };
                  }
                  const value = Reflect.get(txTarget, txProp, txReceiver);
                  return typeof value === "function" ? value.bind(txTarget) : value;
                },
              });
              return cb(wrappedTx);
            }, config as Parameters<Db["transaction"]>[1]);
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Db;

    const exec = configExecutors()["cm.config.apply"]!;
    const atomicIdempKey = `atomic-${randomUUID()}`;
    await assert.rejects(
      () =>
        exec(
          {
            db: failingDb,
            orgId: shop.orgId,
            requestId: randomUUID(),
            requester: {
              id: owner.id,
              kind: "person",
              role: "owner",
              orgId: shop.orgId,
              display: "Owner Atomic",
            },
          },
          {
            config: nextDoc as unknown as Record<string, unknown>,
            prune: false,
            authorizeDestructive: false,
            expectedRevision: nextPlan.observedRevision,
            planHash: nextPlan.planHash,
            idempotencyKey: atomicIdempKey,
          },
        ),
      /Simulated governance executionResult write failure/,
    );

    assert.equal(interceptedGovernanceWrite, true);
    const afterExport = await adapter.export(ctx);
    assert.equal(afterExport.resources.shop?.name, "Northwind atomic");
    const { rows: receiptRows } = await admin.pool.query(
      `SELECT count(*)::int AS cnt FROM base.cm__config_apply_receipts WHERE org_id = $1`,
      [shop.orgId],
    );
    assert.equal(receiptRows[0]?.cnt, 0);
  });

  test("pins base_revision and plan_hash on governed applies, rejects conflicts, and preserves idempotent retry matching", async (t) => {
    const { admin, app } = await restrictedTestDatabase(t, "config_pinning", { max: 6 });
    const adapter = createCommerceConfigAdapter({
      db: app.db,
      now: () => new Date("2026-12-26T18:00:00.000Z"),
    });
    const httpApp = adminRoutes(app.db, {});
    const shop = await seedShop(admin.db);
    const owner = await createKey(admin.db, {
      orgId: shop.orgId,
      kind: "person",
      role: "owner",
      display: "Owner Pin",
    });
    const ctx: TenantContext = {
      tenantId: shop.orgId,
      principal: {
        actorId: owner.id,
        actorKind: "person",
        role: "owner",
        canWrite: true,
        canApplyDestructive: true,
      },
      surface: "http",
    };

    const baseline = adapter.validate(buildCommerceConfigV1Envelope(buildSeedResources("pin")));
    await adapter.apply(ctx, await adapter.plan(ctx, baseline), { dryRun: false });

    const updated = adapter.validate(
      buildCommerceConfigV1Envelope({
        ...buildSeedResources("pin"),
        shop: { ...buildSeedResources("pin").shop, name: "Northwind Pinned" },
      }),
    );
    const previewPlan = await adapter.plan(ctx, updated);

    // Caller supplies conflicting expected_revision -> 409 REVISION_CONFLICT
    const badRevRes = await httpApp.request(`/admin/v1/orgs/${shop.orgId}/config/apply`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${owner.key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        config: updated,
        expected_revision: "cfg_0000000000000000",
      }),
    });
    assert.equal(badRevRes.status, 409);
    const badRevBody = (await badRevRes.json()) as {
      code: string;
      details?: { reason?: string };
    };
    assert.equal(badRevBody.code, "STALE_PLAN");
    assert.equal(badRevBody.details?.reason, "REVISION_CONFLICT");

    // Caller supplies valid expected_revision but conflicting plan_hash -> 409 PLAN_HASH_CONFLICT
    const badHashRes = await httpApp.request(`/admin/v1/orgs/${shop.orgId}/config/apply`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${owner.key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        config: updated,
        expected_revision: previewPlan.observedRevision,
        plan_hash: `sha256:${"0".repeat(64)}`,
      }),
    });
    assert.equal(badHashRes.status, 409);
    const badHashBody = (await badHashRes.json()) as {
      code: string;
      details?: { reason?: string };
    };
    assert.equal(badHashBody.code, "STALE_PLAN");
    assert.equal(badHashBody.details?.reason, "PLAN_HASH_CONFLICT");

    // Caller omits expected_revision & plan_hash -> planner pins both into governed params and retry with same Idempotency-Key replays cleanly.
    const httpIdemp = `pin-retry-${randomUUID()}`;
    const firstRes = await httpApp.request(`/admin/v1/orgs/${shop.orgId}/config/apply`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${owner.key}`,
        "content-type": "application/json",
        "idempotency-key": httpIdemp,
      },
      body: JSON.stringify({
        config: updated,
        prune: false,
      }),
    });
    assert.equal(firstRes.status, 200);

    const { rows: govRows } = await admin.pool.query<{
      params: { expectedRevision?: string; planHash?: string };
    }>(
      `SELECT params FROM base.cm__gov_requests WHERE org_id = $1 AND idempotency_key = $2`,
      [shop.orgId, httpIdemp],
    );
    assert.equal(govRows.length, 1);
    assert.equal(govRows[0]?.params.expectedRevision, previewPlan.observedRevision);
    assert.equal(govRows[0]?.params.planHash, previewPlan.planHash);

    const retryRes = await httpApp.request(`/admin/v1/orgs/${shop.orgId}/config/apply`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${owner.key}`,
        "content-type": "application/json",
        "idempotency-key": httpIdemp,
      },
      body: JSON.stringify({
        config: updated,
        prune: false,
      }),
    });
    assert.equal(retryRes.status, 200);

    // Direct executor call without pinned expectedRevision/planHash fails closed with 409 STALE_PLAN.
    const exec = configExecutors()["cm.config.apply"]!;
    await assert.rejects(
      () =>
        exec(
          {
            db: app.db,
            orgId: shop.orgId,
            requestId: randomUUID(),
            requester: {
              id: owner.id,
              kind: "person",
              role: "owner",
              orgId: shop.orgId,
              display: "Owner Pin",
            },
          },
          { config: updated as unknown as Record<string, unknown>, prune: false },
        ),
      (err: unknown) => {
        assert.ok(isConfigAdapterError(err));
        assert.equal(err.code, "STALE_PLAN");
        assert.equal(err.statusCode, 409);
        return true;
      },
    );
  });

  test("replays the stored immutable receipt snapshot even after subsequent mutations", async (t) => {
    const { admin, app } = await restrictedTestDatabase(t, "config_replay_snap", { max: 6 });
    const adapter = createCommerceConfigAdapter({
      db: app.db,
      now: () => new Date("2026-12-26T18:00:00.000Z"),
    });
    const shop = await seedShop(admin.db);
    const ownerPrincipal: ConfigPrincipal = {
      actorId: "usr_replay_owner",
      actorKind: "person",
      role: "owner",
      canWrite: true,
      canApplyDestructive: true,
    };
    const baseCtx: TenantContext = {
      tenantId: shop.orgId,
      principal: ownerPrincipal,
      surface: "http",
    };

    const seedDoc = adapter.validate(buildCommerceConfigV1Envelope(buildSeedResources("snap")));
    await adapter.apply(baseCtx, await adapter.plan(baseCtx, seedDoc), { dryRun: false });

    const docV1 = adapter.validate(
      buildCommerceConfigV1Envelope({
        ...buildSeedResources("snap"),
        shop: { ...buildSeedResources("snap").shop, name: "Northwind Snapshot V1" },
      }),
    );
    const planV1 = await adapter.plan(baseCtx, docV1);
    const ctxV1: TenantContext = { ...baseCtx, idempotencyKey: `snap-v1-${randomUUID()}` };
    const appliedV1 = await adapter.apply(ctxV1, planV1, { dryRun: false });
    assert.equal(appliedV1.applied, true);
    assert.equal(appliedV1.effectiveConfig.resources.shop?.name, "Northwind Snapshot V1");

    // Apply a subsequent mutation (V2) changing live shop state.
    const docV2 = adapter.validate(
      buildCommerceConfigV1Envelope({
        ...buildSeedResources("snap"),
        shop: { ...buildSeedResources("snap").shop, name: "Northwind Snapshot V2" },
      }),
    );
    const planV2 = await adapter.plan(baseCtx, docV2);
    const appliedV2 = await adapter.apply(baseCtx, planV2, { dryRun: false });
    assert.equal(appliedV2.applied, true);
    assert.notEqual(appliedV2.afterRevision, appliedV1.afterRevision);

    // Replaying V1's idempotency key MUST return V1's immutable receipt snapshot, NOT live V2 state.
    const replayedV1 = await adapter.apply(ctxV1, planV1, { dryRun: false });
    assert.equal(replayedV1.idempotentReplay, true);
    assert.equal(replayedV1.afterRevision, appliedV1.afterRevision);
    assert.equal(
      replayedV1.effectiveConfig.content_sha256,
      appliedV1.effectiveConfig.content_sha256,
    );
    assert.equal(replayedV1.effectiveConfig.resources.shop?.name, "Northwind Snapshot V1");

    // Live export remains at V2.
    const live = await adapter.export(baseCtx);
    assert.equal(live.resources.shop?.name, "Northwind Snapshot V2");
  });

  test("scans secrets pre-commit across export, plan, dry-run, live apply, and actor metadata without committing", async (t) => {
    const { admin, app } = await restrictedTestDatabase(t, "config_precommit_secret", { max: 6 });
    const shop = await seedShop(admin.db);
    const baseline = buildCommerceConfigV1Envelope(buildSeedResources("sec"));
    await applyCommerceConfigV1(app.db, shop.orgId, baseline, {
      dryRun: false,
      actorId: "usr_sec_owner",
      actorKind: "person",
    });

    // 1. Token-bearing actorId is rejected before commit with zero echo and zero DB mutation or receipt.
    const secretActor = ["g", "h", "p", "_", "SecPreCommitActorToken9988776655"].join("");
    const safeUpdate = buildCommerceConfigV1Envelope({
      ...buildSeedResources("sec"),
      shop: { ...buildSeedResources("sec").shop, name: "Should Not Commit Actor" },
    });
    const cleanPlan = await planCommerceConfigV1(app.db, shop.orgId, safeUpdate);
    const actorErr = await applyCommerceConfigV1(app.db, shop.orgId, safeUpdate, {
      dryRun: false,
      expectedRevision: cleanPlan.plan.base_revision,
      planHash: cleanPlan.plan.plan_hash,
      idempotencyKey: `sec-actor-${randomUUID()}`,
      actorId: secretActor,
      actorKind: "person",
    }).then(
      () => null,
      (err: unknown) => err,
    );
    assert.ok(isConfigAdapterError(actorErr));
    assert.equal(actorErr.code, "SECRET_DETECTED");
    assert.equal(actorErr.statusCode, 422);
    assert.ok(!JSON.stringify({ message: actorErr.message, details: actorErr.details ?? null }).includes(secretActor));

    // Direct service call with actorKind: "agent" + destructiveAuthorization: { authorized: true } fails closed.
    const destructiveDoc = buildCommerceConfigV1Envelope({
      ...buildSeedResources("sec"),
      policies: [{ type: "PRIVACY_POLICY", body: "<p>Privacy policy for sec.</p>" }],
    });
    const destPlan = await planCommerceConfigV1(app.db, shop.orgId, destructiveDoc, { prune: true });
    await assert.rejects(
      () =>
        applyCommerceConfigV1(app.db, shop.orgId, destructiveDoc, {
          dryRun: false,
          prune: true,
          expectedRevision: destPlan.plan.base_revision,
          planHash: destPlan.plan.plan_hash,
          actorId: "agt_spoof",
          actorKind: "agent",
          destructiveAuthorization: { authorized: true },
        }),
      (err: unknown) => {
        assert.ok(isConfigAdapterError(err));
        assert.equal(err.code, "DESTRUCTIVE_NOT_AUTHORIZED");
        assert.equal(err.statusCode, 403);
        return true;
      },
    );

    // 2. Inject a synthetic secret directly into stored shop brand_slogan and verify export, plan, dry-run, and live apply all fail closed and roll back cleanly.
    const storedSecret = ["r", "e", "_", "live", "_StoredShopSecretToken11223344"].join("");
    await admin.pool.query(`UPDATE base.cm__shops SET brand_slogan = $2 WHERE org_id = $1`, [
      shop.orgId,
      storedSecret,
    ]);

    const partialUpdate = {
      schema: COMMERCE_CONFIG_V1_SCHEMA_ID,
      schema_version: COMMERCE_CONFIG_V1_SCHEMA_VERSION,
      resources: {
        shop: { name: "Must Roll Back On Secret" },
      },
    };

    for (const op of [
      () => exportCommerceConfigV1(app.db, shop.orgId),
      () => planCommerceConfigV1(app.db, shop.orgId, partialUpdate),
      () =>
        applyCommerceConfigV1(app.db, shop.orgId, partialUpdate, {
          dryRun: true,
          actorId: "usr_sec_owner",
          actorKind: "person",
        }),
      () =>
        applyCommerceConfigV1(app.db, shop.orgId, partialUpdate, {
          dryRun: false,
          idempotencyKey: `sec-rollback-${randomUUID()}`,
          actorId: "usr_sec_owner",
          actorKind: "person",
        }),
    ]) {
      const err = await op().then(
        () => null,
        (e: unknown) => e,
      );
      assert.ok(isConfigAdapterError(err));
      assert.equal(err.code, "SECRET_DETECTED");
      assert.equal(err.statusCode, 422);
      assert.ok(
        !JSON.stringify({ message: err.message, details: err.details ?? null }).includes(
          storedSecret,
        ),
      );
    }

    const { rows: shopRows } = await admin.pool.query<{ name: string }>(
      `SELECT name FROM base.cm__shops WHERE org_id = $1`,
      [shop.orgId],
    );
    assert.equal(shopRows[0]?.name, "Northwind sec");
    const { rows: receiptRows } = await admin.pool.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM base.cm__config_apply_receipts WHERE org_id = $1`,
      [shop.orgId],
    );
    assert.equal(receiptRows[0]?.cnt, 0);
  });

  test("counts removed checkoutBlocks as destructive deletions and enforces prune + authorization", async (t) => {
    const { admin, app } = await restrictedTestDatabase(t, "config_blocks_prune", { max: 6 });
    const adapter = createCommerceConfigAdapter({
      db: app.db,
      now: () => new Date("2026-12-26T18:00:00.000Z"),
    });
    const shop = await seedShop(admin.db);
    const ctx: TenantContext = {
      tenantId: shop.orgId,
      principal: {
        actorId: "usr_blocks_owner",
        actorKind: "person",
        role: "owner",
        canWrite: true,
        canApplyDestructive: true,
      },
      surface: "http",
    };

    const bannerBlock = {
      id: "shipping_callout",
      slot: "after_order_summary" as const,
      order: 0,
      enabled: true,
      type: "callout_banner" as const,
      tone: "info" as const,
      title: "Free shipping",
      body: "Orders over $100 ship free.",
    };

    const withBlock = adapter.validate(
      buildCommerceConfigV1Envelope({
        ...buildSeedResources("blocks"),
        checkoutBlocks: [bannerBlock],
      }),
    );
    await adapter.apply(ctx, await adapter.plan(ctx, withBlock), { dryRun: false });
    assert.equal((await adapter.export(ctx)).resources.checkoutBlocks?.length, 1);

    const emptyBlocks = adapter.validate(
      buildCommerceConfigV1Envelope({
        ...buildSeedResources("blocks"),
        checkoutBlocks: [],
      }),
    );

    // prune: false preserves existing unmanaged blocks (non-destructive no-op).
    const nonPrunePlan = await adapter.plan(ctx, emptyBlocks, { prune: false });
    assert.equal(nonPrunePlan.destructiveCount, 0);
    assert.equal(nonPrunePlan.hasChanges, false);
    await adapter.apply(ctx, nonPrunePlan, { dryRun: false });
    assert.equal((await adapter.export(ctx)).resources.checkoutBlocks?.length, 1);

    // prune: true counts removed checkoutBlock in summary.delete and requires destructive authorization.
    const prunePlan = await adapter.plan(ctx, emptyBlocks, { prune: true });
    assert.equal(prunePlan.destructiveCount, 1);
    assert.ok(
      prunePlan.raw.plan.operations.some(
        (op) =>
          op.resource_type === "checkoutBlocks" &&
          op.key === "shipping_callout" &&
          op.action === "delete",
      ),
    );

    await assert.rejects(
      () => adapter.apply(ctx, prunePlan, { dryRun: false, authorizeDestructive: false }),
      (err: unknown) => {
        assert.ok(isConfigAdapterError(err));
        assert.equal(err.code, "DESTRUCTIVE_NOT_AUTHORIZED");
        assert.equal(err.statusCode, 403);
        return true;
      },
    );
    assert.equal((await adapter.export(ctx)).resources.checkoutBlocks?.length, 1);

    const pruned = await adapter.apply(ctx, prunePlan, {
      dryRun: false,
      authorizeDestructive: true,
    });
    assert.equal(pruned.applied, true);
    assert.equal((await adapter.export(ctx)).resources.checkoutBlocks?.length, 0);
  });

  test("disambiguates shipping rate keys containing colons and verifies post-apply digest convergence", async (t) => {
    const { admin, app } = await restrictedTestDatabase(t, "config_shipping_keys", { max: 6 });
    const adapter = createCommerceConfigAdapter({
      db: app.db,
      now: () => new Date("2026-12-26T18:00:00.000Z"),
    });
    const shop = await seedShop(admin.db);
    const ctx: TenantContext = {
      tenantId: shop.orgId,
      principal: {
        actorId: "usr_ship_owner",
        actorKind: "person",
        role: "owner",
        canWrite: true,
        canApplyDestructive: true,
      },
      surface: "http",
    };

    assert.notEqual(
      shippingRateOperationKey("US", "East:Express"),
      shippingRateOperationKey("US:East", "Express"),
    );

    const baseRate = {
      kind: "flat" as const,
      minWeightGrams: null,
      maxWeightGrams: null,
      minSubtotalMinor: null,
      maxSubtotalMinor: null,
      freeOverMinor: null,
      active: true,
    };

    const seededZones = adapter.validate(
      buildCommerceConfigV1Envelope({
        ...buildSeedResources("ship"),
        shippingRates: {
          zones: [
            {
              name: "US",
              countries: ["US"],
              regions: [],
              active: true,
              rates: [
                { ...baseRate, name: "East:Express", amountMinor: "1200" },
                { ...baseRate, name: "Ground", amountMinor: "500" },
              ],
            },
            {
              name: "US:East",
              countries: ["CA"],
              regions: [],
              active: true,
              rates: [{ ...baseRate, name: "Express", amountMinor: "2500" }],
            },
          ],
        },
      }),
    );

    const seedPlan = await adapter.plan(ctx, seededZones, { prune: false });
    const seedRes = await adapter.apply(ctx, seedPlan, { dryRun: false });
    assert.equal(seedRes.effectiveConfig.content_sha256, seedPlan.desiredContentSha256);

    // Prune ONLY "East:Express" from zone "US" while keeping "Express" in zone "US:East".
    const prunedZones = adapter.validate(
      buildCommerceConfigV1Envelope({
        ...buildSeedResources("ship"),
        shippingRates: {
          zones: [
            {
              name: "US",
              countries: ["US"],
              regions: [],
              active: true,
              rates: [{ ...baseRate, name: "Ground", amountMinor: "500" }],
            },
            {
              name: "US:East",
              countries: ["CA"],
              regions: [],
              active: true,
              rates: [{ ...baseRate, name: "Express", amountMinor: "2500" }],
            },
          ],
        },
      }),
    );

    const prunePlan = await adapter.plan(ctx, prunedZones, { prune: true });
    assert.equal(prunePlan.destructiveCount, 1);
    const deleteOp = prunePlan.raw.plan.operations.find(
      (op) => op.resource_type === "shippingRates" && op.action === "delete",
    );
    assert.ok(deleteOp);
    assert.equal(deleteOp.zone_name, "US");
    assert.equal(deleteOp.rate_name, "East:Express");
    assert.equal(deleteOp.key, shippingRateOperationKey("US", "East:Express"));

    const applyRes = await adapter.apply(ctx, prunePlan, {
      dryRun: false,
      authorizeDestructive: true,
    });
    assert.equal(applyRes.applied, true);
    assert.equal(applyRes.effectiveConfig.content_sha256, prunePlan.desiredContentSha256);

    const exported = await adapter.export(ctx);
    assert.equal(exported.content_sha256, prunePlan.desiredContentSha256);
    const usZone = exported.resources.shippingRates?.zones.find((z) => z.name === "US");
    const usEastZone = exported.resources.shippingRates?.zones.find((z) => z.name === "US:East");
    assert.deepEqual(
      usZone?.rates.map((r) => r.name),
      ["Ground"],
    );
    assert.deepEqual(
      usEastZone?.rates.map((r) => ({ name: r.name, amountMinor: r.amountMinor })),
      [{ name: "Express", amountMinor: "2500" }],
    );
  });

  test("rejects pruning an exchange rate still required by a retained foreign-currency market before any mutation", async (t) => {
    const { admin, app } = await restrictedTestDatabase(t, "config_fx_consistency", { max: 6 });
    const adapter = createCommerceConfigAdapter({
      db: app.db,
      now: () => new Date("2026-12-26T18:00:00.000Z"),
    });
    const shop = await seedShop(admin.db);
    const ctx: TenantContext = {
      tenantId: shop.orgId,
      principal: {
        actorId: "usr_fx_owner",
        actorKind: "person",
        role: "owner",
        canWrite: true,
        canApplyDestructive: true,
      },
      surface: "http",
    };

    const seeded = adapter.validate(buildCommerceConfigV1Envelope(buildSeedResources("fx")));
    await adapter.apply(ctx, await adapter.plan(ctx, seeded), { dryRun: false });

    // Attempt to delete the USD exchange rate while retaining the USD market (plus modifying shop.name in the same doc).
    const inconsistentDoc = adapter.validate(
      buildCommerceConfigV1Envelope({
        ...buildSeedResources("fx"),
        shop: { ...buildSeedResources("fx").shop, name: "Should Not Mutate Before FX Check" },
        exchangeRates: [],
      }),
    );

    // Rejected at planning time.
    await assert.rejects(
      () => adapter.plan(ctx, inconsistentDoc, { prune: true }),
      (err: unknown) => {
        assert.ok(isConfigAdapterError(err));
        assert.equal(err.code, "VALIDATION_FAILED");
        assert.equal(err.statusCode, 422);
        return true;
      },
    );

    // Rejected inside locked apply before any shop/market mutation executes.
    await assert.rejects(
      () =>
        applyCommerceConfigV1(app.db, shop.orgId, inconsistentDoc, {
          dryRun: false,
          prune: true,
          actorId: "usr_fx_owner",
          actorKind: "person",
          destructiveAuthorization: { authorized: true },
        }),
      (err: unknown) => {
        assert.ok(isConfigAdapterError(err));
        assert.equal(err.code, "VALIDATION_FAILED");
        assert.equal(err.statusCode, 422);
        return true;
      },
    );

    const untouched = await adapter.export(ctx);
    assert.equal(untouched.resources.shop?.name, "Northwind fx");
    assert.deepEqual(untouched.resources.exchangeRates, [{ quoteCurrency: "USD", rate: "0.74" }]);

    // Pruning BOTH the foreign-currency market AND its exchange rate together succeeds cleanly.
    const consistentPrune = adapter.validate(
      buildCommerceConfigV1Envelope({
        ...buildSeedResources("fx"),
        markets: [],
        exchangeRates: [],
      }),
    );
    const okPlan = await adapter.plan(ctx, consistentPrune, { prune: true });
    assert.equal(okPlan.destructiveCount, 2);
    const applied = await adapter.apply(ctx, okPlan, {
      dryRun: false,
      authorizeDestructive: true,
    });
    assert.equal(applied.applied, true);
    const after = await adapter.export(ctx);
    assert.deepEqual(after.resources.markets, []);
    assert.deepEqual(after.resources.exchangeRates, []);
  });

  test("isolates onPlanned observers with deeply-frozen detached clones and rejects malformed destructive replay metadata", async (t) => {
    const { admin, app } = await restrictedTestDatabase(t, "config_observer_freeze", { max: 6 });
    const adapter = createCommerceConfigAdapter({
      db: app.db,
      now: () => new Date("2026-12-26T18:00:00.000Z"),
    });
    const shop = await seedShop(admin.db);
    const ownerPrincipal: ConfigPrincipal = {
      actorId: "usr_freeze_owner",
      actorKind: "person",
      role: "owner",
      canWrite: true,
      canApplyDestructive: true,
    };
    const ctx: TenantContext = {
      tenantId: shop.orgId,
      principal: ownerPrincipal,
      surface: "http",
    };

    const baseline = adapter.validate(buildCommerceConfigV1Envelope(buildSeedResources("freeze")));
    await adapter.apply(ctx, await adapter.plan(ctx, baseline), { dryRun: false });

    const destructiveDoc = adapter.validate(
      buildCommerceConfigV1Envelope({
        ...buildSeedResources("freeze"),
        policies: [{ type: "PRIVACY_POLICY", body: "<p>Privacy policy for freeze.</p>" }],
      }),
    );
    const destPlan = await adapter.plan(ctx, destructiveDoc, { prune: true });
    assert.equal(destPlan.destructiveCount, 1);

    // 1. Observer attempting to mutate plan.summary.delete, plan_hash, has_changes, or current throws TypeError under deep freeze,
    //    and even if it swallows the TypeError it cannot bypass 403 DESTRUCTIVE_NOT_AUTHORIZED or corrupt state.
    let mutationThrew = 0;
    await assert.rejects(
      () =>
        applyCommerceConfigV1(app.db, shop.orgId, destructiveDoc, {
          dryRun: false,
          prune: true,
          expectedRevision: destPlan.observedRevision,
          planHash: destPlan.planHash,
          actorId: "usr_freeze_owner",
          actorKind: "person",
          destructiveAuthorization: { authorized: false },
          onPlanned: (obs) => {
            for (const mutate of [
              () => {
                (obs.plan.summary as { delete: number }).delete = 0;
              },
              () => {
                (obs.plan as { plan_hash: string }).plan_hash = "sha256:0000";
              },
              () => {
                (obs.plan as { has_changes: boolean }).has_changes = false;
              },
              () => {
                (obs.current.resources.shop as { name: string }).name = "Corrupted";
              },
            ]) {
              try {
                mutate();
              } catch (err) {
                if (err instanceof TypeError) mutationThrew += 1;
              }
            }
          },
        }),
      (err: unknown) => {
        assert.ok(isConfigAdapterError(err));
        assert.equal(err.code, "DESTRUCTIVE_NOT_AUTHORIZED");
        assert.equal(err.statusCode, 403);
        return true;
      },
    );
    assert.equal(mutationThrew, 4);
    assert.equal((await adapter.export(ctx)).resources.policies?.length, 2);

    // 2. No-op apply observer cannot corrupt stored receipt or replay snapshot.
    const noopKey = `freeze-noop-${randomUUID()}`;
    const noopPlan = await adapter.plan(ctx, baseline);
    let noopThrew = false;
    const noopRes = await applyCommerceConfigV1(app.db, shop.orgId, baseline, {
      dryRun: false,
      prune: false,
      expectedRevision: noopPlan.observedRevision,
      planHash: noopPlan.planHash,
      idempotencyKey: noopKey,
      actorId: "usr_freeze_owner",
      actorKind: "person",
      onPlanned: (obs) => {
        try {
          (obs.current.resources.shop as { name: string }).name = "Mutated Noop";
        } catch (err) {
          if (err instanceof TypeError) noopThrew = true;
        }
      },
    });
    assert.equal(noopThrew, true);
    assert.equal(noopRes.effectiveConfig.resources.shop.name, "Northwind freeze");

    // 3. Corrupted receipt_json.plan.summary.delete fails closed on replay with 409 IDEMPOTENCY_CONFLICT.
    await admin.pool.query(
      `UPDATE base.cm__config_apply_receipts
       SET receipt_json = jsonb_set(receipt_json, '{plan,summary,delete}', 'null'::jsonb)
       WHERE org_id = $1`,
      [shop.orgId],
    );
    await assert.rejects(
      () =>
        applyCommerceConfigV1(app.db, shop.orgId, baseline, {
          dryRun: false,
          prune: false,
          expectedRevision: noopPlan.observedRevision,
          planHash: noopPlan.planHash,
          idempotencyKey: noopKey,
          actorId: "usr_freeze_owner",
          actorKind: "person",
        }),
      (err: unknown) => {
        assert.ok(isConfigAdapterError(err));
        assert.equal(err.code, "IDEMPOTENCY_CONFLICT");
        assert.equal(err.statusCode, 409);
        return true;
      },
    );
  });

  test("snapshots caller-owned inputs synchronously before async execution across adapter, direct service, and governed executor", async (t) => {
    const { admin, app } = await restrictedTestDatabase(t, "config_sync_snapshot", { max: 6 });
    const adapter = createCommerceConfigAdapter({
      db: app.db,
      now: () => new Date("2026-12-26T18:00:00.000Z"),
    });
    const shopA = await seedShop(admin.db);
    const shopB = await seedShop(admin.db);
    const ownerA = await createKey(admin.db, {
      orgId: shopA.orgId,
      kind: "person",
      role: "owner",
      display: "Owner Snap",
    });

    const ownerPrincipal: ConfigPrincipal = {
      actorId: ownerA.id,
      actorKind: "person",
      role: "owner",
      canWrite: true,
      canApplyDestructive: true,
    };
    const ctxA: TenantContext = { tenantId: shopA.orgId, principal: ownerPrincipal, surface: "http" };
    const baseline = adapter.validate(buildCommerceConfigV1Envelope(buildSeedResources("snap-sync")));
    await adapter.apply(ctxA, await adapter.plan(ctxA, baseline), { dryRun: false });

    // 1. Mutable ctx.tenantId mutated immediately after adapter.plan() starts -> returned envelope keeps invocation-time tenantId.
    const mutablePlanCtx = {
      tenantId: shopA.orgId,
      principal: { ...ownerPrincipal },
      surface: "http" as const,
    };
    const planPromise = adapter.plan(mutablePlanCtx, baseline);
    mutablePlanCtx.tenantId = shopB.orgId;
    const plannedEnvelope = await planPromise;
    assert.equal(plannedEnvelope.tenantId, shopA.orgId);

    // 2. Mutable caller plan envelope mutated mid-flight during adapter.apply():
    //    (a) valid plan mutated to invalid scalars mid-flight STILL succeeds with invocation-time values.
    const nextDoc = adapter.validate(
      buildCommerceConfigV1Envelope({
        ...buildSeedResources("snap-sync"),
        shop: { ...buildSeedResources("snap-sync").shop, name: "Snapshot Applied V1" },
      }),
    );
    const validPlan = await adapter.plan(ctxA, nextDoc);
    const mutableValidPlan = { ...validPlan, raw: { ...validPlan.raw } };
    const validApplyPromise = adapter.apply(ctxA, mutableValidPlan, { dryRun: false });
    mutableValidPlan.tenantId = shopB.orgId;
    mutableValidPlan.observedRevision = "cfg_0000000000000000";
    mutableValidPlan.planHash = `sha256:${"0".repeat(64)}`;
    mutableValidPlan.destructiveCount = 99;
    const validApplied = await validApplyPromise;
    assert.equal(validApplied.applied, true);
    assert.equal(validApplied.effectiveConfig.resources.shop?.name, "Snapshot Applied V1");

    //    (b) stale plan patched mid-flight to live revision/hash STILL rejects with 409 STALE_PLAN.
    const docV2 = adapter.validate(
      buildCommerceConfigV1Envelope({
        ...buildSeedResources("snap-sync"),
        shop: { ...buildSeedResources("snap-sync").shop, name: "Snapshot Applied V2" },
      }),
    );
    const livePlanV2 = await adapter.plan(ctxA, docV2);
    const mutableStalePlan = {
      ...livePlanV2,
      observedRevision: "cfg_0000000000000000",
      planHash: `sha256:${"0".repeat(64)}`,
      raw: { ...livePlanV2.raw },
    };
    const staleApplyPromise = adapter.apply(ctxA, mutableStalePlan, { dryRun: false });
    mutableStalePlan.observedRevision = livePlanV2.observedRevision;
    mutableStalePlan.planHash = livePlanV2.planHash;
    await assert.rejects(
      () => staleApplyPromise,
      (err: unknown) => {
        assert.ok(isConfigAdapterError(err));
        assert.equal(err.code, "STALE_PLAN");
        assert.equal(err.statusCode, 409);
        return true;
      },
    );

    // 3. Mutable direct-service options mutated after call starts -> invocation-time dryRun / actorKind / destructiveAuthorization enforced.
    const destructiveDoc = adapter.validate(
      buildCommerceConfigV1Envelope({
        ...buildSeedResources("snap-sync"),
        policies: [{ type: "PRIVACY_POLICY", body: "<p>Privacy policy for snap-sync.</p>" }],
      }),
    );
    const destPlan = await adapter.plan(ctxA, destructiveDoc, { prune: true });
    const mutableOpts: {
      dryRun: boolean;
      prune: boolean;
      expectedRevision: string;
      planHash: string;
      actorId: string;
      actorKind: "person" | "agent";
      destructiveAuthorization: { authorized: boolean };
    } = {
      dryRun: false,
      prune: true,
      expectedRevision: destPlan.observedRevision,
      planHash: destPlan.planHash,
      actorId: "agt_mut",
      actorKind: "agent",
      destructiveAuthorization: { authorized: false },
    };
    const directDestPromise = applyCommerceConfigV1(app.db, shopA.orgId, destructiveDoc, mutableOpts);
    mutableOpts.actorKind = "person";
    mutableOpts.destructiveAuthorization.authorized = true;
    mutableOpts.dryRun = true;
    await assert.rejects(
      () => directDestPromise,
      (err: unknown) => {
        assert.ok(isConfigAdapterError(err));
        assert.equal(err.code, "DESTRUCTIVE_NOT_AUTHORIZED");
        assert.equal(err.statusCode, 403);
        return true;
      },
    );

    const mutableDryOpts = {
      dryRun: true,
      prune: false,
      expectedRevision: livePlanV2.observedRevision,
      planHash: livePlanV2.planHash,
      actorId: "usr_dry",
      actorKind: "person" as const,
    };
    const directDryPromise = applyCommerceConfigV1(app.db, shopA.orgId, docV2, mutableDryOpts);
    mutableDryOpts.dryRun = false;
    const directDryRes = await directDryPromise;
    assert.equal(directDryRes.receipt.dry_run, true);
    assert.equal(directDryRes.receipt.applied, false);
    assert.equal((await adapter.export(ctxA)).resources.shop?.name, "Snapshot Applied V1");

    // 4. Mutable governed executor metadata (requester.id, p.idempotencyKey) mutated after invocation starts -> receipt uses original identity.
    const exec = configExecutors()["cm.config.apply"]!;
    const origActorId = ownerA.id;
    const origIdempKey = `exec-snap-${randomUUID()}`;
    const mutableRequester = {
      id: origActorId,
      kind: "person" as const,
      role: "owner" as const,
      orgId: shopA.orgId,
      display: "Owner Snap",
    };
    const mutableParams: Record<string, unknown> = {
      config: docV2 as unknown as Record<string, unknown>,
      prune: false,
      authorizeDestructive: false,
      expectedRevision: livePlanV2.observedRevision,
      planHash: livePlanV2.planHash,
      idempotencyKey: origIdempKey,
    };
    const execPromise = exec(
      {
        db: app.db,
        orgId: shopA.orgId,
        requestId: randomUUID(),
        requester: mutableRequester,
      },
      mutableParams,
    );
    mutableRequester.id = "usr_mutated_after_start";
    mutableParams.idempotencyKey = "mutated-idemp-key";
    const execRes = await execPromise;
    assert.equal(execRes.status, 200);

    const expectedKeySha = createHash("sha256").update(origIdempKey, "utf8").digest("hex");
    const { rows: rcptRows } = await admin.pool.query<{
      actor_id: string;
      idempotency_key_sha256: string;
    }>(
      `SELECT actor_id, idempotency_key_sha256 FROM base.cm__config_apply_receipts WHERE org_id = $1`,
      [shopA.orgId],
    );
    assert.equal(rcptRows.length, 1);
    assert.equal(rcptRows[0]?.actor_id, origActorId);
    assert.equal(rcptRows[0]?.idempotency_key_sha256, expectedKeySha);
  });

  test("rejects credential-shaped Idempotency-Key header and body idempotency_key with zero echo before governance persistence", async (t) => {
    const { admin, app } = await restrictedTestDatabase(t, "config_secret_idemp", { max: 6 });
    const adapter = createCommerceConfigAdapter({
      db: app.db,
      now: () => new Date("2026-12-26T18:00:00.000Z"),
    });
    const httpApp = adminRoutes(app.db, {});
    const shop = await seedShop(admin.db);
    const owner = await createKey(admin.db, {
      orgId: shop.orgId,
      kind: "person",
      role: "owner",
      display: "Owner Idemp Secret",
    });
    const ctx: TenantContext = {
      tenantId: shop.orgId,
      principal: {
        actorId: owner.id,
        actorKind: "person",
        role: "owner",
        canWrite: true,
        canApplyDestructive: true,
      },
      surface: "http",
    };

    const baseline = adapter.validate(buildCommerceConfigV1Envelope(buildSeedResources("idempsec")));
    await adapter.apply(ctx, await adapter.plan(ctx, baseline), { dryRun: false });

    const nextDoc = adapter.validate(
      buildCommerceConfigV1Envelope({
        ...buildSeedResources("idempsec"),
        shop: { ...buildSeedResources("idempsec").shop, name: "Should Never Govern Secret Key" },
      }),
    );
    const plan = await adapter.plan(ctx, nextDoc);

    const headerSecret = ["s", "k", "_", "live", "_CommerceHeaderIdempToken99887766"].join("");
    const headerRes = await httpApp.request(`/admin/v1/orgs/${shop.orgId}/config/apply`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${owner.key}`,
        "content-type": "application/json",
        "idempotency-key": headerSecret,
      },
      body: JSON.stringify({
        config: nextDoc,
        dry_run: false,
        expected_revision: plan.observedRevision,
        plan_hash: plan.planHash,
      }),
    });
    assert.equal(headerRes.status, 422);
    const headerText = await headerRes.text();
    assert.equal((JSON.parse(headerText) as { code: string }).code, "SECRET_DETECTED");
    assert.ok(!headerText.includes(headerSecret));

    const bodySecret = ["g", "h", "p", "_", "CommerceBodyIdempToken1122334455"].join("");
    const bodyRes = await httpApp.request(`/admin/v1/orgs/${shop.orgId}/config/apply`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${owner.key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        config: nextDoc,
        dry_run: false,
        expected_revision: plan.observedRevision,
        plan_hash: plan.planHash,
        idempotency_key: bodySecret,
      }),
    });
    assert.equal(bodyRes.status, 422);
    const bodyText = await bodyRes.text();
    assert.equal((JSON.parse(bodyText) as { code: string }).code, "SECRET_DETECTED");
    assert.ok(!bodyText.includes(bodySecret));

    // Zero governance requests, zero governance receipts, zero config apply receipts, and shop unchanged.
    assert.equal(
      (
        await admin.pool.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM base.cm__gov_requests WHERE org_id = $1`,
          [shop.orgId],
        )
      ).rows[0]?.cnt,
      0,
    );
    assert.equal(
      (
        await admin.pool.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM base.cm__gov_receipts WHERE org_id = $1`,
          [shop.orgId],
        )
      ).rows[0]?.cnt,
      0,
    );
    assert.equal(
      (
        await admin.pool.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM base.cm__config_apply_receipts WHERE org_id = $1`,
          [shop.orgId],
        )
      ).rows[0]?.cnt,
      0,
    );
    assert.equal((await adapter.export(ctx)).resources.shop?.name, "Northwind idempsec");
  });
});
