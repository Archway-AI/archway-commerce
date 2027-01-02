// Native Archway Action Ledger (`war_v1`) governance adapter.
//
// Action Ledger owns policy evaluation, spend caps, kill switches, human approvals
// (Cockpit / Slack), single-use `war_v1` execution warrants, and hash-chained receipts.
// Commerce keeps its own database, provider credentials, and executors (`executor: "commerce"`).
//
// Endpoints:
//   POST /v1/actions?dryRun=true    preview without side effects
//   POST /v1/actions                propose with Idempotency-Key -> approved (+ war_v1), pending_approval, or denied
//   GET  /v1/actions/:id            poll pending requests for Cockpit/Slack decisions and recover warrants
//   POST /v1/actions/:id/complete   consume single-use war_v1 warrant and record succeeded | failed | unknown
//
// Fail closed: any transport error, timeout, 401/429/5xx, malformed JSON, digest mismatch, or
// invalid/expired war_v1 warrant refuses execution and never falls back to standalone rules.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { withTx } from "../db/client.ts";
import { govRequests } from "../db/schema.ts";
import { logger } from "../ops/log.ts";
import { ACTIONS, currencyOfParams, isAction, isOwnerOnly } from "./actions.ts";
import { paramsDigest } from "./canonical.ts";
import {
  appendReceipt,
  countRequests,
  expireDue,
  findByKey,
  insertRequest,
  listRequests,
  recordDecision,
  recordDenied,
  requireRequest,
  toRequest,
} from "./ledger.ts";
import { orgBound } from "./org-bound.ts";
import { deliverDue, reportOutcome } from "./outcome-outbox.ts";
import type { SendFailure } from "./outcome-outbox.ts";
import { affectedActions } from "./policy.ts";
import { GovernanceError, isUnknownOutcome, principalIdOf } from "./port.ts";
import type { Actor, Decision, Governance, GovRequest, Outcome, Params } from "./port.ts";

export type ActionLedgerConfig = {
  /** Action Ledger origin, such as `https://ledger.archwayai.com`. */
  url: string;
  /** Action Ledger agent API key (`al_...`). Never logged. */
  apiKey: string;
  /** Optional active HMAC-SHA256 secret (>= 32 UTF-8 bytes) for offline `war_v1` verification. */
  warrantSecret?: string;
  /** Optional previous HMAC-SHA256 secrets accepted during key rotation (each >= 32 UTF-8 bytes). */
  warrantPreviousSecrets?: readonly string[];
  /** HTTP request timeout in milliseconds (default 5000). */
  timeoutMs?: number;
};

export type WarrantClaims = {
  readonly warrantId: string;
  readonly actionId: string;
  readonly orgId: string;
  readonly agentId: string;
  readonly action: string;
  readonly payloadSha256: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
};

export type WarrantVerifyResult =
  | { readonly ok: true; readonly claims: WarrantClaims; readonly keyIndex: number }
  | { readonly ok: false; readonly reason: string };

export type ActionLedgerRisk = "low" | "standard" | "high" | "critical";

export type ActionLedgerProposal = {
  readonly action: string;
  readonly target: string;
  readonly input: Record<string, unknown>;
  readonly risk: ActionLedgerRisk;
  readonly amountCents?: number;
  readonly currency?: string;
  readonly summary: string;
  readonly requireApproval?: true;
};

export const ACTION_PAYLOAD_DIGEST_DOMAIN = "action_ledger.action_payload.v1";
export const MIN_WARRANT_SECRET_BYTES = 32;
export const DEFAULT_ACTION_LEDGER_TIMEOUT_MS = 5_000;
export const MIN_ACTION_LEDGER_TIMEOUT_MS = 100;
export const MAX_ACTION_LEDGER_TIMEOUT_MS = 120_000;

const WARRANT_PREFIX = "war_v1";
const DIGEST_RE = /^[0-9a-f]{64}$/;
const NUL_BYTE = Buffer.from([0x00]);
const CANONICAL_MAX_DEPTH = 64;
const MAX_ACTION_LEDGER_AMOUNT = 100_000_000_00;
const MAX_TARGET_LEN = 256;
const MAX_SUMMARY_LEN = 280;
const MAX_WARRANT_CACHE_SIZE = 10_000;

type Json = Record<string, unknown>;

const TARGET_PARAM_KEYS: readonly (readonly [key: string, prefix: string])[] = [
  ["orderId", "order"],
  ["returnId", "return"],
  ["productId", "product"],
  ["variantId", "variant"],
  ["customerId", "customer"],
  ["draftOrderId", "draft_order"],
  ["operationId", "operation"],
  ["subscriptionContractId", "subscription"],
  ["idOrNumber", "order"],
  ["id", "resource"],
  ["handle", "handle"],
  ["slug", "slug"],
  ["name", "name"],
];

