/**
 * HTTP/Console declarative config routes (`/admin/v1/orgs/:orgId/config/{export,validate,diff,apply}`)
 * and governed executor (`cm.config.apply`) backed by the single authoritative `src/config/service.ts`.
 */
import type { Context, Hono } from "hono";
import { uuid } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { credentialOf } from "../governance/auth.ts";
import { delegateGovernedRoute } from "../governance/http.ts";
import { storeExecutionResult } from "../governance/ledger.ts";
import type { Actor, Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { requireStaffScopes } from "../governance/staff-scopes.ts";
import { withTx } from "../db/client.ts";
import { respondError } from "../http/errors.ts";
import { MAX_ADMIN_BODY_BYTES, readBounded } from "../http/query-budget.ts";
import { WriteError } from "../admin/input.ts";
import {
  assertNoAdapterSecrets,
  ConfigAdapterError,
  isSafeNonEmptyString,
  safeStringEquals,
} from "./config-adapter-kit.ts";
import { canonicalJsonStringify, isPlainObject } from "./config-adapter-kit-internal.ts";
import {
  applyCommerceConfigInTx,
  applyCommerceConfigV1,
  commerceConfigRevisionFromSha256,
  deepFreeze,
  exportCommerceConfigV1,
  planCommerceConfigV1,
  validateCommerceConfigV1,
} from "./service.ts";

const APPLY_BODY_KEYS = new Set([
  "config",
  "dry_run",
  "prune",
  "authorize_destructive",
  "expected_revision",
  "plan_hash",
  "idempotency_key",
]);

const DIFF_BODY_KEYS = new Set(["config", "prune"]);
const VALIDATE_BODY_KEYS = new Set(["config"]);

function assertAllowedKeys(body: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  for (const key of Object.getOwnPropertyNames(body)) {
    if (!allowed.has(key)) {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Request body contains an unknown field.");
    }
  }
}

function unwrapConfigPayload(
  rawBody: Record<string, unknown>,
  allowedWrapperKeys: ReadonlySet<string>,
): Record<string, unknown> {
  if (Object.hasOwn(rawBody, "config")) {
    assertAllowedKeys(rawBody, allowedWrapperKeys);
    return rawBody;
  }
  return { config: rawBody };
}

function parseOptionalEtag(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  let trimmed = raw.trim();
  if (trimmed.startsWith("W/")) trimmed = trimmed.slice(2).trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!isSafeNonEmptyString(trimmed) || trimmed === "*" || trimmed.includes('"')) {
    throw new ConfigAdapterError(
      "STALE_PLAN",
      "expected_revision / If-Match must be a concrete non-empty revision.",
    );
  }
  return trimmed;
}

