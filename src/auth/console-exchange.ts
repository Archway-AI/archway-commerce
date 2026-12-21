import { randomUUID } from "node:crypto";
import { eq, and, isNull } from "drizzle-orm";
import type { Hono } from "hono";
import { uuid } from "../admin/input.ts";
import { clientOf, trustedProxy } from "../customer/http.ts";
import type { Db } from "../db/client.ts";
import { consoleBinding } from "../db/preorg.ts";
import { shops } from "../db/schema.ts";
import { respond } from "../governance/http.ts";
import type { Governance } from "../governance/port.ts";
import { governed } from "../governance/run.ts";
import { respondError } from "../http/errors.ts";
import { makeLimiter } from "../orders/rate-limit.ts";
import { hasConsoleBindings } from "./console-bindings.ts";
import { consoleMint } from "./console-mint.ts";
import { bearerToken, commerceRole, CONSOLE_ID, consoleVerifierSettings, jwksKeySource, verifyConsoleAccessToken } from "./console-oidc.ts";

function configuration(env: NodeJS.ProcessEnv) {
  const verifier = consoleVerifierSettings({
    issuer: env.ARCHWAY_CONSOLE_OIDC_ISSUER,
    audience: env.ARCHWAY_CONSOLE_OIDC_AUDIENCE,
    jwksUrl: env.ARCHWAY_CONSOLE_OIDC_JWKS_URL,
  }, env);
  return { ...verifier, keys: jwksKeySource(verifier.jwksUrl) };
}

/** The static ARCHWAY_CONSOLE_OIDC_STORE_BINDINGS_JSON. Parsed only for a pair the database has never bound, so a bad value never refuses a database-bound shop. */
function staticBindings(env: NodeJS.ProcessEnv) {
  const rows: unknown = JSON.parse(env.ARCHWAY_CONSOLE_OIDC_STORE_BINDINGS_JSON || "[]");
  if (!Array.isArray(rows)) throw new Error("Invalid Console store bindings");
  const seen = new Set<string>();
  return rows.map(row => {
    const { consoleOrgId: orgId, consoleStoreId: storeId, shopOrgId } = row ?? {};
    const pair = JSON.stringify([orgId, storeId]);
    if (typeof orgId !== "string" || !CONSOLE_ID.test(orgId) || typeof storeId !== "string" || !CONSOLE_ID.test(storeId) || seen.has(pair)) {
      throw new Error("Invalid or ambiguous Console store binding");
    }
    seen.add(pair);
    return { orgId, storeId, shopOrgId: uuid(shopOrgId, "shopOrgId") };
  });
}

export function registerConsoleExchange(app: Hono, db: Db, gov: Governance, env: NodeJS.ProcessEnv) {
  const enabled = env.ARCHWAY_CONSOLE_OIDC_ENABLED === "true";
  let config: ReturnType<typeof configuration> | undefined;
  let bindings: ReturnType<typeof staticBindings> | undefined;
  const addresses = makeLimiter({ name: "console-exchange-ip", max: 60, windowMs: 60_000 }, env);
  const subjects = makeLimiter({ name: "console-exchange-sub", max: 10, windowMs: 60_000 }, env);
  const trust = trustedProxy(env);
  app.post("/admin/v1/session/console-exchange", async c => {
    c.header("cache-control", "no-store");
    if (!enabled) return c.notFound();
    const ip = clientOf(c, trust);
    const wait = ip && await addresses.consume(ip);
    if (wait) return c.json({ error: "Too many attempts" }, 429, { "retry-after": String(wait) });
    const token = bearerToken(c.req.raw);
    if (!token || token.startsWith("cmplat_")) return c.json({ error: "Console access token required" }, 401);
    try {
      config ??= configuration(env);
    } catch {
      return c.json({ error: "Console exchange is misconfigured" }, 503);
    }
    // The store binding is decided below, from the database before the static configuration, so the verifier checks the token alone.
    const verified = await verifyConsoleAccessToken(token, { ...config, bindings: null }, config.keys);
    if (!verified.ok) return c.json({ error: verified.error }, verified.status);
    const { identity, expiresAt } = verified;
    if (expiresAt * 1000 <= Date.now()) return c.json({ error: "Console token has expired" }, 401);
    const retry = await subjects.consume(identity.subject);
    if (retry) return c.json({ error: "Too many attempts" }, 429, { "retry-after": String(retry) });
    // A pair bound in the database (db/0849) decides alone: a revoked binding or a disabled shop is refused, never sent on to the static
    // configuration, which may still name the pair. Only a pair the database has never bound falls back to ARCHWAY_CONSOLE_OIDC_STORE_BINDINGS_JSON.
    const bound = await consoleBinding(db, identity.orgId, identity.storeId);
    if (bound && bound.status !== "active") return c.json({ error: "Console store unavailable" }, 403);
    let orgId = bound?.orgId;
    if (!orgId) {
      try {
        bindings ??= staticBindings(env);
      } catch {
        return c.json({ error: "Console exchange is misconfigured" }, 503);
      }
      orgId = bindings.find(b => b.orgId === identity.orgId && b.storeId === identity.storeId)?.shopOrgId;
    }
    if (!orgId) return c.json({ error: "This Console store is not bound to this Commerce deployment." }, 403);
    // A shop the database has ever bound takes no sign-in from the static configuration, through any pair (hasConsoleBindings).
    if (!bound && await hasConsoleBindings(db, orgId)) return c.json({ error: "Console store unavailable" }, 403);
    const [active] = await db.select({ id: shops.orgId }).from(shops).where(and(eq(shops.orgId, orgId), isNull(shops.disabledAt)));
    if (!active) return c.json({ error: "Console store unavailable" }, 403);

    // Console has owner authority only to issue this session. The key receives the mapped role.
    const action = "cm.session.console_exchange";
    const actor = { orgId, kind: "person", id: "console:" + identity.subject, display: "Console", role: "owner" } as const;
    const executors = { [action]: consoleMint({ identity, issuer: config.issuer, orgId, expiresAt, bound: !!bound }) };
    try {
      const out = await governed({ db, gov, executors }, {
        action, actor, params: { role: commerceRole(identity) }, idempotencyKey: randomUUID(),
      });
      if (out.kind !== "executed") return c.json({ error: "Console session was not authorized" }, 403);
      return respond(c, out);
    } catch (error) {
      const response = respondError(c, error);
      if (response) return response;
      throw error;
    }
  });
}