const compareUtf16 = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function serializeCanonical(value: unknown, depth: number, ancestors: object[]): string {
  switch (typeof value) {
    case "string": {
      if (!value.isWellFormed()) {
        throw new RangeError("canonical JSON string contains a lone surrogate");
      }
      return JSON.stringify(value);
    }
    case "number": {
      if (!Number.isFinite(value)) throw new RangeError("canonical JSON number must be finite");
      if (Object.is(value, -0)) throw new RangeError("canonical JSON does not allow -0");
      if (Math.abs(value) > Number.MAX_SAFE_INTEGER) throw new RangeError("canonical JSON number outside safe range");
      return String(value);
    }
    case "boolean":
      return value ? "true" : "false";
    case "object":
      break;
    default:
      throw new RangeError(`unsupported canonical JSON type: ${typeof value}`);
  }
  if (value === null) return "null";
  const obj = value as object;
  if (ancestors.includes(obj)) throw new RangeError("cyclic value in canonical JSON");
  if (depth + 1 > CANONICAL_MAX_DEPTH) throw new RangeError("canonical JSON max depth exceeded");
  ancestors.push(obj);
  try {
    if (Array.isArray(obj)) {
      let out = "[";
      for (let i = 0; i < obj.length; i++) {
        if (i > 0) out += ",";
        out += serializeCanonical(obj[i], depth + 1, ancestors);
      }
      return `${out}]`;
    }
    const proto: unknown = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) {
      throw new RangeError("canonical JSON requires plain objects");
    }
    const rec = obj as Record<string, unknown>;
    const keys = Object.keys(rec).sort(compareUtf16);
    let out = "{";
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      if (i > 0) out += ",";
      out += `${serializeCanonical(k, depth + 1, ancestors)}:${serializeCanonical(rec[k], depth + 1, ancestors)}`;
    }
    return `${out}}`;
  } finally {
    ancestors.pop();
  }
}

/** RFC 8785 deterministic JSON serialization matching `@archwayai/action-ledger-core`. */
export function canonicalizeRfc8785(value: unknown): string {
  return serializeCanonical(value, 0, []);
}

/**
 * Computes the domain-separated Action Ledger payload digest:
 * `sha256(UTF-8("action_ledger.action_payload.v1") || 0x00 || UTF-8(RFC8785({ action, target, input, amountCents, currency })))`.
 */
export function actionPayloadDigest(payload: {
  action: string;
  target: string;
  input: Record<string, unknown>;
  amountCents?: number;
  currency?: string;
}): string {
  const canonical = canonicalizeRfc8785({
    action: payload.action,
    target: payload.target,
    input: payload.input,
    amountCents: payload.amountCents ?? null,
    currency: payload.currency ?? null,
  });
  return createHash("sha256")
    .update(ACTION_PAYLOAD_DIGEST_DOMAIN, "utf8")
    .update(NUL_BYTE)
    .update(canonical, "utf8")
    .digest("hex");
}

function assertSecretLength(secret: string, label: string): void {
  if (Buffer.byteLength(secret, "utf8") < MIN_WARRANT_SECRET_BYTES) {
    throw new RangeError(`${label} must be at least ${MIN_WARRANT_SECRET_BYTES} UTF-8 bytes`);
  }
}

function signWarrantBody(encodedPayload: string, secret: string): string {
  return createHmac("sha256", secret)
    .update(`${WARRANT_PREFIX}.${encodedPayload}`, "utf8")
    .digest("base64url");
}

/** Signs a `war_v1` execution warrant token matching `@archwayai/action-ledger-core`. */
export function signWarrantToken(claims: WarrantClaims, secret: string): string {
  assertSecretLength(secret, "warrant secret");
  if (!DIGEST_RE.test(claims.payloadSha256)) {
    throw new RangeError("warrant payloadSha256 must be 64 lowercase hex chars");
  }
  const encodedPayload = Buffer.from(canonicalizeRfc8785(claims), "utf8").toString("base64url");
  const signature = signWarrantBody(encodedPayload, secret);
  return `${WARRANT_PREFIX}.${encodedPayload}.${signature}`;
}

/**
 * Verifies a signed `war_v1` warrant offline against an ordered keyring `[active, ...previous]`
 * using constant-time HMAC-SHA256 checks, expiry validation, and exact action/digest bindings.
 */
