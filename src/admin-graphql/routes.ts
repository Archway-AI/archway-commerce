// Shopify Admin GraphQL endpoint: POST /admin/api/:version/graphql.json
// Authenticates existing staff and agent keys (and bound shared admin token) via X-Shopify-Access-Token,
// validates against the generated Shopify 2026-10 subset schema, enforces cost-based leaky-bucket rate limits
// returning Shopify's extensions.cost shape, and routes every mutation through the existing governance runtime.
import { Hono } from "hono";
import type { Context } from "hono";
import { execute } from "graphql";
import type { GraphQLError } from "graphql";
import type { Db } from "../db/client.ts";
import { SHARED_TOKEN_ID } from "../governance/auth.ts";
import type { Credential, SharedToken } from "../governance/auth.ts";
import { mayReadPersonalData } from "../governance/pii.ts";
import type { GovRuntime } from "../governance/run.ts";
import { unsupportedVersion } from "../http/api-version.ts";
import { checkedDocument } from "../http/document-cache.ts";
import { MAX_ADMIN_BODY_BYTES, MAX_DEPTH, MAX_LIST_VALUES, MAX_NODES, budgetOf, listValuesError, nodeIdsError, readBounded, responseSizeError } from "../http/query-budget.ts";
import { validationError, variableErrorBody, variableErrors } from "../http/query-errors.ts";
import { clientQueryError, safeGraphqlResult } from "../ops/http.ts";
import { bindOrg, orgScope } from "../db/org-scope.ts";
import { appCredential } from "../apps/credential.ts";
import { looksLikeAppToken } from "../apps/secrets.ts";
import { resolveByAppToken, resolveByStaffKey } from "../shop/resolve.ts";
import { createAdminGraphqlCtx } from "./context.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { CostThrottle, actualCostOf, requestedCostOf } from "./cost.ts";
import type { CostThrottleOptions } from "./cost.ts";
import { adminFieldResolver, adminGraphqlSchema } from "./schema.ts";
import { webhookRestRoutes } from "./webhooks-rest.ts";

export type AdminGraphqlDeps = {
  runtime: GovRuntime;
  shared?: SharedToken;
  orderStatus?: AdminGraphqlCtx["orderStatus"];
  /** Signs bulk operation and staged upload links. */
  bulkSigning?: AdminGraphqlCtx["bulkSigning"];
  /** Shared leaky-bucket instance (persists across shop route refreshes in createShopApp). */
  throttle?: CostThrottle;
  cost?: CostThrottleOptions;
};

export const ADMIN_GRAPHQL_UNAUTHORIZED = {
  errors: "[API] Invalid API key or access token (unrecognized login or wrong password)",
};

/** Admin GraphQL has no per-resource read gate yet, so a scoped staff key (db/0868) is refused here rather than read past its scopes. */
export const SCOPED_STAFF_REFUSAL = "This staff key is limited to its granted scopes, and the Admin API is not open to scoped staff keys. Use the admin.";

/** Who is calling an Admin API route: an app by its access token, or a staff or agent key, or the shared admin token. Null when none is valid. */
export async function authenticate(db: Db, deps: Pick<AdminGraphqlDeps, "shared">, c: Context): Promise<Credential | null> {
  const accessToken = c.req.header("x-shopify-access-token")?.trim();
  // An app's access token (cmat_, cmua_) stands for its installation; anything else is a staff or agent key, or the shared token.
  const grant = accessToken && looksLikeAppToken(accessToken) ? await resolveByAppToken(db, accessToken) : null;
  const found = grant || (accessToken && looksLikeAppToken(accessToken)) ? null : await resolveByStaffKey(db, "", accessToken ? `Bearer ${accessToken}` : undefined, deps.shared, { anyOrg: true });
  return grant ? appCredential(grant) : !found ? null
    : found.kind === "shared"
      ? { sharedToken: true, sharedWrites: found.writes, scopes: [], actor: { kind: "person", id: SHARED_TOKEN_ID, display: "shared admin token", role: "staff", orgId: found.orgId } }
      : { sharedToken: false, actor: found.actor, scopes: found.scopes };
}

