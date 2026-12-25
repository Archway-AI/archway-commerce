// Agentic Commerce Protocol (ACP 2026-04-17) HTTP routes:
//   GET  /.well-known/acp.json                          Discovery document (public, shopless)
//   POST /api/acp/checkout_sessions                     Create checkout session (201)
//   GET  /api/acp/checkout_sessions/:id                 Get checkout session (200)
//   POST /api/acp/checkout_sessions/:id                 Update checkout session (200)
//   POST /api/acp/checkout_sessions/:id/complete        Complete checkout session (200)
//   POST /api/acp/checkout_sessions/:id/cancel          Cancel checkout session (200 / 405)
//   POST /api/acp/agentic_commerce/delegate_payment     Test-mode delegated payment vault stub (201)
//
// Shop resolution: every /api/acp/* route resolves its shop through `resolveByStorefrontToken` using
// `Authorization: Bearer <storefront_token>` (or `X-Shopify-Storefront-Access-Token`).
import { createHash } from "node:crypto";
import { Hono } from "hono";
import type { Context } from "hono";
import { livemodeFor } from "../checkout/config.ts";
import type { CheckoutDeps } from "../checkout/config.ts";
import { agentSessionRef, ownsAgentCheckout, parseAgentCheckoutId, withAgentIdempotency } from "../checkout/agent.ts";
import type { AgentCheckoutDeps } from "../checkout/agent.ts";
import { clientOf } from "../customer/http.ts";
import type { Db } from "../db/client.ts";
import { bindOrg, orgScope } from "../db/org-scope.ts";
import { makeLimiter } from "../orders/rate-limit.ts";
import { agentAllowance } from "../checkout/agent-allowance.ts";
import { resolveByStorefrontToken } from "../shop/resolve.ts";
import { probeGuard } from "../ucp/cart.ts";
import type { ProbeLimits } from "../ucp/cart.ts";
import {
  ACP_SUPPORTED_VERSIONS, acpDiscovery, acpError, cancelAcpCheckout, completeAcpCheckout,
  createAcpCheckout, getAcpCheckout, updateAcpCheckout,
} from "./checkout.ts";
import type { AcpResponse, AcpVersion } from "./checkout.ts";
import { mintDelegatedPaymentToken } from "./delegated-payment.ts";
import { readBoundedText } from "../http/body.ts";

const MAX_BODY = 1_000_000;

export type AcpLimits = { perClient: number; perShop: number; windowMs: number; now?: () => number; probe?: ProbeLimits };
export const ACP_LIMITS: AcpLimits = { perClient: 300, perShop: 3000, windowMs: 60_000 };

function bearerTokenOf(c: Context): string | null {
  const auth = c.req.header("authorization");
  const m = /^Bearer\s+([^\s,]+)$/i.exec(auth ?? "");
  if (m) return m[1];
  return c.req.header("X-Shopify-Storefront-Access-Token") ?? c.req.header("Shopify-Storefront-Private-Token") ?? null;
}

function checkVersion(c: Context): AcpVersion | AcpResponse {
  const raw = c.req.header("API-Version")?.trim();
  if (!raw) {
    return acpError(400, "invalid_request", "missing_api_version", "API-Version header is required.", { supported_versions: [...ACP_SUPPORTED_VERSIONS] });
  }
  if (!(ACP_SUPPORTED_VERSIONS as readonly string[]).includes(raw)) {
    return acpError(400, "invalid_request", "unsupported_api_version", `Unsupported API-Version ${raw}.`, { supported_versions: [...ACP_SUPPORTED_VERSIONS] });
  }
  return raw as AcpVersion;
}

async function readJsonBody(c: Context, optional = false): Promise<{ ok: true; value: unknown } | { ok: false; response: AcpResponse }> {
  if (Number(c.req.header("content-length") ?? 0) > MAX_BODY) {
    return { ok: false, response: acpError(413, "invalid_request", "request_too_large", "Request body exceeds maximum size.") };
  }
  const text = await readBoundedText(c.req.raw, MAX_BODY);
  if (text === null) {
    return { ok: false, response: acpError(413, "invalid_request", "request_too_large", "Request body exceeds maximum size.") };
  }
  if (!text.trim()) {
    return optional ? { ok: true, value: {} } : { ok: false, response: acpError(400, "invalid_request", "invalid", "Request body is required.") };
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, response: acpError(400, "invalid_request", "invalid", "Request body is not valid JSON.") };
  }
}