export function verifyWarrantToken(
  token: string,
  secrets: readonly string[],
  opts: {
    now?: Date;
    expectedOrgId?: string;
    expectedActionId?: string;
    expectedAgentId?: string;
    expectedAction?: string;
    expectedPayloadSha256?: string;
  } = {},
): WarrantVerifyResult {
  if (secrets.length === 0) throw new RangeError("at least one warrant secret is required");
  for (let i = 0; i < secrets.length; i++) {
    assertSecretLength(secrets[i]!, i === 0 ? "warrant secret" : `previous warrant secret #${i}`);
  }
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== WARRANT_PREFIX) {
    return { ok: false, reason: "malformed_warrant" };
  }
  const [, encodedPayload, providedSig] = parts;
  if (!encodedPayload || !providedSig) {
    return { ok: false, reason: "malformed_warrant" };
  }

  const providedBuf = Buffer.from(providedSig, "utf8");
  let matchedKeyIndex = -1;
  for (let i = 0; i < secrets.length; i++) {
    const expectedBuf = Buffer.from(signWarrantBody(encodedPayload, secrets[i]!), "utf8");
    if (providedBuf.length === expectedBuf.length && timingSafeEqual(providedBuf, expectedBuf)) {
      matchedKeyIndex = i;
      break;
    }
  }
  if (matchedKeyIndex < 0) {
    return { ok: false, reason: "invalid_signature" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "invalid_payload_json" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "invalid_payload_shape" };
  }
  const raw = parsed as Record<string, unknown>;
  for (const key of [
    "warrantId",
    "actionId",
    "orgId",
    "agentId",
    "action",
    "payloadSha256",
    "issuedAt",
    "expiresAt",
  ] as const) {
    if (typeof raw[key] !== "string" || raw[key].length === 0) {
      return { ok: false, reason: `missing_${key}` };
    }
  }
  const claims = raw as unknown as WarrantClaims;
  if (!DIGEST_RE.test(claims.payloadSha256)) {
    return { ok: false, reason: "invalid_payload_sha256" };
  }

  const expMs = Date.parse(claims.expiresAt);
  if (Number.isNaN(expMs)) return { ok: false, reason: "invalid_expires_at" };
  if ((opts.now ?? new Date()).getTime() >= expMs) {
    return { ok: false, reason: "warrant_expired" };
  }

  if (opts.expectedOrgId !== undefined && claims.orgId !== opts.expectedOrgId) {
    return { ok: false, reason: "org_mismatch" };
  }
  if (opts.expectedActionId !== undefined && claims.actionId !== opts.expectedActionId) {
    return { ok: false, reason: "action_id_mismatch" };
  }
  if (opts.expectedAgentId !== undefined && claims.agentId !== opts.expectedAgentId) {
    return { ok: false, reason: "agent_id_mismatch" };
  }
  if (opts.expectedAction !== undefined && claims.action !== opts.expectedAction) {
    return { ok: false, reason: "action_mismatch" };
  }
  if (opts.expectedPayloadSha256 !== undefined && claims.payloadSha256 !== opts.expectedPayloadSha256) {
    return { ok: false, reason: "payload_digest_mismatch" };
  }

  return { ok: true, claims, keyIndex: matchedKeyIndex };
}

function sanitizeJsonValue(value: unknown): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Object.is(value, -0) ? 0 : value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : sanitizeJsonValue(item)));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) out[k] = sanitizeJsonValue(v);
    }
    return out;
  }
  return String(value);
}

function redactParamsForLedger(action: string, params: Params): Record<string, unknown> {
  if (action === "cm.shop.secret_set") {
    return sanitizeJsonValue({
      name: params.name,
      ...(params.destination === undefined ? {} : { destination: params.destination }),
    }) as Record<string, unknown>;
  }
  if (action === "cm.shipping.managed_wallet_add") {
    return sanitizeJsonValue({ priority: params.priority }) as Record<string, unknown>;
  }
  return sanitizeJsonValue(params) as Record<string, unknown>;
}

function deriveTarget(params: Params, orgId: string): string {
  for (const [key, prefix] of TARGET_PARAM_KEYS) {
    const v = params[key];
    if (typeof v === "string" && v.trim().length > 0) {
      return `${prefix}:${v.trim()}`.slice(0, MAX_TARGET_LEN);
    }
    if (typeof v === "number" && Number.isSafeInteger(v)) {
      return `${prefix}:${v}`.slice(0, MAX_TARGET_LEN);
    }
  }
  return `shop:${orgId}`.slice(0, MAX_TARGET_LEN);
}

function extractMinorAmount(params: Params): number | undefined {
  for (const key of ["amountMinor", "totalMinor", "owedMinor", "balanceMinor"] as const) {
    const raw = params[key];
    if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 && raw <= MAX_ACTION_LEDGER_AMOUNT) {
      return raw;
    }
  }
  return undefined;
}

