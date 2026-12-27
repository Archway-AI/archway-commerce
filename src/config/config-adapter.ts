/**
 * Canonical `archway.config-adapter.v1` contract re-exports + Archway Commerce ConfigAdapter.
 *
 * Delegates all validation, export, plan, and transactional apply work to the single
 * authoritative `src/config/service.ts` shared with the HTTP/Console endpoints.
 */
import type { Db } from "../db/client.ts";
import {
  assertConfigSchemaAndVersion,
  assertNoAdapterSecrets,
  assertPlanPreconditions,
  assertRevisionMatches,
  assertValidTenantContext,
  CONFIG_ACTOR_KINDS,
  CONFIG_ADAPTER_CONTRACT_VERSION,
  CONFIG_ADAPTER_ERROR_CODES,
  CONFIG_ADAPTER_ERROR_STATUS_CODES,
  CONFIG_SURFACES,
  ConfigAdapterError,
  isConfigAdapterError,
  isSafeNonEmptyString,
} from "./config-adapter-kit.ts";
import type {
  ApplyResult,
  AssertPlanPreconditionsOptions,
  ConfigActorKind,
  ConfigAdapter,
  ConfigAdapterBinding,
  ConfigAdapterContractVersion,
  ConfigAdapterErrorCode,
  ConfigAdapterErrorOptions,
  ConfigApplyOptions,
  ConfigPlanEnvelope,
  ConfigPlanOptions,
  ConfigPrincipal,
  ConfigSurface,
  TenantContext,
} from "./config-adapter-kit.ts";
import { isPlainObject } from "./config-adapter-kit-internal.ts";
import {
  applyCommerceConfigV1,
  buildCommerceConfigV1Envelope,
  COMMERCE_APP_SLUG,
  COMMERCE_CONFIG_V1_SCHEMA_ID,
  COMMERCE_CONFIG_V1_SCHEMA_VERSION,
  deepFreeze,
  exportCommerceConfigV1,
  planCommerceConfigV1,
  validateCommerceConfigV1,
} from "./service.ts";
import type {
  CommerceConfigDocument,
  CommerceConfigV1DiffPlan,
  CommerceConfigV1Envelope,
} from "./service.ts";

export {
  assertConfigSchemaAndVersion,
  assertNoAdapterSecrets,
  assertPlanPreconditions,
  assertRevisionMatches,
  assertValidTenantContext,
  buildCommerceConfigV1Envelope,
  COMMERCE_APP_SLUG,
  COMMERCE_CONFIG_V1_SCHEMA_ID,
  COMMERCE_CONFIG_V1_SCHEMA_VERSION,
  CONFIG_ACTOR_KINDS,
  CONFIG_ADAPTER_CONTRACT_VERSION,
  CONFIG_ADAPTER_ERROR_CODES,
  CONFIG_ADAPTER_ERROR_STATUS_CODES,
  CONFIG_SURFACES,
  ConfigAdapterError,
  isConfigAdapterError,
};
export type {
  ApplyResult,
  AssertPlanPreconditionsOptions,
  CommerceConfigDocument,
  CommerceConfigV1DiffPlan,
  CommerceConfigV1Envelope,
  ConfigActorKind,
  ConfigAdapter,
  ConfigAdapterBinding,
  ConfigAdapterContractVersion,
  ConfigAdapterErrorCode,
  ConfigAdapterErrorOptions,
  ConfigApplyOptions,
  ConfigPlanEnvelope,
  ConfigPlanOptions,
  ConfigPrincipal,
  ConfigSurface,
  TenantContext,
};

export interface CommerceConfigDiffPayload {
  readonly desired: CommerceConfigDocument;
  readonly plan: CommerceConfigV1DiffPlan;
}