export function acpRoutes(db: Db, checkout: CheckoutDeps, limits: AcpLimits = ACP_LIMITS, limiter = makeLimiter): Hono {
  const app = new Hono();
  app.use("*", orgScope());
  const perClient = limiter({ name: "acp-client", max: limits.perClient, windowMs: limits.windowMs, maxKeys: 10_000, now: limits.now });
  const perShop = limiter({ name: "acp-shop", max: limits.perShop, windowMs: limits.windowMs, now: limits.now });
  const probe = probeGuard(limits.probe, limits.now, limiter);

  const reply = (c: Context, res: AcpResponse, extraHeaders: Record<string, string> = {}) => {
    const reqId = c.req.header("Request-Id");
    if (reqId) c.header("Request-Id", reqId);
    for (const [k, v] of Object.entries(extraHeaders)) c.header(k, v);
    return c.json(res.body, res.status as 200);
  };

  async function authAndRate(c: Context): Promise<{ orgId: string; apiVersion: AcpVersion; deps: AgentCheckoutDeps } | Response> {
    // Always resolve the shop first through `resolveByStorefrontToken` so route-class isolation holds even on unauthenticated probes.
    const orgId = await resolveByStorefrontToken(db, bearerTokenOf(c));
    if (!orgId) return reply(c, acpError(401, "invalid_request", "unauthorized", "Valid Bearer storefront token is required."));
    bindOrg(orgId);
    // Settings > Agentic commerce > Agent checkout: off, an agent gets a 403 on every checkout route (the discovery document stays public).
    if (!(await agentAllowance(db, orgId)).acpEnabled) return c.json({ error: "agent_checkout_disabled" }, 403);
    const client = clientOf(c);
    const wait = Math.max(client ? await perClient.retryAfterSeconds(client) : 0, await perShop.retryAfterSeconds(orgId));
    if (wait) return reply(c, acpError(429, "invalid_request", "rate_limited", "Too many requests."), { "Retry-After": String(wait) });
    if (client) await perClient.fail(client);
    await perShop.fail(orgId);

    const ver = checkVersion(c);
    if (typeof ver !== "string") return reply(c, ver);

    const deps: AgentCheckoutDeps = {
      db,
      orgId,
      ctx: { orgId, db, country: null, language: null },
      checkout,
      publicUrl: checkout.publicUrl.replace(/\/+$/, ""),
      storefrontUrl: checkout.storefrontUrl.replace(/\/+$/, ""),
      probe,
    };
    return { orgId, apiVersion: ver, deps };
  }

  /** The checkout a delegate_payment allowance is for, when it names one by its capability id. */
  const delegatedCheckoutId = (body: unknown): string | null => {
    const id = (body as { allowance?: { checkout_session_id?: unknown } } | null)?.allowance?.checkout_session_id;
    return typeof id === "string" ? parseAgentCheckoutId(id.trim())?.id ?? null : null;
  };

  async function runIdempotentPost(
    c: Context,
    orgId: string,
    apiVersion: AcpVersion,
    scope: string,
    body: unknown,
    run: (key: string) => Promise<AcpResponse>,
    opts: { redactKey?: string; sealSecret?: boolean; checkoutId?: string | null; linkDeps?: AgentCheckoutDeps } = {},
  ): Promise<Response> {
    const key = c.req.header("Idempotency-Key")?.trim();
    if (!key || key.length > 255) {
      return reply(c, acpError(400, "invalid_request", "idempotency_key_required", "Idempotency-Key header (1 to 255 characters) is required on POST requests."), { "API-Version": apiVersion });
    }
    const idem = await withAgentIdempotency<Record<string, any>>(db, orgId, scope, key, body, async () => {
      const r = await run(key);
      return { httpStatus: r.status, body: r.body, transient: r.transient };
    }, { redactKey: opts.redactKey, sealSecret: opts.sealSecret ? key : undefined, checkoutId: opts.checkoutId, linkDeps: opts.linkDeps });
    if (idem.kind === "conflict") {
      return reply(c, acpError(422, "invalid_request", "idempotency_conflict", "Idempotency-Key was already used with a different request payload."), { "API-Version": apiVersion });
    }
    if (idem.kind === "in_flight") {
      return reply(c, acpError(409, "invalid_request", "idempotency_in_flight", "A request with this Idempotency-Key is currently in flight."), { "API-Version": apiVersion, "Retry-After": "2" });
    }
    const headers: Record<string, string> = { "API-Version": apiVersion };
    if (idem.httpStatus >= 200 && idem.httpStatus < 300) headers["Idempotency-Key"] = key;
    if (idem.kind === "replayed") headers["Idempotent-Replayed"] = "true";
    return reply(c, { status: idem.httpStatus, body: idem.body }, headers);
  }

  app.get("/.well-known/acp.json", (c) => c.json(acpDiscovery(checkout.publicUrl, { delegatedPayment: Boolean(checkout.acpTestVault) && checkout.stripeLivemode !== true }), 200, { "cache-control": "public, max-age=3600" }));

  app.post("/api/acp/checkout_sessions", async (c) => {
    const gate = await authAndRate(c);
    if (gate instanceof Response) return gate;
    const parsed = await readJsonBody(c);
    if (!parsed.ok) return reply(c, parsed.response, { "API-Version": gate.apiVersion });
    const profileHeader = c.req.header("ACP-Agent-Profile") ?? c.req.header("Agent-Profile") ?? c.req.header("X-Agent-Profile");
    // A replay is for the caller who made the create: the scope names the shop token and the agent profile, and the stored answer (which holds the
    // new session's capability) is sealed under the caller's own Idempotency-Key and request.
    const caller = createHash("sha256").update(`${bearerTokenOf(c) ?? ""}\n${profileHeader ?? ""}`).digest("hex").slice(0, 32);
    return runIdempotentPost(c, gate.orgId, gate.apiVersion, `acp:POST:/checkout_sessions:${caller}`, parsed.value, () =>
      createAcpCheckout(gate.deps, parsed.value, { apiVersion: gate.apiVersion, agentProfileHeader: profileHeader }), { sealSecret: true });
  });

  app.get("/api/acp/checkout_sessions/:id", async (c) => {
    const gate = await authAndRate(c);
    if (gate instanceof Response) return gate;
    return reply(c, await getAcpCheckout(gate.deps, c.req.param("id"), gate.apiVersion), { "API-Version": gate.apiVersion });
  });

  app.post("/api/acp/checkout_sessions/:id", async (c) => {
    const gate = await authAndRate(c);
    if (gate instanceof Response) return gate;
    const parsed = await readJsonBody(c);
    if (!parsed.ok) return reply(c, parsed.response, { "API-Version": gate.apiVersion });
    const id = c.req.param("id");
    if (!(await ownsAgentCheckout(gate.deps, id, "acp"))) return reply(c, acpError(404, "invalid_request", "not_found", "Checkout session not found."), { "API-Version": gate.apiVersion });
    return runIdempotentPost(c, gate.orgId, gate.apiVersion, `acp:POST:/checkout_sessions/${agentSessionRef(id)}`, parsed.value, () =>
      updateAcpCheckout(gate.deps, id, parsed.value, gate.apiVersion), { redactKey: parseAgentCheckoutId(id)?.key, linkDeps: gate.deps });
  });

  app.post("/api/acp/checkout_sessions/:id/complete", async (c) => {
    const gate = await authAndRate(c);
    if (gate instanceof Response) return gate;
    const parsed = await readJsonBody(c);
    if (!parsed.ok) return reply(c, parsed.response, { "API-Version": gate.apiVersion });
    const id = c.req.param("id");
    if (!(await ownsAgentCheckout(gate.deps, id, "acp"))) return reply(c, acpError(404, "invalid_request", "not_found", "Checkout session not found."), { "API-Version": gate.apiVersion });
    return runIdempotentPost(c, gate.orgId, gate.apiVersion, `acp:POST:/checkout_sessions/${agentSessionRef(id)}/complete`, parsed.value, (idempotencyKey) =>
      completeAcpCheckout(gate.deps, id, parsed.value, { apiVersion: gate.apiVersion, idempotencyKey }), { redactKey: parseAgentCheckoutId(id)?.key, linkDeps: gate.deps });
  });

  app.post("/api/acp/checkout_sessions/:id/cancel", async (c) => {
    const gate = await authAndRate(c);
    if (gate instanceof Response) return gate;
    const parsed = await readJsonBody(c, true);
    if (!parsed.ok) return reply(c, parsed.response, { "API-Version": gate.apiVersion });
    const id = c.req.param("id");
    if (!(await ownsAgentCheckout(gate.deps, id, "acp"))) return reply(c, acpError(404, "invalid_request", "not_found", "Checkout session not found."), { "API-Version": gate.apiVersion });
    return runIdempotentPost(c, gate.orgId, gate.apiVersion, `acp:POST:/checkout_sessions/${agentSessionRef(id)}/cancel`, parsed.value, () =>
      cancelAcpCheckout(gate.deps, id, gate.apiVersion), { redactKey: parseAgentCheckoutId(id)?.key, linkDeps: gate.deps });
  });

  app.post("/api/acp/agentic_commerce/delegate_payment", async (c) => {
    const gate = await authAndRate(c);
    if (gate instanceof Response) return gate;
    // The vault here is a test stand-in (src/acp/delegated-payment.ts). Without a configured test adapter it does not exist.
    if (!checkout.acpTestVault || livemodeFor(checkout, gate.orgId)) return reply(c, acpError(404, "invalid_request", "not_found", "Delegated payment is not available on this server."), { "API-Version": gate.apiVersion });
    const parsed = await readJsonBody(c);
    if (!parsed.ok) return reply(c, parsed.response, { "API-Version": gate.apiVersion });
    // The answer holds the vault token the caller needs back if its retry follows a lost response: it is sealed under the caller's own key and request.
    const caller = createHash("sha256").update(`${bearerTokenOf(c) ?? ""}\n${c.req.header("ACP-Agent-Profile") ?? ""}`).digest("hex").slice(0, 32);
    return runIdempotentPost(c, gate.orgId, gate.apiVersion, `acp:POST:/agentic_commerce/delegate_payment:${caller}`, parsed.value, async () => {
      const minted = await mintDelegatedPaymentToken(db, gate.orgId, parsed.value);
      if (!minted.ok) return acpError(minted.error.status, minted.error.type, minted.error.code, minted.error.message, minted.error.param ? { param: minted.error.param } : {});
      return { status: 201, body: minted.token };
    }, { sealSecret: true, checkoutId: delegatedCheckoutId(parsed.value) });
  });

  return app;
}