/** Deterministic mapper from a Commerce governed write to an Action Ledger `POST /v1/actions` proposal. */
export function buildActionLedgerProposal(action: string, params: Params, actor: Actor): ActionLedgerProposal {
  const movesMoney = isAction(action) ? ACTIONS[action].movesMoney : false;
  const target = deriveTarget(params, actor.orgId);
  const amount = extractMinorAmount(params);
  const currency = currencyOfParams(params);
  const hasMoneyAmount = amount !== undefined && currency !== null;
  const requireApproval = actor.requireApproval === true || (isOwnerOnly(action) && actor.kind === "agent");
  const risk: ActionLedgerRisk = movesMoney || isOwnerOnly(action) ? "high" : "standard";
  const input: Record<string, unknown> = {
    orgId: actor.orgId,
    params: redactParamsForLedger(action, params),
    paramsSha256: paramsDigest(params),
    requester: {
      kind: actor.kind,
      id: actor.id,
      principalId: principalIdOf(actor),
      display: actor.display,
      role: actor.role,
      ...(actor.onBehalfOf ? { onBehalfOf: actor.onBehalfOf } : {}),
    },
  };
  const summary = `${actor.display} requested ${action} on ${target}`.slice(0, MAX_SUMMARY_LEN);
  return {
    action,
    target,
    input,
    risk,
    ...(hasMoneyAmount ? { amountCents: amount, currency } : {}),
    summary,
    ...(requireApproval ? { requireApproval: true as const } : {}),
  };
}

const unavailable = (why: string) =>
  new GovernanceError(503, "decider_unavailable", `Action Ledger could not be asked (${why}); nothing was allowed and nothing was done`);

class ActionLedgerRefusal extends GovernanceError {}

function classifyHttpError(status: number, json: Json): GovernanceError {
  const actionObj = isObject(json.action) ? json.action : null;
  const codeRaw =
    typeof json.code === "string" && json.code
      ? json.code
      : typeof actionObj?.policyReason === "string" && actionObj.policyReason
        ? actionObj.policyReason
        : "";
  const message = typeof json.message === "string" && json.message ? json.message : null;
  const make = (httpStatus: 400 | 403 | 404 | 409, fallback: string, Kind: typeof GovernanceError = GovernanceError) => {
    const code = (codeRaw || fallback).toLowerCase();
    return new Kind(httpStatus, code, message ?? `Action Ledger answered HTTP ${status} (${code})`);
  };
  if (status === 400 || status === 413) return make(400, status === 413 ? "payload_too_large" : "invalid_request");
  if (status === 403 || status === 422) return make(403, status === 422 ? "rejected" : "denied", ActionLedgerRefusal);
  if (status === 404) return make(404, "not_found");
  if (status === 409) return make(409, "conflict");
  return unavailable(`HTTP ${status}`);
}

const isObject = (v: unknown): v is Json => Boolean(v && typeof v === "object" && !Array.isArray(v));

function textField(v: unknown, name: string): string {
  if (typeof v !== "string" || !v.trim()) throw unavailable(`the reply had no ${name}`);
  return v.trim();
}

function extractProviderRef(outcome: Outcome): string | undefined {
  if (isUnknownOutcome(outcome) || !outcome.ok || !isObject(outcome.detail)) return undefined;
  const detail = outcome.detail;
  const body = isObject(detail.body) ? detail.body : detail;
  for (const key of ["providerRef", "providerRefundId", "refundId", "id"] as const) {
    const v = body[key];
    if (typeof v === "string" && v.trim()) return v.trim().slice(0, 256);
  }
  if (isObject(body.order) && typeof body.order.id === "string" && body.order.id.trim()) {
    return body.order.id.trim().slice(0, 256);
  }
  return undefined;
}

function buildCompleteBody(warrant: string, outcome: Outcome): Json {
  if (isUnknownOutcome(outcome)) {
    return {
      warrant,
      outcome: "unknown",
      errorCode: (outcome.code ?? "outcome_unknown").slice(0, 128),
      summary: outcome.reason.slice(0, 500),
    };
  }
  if (outcome.ok) {
    const providerRef = extractProviderRef(outcome);
    return {
      warrant,
      outcome: "succeeded",
      ...(providerRef ? { providerRef } : {}),
      summary: "Completed in Archway Commerce",
    };
  }
  return {
    warrant,
    outcome: "failed",
    ...(outcome.code ? { errorCode: outcome.code.slice(0, 128) } : {}),
    summary: outcome.error.slice(0, 500),
  };
}