export interface CommerceConfigAdapterDeps {
  readonly db: Db;
  readonly now?: () => Date;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const COMMERCE_ADAPTER_BINDING: ConfigAdapterBinding = Object.freeze({
  contractVersion: CONFIG_ADAPTER_CONTRACT_VERSION,
  appSlug: COMMERCE_APP_SLUG,
  schema: COMMERCE_CONFIG_V1_SCHEMA_ID,
  configVersion: COMMERCE_CONFIG_V1_SCHEMA_VERSION,
});

function assertTenantUuid(tenantId: string): string {
  if (!isSafeNonEmptyString(tenantId) || !UUID_PATTERN.test(tenantId)) {
    throw new ConfigAdapterError(
      "VALIDATION_FAILED",
      "TenantContext.tenantId must be a valid organization UUID.",
    );
  }
  return tenantId.toLowerCase();
}

export function buildCommercePlanEnvelope(
  tenantId: string,
  desired: CommerceConfigDocument,
  plan: CommerceConfigV1DiffPlan,
): ConfigPlanEnvelope<CommerceConfigDiffPayload> {
  return {
    tenantId,
    schema: plan.schema,
    configVersion: plan.schema_version,
    observedRevision: plan.base_revision,
    desiredContentSha256: plan.desired_content_sha256,
    planHash: plan.plan_hash,
    prune: plan.prune,
    hasChanges: plan.has_changes,
    destructiveCount: plan.summary.delete,
    raw: {
      desired,
      plan,
    },
  };
}

function snapshotTenantContext(ctx: TenantContext): TenantContext {
  assertValidTenantContext(ctx);
  const principal: ConfigPrincipal = Object.freeze({
    actorId: ctx.principal.actorId,
    actorKind: ctx.principal.actorKind,
    role: ctx.principal.role,
    canWrite: ctx.principal.canWrite,
    canApplyDestructive: ctx.principal.canApplyDestructive,
  });
  return Object.freeze({
    tenantId: ctx.tenantId,
    principal,
    surface: ctx.surface,
    ...(ctx.idempotencyKey !== undefined ? { idempotencyKey: ctx.idempotencyKey } : {}),
  });
}

export function createCommerceConfigAdapter(
  deps: CommerceConfigAdapterDeps,
): ConfigAdapter<CommerceConfigDocument, CommerceConfigDiffPayload> {
  const { db, now } = deps;

  const validate = (input: unknown): CommerceConfigDocument => {
    return validateCommerceConfigV1(input);
  };

  return {
    contractVersion: CONFIG_ADAPTER_CONTRACT_VERSION,
    appSlug: COMMERCE_APP_SLUG,
    schema: COMMERCE_CONFIG_V1_SCHEMA_ID,
    configVersion: COMMERCE_CONFIG_V1_SCHEMA_VERSION,

    validate,

    async export(ctx: TenantContext): Promise<CommerceConfigV1Envelope> {
      const capturedCtx = snapshotTenantContext(ctx);
      const orgId = assertTenantUuid(capturedCtx.tenantId);
      const exported = await exportCommerceConfigV1(db, orgId, now);
      assertNoAdapterSecrets(exported.config);
      return exported.config;
    },

    async plan(
      ctx: TenantContext,
      desired: CommerceConfigDocument,
      options?: ConfigPlanOptions,
    ): Promise<ConfigPlanEnvelope<CommerceConfigDiffPayload>> {
      const capturedCtx = snapshotTenantContext(ctx);
      const capturedTenantId = capturedCtx.tenantId;
      const orgId = assertTenantUuid(capturedTenantId);
      const validated = deepFreeze(structuredClone(validate(desired)));
      const prune = options?.prune === true;
      const planned = await planCommerceConfigV1(db, orgId, validated, { prune });
      return buildCommercePlanEnvelope(capturedTenantId, validated, planned.plan);
    },

    async apply(
      ctx: TenantContext,
      plan: ConfigPlanEnvelope<CommerceConfigDiffPayload>,
      options: ConfigApplyOptions = {},
    ): Promise<ApplyResult<CommerceConfigDocument>> {
      const capturedDryRun = options.dryRun === true;
      const capturedAuthorizeDestructive = options.authorizeDestructive === true;
      const capturedCtx = snapshotTenantContext(ctx);
      const capturedTenantId = capturedCtx.tenantId;

      if (!isPlainObject(plan)) {
        assertPlanPreconditions(capturedCtx, COMMERCE_ADAPTER_BINDING, plan, {
          dryRun: capturedDryRun,
          authorizeDestructive: capturedAuthorizeDestructive,
        });
      }

      const rawObj = isPlainObject(plan.raw) ? plan.raw : undefined;
      const rawDesired = rawObj && Object.hasOwn(rawObj, "desired") ? rawObj.desired : undefined;
      const rawPlanPayload = rawObj && Object.hasOwn(rawObj, "plan") ? rawObj.plan : undefined;

      const capturedPlanScalars: ConfigPlanEnvelope<CommerceConfigDiffPayload> = Object.freeze({
        tenantId: plan.tenantId,
        schema: plan.schema,
        configVersion: plan.configVersion,
        observedRevision: plan.observedRevision,
        desiredContentSha256: plan.desiredContentSha256,
        planHash: plan.planHash,
        prune: plan.prune,
        hasChanges: plan.hasChanges,
        destructiveCount: plan.destructiveCount,
        raw: plan.raw,
      });

      assertPlanPreconditions(capturedCtx, COMMERCE_ADAPTER_BINDING, capturedPlanScalars, {
        dryRun: capturedDryRun,
        authorizeDestructive: capturedAuthorizeDestructive,
      });

      const orgId = assertTenantUuid(capturedTenantId);
      if (
        capturedCtx.idempotencyKey !== undefined &&
        capturedCtx.idempotencyKey.trim().length > 256
      ) {
        throw new ConfigAdapterError(
          "VALIDATION_FAILED",
          "TenantContext.idempotencyKey must be at most 256 characters.",
        );
      }

      if (!rawObj || !rawDesired) {
        throw new ConfigAdapterError(
          "STALE_PLAN",
          "Config plan is missing desired configuration payload.",
        );
      }

      const validatedDesired = deepFreeze(structuredClone(validate(rawDesired)));
      const capturedPlan: ConfigPlanEnvelope<CommerceConfigDiffPayload> = Object.freeze({
        ...capturedPlanScalars,
        raw: Object.freeze({
          desired: validatedDesired,
          plan: (isPlainObject(rawPlanPayload)
            ? deepFreeze(structuredClone(rawPlanPayload))
            : rawPlanPayload) as CommerceConfigV1DiffPlan,
        }),
      });

      const destructiveAuthorized =
        capturedCtx.principal.actorKind === "person" &&
        capturedCtx.principal.canApplyDestructive === true &&
        capturedAuthorizeDestructive;

      const outcome = await applyCommerceConfigV1(db, orgId, validatedDesired, {
        dryRun: capturedDryRun,
        prune: capturedPlan.prune,
        expectedRevision: capturedPlan.observedRevision,
        planHash: capturedPlan.planHash,
        ...(capturedCtx.idempotencyKey !== undefined
          ? { idempotencyKey: capturedCtx.idempotencyKey }
          : {}),
        actorId: capturedCtx.principal.actorId,
        actorKind: capturedCtx.principal.actorKind,
        destructiveAuthorization: { authorized: destructiveAuthorized },
        ...(now ? { now } : {}),
        onPlanned: (reconstructed) => {
          const expectedPlan = buildCommercePlanEnvelope(
            capturedTenantId,
            validatedDesired,
            reconstructed.plan,
          );
          assertPlanPreconditions(capturedCtx, COMMERCE_ADAPTER_BINDING, capturedPlan, {
            dryRun: capturedDryRun,
            authorizeDestructive: capturedAuthorizeDestructive,
            currentRevision: expectedPlan.observedRevision,
            expectedPlanHash: expectedPlan.planHash,
            expectedPlan,
          });
        },
      });

      assertNoAdapterSecrets(outcome.effectiveConfig);

      return {
        applied: outcome.receipt.applied,
        dryRun: outcome.receipt.dry_run,
        idempotentReplay: outcome.receipt.idempotent_replay,
        beforeRevision: outcome.receipt.before_revision,
        afterRevision: outcome.receipt.after_revision,
        planHash: outcome.receipt.plan_hash,
        effectiveConfig: outcome.effectiveConfig,
      };
    },
  };
}