export function adminGraphqlRoutes(db: Db, deps: AdminGraphqlDeps): Hono {
  const app = new Hono();
  app.use("*", orgScope());
  const defaultThrottle = deps.throttle ?? new CostThrottle(deps.cost);
  app.route("/", webhookRestRoutes(db, deps));

  app.post("/admin/api/:version/graphql.json", async (c) => {
    const unsupported = unsupportedVersion(c);
    if (unsupported) return unsupported;
    c.header("Cache-Control", "no-store");

    const credential = await authenticate(db, deps, c);
    if (!credential) return c.json(ADMIN_GRAPHQL_UNAUTHORIZED, 401);
    if (credential.actor.staffScopes) return c.json({ errors: [{ message: SCOPED_STAFF_REFUSAL, extensions: { code: "ACCESS_DENIED" } }] }, 403);

    const orgId = credential.actor.orgId;
    bindOrg(orgId);
    (c as Context).set("credential", credential);
    if (!mayReadPersonalData(credential)) c.header("x-archway-pii", "redacted");

    const raw = await readBounded(c.req.raw, MAX_ADMIN_BODY_BYTES);
    if (raw === null) {
      return c.json({ errors: [{ message: "Request body is too large", extensions: { code: "PAYLOAD_TOO_LARGE" } }] }, 413);
    }

    let query: string | undefined;
    let variables: Record<string, unknown> = {};
    let operationName: string | null = null;
    if ((c.req.header("content-type") ?? "").includes("application/graphql")) {
      query = raw;
    } else {
      const parsed = (() => { try { return JSON.parse(raw); } catch { return null; } })() as {
        query?: unknown; variables?: Record<string, unknown> | null; operationName?: string | null;
      } | null;
      query = typeof parsed?.query === "string" ? parsed.query : undefined;
      variables = parsed?.variables && typeof parsed.variables === "object" && !Array.isArray(parsed.variables) ? parsed.variables : {};
      operationName = typeof parsed?.operationName === "string" ? parsed.operationName : null;
    }
    if (typeof query !== "string" || !query.trim()) {
      return c.json({ errors: [{ message: "A query attribute must be specified and must be a string." }] }, 400);
    }

    const schema = await adminGraphqlSchema();
    let checked;
    try {
      checked = checkedDocument(schema, query);
    } catch (e) {
      return c.json({ errors: [clientQueryError(e as GraphQLError, "GRAPHQL_PARSE_FAILED")] });
    }

    const { document, invalid } = checked;
    if (invalid.length) {
      return c.json({ errors: invalid.map((e) => validationError(e, document)) });
    }

    const badVariables = variableErrors(schema, document, operationName, variables);
    if (badVariables.length) {
      return c.json({ errors: badVariables.map(variableErrorBody) });
    }

    const tooManyIds = nodeIdsError(schema, document, operationName, variables);
    if (tooManyIds) return c.json({ errors: [tooManyIds] });

    // Structural safety bounds (depth and expanded nodes) before cost reservation.
    const shape = budgetOf(schema, document, operationName, variables);
    if (shape.depth > MAX_DEPTH) {
      return c.json({ errors: [{ message: `Query has depth of ${shape.depth}, which exceeds max depth of ${MAX_DEPTH}`, extensions: { code: "MAX_DEPTH_EXCEEDED", depth: shape.depth, maxDepth: MAX_DEPTH } }] });
    }
    if (shape.nodes > MAX_NODES) {
      return c.json({ errors: [{ message: `Query requests ${shape.nodes} nodes, which exceeds the maximum of ${MAX_NODES}`, extensions: { code: "MAX_NODES_EXCEEDED", nodes: shape.nodes, maxNodes: MAX_NODES } }] });
    }

    const requestedCost = requestedCostOf(schema, document, operationName, variables);
    const bucketKey = `${orgId}:${credential.actor.id}`;
    const throttle = deps.throttle ?? defaultThrottle;
    const reserved = throttle.tryConsume(bucketKey, requestedCost);
    if (!reserved.ok) {
      const errorExtensions = reserved.code === "MAX_COST_EXCEEDED"
        ? { code: "MAX_COST_EXCEEDED", cost: requestedCost, maxCost: throttle.maxSingleQueryCost }
        : { code: "THROTTLED", documentation: "https://shopify.dev/api/usage/limits#rate-limits" };
      return c.json({
        errors: [{ message: reserved.message, extensions: errorExtensions }],
        extensions: { cost: reserved.cost },
      });
    }

    const ctx = createAdminGraphqlCtx(db, orgId, credential, deps.runtime, c, deps.orderStatus, deps.bulkSigning);
    const result = await execute({
      schema,
      document,
      variableValues: variables,
      operationName,
      contextValue: ctx,
      fieldResolver: adminFieldResolver,
    });

    // A query stopped for what its lists returned is charged what it asked for: the work was done.
    const overCount = listValuesError(ctx, MAX_LIST_VALUES.admin, document, operationName, "Idempotency-Key");
    const actualCost = overCount ? requestedCost : actualCostOf(schema, document, operationName, result.data as Record<string, unknown> | null | undefined, requestedCost);
    const cost = throttle.finish(bucketKey, requestedCost, actualCost);
    const safe = overCount ? { errors: [overCount] } : safeGraphqlResult(result);
    const extensions: Record<string, unknown> = {
      cost,
      ...(ctx.governanceEvents.length ? { governance: ctx.governanceEvents } : {}),
    };
    // The same response-size cap as the Storefront API (src/http/query-budget.ts). Shopify documents none for the Admin API either.
    const tooLarge = responseSizeError(safe, document, operationName, "Idempotency-Key");
    return c.json(tooLarge ? { errors: [tooLarge], extensions } : { ...safe, extensions });
  });

  return app;
}