function decisionMetaOf(actionObj: Json): { approverId: string; note?: string } {
  const decision = isObject(actionObj.decision) ? actionObj.decision : null;
  const approverId =
    typeof decision?.approverUserId === "string" && decision.approverUserId.trim()
      ? decision.approverUserId.trim()
      : "action_ledger";
  const noteParts = [
    typeof decision?.declineReason === "string" && decision.declineReason.trim() ? decision.declineReason.trim() : null,
    typeof decision?.note === "string" && decision.note.trim() ? decision.note.trim() : null,
  ].filter((x): x is string => Boolean(x));
  return { approverId, ...(noteParts.length ? { note: noteParts.join(": ").slice(0, 500) } : {}) };
}

function validateConfig(cfg: ActionLedgerConfig): { baseUrl: string; keys: readonly string[]; timeoutMs: number } {
  let parsed: URL;
  try {
    parsed = new URL(cfg.url);
  } catch {
    throw new Error("ACTION_LEDGER_URL must be a valid HTTP or HTTPS URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("ACTION_LEDGER_URL must use http or https");
  }
  if (!cfg.apiKey.trim()) throw new Error("ACTION_LEDGER_API_KEY must not be empty");
  const prev = (cfg.warrantPreviousSecrets ?? []).map((s) => s.trim()).filter(Boolean);
  const active = cfg.warrantSecret?.trim();
  if (prev.length > 0 && !active) {
    throw new Error("ACTION_LEDGER_WARRANT_PREVIOUS_SECRETS requires ACTION_LEDGER_WARRANT_SECRET");
  }
  const keys = active ? [active, ...prev] : [];
  for (let i = 0; i < keys.length; i++) {
    assertSecretLength(keys[i]!, i === 0 ? "ACTION_LEDGER_WARRANT_SECRET" : `ACTION_LEDGER_WARRANT_PREVIOUS_SECRETS[${i - 1}]`);
  }
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_ACTION_LEDGER_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < MIN_ACTION_LEDGER_TIMEOUT_MS || timeoutMs > MAX_ACTION_LEDGER_TIMEOUT_MS) {
    throw new Error(`ACTION_LEDGER_TIMEOUT_MS must be an integer between ${MIN_ACTION_LEDGER_TIMEOUT_MS} and ${MAX_ACTION_LEDGER_TIMEOUT_MS}`);
  }
  return { baseUrl: cfg.url.replace(/\/+$/, ""), keys, timeoutMs };
}