function parseApplyEnvelope(c: Context, rawBody: Record<string, unknown>) {
  const body = unwrapConfigPayload(rawBody, APPLY_BODY_KEYS);
  if (body.dry_run !== undefined && typeof body.dry_run !== "boolean") {
    throw new ConfigAdapterError("VALIDATION_FAILED", "dry_run must be a boolean.");
  }
  if (body.prune !== undefined && typeof body.prune !== "boolean") {
    throw new ConfigAdapterError("VALIDATION_FAILED", "prune must be a boolean.");
  }
  if (body.authorize_destructive !== undefined && typeof body.authorize_destructive !== "boolean") {
    throw new ConfigAdapterError("VALIDATION_FAILED", "authorize_destructive must be a boolean.");
  }
  if (body.expected_revision !== undefined && typeof body.expected_revision !== "string") {
    throw new ConfigAdapterError("STALE_PLAN", "expected_revision must be a string.");
  }
  if (body.plan_hash !== undefined && typeof body.plan_hash !== "string") {
    throw new ConfigAdapterError("STALE_PLAN", "plan_hash must be a string.");
  }
  if (body.idempotency_key !== undefined && typeof body.idempotency_key !== "string") {
    throw new ConfigAdapterError("VALIDATION_FAILED", "idempotency_key must be a string.");
  }

  const headerIfMatch = c.req.header("if-match");
  const parsedHeaderRev =
    headerIfMatch !== undefined ? parseOptionalEtag(headerIfMatch) : undefined;
  const parsedBodyRev =
    body.expected_revision !== undefined
      ? parseOptionalEtag(body.expected_revision as string)
      : undefined;
  if (
    parsedHeaderRev !== undefined &&
    parsedBodyRev !== undefined &&
    parsedHeaderRev !== parsedBodyRev
  ) {
    throw new ConfigAdapterError(
      "STALE_PLAN",
      "If-Match header and expected_revision body field do not match.",
    );
  }

  const headerIdemp = c.req.header("idempotency-key")?.trim();
  const bodyIdemp =
    typeof body.idempotency_key === "string" ? body.idempotency_key.trim() : undefined;
  assertNoAdapterSecrets({
    ...(headerIdemp !== undefined ? { headerIdempotencyKey: headerIdemp } : {}),
    ...(bodyIdemp !== undefined ? { bodyIdempotencyKey: bodyIdemp } : {}),
  });
  if (
    headerIdemp !== undefined &&
    bodyIdemp !== undefined &&
    headerIdemp.length > 0 &&
    headerIdemp !== bodyIdemp
  ) {
    throw new ConfigAdapterError(
      "IDEMPOTENCY_CONFLICT",
      "Idempotency-Key header and idempotency_key body field do not match.",
    );
  }

  const resolvedIdempotencyKey = bodyIdemp || headerIdemp || undefined;
  if (resolvedIdempotencyKey !== undefined) {
    assertNoAdapterSecrets({ idempotencyKey: resolvedIdempotencyKey });
  }

  return {
    config: body.config,
    dryRun: body.dry_run === true,
    prune: body.prune === true,
    authorizeDestructive: body.authorize_destructive === true,
    expectedRevision: parsedBodyRev ?? parsedHeaderRev,
    planHash: typeof body.plan_hash === "string" ? body.plan_hash.trim() : undefined,
    idempotencyKey: resolvedIdempotencyKey,
  };
}

function canActorApplyDestructive(actor: Actor): boolean {
  return actor.kind === "person" && actor.role === "owner" && !actor.app;
}

export const configExecutors = (): Executors => ({
  "cm.config.apply": async (execCtx, p: Params) => {
    const capturedDb = execCtx.db;
    const capturedOrgId = execCtx.orgId;
    const capturedRequestId = execCtx.requestId;
    const capturedRequester = execCtx.requester;
    const capturedActorId = capturedRequester.id;
    const capturedActorKind: "person" | "agent" =
      capturedRequester.kind === "person" ? "person" : "agent";
    const capturedPrune = p.prune === true;
    const capturedAuthorizeDestructive = p.authorizeDestructive === true;
    const capturedDestructiveAuthorized =
      canActorApplyDestructive(capturedRequester) && capturedAuthorizeDestructive;
    const rawExpectedRevision = p.expectedRevision;
    const rawPlanHash = p.planHash;
    if (
      typeof rawExpectedRevision !== "string" ||
      !isSafeNonEmptyString(rawExpectedRevision) ||
      typeof rawPlanHash !== "string" ||
      !isSafeNonEmptyString(rawPlanHash)
    ) {
      throw new ConfigAdapterError(
        "STALE_PLAN",
        "Governed config apply requires mandatory expectedRevision and planHash preconditions.",
      );
    }
    const capturedExpectedRevision = rawExpectedRevision;
    const capturedPlanHash = rawPlanHash;
    const capturedIdempotencyKey =
      typeof p.idempotencyKey === "string" ? p.idempotencyKey : undefined;

    assertNoAdapterSecrets({
      actorId: capturedActorId,
      actorKind: capturedActorKind,
      ...(capturedIdempotencyKey !== undefined ? { idempotencyKey: capturedIdempotencyKey } : {}),
    });

    const capturedConfig = deepFreeze(structuredClone(validateCommerceConfigV1(p.config)));

    const responseBody = await withTx(
      capturedDb,
      async (tx) => {
        const outcome = await applyCommerceConfigInTx(tx, capturedOrgId, capturedConfig, {
          dryRun: false,
          prune: capturedPrune,
          expectedRevision: capturedExpectedRevision,
          planHash: capturedPlanHash,
          ...(capturedIdempotencyKey !== undefined ? { idempotencyKey: capturedIdempotencyKey } : {}),
          actorId: capturedActorId,
          actorKind: capturedActorKind,
          destructiveAuthorization: { authorized: capturedDestructiveAuthorized },
        });
        const body = {
          ok: true,
          receipt: outcome.receipt,
          config: outcome.effectiveConfig,
        };
        await storeExecutionResult(tx, capturedOrgId, capturedRequestId, { status: 200, body });
        return body;
      },
      { orgId: capturedOrgId },
    );
    return { status: 200, body: responseBody };
  },
});