export function actionLedgerGovernance(
  db: Db,
  cfg: ActionLedgerConfig,
  opts: { now?: () => Date; fetch?: typeof fetch } = {},
): Governance {
  const { baseUrl, keys: verificationKeys, timeoutMs } = validateConfig(cfg);
  const now = opts.now ?? (() => new Date());
  const doFetch = opts.fetch ?? fetch;
  const warrantCache = new Map<string, string>();

  function cacheWarrant(actionId: string, token: string): void {
    warrantCache.delete(actionId);
    warrantCache.set(actionId, token);
    if (warrantCache.size > MAX_WARRANT_CACHE_SIZE) {
      const oldest = warrantCache.keys().next().value;
      if (oldest !== undefined) warrantCache.delete(oldest);
    }
  }

  async function call(
    method: "GET" | "POST",
    path: string,
    body?: Json,
    extraHeaders?: Record<string, string>,
  ): Promise<{ status: number; json: Json }> {
    let res: Response;
    try {
      res = await doFetch(`${baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${cfg.apiKey}`,
          ...(body ? { "content-type": "application/json" } : {}),
          ...extraHeaders,
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw unavailable(error instanceof Error && error.name === "TimeoutError" ? "no answer in time" : "the connection failed");
    }
    if (res.status >= 500 || res.status === 401 || res.status === 429) {
      throw unavailable(`HTTP ${res.status}`);
    }
    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      throw unavailable("the reply was not JSON");
    }
    if (!isObject(parsed)) throw unavailable("the reply was not an object");
    if (!res.ok) throw classifyHttpError(res.status, parsed);
    return { status: res.status, json: parsed };
  }

  function separately(action: string, params: Params): string | null {
    const others = affectedActions(action, params);
    if (!others.length) return null;
    if (action === "cm.product.bulk_edit") {
      return "Action Ledger approves price changes separately. Edit prices on the product page and omit them from the bulk edit.";
    }
    if (action === "cm.shop.secret_set") {
      return "Action Ledger approves these changes separately. Save the destination first, then set its credential.";
    }
    return `Action Ledger approves each action on its own, and this ${action} also does ${others.join(" and ")}: make that change with its own action, then commit the draft without it.`;
  }

  function verifyApprovedWarrant(
    actionObj: Json,
    warrantRaw: unknown,
    expected: { actionId: string; action: string; payloadSha256: string },
  ): void {
    const returnedDigest = typeof actionObj.payloadSha256 === "string" ? actionObj.payloadSha256 : null;
    if (returnedDigest !== expected.payloadSha256) {
      throw new GovernanceError(403, "payload_digest_mismatch", "Action Ledger returned a payloadSha256 that does not match the submitted action");
    }
    const warrant = typeof warrantRaw === "string" && warrantRaw.trim() ? warrantRaw.trim() : null;
    if (verificationKeys.length > 0) {
      if (!warrant) {
        throw new GovernanceError(403, "missing_warrant", "Action Ledger approved the action without a signed war_v1 warrant");
      }
      const expectedOrgId = typeof actionObj.orgId === "string" && actionObj.orgId.trim() ? actionObj.orgId.trim() : undefined;
      const verified = verifyWarrantToken(warrant, verificationKeys, {
        now: now(),
        expectedActionId: expected.actionId,
        expectedAction: expected.action,
        expectedPayloadSha256: expected.payloadSha256,
        ...(expectedOrgId ? { expectedOrgId } : {}),
      });
      if (!verified.ok) {
        throw new GovernanceError(403, verified.reason, `Action Ledger warrant verification failed (${verified.reason})`);
      }
    }
    if (warrant) cacheWarrant(expected.actionId, warrant);
  }

  async function preview(action: string, params: Params, actor: Actor): Promise<Decision> {
    const movesMoney = isAction(action) ? ACTIONS[action].movesMoney : false;
    const apart = separately(action, params);
    if (apart) return { decision: "deny", reason: apart, level: 0, movesMoney, code: "separate_approvals" };
    try {
      const proposal = buildActionLedgerProposal(action, params, actor);
      const expectedDigest = actionPayloadDigest(proposal);
      const { json } = await call("POST", "/v1/actions?dryRun=true", proposal);
      if (json.payloadSha256 !== undefined && json.payloadSha256 !== expectedDigest) {
        throw unavailable("the preview digest did not match the submitted payload");
      }
      const evaluation = isObject(json.evaluation) ? json.evaluation : null;
      if (!evaluation) throw unavailable("the preview reply had no evaluation");
      const rawDecision = textField(evaluation.decision, "evaluation.decision");
      const reason = typeof evaluation.reason === "string" && evaluation.reason ? evaluation.reason : rawDecision;
      if (rawDecision === "auto") {
        if (proposal.requireApproval) return { decision: "needs_approval", reason, level: 1, movesMoney };
        return { decision: "allow", reason, level: 2, movesMoney, approval: "policy" };
      }
      if (rawDecision === "require_approval") return { decision: "needs_approval", reason, level: 1, movesMoney };
      if (rawDecision === "deny") return { decision: "deny", reason, level: 0, movesMoney, code: reason.toLowerCase() };
      throw unavailable("the preview reply had an unknown decision");
    } catch (error) {
      if (!(error instanceof GovernanceError)) throw error;
      return { decision: "deny", reason: error.message, level: 0, movesMoney, code: error.code };
    }
  }

  async function submit(input: { action: string; params: Params; actor: Actor; idempotencyKey: string }): Promise<GovRequest> {
    const { action, params, actor, idempotencyKey } = input;
    const digest = paramsDigest(params);
    const replay = await findByKey(db, actor.orgId, idempotencyKey, action, digest);
    if (replay) return replay;
    const apart = separately(action, params);
    if (apart) throw new GovernanceError(409, "separate_approvals", apart);
    if (!isAction(action)) throw new GovernanceError(403, "unknown_action", `${action} is not a governed action`);

    const proposal = buildActionLedgerProposal(action, params, actor);
    const expectedPayloadSha256 = actionPayloadDigest(proposal);

    let json: Json;
    try {
      ({ json } = await call("POST", "/v1/actions", proposal, { "idempotency-key": idempotencyKey }));
    } catch (error) {
      if (error instanceof ActionLedgerRefusal) {
        await recordDenied(db, "action_ledger", actor.orgId, action, actor, digest, error.message, error.code);
      }
      throw error;
    }

    const actionObj = isObject(json.action) ? json.action : null;
    if (!actionObj) throw unavailable("the reply had no action object");
    const actionId = textField(actionObj.id, "action.id");
    const status = textField(actionObj.status, "action.status");
    const reason =
      typeof actionObj.policyReason === "string" && actionObj.policyReason.trim()
        ? actionObj.policyReason.trim()
        : status;

    if (status === "denied") {
      await recordDenied(db, "action_ledger", actor.orgId, action, actor, digest, reason, reason.toLowerCase());
      throw new GovernanceError(403, reason.toLowerCase(), `Action Ledger denied ${action} (${reason})`);
    }

    if (status === "pending_approval") {
      if (actionObj.payloadSha256 !== expectedPayloadSha256) {
        await recordDenied(db, "action_ledger", actor.orgId, action, actor, digest, "Action Ledger returned a mismatched payloadSha256", "payload_digest_mismatch");
        throw new GovernanceError(403, "payload_digest_mismatch", "Action Ledger returned a payloadSha256 that does not match the submitted action");
      }
      return insertRequest(db, "action_ledger", {
        orgId: actor.orgId,
        action,
        params,
        paramsSha256: digest,
        movesMoney: ACTIONS[action].movesMoney,
        level: 1,
        requester: actor,
        idempotencyKey,
        status: "pending",
        executor: "commerce",
        approval: null,
        reason,
        baseRequestId: actionId,
        now: now(),
      });
    }

    if (status === "approved") {
      if (proposal.requireApproval) {
        throw new GovernanceError(
          409,
          "approval_hold_unavailable",
          `Action Ledger did not hold ${action} for human approval as requested; Commerce did not run it`,
        );
      }
      try {
        verifyApprovedWarrant(actionObj, json.warrant, { actionId, action, payloadSha256: expectedPayloadSha256 });
      } catch (error) {
        if (error instanceof GovernanceError && error.status === 403) {
          await recordDenied(db, "action_ledger", actor.orgId, action, actor, digest, error.message, error.code);
        }
        throw error;
      }
      return insertRequest(db, "action_ledger", {
        orgId: actor.orgId,
        action,
        params,
        paramsSha256: digest,
        movesMoney: ACTIONS[action].movesMoney,
        level: 2,
        requester: actor,
        idempotencyKey,
        status: "approved",
        executor: "commerce",
        approval: "policy",
        reason,
        baseRequestId: actionId,
        now: now(),
      });
    }

    throw unavailable(`the reply had an unexpected action status (${status})`);
  }

  async function decide(orgId: string, requestId: string, approver: Actor): Promise<GovRequest> {
    if (approver.orgId !== orgId) throw new GovernanceError(403, "approver_wrong_org", "the approver belongs to another org");
    await expireDue(db, orgId, "action_ledger", now());
    const current = await requireRequest(db, orgId, requestId);
    if (current.status !== "pending") {
      throw new GovernanceError(409, current.status === "expired" ? "expired" : "already_decided", `the request is ${current.status}, not pending`);
    }
    throw new GovernanceError(
      403,
      "decided_in_action_ledger",
      "Pending Action Ledger approvals must be decided by an authenticated human in Action Ledger Cockpit or Slack, then refreshed via GET /approvals/:id",
    );
  }

  async function resolveWarrantForCompletion(actionId: string, outcome: Outcome): Promise<string | SendFailure> {
    const cached = warrantCache.get(actionId);
    if (cached) return cached;
    const { json } = await call("GET", `/v1/actions/${encodeURIComponent(actionId)}`);
    const actionObj = isObject(json.action) ? json.action : null;
    if (!actionObj) throw unavailable("the action lookup reply had no action object");
    const status = typeof actionObj.status === "string" ? actionObj.status : "";
    if (status === "succeeded" || status === "failed" || status === "reconciled") {
      return { kind: "already_settled", code: "already_settled", message: `Action Ledger action ${actionId} is already ${status}` };
    }
    if (status === "outcome_unknown" && isUnknownOutcome(outcome)) {
      return { kind: "already_settled", code: "already_settled", message: `Action Ledger action ${actionId} is already outcome_unknown` };
    }
    const warrant = typeof json.warrant === "string" && json.warrant.trim() ? json.warrant.trim() : null;
    if (!warrant) {
      return { kind: "refused", code: "warrant_unavailable", message: `Action Ledger returned no active warrant for ${actionId} (status: ${status || "unknown"})` };
    }
    if (verificationKeys.length > 0) {
      const expectedOrgId = typeof actionObj.orgId === "string" && actionObj.orgId.trim() ? actionObj.orgId.trim() : undefined;
      const verified = verifyWarrantToken(warrant, verificationKeys, {
        now: now(),
        expectedActionId: actionId,
        ...(expectedOrgId ? { expectedOrgId } : {}),
      });
      if (!verified.ok) {
        return { kind: "refused", code: verified.reason, message: `Action Ledger warrant invalid (${verified.reason})` };
      }
    }
    cacheWarrant(actionId, warrant);
    return warrant;
  }

  const failureOf = (error: unknown): SendFailure => {
    if (error instanceof GovernanceError && error.code === "decider_unavailable") {
      return { kind: "unavailable", code: error.code, message: error.message, error };
    }
    if (error instanceof GovernanceError && error.status === 400) {
      return { kind: "invalid", code: error.code, message: error.message, error };
    }
    if (error instanceof GovernanceError) {
      const already = error.code === "already_settled" || error.code === "warrant_already_consumed";
      return { kind: already ? "already_settled" : "refused", code: error.code, message: error.message, error };
    }
    return { kind: "unavailable", code: "send_failed", message: error instanceof Error ? error.message : String(error) };
  };

  async function send(actionId: string, outcome: Outcome): Promise<SendFailure | null> {
    try {
      const resolved = await resolveWarrantForCompletion(actionId, outcome);
      if (typeof resolved !== "string") return resolved;
      await call("POST", `/v1/actions/${encodeURIComponent(actionId)}/complete`, buildCompleteBody(resolved, outcome));
      warrantCache.delete(actionId);
      return null;
    } catch (error) {
      const failure = failureOf(error);
      if (failure.kind === "already_settled") warrantCache.delete(actionId);
      return failure;
    }
  }

  const report = (orgId: string, requestId: string, outcome: Outcome) =>
    reportOutcome(db, { orgId, requestId }, outcome, send, now, timeoutMs, "action_ledger");

  const deliverOutcomes = (deliverOpts: { orgId?: string; limit?: number } = {}) =>
    deliverDue(db, send, now, { ...deliverOpts, sendTimeoutMs: timeoutMs, mode: "action_ledger" });

  async function get(orgId: string, requestId: string): Promise<GovRequest> {
    await expireDue(db, orgId, "action_ledger", now());
    const current = await requireRequest(db, orgId, requestId);
    if (current.status !== "pending" || !current.baseRequestId) return current;

    let json: Json;
    try {
      ({ json } = await call("GET", `/v1/actions/${encodeURIComponent(current.baseRequestId)}`));
    } catch (error) {
      logger.warn("governance.action_ledger_refresh_failed", {
        orgId,
        requestId,
        reason: error instanceof Error ? error.message : String(error),
      });
      return current;
    }

    const actionObj = isObject(json.action) ? json.action : null;
    const status = typeof actionObj?.status === "string" ? actionObj.status : "";
    if (!actionObj || status === "pending_approval") return current;

    if (status === "expired") {
      return withTx(db, async (tx) => {
        const locked = await requireRequest(tx, orgId, requestId, true);
        if (locked.status !== "pending") return locked;
        const at = now();
        const [row] = await tx
          .update(govRequests)
          .set({ status: "expired", updatedAt: at })
          .where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, requestId)))
          .returning();
        const expired = toRequest(row);
        await appendReceipt(tx, {
          orgId: expired.orgId,
          requestId: expired.id,
          mode: "action_ledger",
          action: expired.action,
          event: "expired",
          requester: expired.requester,
          paramsSha256: expired.paramsSha256,
          detail: { actionLedgerId: current.baseRequestId },
        });
        return expired;
      }, { orgId });
    }

    if (status === "denied") {
      const { approverId, note } = decisionMetaOf(actionObj);
      return withTx(db, async (tx) => {
        const locked = await requireRequest(tx, orgId, requestId, true);
        if (locked.status !== "pending") return locked;
        return recordDecision(tx, "action_ledger", locked, {
          verdict: "reject",
          approver: { id: approverId },
          note,
          executor: "commerce",
          now: now(),
        });
      }, { orgId });
    }

    if (status === "approved") {
      const expectedPayloadSha256 = actionPayloadDigest(buildActionLedgerProposal(current.action, current.params, current.requester));
      verifyApprovedWarrant(actionObj, json.warrant, {
        actionId: current.baseRequestId,
        action: current.action,
        payloadSha256: expectedPayloadSha256,
      });
      const { approverId, note } = decisionMetaOf(actionObj);
      return withTx(db, async (tx) => {
        const locked = await requireRequest(tx, orgId, requestId, true);
        if (locked.status !== "pending") return locked;
        return recordDecision(tx, "action_ledger", locked, {
          verdict: "approve",
          approver: { id: approverId },
          note,
          executor: "commerce",
          now: now(),
        });
      }, { orgId });
    }

    return current;
  }

  return orgBound({
    mode: "action_ledger",
    preview,
    submit,
    decide,
    report,
    deliverOutcomes,
    get,
    list: async (orgId, status) => {
      await expireDue(db, orgId, "action_ledger", now());
      return listRequests(db, orgId, status);
    },
    count: (orgId, status) => countRequests(db, orgId, status, now()),
  });
}