export function registerConfigRoutes(app: Hono, kit: AdminKit): void {
  const { db, org, read, readBody, write } = kit;

  app.get(
    `${org}/config/export`,
    read(async (database, orgId) => {
      const exported = await exportCommerceConfigV1(database, orgId);
      return {
        ok: true,
        revision: exported.revision,
        config: exported.config,
        exported_at: exported.exported_at,
      };
    }),
  );

  app.post(
    `${org}/config/validate`,
    read(async (_database, _orgId, c) => {
      const rawBody = await readBody(c);
      const wrapped = unwrapConfigPayload(rawBody, VALIDATE_BODY_KEYS);
      const normalized = validateCommerceConfigV1(wrapped.config);
      return {
        ok: true,
        valid: true,
        schema: normalized.schema,
        schema_version: normalized.schema_version,
        content_sha256: normalized.content_sha256,
        revision: commerceConfigRevisionFromSha256(normalized.content_sha256),
        config: normalized,
      };
    }),
  );

  app.post(
    `${org}/config/diff`,
    read(async (database, orgId, c) => {
      const rawBody = await readBody(c);
      const wrapped = unwrapConfigPayload(rawBody, DIFF_BODY_KEYS);
      if (wrapped.prune !== undefined && typeof wrapped.prune !== "boolean") {
        throw new ConfigAdapterError("VALIDATION_FAILED", "prune must be a boolean.");
      }
      const planned = await planCommerceConfigV1(database, orgId, wrapped.config, {
        prune: wrapped.prune === true,
      });
      return {
        ok: true,
        plan: planned.plan,
      };
    }),
  );

  const governedApply = write(
    "cm.config.apply",
    async (orgId, rawBody, c) => {
      const parsed = parseApplyEnvelope(c, rawBody);
      const validated = validateCommerceConfigV1(parsed.config);
      const { actor } = credentialOf(c);

      // Pre-check preconditions and destructive authorization before governance creates any approval request so conflicting plans or unauthorized destructive attempts always fail closed.
      const preview = await planCommerceConfigV1(db, orgId, validated, { prune: parsed.prune });
      if (
        parsed.expectedRevision !== undefined &&
        !safeStringEquals(parsed.expectedRevision, preview.plan.base_revision)
      ) {
        throw new ConfigAdapterError(
          "STALE_PLAN",
          "Plan observedRevision does not match the current tenant revision.",
          { statusCode: 409, details: { reason: "REVISION_CONFLICT" } },
        );
      }
      if (
        parsed.planHash !== undefined &&
        !safeStringEquals(parsed.planHash, preview.plan.plan_hash)
      ) {
        throw new ConfigAdapterError(
          "STALE_PLAN",
          "Plan planHash does not match the recomputed plan for current state.",
          { statusCode: 409, details: { reason: "PLAN_HASH_CONFLICT" } },
        );
      }
      if (
        preview.plan.summary.delete > 0 &&
        !(canActorApplyDestructive(actor) && parsed.authorizeDestructive)
      ) {
        throw new ConfigAdapterError(
          "DESTRUCTIVE_NOT_AUTHORIZED",
          "Destructive config apply requires an authorized person principal with explicit confirmation.",
          {
            details: {
              destructiveCount: preview.plan.summary.delete,
            },
          },
        );
      }

      return {
        config: validated as unknown as Params,
        prune: parsed.prune,
        authorizeDestructive: parsed.authorizeDestructive,
        destructiveCount: preview.plan.summary.delete,
        expectedRevision: preview.plan.base_revision,
        planHash: preview.plan.plan_hash,
        ...(parsed.idempotencyKey !== undefined ? { idempotencyKey: parsed.idempotencyKey } : {}),
      };
    },
    {
      action: "cm.config.apply",
      matches: (stored, rawBody, c) => {
        try {
          const parsed = parseApplyEnvelope(c, rawBody);
          const validated = validateCommerceConfigV1(parsed.config);
          const { actor } = credentialOf(c);
          const storedDestructive =
            stored.authorizeDestructive === true || Number(stored.destructiveCount ?? 0) > 0;
          if (
            storedDestructive &&
            !(canActorApplyDestructive(actor) && parsed.authorizeDestructive)
          ) {
            return false;
          }
          if (
            parsed.expectedRevision !== undefined &&
            (typeof stored.expectedRevision !== "string" ||
              !safeStringEquals(stored.expectedRevision, parsed.expectedRevision))
          ) {
            return false;
          }
          if (
            parsed.planHash !== undefined &&
            (typeof stored.planHash !== "string" ||
              !safeStringEquals(stored.planHash, parsed.planHash))
          ) {
            return false;
          }
          return (
            canonicalJsonStringify(stored.config) === canonicalJsonStringify(validated) &&
            stored.prune === parsed.prune &&
            stored.authorizeDestructive === parsed.authorizeDestructive
          );
        } catch {
          return false;
        }
      },
    },
  );

  app.post(
    `${org}/config/apply`,
    delegateGovernedRoute(async (c) => {
      try {
        const text = await readBounded(c.req.raw.clone(), MAX_ADMIN_BODY_BYTES);
        if (text === null) {
          throw new WriteError(
            413,
            `the request body is too large (the limit is ${MAX_ADMIN_BODY_BYTES} bytes)`,
          );
        }
        const rawHeaderIdemp = c.req.header("idempotency-key");
        if (rawHeaderIdemp !== undefined) {
          assertNoAdapterSecrets({ idempotencyKey: rawHeaderIdemp });
        }
        let isDryRun = false;
        if (text.trim()) {
          try {
            const parsedRaw: unknown = JSON.parse(text);
            if (isPlainObject(parsedRaw)) {
              if (typeof parsedRaw.idempotency_key === "string") {
                assertNoAdapterSecrets({ idempotencyKey: parsedRaw.idempotency_key });
              }
              if (parsedRaw.dry_run === true) {
                isDryRun = true;
              }
            }
          } catch (parseErr) {
            if (parseErr instanceof ConfigAdapterError) {
              throw parseErr;
            }
            // Malformed JSON is handled by governedApply / readBody below.
          }
        }

        if (isDryRun) {
          const orgId = uuid(c.req.param("orgId"), "orgId");
          const { actor } = credentialOf(c);
          requireStaffScopes(actor, "cm.config.apply", {});
          const rawBody = await readBody(c);
          const parsed = parseApplyEnvelope(c, rawBody);
          const outcome = await applyCommerceConfigV1(db, orgId, parsed.config, {
            dryRun: true,
            prune: parsed.prune,
            ...(parsed.expectedRevision !== undefined
              ? { expectedRevision: parsed.expectedRevision }
              : {}),
            ...(parsed.planHash !== undefined ? { planHash: parsed.planHash } : {}),
            ...(parsed.idempotencyKey !== undefined
              ? { idempotencyKey: parsed.idempotencyKey }
              : {}),
            actorId: actor.id,
            actorKind: actor.kind === "person" ? "person" : "agent",
            destructiveAuthorization: {
              authorized: canActorApplyDestructive(actor) && parsed.authorizeDestructive,
            },
          });
          return c.json(
            {
              ok: true,
              receipt: outcome.receipt,
              config: outcome.effectiveConfig,
            },
            200,
          );
        }

        return await governedApply(c);
      } catch (error) {
        const refused = respondError(c, error);
        if (refused) return refused;
        throw error;
      }
    }, governedApply),
  );
}
