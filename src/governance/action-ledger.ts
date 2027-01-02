// Native Archway Action Ledger (`war_v1`) governance adapter.
//
// Action Ledger owns policy evaluation, spend caps, kill switches, human approvals
// (Cockpit / Slack), single-use `war_v1` execution warrants, and hash-chained receipts.
// Commerce keeps its own database, provider credentials, and executors (`executor: "commerce"`).
//
// Endpoints:
//   POST /v1/actions?dryRun=true    preview without side effects
//   POST /v1/actions                propose with Idempotency-Key -> approved (+ war_v1), pending_approval, or denied
//   GET  /v1/actions/:id            poll pending requests, revalidate runnable approvals, and recover warrants
//   POST /v1/actions/:id/complete   consume single-use war_v1 warrant and record succeeded | failed | unknown
//   POST /v1/actions/:id/outcome    record delayed or reconciled outcomes after warrant consumption or expiry
//
// Fail closed: any transport error, timeout, 401/429/5xx, malformed JSON, digest mismatch, or
// invalid/expired war_v1 warrant refuses execution and never falls back to standalone rules.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { withTx } from "../db/client.ts";
import {
  checkouts,
  govRequests,
  orderEdits,
  orderEditSessions,
  orderPaymentSchedules,
  orders,
  paymentSnapshots,
  providerOperations,
  refunds,
  returns,
  shippingLabels,
  shops,
  subscriptionBillingAttempts,
  subscriptionContracts,
  subscriptionCycleCharges,
} from "../db/schema.ts";
import { CurrencyError } from "../money/currencies.ts";
import { minorAsNumber, negateMinor, subtractMinor, toMinor } from "../money/money.ts";
import { logger } from "../ops/log.ts";
import { paypalPostCaptureObservationSnapshotId, paypalRequestSnapshotId } from "../payments/paypal-adapter.ts";
import type { PaymentProviderId } from "../payments/port.ts";
import { parseOrderAuthorizationOpKey } from "../payments/reconciliation-contract.ts";
import { ACTIONS, actionDef, currencyOfParams, isAction, isOwnerOnly } from "./actions.ts";
import { paramsDigest } from "./canonical.ts";
import {
  appendReceipt,
  countRequests,
  expireDue,
  findByKey,
  insertRequest,
  isRunnable,
  listRequests,
  recordDecision,
  recordDenied,
  requireRequest,
  STALE_CLAIM_MS,
  toRequest,
} from "./ledger.ts";
import { orgBound } from "./org-bound.ts";
import { deliverDue, reportOutcome } from "./outcome-outbox.ts";
import type { SendFailure } from "./outcome-outbox.ts";
import { affectedActions } from "./policy.ts";
import { encodeActionLedgerRef, GovernanceError, isActionLedgerRef, isUnknownOutcome, parseActionLedgerRef, principalIdOf } from "./port.ts";
import type { Actor, Decision, Governance, GovRequest, Outcome, Params } from "./port.ts";

export { encodeActionLedgerRef, isActionLedgerRef, parseActionLedgerRef };

export type ActionLedgerConfig = {
  /** Action Ledger origin, such as `https://ledger.archwayai.com`. */
  url: string;
  /** Action Ledger agent API key (`al_...`). Never logged. */
  apiKey: string;
  /** Active HMAC-SHA256 secret (>= 32 UTF-8 bytes) for offline `war_v1` signature verification. Required unless `allowUnverifiedWarrants` is true. */
  warrantSecret?: string;
  /** Optional previous HMAC-SHA256 secrets accepted during key rotation (each >= 32 UTF-8 bytes). */
  warrantPreviousSecrets?: readonly string[];
  /** Explicit non-production opt-in to allow structure-only warrant checks when `warrantSecret` is omitted. */
  allowUnverifiedWarrants?: boolean;
  /** Optional pinned Action Ledger organization ID required on every action envelope and `war_v1` warrant. */
  expectedOrgId?: string;
  /** Optional pinned Action Ledger agent ID required on every action envelope and `war_v1` warrant. */
  expectedAgentId?: string;
  /** Optional single-shop Commerce org UUID bound to this deployment-level credential (refuses requests for other shops). */
  commerceOrgId?: string;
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
  readonly kid?: string;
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

export type MoneyImpactOverride = {
  readonly amountCents?: number;
  readonly currency?: string;
};

export const ACTION_PAYLOAD_DIGEST_DOMAIN = "action_ledger.action_payload.v1";
export const MIN_WARRANT_SECRET_BYTES = 32;
export const DEFAULT_ACTION_LEDGER_TIMEOUT_MS = 5_000;
export const MIN_ACTION_LEDGER_TIMEOUT_MS = 100;
export const MAX_ACTION_LEDGER_TIMEOUT_MS = 120_000;

const WARRANT_PREFIX = "war_v1";
const WARRANT_KID_RE = /^[\x21-\x7e]{1,128}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const CURRENCY_RE = /^[A-Za-z]{3}$/;
const NON_NEG_INT_STRING_RE = /^(?:0|[1-9]\d{0,10})$/;
const NUL_BYTE = Buffer.from([0x00]);
const CANONICAL_MAX_DEPTH = 64;
const MAX_ACTION_LEDGER_AMOUNT = 100_000_000_00;
const MAX_TARGET_LEN = 256;
const MAX_SUMMARY_LEN = 280;
const MAX_WARRANT_CACHE_SIZE = 10_000;
const RECONCILIATION_PROVIDERS = new Set<string>(["stripe", "braintree", "adyen", "nmi", "authorizenet", "paypal"]);
const OWNER_ONLY_AGENT_REASON =
  "Owner-only actions in action_ledger mode must be requested directly by a shop owner key, not an agent.";

/** Derives a shop-scoped Action Ledger `Idempotency-Key` so two shops sharing a key never collide remotely. */
export function remoteIdempotencyKey(orgId: string, idempotencyKey: string): string {
  const hash = createHash("sha256").update(`${orgId.toLowerCase()}\0${idempotencyKey}`, "utf8").digest("hex");
  return `cm_${hash}`;
}

type Json = Record<string, unknown>;

const TARGET_PARAM_KEYS: readonly (readonly [key: string, prefix: string])[] = [
  ["orderId", "order"],
  ["returnId", "return"],
  ["productId", "product"],
  ["variantId", "variant"],
  ["customerId", "customer"],
  ["draftOrderId", "draft_order"],
  ["operationId", "operation"],
  ["contractId", "subscription"],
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

/**
 * Parses `ACTION_LEDGER_WARRANT_PREVIOUS_SECRETS`: when the trimmed value starts with `[`,
 * parses a JSON array of non-empty strings (preserving commas inside secrets); otherwise splits on commas.
 */
export function parsePreviousWarrantSecrets(raw: string | undefined): string[] {
  const trimmed = raw?.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("ACTION_LEDGER_WARRANT_PREVIOUS_SECRETS starting with '[' must be a valid JSON array of non-empty strings");
    }
    if (!Array.isArray(parsed)) {
      throw new Error("ACTION_LEDGER_WARRANT_PREVIOUS_SECRETS JSON must be an array of non-empty strings");
    }
    const secrets: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string" || item.trim().length === 0) {
        throw new Error("ACTION_LEDGER_WARRANT_PREVIOUS_SECRETS JSON must contain only non-empty strings");
      }
      secrets.push(item);
    }
    return secrets;
  }
  return trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Signs a `war_v1` execution warrant token matching `@archwayai/action-ledger-core`. */
export function signWarrantToken(claims: WarrantClaims, secret: string): string {
  assertSecretLength(secret, "warrant secret");
  if (!DIGEST_RE.test(claims.payloadSha256)) {
    throw new RangeError("warrant payloadSha256 must be 64 lowercase hex chars");
  }
  if (claims.kid !== undefined && (typeof claims.kid !== "string" || !WARRANT_KID_RE.test(claims.kid))) {
    throw new RangeError("warrant kid must be 1 to 128 printable non-whitespace ASCII characters");
  }
  const canonicalClaims: Record<string, unknown> = {
    warrantId: claims.warrantId,
    actionId: claims.actionId,
    orgId: claims.orgId,
    agentId: claims.agentId,
    action: claims.action,
    payloadSha256: claims.payloadSha256,
    issuedAt: claims.issuedAt,
    expiresAt: claims.expiresAt,
    ...(claims.kid !== undefined ? { kid: claims.kid } : {}),
  };
  const encodedPayload = Buffer.from(canonicalizeRfc8785(canonicalClaims), "utf8").toString("base64url");
  const signature = signWarrantBody(encodedPayload, secret);
  return `${WARRANT_PREFIX}.${encodedPayload}.${signature}`;
}

type WarrantClaimExpectations = {
  now?: Date;
  expectedOrgId?: string;
  expectedActionId?: string;
  expectedAgentId?: string;
  expectedAction?: string;
  expectedPayloadSha256?: string;
};

function parseAndCheckWarrantClaims(
  encodedPayload: string,
  opts: WarrantClaimExpectations,
): { readonly ok: true; readonly claims: WarrantClaims } | { readonly ok: false; readonly reason: string } {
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
  if (raw.kid !== undefined && (typeof raw.kid !== "string" || !WARRANT_KID_RE.test(raw.kid))) {
    return { ok: false, reason: "invalid_kid" };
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

  return { ok: true, claims };
}

function validateWarrantStructure(token: string, opts: WarrantClaimExpectations): WarrantVerifyResult {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== WARRANT_PREFIX) {
    return { ok: false, reason: "malformed_warrant" };
  }
  const [, encodedPayload, providedSig] = parts;
  if (!encodedPayload || !providedSig) {
    return { ok: false, reason: "malformed_warrant" };
  }
  const checked = parseAndCheckWarrantClaims(encodedPayload, opts);
  return checked.ok ? { ok: true, claims: checked.claims, keyIndex: -1 } : checked;
}

/**
 * Checks whether an unverified `war_v1` token is structurally valid, bound to the exact expected
 * org/agent/action/digest, and already expired (`expiresAt <= now`). Used ONLY during cold-cache
 * outcome recovery after an authenticated `GET /v1/actions/:id` lookup already verified the action
 * envelope, so queued outcomes can still settle via `/outcome` after a retired signing key is removed.
 */
function isExpiredBoundWarrant(token: string, opts: WarrantClaimExpectations): boolean {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== WARRANT_PREFIX || !parts[1] || !parts[2]) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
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
    if (typeof raw[key] !== "string" || raw[key].length === 0) return false;
  }
  if (raw.kid !== undefined && (typeof raw.kid !== "string" || !WARRANT_KID_RE.test(raw.kid))) return false;
  const claims = raw as unknown as WarrantClaims;
  if (!DIGEST_RE.test(claims.payloadSha256)) return false;
  if (opts.expectedOrgId !== undefined && claims.orgId !== opts.expectedOrgId) return false;
  if (opts.expectedAgentId !== undefined && claims.agentId !== opts.expectedAgentId) return false;
  if (opts.expectedActionId !== undefined && claims.actionId !== opts.expectedActionId) return false;
  if (opts.expectedAction !== undefined && claims.action !== opts.expectedAction) return false;
  if (opts.expectedPayloadSha256 !== undefined && claims.payloadSha256 !== opts.expectedPayloadSha256) return false;
  const expMs = Date.parse(claims.expiresAt);
  return !Number.isNaN(expMs) && (opts.now ?? new Date()).getTime() >= expMs;
}

/**
 * Verifies a signed `war_v1` warrant offline against an ordered keyring `[active, ...previous]`
 * using constant-time HMAC-SHA256 checks, expiry validation, and exact action/digest bindings.
 */
export function verifyWarrantToken(
  token: string,
  secrets: readonly string[],
  opts: WarrantClaimExpectations = {},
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

  const checked = parseAndCheckWarrantClaims(encodedPayload, opts);
  return checked.ok ? { ok: true, claims: checked.claims, keyIndex: matchedKeyIndex } : checked;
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

const isObject = (v: unknown): v is Json => Boolean(v && typeof v === "object" && !Array.isArray(v));

function parseNonNegativeSafeInt(raw: unknown): number | undefined {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 0 && raw <= MAX_ACTION_LEDGER_AMOUNT ? raw : undefined;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!NON_NEG_INT_STRING_RE.test(trimmed)) return undefined;
    const parsed = JSON.parse(trimmed) as number;
    return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= MAX_ACTION_LEDGER_AMOUNT ? parsed : undefined;
  }
  return undefined;
}

function normalizeCurrency(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return CURRENCY_RE.test(trimmed) ? trimmed.toUpperCase() : undefined;
}

function extractTopLevelMoney(params: Params): { amount?: number; currency?: string } {
  let amount: number | undefined;
  for (const key of ["amountMinor", "initialMinor", "totalMinor", "owedMinor", "balanceMinor"] as const) {
    amount = parseNonNegativeSafeInt(params[key]);
    if (amount !== undefined) break;
  }
  const currency = currencyOfParams(params) ?? normalizeCurrency(params.currency);
  return { amount, currency };
}

/** Deterministic mapper from a Commerce governed write to an Action Ledger `POST /v1/actions` proposal. */
export function buildActionLedgerProposal(
  action: string,
  params: Params,
  actor: Actor,
  moneyOverride?: MoneyImpactOverride,
): ActionLedgerProposal {
  const movesMoney = isAction(action) ? ACTIONS[action].movesMoney : false;
  const target = deriveTarget(params, actor.orgId);
  const extracted = moneyOverride !== undefined ? {} : extractTopLevelMoney(params);
  const amount = moneyOverride !== undefined ? moneyOverride.amountCents : extracted.amount;
  const currency = moneyOverride !== undefined ? moneyOverride.currency : extracted.currency;
  const hasMoneyAmount = amount !== undefined && currency !== undefined;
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

function uuidParam(params: Params, keys: readonly string[]): string | null {
  for (const key of keys) {
    const v = params[key];
    if (typeof v === "string" && UUID_RE.test(v.trim())) return v.trim().toLowerCase();
  }
  return null;
}

async function shopCurrencyOf(db: Db, orgId: string): Promise<string | undefined> {
  const [shop] = await db.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId)).limit(1);
  return normalizeCurrency(shop?.currency);
}

async function orderMoneyOf(
  db: Db,
  orgId: string,
  orderId: string | null,
): Promise<{ currency?: string; authAmount?: number; totalAmount?: number }> {
  if (!orderId) return {};
  const [order] = await db
    .select({
      currency: orders.currency,
      authText: sql<string>`${orders.authorizedMinor}::text`,
      totalText: sql<string>`${orders.totalMinor}::text`,
    })
    .from(orders)
    .where(and(eq(orders.orgId, orgId), eq(orders.id, orderId)))
    .limit(1);
  if (!order) return {};
  return {
    currency: normalizeCurrency(order.currency),
    authAmount: parseNonNegativeSafeInt(order.authText),
    totalAmount: parseNonNegativeSafeInt(order.totalText),
  };
}

/**
 * Resolves trusted minor-unit amount and ISO-4217 currency per `movesMoney: true` action.
 * Never trusts unrelated fields inside `params.body`; fails closed (`null`) if either value cannot be established.
 */
async function resolveMoneyImpact(
  db: Db,
  orgId: string,
  action: string,
  params: Params,
): Promise<MoneyImpactOverride | null> {
  if (!isAction(action) || !ACTIONS[action].movesMoney) return {};

  switch (action) {
    case "cm.shipping_label.record_adjustment": {
      const labelId = uuidParam(params, ["id", "labelId"]);
      const rawDecimal = isObject(params.body) && typeof params.body.amount === "string" ? params.body.amount.trim() : null;
      if (!labelId || !rawDecimal) return null;
      const [label] = await db
        .select({ currency: shippingLabels.currency, status: shippingLabels.status })
        .from(shippingLabels)
        .where(and(eq(shippingLabels.orgId, orgId), eq(shippingLabels.id, labelId)))
        .limit(1);
      if (!label || (label.status !== "purchased" && label.status !== "purchased_unreadable")) return null;
      const labelCurrency = normalizeCurrency(label.currency);
      if (!labelCurrency) return null;
      try {
        const signed = toMinor(rawDecimal, labelCurrency);
        const magnitude = signed < 0n ? negateMinor(signed) : signed;
        const value = minorAsNumber(magnitude);
        if (value < 0 || value > MAX_ACTION_LEDGER_AMOUNT) return null;
        return { amountCents: value, currency: labelCurrency };
      } catch (error) {
        if (error instanceof CurrencyError || error instanceof RangeError) return null;
        throw error;
      }
    }

    case "cm.gift_card.issue": {
      if (!isObject(params.plan)) return null;
      const amount = parseNonNegativeSafeInt(params.plan.initialMinor);
      const currency = normalizeCurrency(params.plan.currency);
      return amount !== undefined && currency !== undefined ? { amountCents: amount, currency } : null;
    }

    case "cm.order.collect_balance": {
      const scheduleId = uuidParam(params, ["scheduleId"]);
      const orderId = uuidParam(params, ["orderId", "idOrNumber", "id"]);
      if (!scheduleId) return null;
      const [row] = await db
        .select({ valueText: sql<string>`${orderPaymentSchedules.amountMinor}::text`, currency: orderPaymentSchedules.currency })
        .from(orderPaymentSchedules)
        .where(
          and(
            eq(orderPaymentSchedules.orgId, orgId),
            eq(orderPaymentSchedules.id, scheduleId),
            ...(orderId ? [eq(orderPaymentSchedules.orderId, orderId)] : []),
            inArray(orderPaymentSchedules.status, ["pending", "overdue"]),
          ),
        )
        .limit(1);
      if (!row) return null;
      const amount = parseNonNegativeSafeInt(row.valueText);
      const currency = normalizeCurrency(row.currency);
      return amount !== undefined && currency !== undefined ? { amountCents: amount, currency } : null;
    }

    case "cm.order.mark_as_paid": {
      const amount = parseNonNegativeSafeInt(params.amountMinor);
      if (amount === undefined) return null;
      const order = await orderMoneyOf(db, orgId, uuidParam(params, ["id", "orderId", "idOrNumber"]));
      const currency = order.currency ?? (await shopCurrencyOf(db, orgId));
      return currency !== undefined ? { amountCents: amount, currency } : null;
    }

    case "cm.orders.capture":
    case "cm.orders.void": {
      const order = await orderMoneyOf(db, orgId, uuidParam(params, ["orderId", "idOrNumber", "id"]));
      const explicitAmount = action === "cm.orders.capture" ? parseNonNegativeSafeInt(params.amountMinor) : undefined;
      const fallbackAmount = order.authAmount !== undefined && order.authAmount > 0 ? order.authAmount : order.totalAmount;
      const amount = explicitAmount ?? fallbackAmount;
      const currency = order.currency ?? (await shopCurrencyOf(db, orgId));
      return amount !== undefined && currency !== undefined ? { amountCents: amount, currency } : null;
    }

    case "cm.order_edit.commit": {
      const amount = parseNonNegativeSafeInt(params.balanceMinor);
      if (amount === undefined) return null;
      const sessionId = uuidParam(params, ["id", "sessionId"]);
      let orderId: string | null = null;
      if (sessionId) {
        const [session] = await db
          .select({ orderId: orderEditSessions.orderId })
          .from(orderEditSessions)
          .where(and(eq(orderEditSessions.orgId, orgId), eq(orderEditSessions.id, sessionId)))
          .limit(1);
        orderId = session?.orderId ?? null;
      }
      const order = await orderMoneyOf(db, orgId, orderId);
      const currency = order.currency ?? (await shopCurrencyOf(db, orgId));
      return currency !== undefined ? { amountCents: amount, currency } : null;
    }

    case "cm.order_edit.send_payment_link":
    case "cm.order_edit.mark_paid": {
      const amount = parseNonNegativeSafeInt(params.owedMinor);
      if (amount === undefined) return null;
      const editId = uuidParam(params, ["id", "editId"]);
      let orderId: string | null = null;
      if (editId) {
        const [edit] = await db
          .select({ orderId: orderEdits.orderId })
          .from(orderEdits)
          .where(and(eq(orderEdits.orgId, orgId), eq(orderEdits.id, editId)))
          .limit(1);
        orderId = edit?.orderId ?? null;
      }
      const order = await orderMoneyOf(db, orgId, orderId);
      const currency = order.currency ?? (await shopCurrencyOf(db, orgId));
      return currency !== undefined ? { amountCents: amount, currency } : null;
    }

    case "cm.draft_order.complete": {
      const amount = parseNonNegativeSafeInt(params.totalMinor);
      if (amount === undefined) return null;
      const currency = currencyOfParams(params) ?? normalizeCurrency(params.currency) ?? (await shopCurrencyOf(db, orgId));
      return currency !== undefined ? { amountCents: amount, currency } : null;
    }

    case "cm.return.settle_exchange": {
      const amount = parseNonNegativeSafeInt(params.amountMinor);
      if (amount === undefined) return null;
      const returnId = uuidParam(params, ["returnId"]);
      let orderId: string | null = null;
      if (returnId) {
        const [ret] = await db
          .select({ orderId: returns.orderId })
          .from(returns)
          .where(and(eq(returns.orgId, orgId), eq(returns.id, returnId)))
          .limit(1);
        orderId = ret?.orderId ?? null;
      }
      const order = await orderMoneyOf(db, orgId, orderId);
      const currency = order.currency ?? (await shopCurrencyOf(db, orgId));
      return currency !== undefined ? { amountCents: amount, currency } : null;
    }

    case "cm.payment.refund": {
      const amount = parseNonNegativeSafeInt(params.amountMinor);
      if (amount === undefined) return null;
      let currency = currencyOfParams(params) ?? normalizeCurrency(params.currency);
      if (!currency) {
        let orderId = uuidParam(params, ["orderId", "idOrNumber", "id"]);
        const returnId = uuidParam(params, ["returnId"]);
        if (!orderId && returnId) {
          const [ret] = await db
            .select({ orderId: returns.orderId })
            .from(returns)
            .where(and(eq(returns.orgId, orgId), eq(returns.id, returnId)))
            .limit(1);
          orderId = ret?.orderId ?? null;
        }
        const order = await orderMoneyOf(db, orgId, orderId);
        currency = order.currency ?? (await shopCurrencyOf(db, orgId));
      }
      return currency !== undefined ? { amountCents: amount, currency } : null;
    }

    case "cm.customer.store_credit_credit":
    case "cm.customer.store_credit_debit": {
      const amount = parseNonNegativeSafeInt(params.amountMinor);
      const currency = currencyOfParams(params) ?? normalizeCurrency(params.currency);
      return amount !== undefined && currency !== undefined ? { amountCents: amount, currency } : null;
    }

    case "cm.gift_card.import": {
      if (!isObject(params.body) || params.body.kind !== "giftCard" || !isObject(params.body.data)) return null;
      const data = params.body.data;
      const initial = parseNonNegativeSafeInt(data.initialValueMinor);
      const balance = parseNonNegativeSafeInt(data.balanceMinor);
      const currency = normalizeCurrency(data.currency);
      if (initial === undefined || initial <= 0 || balance === undefined || balance > initial || !currency) return null;
      return { amountCents: initial, currency };
    }

    case "cm.subscription.billing_attempt_create": {
      const contractId = uuidParam(params, ["contractId"]);
      const cycleIndex =
        typeof params.cycleIndex === "number" && Number.isSafeInteger(params.cycleIndex) && params.cycleIndex >= 0
          ? params.cycleIndex
          : null;
      let invoiceTarget: { invoiceId: string; amountMinor: number; currency: string } | null = null;
      if (params.expectedInvoiceTarget !== undefined) {
        if (!isObject(params.expectedInvoiceTarget)) return null;
        const targetId =
          typeof params.expectedInvoiceTarget.invoiceId === "string" ? params.expectedInvoiceTarget.invoiceId.trim() : "";
        const targetAmount = parseNonNegativeSafeInt(params.expectedInvoiceTarget.amountMinor);
        const targetCurrency = normalizeCurrency(params.expectedInvoiceTarget.currency);
        if (!targetId || targetAmount === undefined || !targetCurrency) return null;
        invoiceTarget = { invoiceId: targetId, amountMinor: targetAmount, currency: targetCurrency };
      }
      const bulkInvoiceId =
        isObject(params.bulkTarget) && typeof params.bulkTarget.invoiceId === "string" && params.bulkTarget.invoiceId.trim()
          ? params.bulkTarget.invoiceId.trim()
          : null;
      if (invoiceTarget && bulkInvoiceId && invoiceTarget.invoiceId !== bulkInvoiceId) return null;
      if (!contractId || (cycleIndex === null && !invoiceTarget)) return null;
      const [contract] = await db
        .select({
          currency: subscriptionContracts.currency,
          billingRevision: subscriptionContracts.billingRevision,
          cyclesBilled: subscriptionContracts.cyclesBilled,
        })
        .from(subscriptionContracts)
        .where(and(eq(subscriptionContracts.orgId, orgId), eq(subscriptionContracts.id, contractId)))
        .limit(1);
      const contractCurrency = normalizeCurrency(contract?.currency);
      if (!contract || !contractCurrency) return null;

      const charge =
        cycleIndex !== null
          ? (
              await db
                .select({
                  id: subscriptionCycleCharges.id,
                  snapshotId: subscriptionCycleCharges.snapshotId,
                  billingRevision: subscriptionCycleCharges.billingRevision,
                  claimState: subscriptionCycleCharges.claimState,
                  stripeInvoiceId: subscriptionCycleCharges.stripeInvoiceId,
                })
                .from(subscriptionCycleCharges)
                .where(
                  and(
                    eq(subscriptionCycleCharges.orgId, orgId),
                    eq(subscriptionCycleCharges.contractId, contractId),
                    eq(subscriptionCycleCharges.cycleIndex, cycleIndex),
                  ),
                )
                .limit(1)
            )[0]
          : undefined;

      if (charge?.snapshotId) {
        if (invoiceTarget || bulkInvoiceId) return null;
        const paidPastCycle = charge.claimState === "paid" && cycleIndex !== null && cycleIndex < contract.cyclesBilled;
        let expectedTargetTotal: number | undefined;
        if (!paidPastCycle || params.mitTarget !== undefined) {
          if (!isObject(params.mitTarget)) return null;
          const mitTarget = params.mitTarget;
          const targetSnapshotId = typeof mitTarget.snapshotId === "string" ? mitTarget.snapshotId.trim() : "";
          const targetRevision =
            typeof mitTarget.billingRevision === "number" && Number.isSafeInteger(mitTarget.billingRevision)
              ? mitTarget.billingRevision
              : null;
          const targetTotal = parseNonNegativeSafeInt(mitTarget.totalMinor);
          const targetCurrency = normalizeCurrency(mitTarget.currency);
          if (
            targetSnapshotId !== charge.snapshotId ||
            targetRevision === null ||
            (!paidPastCycle && targetRevision !== contract.billingRevision) ||
            charge.billingRevision !== targetRevision ||
            targetTotal === undefined ||
            targetCurrency !== contractCurrency
          ) {
            return null;
          }
          expectedTargetTotal = targetTotal;
        }
        const [snapshot] = await db
          .select({ currency: paymentSnapshots.currency, money: paymentSnapshots.money })
          .from(paymentSnapshots)
          .where(and(eq(paymentSnapshots.orgId, orgId), eq(paymentSnapshots.id, charge.snapshotId)))
          .limit(1);
        if (!snapshot || !isObject(snapshot.money)) return null;
        const snapCurrency = normalizeCurrency(snapshot.currency);
        if (snapCurrency !== contractCurrency) return null;
        if (snapshot.money.contractId !== contractId || snapshot.money.cycleIndex !== cycleIndex) return null;
        const amount = parseNonNegativeSafeInt(snapshot.money.totalMinor);
        if (amount === undefined) return null;
        if (expectedTargetTotal !== undefined && amount !== expectedTargetTotal) return null;
        return { amountCents: amount, currency: snapCurrency };
      }

      // Stripe invoice retries MUST carry expectedInvoiceTarget so billCycle() verifies the live Stripe invoice balance & currency before payment.
      if (!invoiceTarget || invoiceTarget.currency !== contractCurrency) return null;
      if (charge && charge.stripeInvoiceId && charge.stripeInvoiceId !== invoiceTarget.invoiceId) {
        return null;
      }

      const [attempt] = await db
        .select({
          valueText: sql<string>`${subscriptionBillingAttempts.amountMinor}::text`,
          currency: subscriptionBillingAttempts.currency,
        })
        .from(subscriptionBillingAttempts)
        .where(
          and(
            eq(subscriptionBillingAttempts.orgId, orgId),
            eq(subscriptionBillingAttempts.contractId, contractId),
            eq(subscriptionBillingAttempts.stripeInvoiceId, invoiceTarget.invoiceId),
          ),
        )
        .orderBy(desc(subscriptionBillingAttempts.attemptedAt), desc(subscriptionBillingAttempts.createdAt))
        .limit(1);
      if (!attempt) return null;
      const amount = parseNonNegativeSafeInt(attempt.valueText);
      const currency = normalizeCurrency(attempt.currency);
      return amount !== undefined && amount === invoiceTarget.amountMinor && currency === contractCurrency
        ? { amountCents: amount, currency }
        : null;
    }

    case "cm.payment.reconciliation_resolve": {
      const rawOpId = typeof params.operationId === "string" ? params.operationId.trim() : "";
      if (!rawOpId) return null;
      if (rawOpId.startsWith("rf_")) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(Buffer.from(rawOpId.slice(3), "base64url").toString("utf8"));
        } catch {
          return null;
        }
        const refundId = isObject(parsed) && typeof parsed.r === "string" && UUID_RE.test(parsed.r) ? parsed.r.toLowerCase() : null;
        if (!refundId) return null;
        const [row] = await db
          .select({ valueText: sql<string>`${refunds.amountMinor}::text`, currency: orders.currency })
          .from(refunds)
          .innerJoin(orders, and(eq(orders.orgId, refunds.orgId), eq(orders.id, refunds.orderId)))
          .where(and(eq(refunds.orgId, orgId), eq(refunds.id, refundId)))
          .limit(1);
        if (!row) return null;
        const amount = parseNonNegativeSafeInt(row.valueText);
        const currency = normalizeCurrency(row.currency);
        return amount !== undefined && currency !== undefined ? { amountCents: amount, currency } : null;
      }

      let op: typeof providerOperations.$inferSelect | undefined;
      if (rawOpId.startsWith("op_")) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(Buffer.from(rawOpId.slice(3), "base64url").toString("utf8"));
        } catch {
          return null;
        }
        if (
          !isObject(parsed) ||
          typeof parsed.p !== "string" ||
          !RECONCILIATION_PROVIDERS.has(parsed.p) ||
          typeof parsed.a !== "string" ||
          !UUID_RE.test(parsed.a) ||
          typeof parsed.m !== "string" ||
          !UUID_RE.test(parsed.m) ||
          typeof parsed.k !== "string" ||
          parsed.k.length === 0 ||
          parsed.k.length > 255
        ) {
          return null;
        }
        [op] = await db
          .select()
          .from(providerOperations)
          .where(
            and(
              eq(providerOperations.orgId, orgId),
              eq(providerOperations.paymentProvider, parsed.p as PaymentProviderId),
              eq(providerOperations.providerAccountId, parsed.a.toLowerCase()),
              eq(providerOperations.merchantAccountId, parsed.m.toLowerCase()),
              eq(providerOperations.operationKey, parsed.k),
            ),
          )
          .limit(1);
      } else {
        const matches = await db
          .select()
          .from(providerOperations)
          .where(and(eq(providerOperations.orgId, orgId), eq(providerOperations.operationKey, rawOpId)))
          .limit(2);
        if (matches.length !== 1) return null;
        op = matches[0];
      }
      if (!op) return null;

      let amount: number | undefined;
      let currency: string | undefined;
      let reqMoney: Json | undefined;
      let obsMoney: Json | undefined;

      const snapIds: string[] = [];
      if (/^[0-9a-f]{32}/i.test(op.requestDigest)) snapIds.push(paypalRequestSnapshotId(op.requestDigest));
      if (op.paymentProvider === "paypal") snapIds.push(paypalPostCaptureObservationSnapshotId(op.requestDigest));
      if (snapIds.length > 0) {
        const snaps = await db
          .select({ id: paymentSnapshots.id, money: paymentSnapshots.money })
          .from(paymentSnapshots)
          .where(and(eq(paymentSnapshots.orgId, orgId), inArray(paymentSnapshots.id, snapIds)));
        const byId = new Map(snaps.map((s) => [s.id.toLowerCase(), s.money]));
        if (/^[0-9a-f]{32}/i.test(op.requestDigest)) {
          const m = byId.get(paypalRequestSnapshotId(op.requestDigest).toLowerCase());
          if (isObject(m)) reqMoney = m;
        }
        if (op.paymentProvider === "paypal") {
          const m = byId.get(paypalPostCaptureObservationSnapshotId(op.requestDigest).toLowerCase());
          if (isObject(m)) obsMoney = m;
        }
      }

      const extractSnapshotMoney = (rec: Json | undefined) => {
        if (!rec) return;
        if (isObject(rec.amount)) {
          amount ??= parseNonNegativeSafeInt(rec.amount.minor);
          currency ??= normalizeCurrency(rec.amount.currency);
        }
        amount ??= parseNonNegativeSafeInt(rec.minor);
        currency ??= normalizeCurrency(rec.currency);
        if (isObject(rec.payment) && isObject(rec.payment.amount)) {
          amount ??= parseNonNegativeSafeInt(rec.payment.amount.minor);
          currency ??= normalizeCurrency(rec.payment.amount.currency);
        }
      };
      extractSnapshotMoney(reqMoney);
      extractSnapshotMoney(obsMoney);

      const parsedOrderAuth = parseOrderAuthorizationOpKey(op.operationKey);
      if (parsedOrderAuth) {
        amount ??= parseNonNegativeSafeInt(parsedOrderAuth.amountMinor.toString());
      }

      if (amount === undefined || currency === undefined) {
        const refundFilters = [];
        if (UUID_RE.test(op.operationKey)) refundFilters.push(eq(refunds.id, op.operationKey.toLowerCase()));
        if (op.remoteId) refundFilters.push(eq(refunds.providerRefundId, op.remoteId));
        if (refundFilters.length > 0) {
          const [linkedRefund] = await db
            .select({ valueText: sql<string>`${refunds.amountMinor}::text`, currency: orders.currency })
            .from(refunds)
            .innerJoin(orders, and(eq(orders.orgId, refunds.orgId), eq(orders.id, refunds.orderId)))
            .where(and(eq(refunds.orgId, orgId), or(...refundFilters)))
            .limit(1);
          if (linkedRefund) {
            amount ??= parseNonNegativeSafeInt(linkedRefund.valueText);
            currency ??= normalizeCurrency(linkedRefund.currency);
          }
        }
      }

      const reqOrderId =
        parsedOrderAuth?.orderId.toLowerCase() ??
        (typeof reqMoney?.orderId === "string" && UUID_RE.test(reqMoney.orderId) ? reqMoney.orderId.toLowerCase() : null);
      if (reqOrderId && (amount === undefined || currency === undefined)) {
        const order = await orderMoneyOf(db, orgId, reqOrderId);
        amount ??= order.totalAmount;
        currency ??= order.currency;
      }

      const reqCheckoutId =
        typeof reqMoney?.checkoutId === "string" && UUID_RE.test(reqMoney.checkoutId)
          ? reqMoney.checkoutId.toLowerCase()
          : typeof obsMoney?.checkoutId === "string" && UUID_RE.test(obsMoney.checkoutId)
            ? obsMoney.checkoutId.toLowerCase()
            : null;
      if (reqCheckoutId && (amount === undefined || currency === undefined)) {
        const [chk] = await db
          .select({
            totalMinor: checkouts.totalMinor,
            giftCardMinor: checkouts.giftCardMinor,
            currency: checkouts.currency,
          })
          .from(checkouts)
          .where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, reqCheckoutId)))
          .limit(1);
        if (chk) {
          currency ??= normalizeCurrency(chk.currency);
          if (amount === undefined && chk.totalMinor !== null) {
            const due = subtractMinor(chk.totalMinor, chk.giftCardMinor ?? 0n);
            if (due >= 0n) {
              const dueNum = minorAsNumber(due);
              if (Number.isSafeInteger(dueNum) && dueNum <= MAX_ACTION_LEDGER_AMOUNT) amount = dueNum;
            }
          }
        }
      }

      return amount !== undefined && currency !== undefined ? { amountCents: amount, currency } : null;
    }

    default:
      return null;
  }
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

function buildDelayedOutcomeBody(outcome: Outcome): Json {
  if (isUnknownOutcome(outcome)) {
    return {
      status: "unknown",
      errorCode: (outcome.code ?? "outcome_unknown").slice(0, 128),
      summary: outcome.reason.slice(0, 500),
    };
  }
  if (outcome.ok) {
    const providerRef = extractProviderRef(outcome);
    return {
      status: "succeeded",
      ...(providerRef ? { providerRef } : {}),
      summary: "Completed in Archway Commerce",
    };
  }
  return {
    status: "failed",
    ...(outcome.code ? { errorCode: outcome.code.slice(0, 128) } : {}),
    summary: outcome.error.slice(0, 500),
  };
}

function hasVerifiedHumanApproval(actionObj: Json): boolean {
  const decision = isObject(actionObj.decision) ? actionObj.decision : null;
  return (
    decision?.verdict === "approve" &&
    typeof decision.approverUserId === "string" &&
    decision.approverUserId.trim().length > 0
  );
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

function validateConfig(cfg: ActionLedgerConfig): {
  baseUrl: string;
  keys: readonly string[];
  timeoutMs: number;
  pinnedOrgId?: string;
  pinnedAgentId?: string;
  commerceOrgId?: string;
} {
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
  const prev = (cfg.warrantPreviousSecrets ?? []).filter((s) => s.trim().length > 0);
  const active = cfg.warrantSecret?.trim();
  if (prev.length > 0 && !active) {
    throw new Error("ACTION_LEDGER_WARRANT_PREVIOUS_SECRETS requires ACTION_LEDGER_WARRANT_SECRET");
  }
  if (!active && cfg.allowUnverifiedWarrants !== true) {
    throw new Error(
      "ACTION_LEDGER_WARRANT_SECRET is required when ARCHWAY_GOVERNANCE=action_ledger (set ACTION_LEDGER_ALLOW_UNVERIFIED_WARRANTS=1 only for local dev/testing)",
    );
  }
  const keys = active ? [active, ...prev] : [];
  for (let i = 0; i < keys.length; i++) {
    assertSecretLength(keys[i]!, i === 0 ? "ACTION_LEDGER_WARRANT_SECRET" : `ACTION_LEDGER_WARRANT_PREVIOUS_SECRETS[${i - 1}]`);
  }
  const pinnedOrgId = cfg.expectedOrgId?.trim() || undefined;
  const pinnedAgentId = cfg.expectedAgentId?.trim() || undefined;
  let commerceOrgId: string | undefined;
  if (cfg.commerceOrgId !== undefined && cfg.commerceOrgId.trim() !== "") {
    const normalized = cfg.commerceOrgId.trim().toLowerCase();
    if (!UUID_RE.test(normalized)) {
      throw new Error("ACTION_LEDGER_COMMERCE_ORG_ID must be a valid shop UUID");
    }
    commerceOrgId = normalized;
  }
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_ACTION_LEDGER_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < MIN_ACTION_LEDGER_TIMEOUT_MS || timeoutMs > MAX_ACTION_LEDGER_TIMEOUT_MS) {
    throw new Error(`ACTION_LEDGER_TIMEOUT_MS must be an integer between ${MIN_ACTION_LEDGER_TIMEOUT_MS} and ${MAX_ACTION_LEDGER_TIMEOUT_MS}`);
  }
  return { baseUrl: cfg.url.replace(/\/+$/, ""), keys, timeoutMs, pinnedOrgId, pinnedAgentId, commerceOrgId };
}

export function actionLedgerGovernance(
  db: Db,
  cfg: ActionLedgerConfig,
  opts: { now?: () => Date; fetch?: typeof fetch } = {},
): Governance {
  const { baseUrl, keys: verificationKeys, timeoutMs, pinnedOrgId, pinnedAgentId, commerceOrgId } = validateConfig(cfg);
  const now = opts.now ?? (() => new Date());
  const doFetch = opts.fetch ?? fetch;
  const warrantCache = new Map<string, string>();

  function assertCommerceOrgAllowed(orgId: string): void {
    if (commerceOrgId && orgId.toLowerCase() !== commerceOrgId) {
      throw new GovernanceError(
        403,
        "org_mismatch",
        `this deployment's Action Ledger credential is pinned to Commerce shop ${commerceOrgId}, not ${orgId}`,
      );
    }
  }

  function resolveExpectedIdentity(actionObj: Json): { expectedOrgId: string; expectedAgentId: string } {
    const returnedOrgId = textField(actionObj.orgId, "action.orgId");
    const returnedAgentId = textField(actionObj.agentId, "action.agentId");
    if (pinnedOrgId && returnedOrgId !== pinnedOrgId) {
      throw new GovernanceError(
        403,
        "org_mismatch",
        `Action Ledger returned orgId ${returnedOrgId}, expected pinned ${pinnedOrgId}`,
      );
    }
    if (pinnedAgentId && returnedAgentId !== pinnedAgentId) {
      throw new GovernanceError(
        403,
        "agent_id_mismatch",
        `Action Ledger returned agentId ${returnedAgentId}, expected pinned ${pinnedAgentId}`,
      );
    }
    return { expectedOrgId: pinnedOrgId ?? returnedOrgId, expectedAgentId: pinnedAgentId ?? returnedAgentId };
  }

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
    callTimeoutMs = timeoutMs,
  ): Promise<{ status: number; json: Json }> {
    if (callTimeoutMs <= 0) throw unavailable("no answer in time");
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
        signal: AbortSignal.timeout(callTimeoutMs),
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

  function verifyWarrant(token: string, expectations: WarrantClaimExpectations): WarrantVerifyResult {
    return verificationKeys.length > 0
      ? verifyWarrantToken(token, verificationKeys, expectations)
      : validateWarrantStructure(token, expectations);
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
    if (!warrant) {
      throw new GovernanceError(403, "missing_warrant", "Action Ledger approved the action without a war_v1 warrant");
    }
    const { expectedOrgId, expectedAgentId } = resolveExpectedIdentity(actionObj);
    const verified = verifyWarrant(warrant, {
      now: now(),
      expectedOrgId,
      expectedAgentId,
      expectedActionId: expected.actionId,
      expectedAction: expected.action,
      expectedPayloadSha256: expected.payloadSha256,
    });
    if (!verified.ok) {
      throw new GovernanceError(403, verified.reason, `Action Ledger warrant verification failed (${verified.reason})`);
    }
    cacheWarrant(expected.actionId, warrant);
  }

  async function markExpiredLocally(orgId: string, requestId: string, actionLedgerId: string): Promise<GovRequest> {
    return withTx(db, async (tx) => {
      const locked = await requireRequest(tx, orgId, requestId, true);
      if ((locked.status !== "pending" && locked.status !== "approved") || locked.claimedAt !== null) return locked;
      const at = now();
      const [row] = await tx
        .update(govRequests)
        .set({ status: "expired", updatedAt: at })
        .where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, requestId), isNull(govRequests.claimedAt)))
        .returning();
      if (!row) return locked;
      const expired = toRequest(row);
      await appendReceipt(tx, {
        orgId: expired.orgId,
        requestId: expired.id,
        mode: "action_ledger",
        action: expired.action,
        event: "expired",
        requester: expired.requester,
        paramsSha256: expired.paramsSha256,
        detail: { actionLedgerId },
      });
      return expired;
    }, { orgId });
  }

  function validateLookupEnvelope(
    actionObj: Json,
    expectedActionId: string,
    expectedPayloadSha256: string,
    expectedAction?: string,
  ): { expectedOrgId: string; expectedAgentId: string } {
    const identity = resolveExpectedIdentity(actionObj);
    if (actionObj.id !== expectedActionId) {
      throw new GovernanceError(
        403,
        "action_id_mismatch",
        `Action Ledger lookup returned mismatched action id for ${expectedActionId}`,
      );
    }
    if (actionObj.payloadSha256 !== expectedPayloadSha256) {
      throw new GovernanceError(
        403,
        "payload_digest_mismatch",
        `Action Ledger lookup payloadSha256 does not match persisted digest for ${expectedActionId}`,
      );
    }
    if (expectedAction !== undefined && actionObj.action !== expectedAction) {
      throw new GovernanceError(
        403,
        "action_mismatch",
        `Action Ledger lookup returned mismatched action for ${expectedActionId}`,
      );
    }
    return identity;
  }

  /**
   * Returns true when a claimed `approved` resumable request has no stored execution result and its claim
   * is old enough for `claimRequest()` to reclaim (using either PostgreSQL's `now()` or the adapter clock).
   * Preserves result replay (`executionResult !== null`) and `outcome_unknown` reconciliation without blocking.
   */
  async function isStaleReclaimableApproved(current: GovRequest): Promise<boolean> {
    if (current.status !== "approved" || current.claimedAt === null) return false;
    if (!actionDef(current.action).resumable) return false;
    const [state] = await db
      .select({
        hasResult: sql<boolean>`${govRequests.executionResult} is not null`,
        isDbStale: sql<boolean>`${govRequests.claimedAt} <= now() - ${`${STALE_CLAIM_MS} milliseconds`}::interval`,
      })
      .from(govRequests)
      .where(and(eq(govRequests.orgId, current.orgId), eq(govRequests.id, current.id)))
      .limit(1);
    if (!state || state.hasResult) return false;
    return opts.now ? now().getTime() - current.claimedAt.getTime() >= STALE_CLAIM_MS : state.isDbStale;
  }

  /**
   * Revalidates a runnable `approved` request live against Action Ledger before execution or stale-claim
   * takeover (on `get()` or `submit()` replay), ensuring standalone requests, revocations, or expired
   * warrants fail closed. For stale claims (`staleClaim: true`), refuses recovery without overwriting the
   * local status so already-performed effects or concurrent completions remain reconcilable.
   */
  async function revalidateRunnableApproved(current: GovRequest, opts: { staleClaim?: boolean } = {}): Promise<GovRequest> {
    const ref = parseActionLedgerRef(current.baseRequestId);
    if (!ref) {
      throw new GovernanceError(
        409,
        "not_authorized_by_action_ledger",
        `request ${current.id} was not authorized by Action Ledger and cannot execute in action_ledger mode`,
      );
    }
    const { actionId, payloadSha256: expectedPayloadSha256 } = ref;

    const { json } = await call("GET", `/v1/actions/${encodeURIComponent(actionId)}`);
    const actionObj = isObject(json.action) ? json.action : null;
    if (!actionObj) throw unavailable("the action lookup reply had no action object");
    validateLookupEnvelope(actionObj, actionId, expectedPayloadSha256, current.action);
    const status = typeof actionObj.status === "string" ? actionObj.status : "";
    if (status === "expired") {
      warrantCache.delete(actionId);
      if (opts.staleClaim) {
        throw new GovernanceError(409, "action_not_executable", `Action Ledger action ${actionId} expired before stale-claim recovery`);
      }
      return markExpiredLocally(current.orgId, current.id, actionId);
    }
    if (status === "denied") {
      warrantCache.delete(actionId);
      if (opts.staleClaim) {
        throw new GovernanceError(409, "action_not_executable", `Action Ledger action ${actionId} was denied before stale-claim recovery`);
      }
      const { approverId, note } = decisionMetaOf(actionObj);
      return withTx(db, async (tx) => {
        const locked = await requireRequest(tx, current.orgId, current.id, true);
        if (locked.status !== "approved" || locked.claimedAt !== null) return locked;
        return recordDecision(tx, "action_ledger", locked, {
          verdict: "reject",
          approver: { id: approverId },
          note,
          executor: "commerce",
          now: now(),
        });
      }, { orgId: current.orgId });
    }
    if (status !== "approved") {
      warrantCache.delete(actionId);
      if (opts.staleClaim) {
        throw new GovernanceError(409, "action_not_executable", `Action Ledger action ${actionId} is ${status || "unknown"}, not approved`);
      }
      const latest = await requireRequest(db, current.orgId, current.id);
      if (latest.claimedAt !== null || !isRunnable(latest.status)) return latest;
      throw new GovernanceError(409, "action_not_executable", `Action Ledger action ${actionId} is ${status || "unknown"}, not approved`);
    }
    const needsHuman = current.requester.requireApproval === true || (isOwnerOnly(current.action) && current.requester.kind === "agent");
    if (needsHuman && !hasVerifiedHumanApproval(actionObj)) {
      warrantCache.delete(actionId);
      throw new GovernanceError(
        409,
        "approval_hold_unavailable",
        `Action Ledger approved ${current.action} without a verified human decision; Commerce did not execute it`,
      );
    }
    try {
      verifyApprovedWarrant(actionObj, json.warrant, {
        actionId,
        action: current.action,
        payloadSha256: expectedPayloadSha256,
      });
    } catch (error) {
      warrantCache.delete(actionId);
      if (!opts.staleClaim && error instanceof GovernanceError && error.code === "warrant_expired") {
        return markExpiredLocally(current.orgId, current.id, actionId);
      }
      throw error;
    }
    return current;
  }

  async function preview(action: string, params: Params, actor: Actor): Promise<Decision> {
    const movesMoney = isAction(action) ? ACTIONS[action].movesMoney : false;
    try {
      assertCommerceOrgAllowed(actor.orgId);
      if (isOwnerOnly(action) && actor.kind === "agent") {
        return { decision: "deny", reason: OWNER_ONLY_AGENT_REASON, level: 0, movesMoney, code: "owner_only" };
      }
      const apart = separately(action, params);
      if (apart) return { decision: "deny", reason: apart, level: 0, movesMoney, code: "separate_approvals" };
      const money = await resolveMoneyImpact(db, actor.orgId, action, params);
      if (money === null) {
        return {
          decision: "deny",
          reason: `Action Ledger requires a known monetary amount and currency for ${action}`,
          level: 0,
          movesMoney,
          code: "money_amount_unavailable",
        };
      }
      const proposal = buildActionLedgerProposal(action, params, actor, money);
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
      if (error instanceof GovernanceError) {
        return { decision: "deny", reason: error.message, level: 0, movesMoney, code: error.code };
      }
      logger.warn("governance.action_ledger_preview_failed", {
        orgId: actor.orgId,
        action,
        reason: error instanceof Error ? error.message : String(error),
      });
      return {
        decision: "deny",
        reason: unavailable("money impact lookup failed").message,
        level: 0,
        movesMoney,
        code: "decider_unavailable",
      };
    }
  }

  async function guardRunnableReplay(existing: GovRequest): Promise<GovRequest> {
    if (!isRunnable(existing.status)) return existing;
    if (existing.status === "approved" && existing.claimedAt === null) {
      return revalidateRunnableApproved(existing);
    }
    if (await isStaleReclaimableApproved(existing)) {
      return revalidateRunnableApproved(existing, { staleClaim: true });
    }
    if (!parseActionLedgerRef(existing.baseRequestId)) {
      throw new GovernanceError(
        409,
        "not_authorized_by_action_ledger",
        `request ${existing.id} was not authorized by Action Ledger and cannot execute in action_ledger mode`,
      );
    }
    return existing;
  }

  async function submit(input: { action: string; params: Params; actor: Actor; idempotencyKey: string }): Promise<GovRequest> {
    const { action, params, actor, idempotencyKey } = input;
    assertCommerceOrgAllowed(actor.orgId);
    const digest = paramsDigest(params);
    const replay = await findByKey(db, actor.orgId, idempotencyKey, action, digest);
    if (replay) return guardRunnableReplay(replay);

    const apart = separately(action, params);
    if (apart) throw new GovernanceError(409, "separate_approvals", apart);
    if (!isAction(action)) throw new GovernanceError(403, "unknown_action", `${action} is not a governed action`);
    if (isOwnerOnly(action) && actor.kind === "agent") {
      await recordDenied(db, "action_ledger", actor.orgId, action, actor, digest, OWNER_ONLY_AGENT_REASON, "owner_only");
      throw new GovernanceError(403, "owner_only", OWNER_ONLY_AGENT_REASON);
    }

    const money = await resolveMoneyImpact(db, actor.orgId, action, params);
    if (money === null) {
      const reason = `Action Ledger requires a known monetary amount and currency for ${action}`;
      await recordDenied(db, "action_ledger", actor.orgId, action, actor, digest, reason, "money_amount_unavailable");
      throw new GovernanceError(403, "money_amount_unavailable", reason);
    }

    const proposal = buildActionLedgerProposal(action, params, actor, money);
    const expectedPayloadSha256 = actionPayloadDigest(proposal);

    let json: Json;
    try {
      ({ json } = await call("POST", "/v1/actions", proposal, {
        "idempotency-key": remoteIdempotencyKey(actor.orgId, idempotencyKey),
      }));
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

    let encodedRef: string;
    try {
      encodedRef = encodeActionLedgerRef(actionId, expectedPayloadSha256);
    } catch {
      throw unavailable("the reply had a malformed action.id");
    }

    const receiptDetail = {
      actionLedgerId: actionId,
      actionLedgerPayloadSha256: expectedPayloadSha256,
      ...(proposal.amountCents !== undefined && proposal.currency ? { amountCents: proposal.amountCents, currency: proposal.currency } : {}),
    };

    if (status === "pending_approval") {
      try {
        resolveExpectedIdentity(actionObj);
      } catch (error) {
        if (error instanceof GovernanceError && error.status === 403) {
          await recordDenied(db, "action_ledger", actor.orgId, action, actor, digest, error.message, error.code);
        }
        throw error;
      }
      if (actionObj.payloadSha256 !== expectedPayloadSha256) {
        await recordDenied(db, "action_ledger", actor.orgId, action, actor, digest, "Action Ledger returned a mismatched payloadSha256", "payload_digest_mismatch");
        throw new GovernanceError(403, "payload_digest_mismatch", "Action Ledger returned a payloadSha256 that does not match the submitted action");
      }
      const inserted = await insertRequest(db, "action_ledger", {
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
        baseRequestId: encodedRef,
        receiptDetail,
        now: now(),
      });
      return inserted.baseRequestId === encodedRef ? inserted : guardRunnableReplay(inserted);
    }

    if (status === "approved") {
      const hasHumanApproval = hasVerifiedHumanApproval(actionObj);
      if (proposal.requireApproval && !hasHumanApproval) {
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
      const decisionMeta = hasHumanApproval ? decisionMetaOf(actionObj) : null;
      const inserted = await insertRequest(db, "action_ledger", {
        orgId: actor.orgId,
        action,
        params,
        paramsSha256: digest,
        movesMoney: ACTIONS[action].movesMoney,
        level: hasHumanApproval ? 1 : 2,
        requester: actor,
        idempotencyKey,
        status: "approved",
        executor: "commerce",
        approval: hasHumanApproval ? "person" : "policy",
        approverId: decisionMeta?.approverId ?? null,
        note: decisionMeta?.note ?? null,
        reason,
        baseRequestId: encodedRef,
        receiptDetail,
        now: now(),
      });
      return inserted.baseRequestId === encodedRef ? inserted : guardRunnableReplay(inserted);
    }

    throw unavailable(`the reply had an unexpected action status (${status})`);
  }

  async function decide(orgId: string, requestId: string, approver: Actor): Promise<GovRequest> {
    assertCommerceOrgAllowed(orgId);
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

  async function send(baseRef: string, outcome: Outcome): Promise<SendFailure | null> {
    const parsedRef = parseActionLedgerRef(baseRef);
    if (!parsedRef) {
      return {
        kind: "refused",
        code: "not_authorized_by_action_ledger",
        message: "Outcome report does not carry a valid Action Ledger reference",
      };
    }
    const { actionId, payloadSha256: expectedPayloadSha256 } = parsedRef;
    const deadlineMs = Date.now() + timeoutMs;
    const remainingMs = () => deadlineMs - Date.now();
    const postDelayedOutcome = async () => {
      await call(
        "POST",
        `/v1/actions/${encodeURIComponent(actionId)}/outcome`,
        buildDelayedOutcomeBody(outcome),
        undefined,
        remainingMs(),
      );
      warrantCache.delete(actionId);
    };

    try {
      const cached = warrantCache.get(actionId);
      if (cached) {
        const checked = verifyWarrant(cached, {
          now: now(),
          ...(cfg.expectedOrgId ? { expectedOrgId: cfg.expectedOrgId } : {}),
          ...(cfg.expectedAgentId ? { expectedAgentId: cfg.expectedAgentId } : {}),
          expectedActionId: actionId,
          expectedPayloadSha256,
        });
        if (checked.ok) {
          try {
            await call(
              "POST",
              `/v1/actions/${encodeURIComponent(actionId)}/complete`,
              buildCompleteBody(cached, outcome),
              undefined,
              remainingMs(),
            );
            warrantCache.delete(actionId);
            return null;
          } catch (error) {
            const recoverableAfterConsume =
              error instanceof GovernanceError &&
              ((error.status === 409 &&
                (error.code === "warrant_already_consumed" ||
                  error.code === "action_not_executable" ||
                  error.code === "warrant_expired")) ||
                (error.status === 403 && error.code === "warrant_expired"));
            if (!recoverableAfterConsume) throw error;
            warrantCache.delete(actionId);
          }
        } else {
          warrantCache.delete(actionId);
        }
      }

      const { json } = await call("GET", `/v1/actions/${encodeURIComponent(actionId)}`, undefined, undefined, remainingMs());
      const actionObj = isObject(json.action) ? json.action : null;
      if (!actionObj) throw unavailable("the action lookup reply had no action object");

      const { expectedOrgId, expectedAgentId } = validateLookupEnvelope(actionObj, actionId, expectedPayloadSha256);

      const status = typeof actionObj.status === "string" ? actionObj.status : "";

      if (status === "succeeded" || status === "failed" || status === "reconciled") {
        warrantCache.delete(actionId);
        return { kind: "already_settled", code: "already_settled", message: `Action Ledger action ${actionId} is already ${status}` };
      }

      if (status === "outcome_unknown") {
        if (isUnknownOutcome(outcome)) {
          warrantCache.delete(actionId);
          return { kind: "already_settled", code: "already_settled", message: `Action Ledger action ${actionId} is already outcome_unknown` };
        }
        await postDelayedOutcome();
        return null;
      }

      if (status === "expired") {
        await postDelayedOutcome();
        return null;
      }

      if (status === "approved" || status === "executing") {
        const warrant = typeof json.warrant === "string" && json.warrant.trim() ? json.warrant.trim() : null;
        if (warrant) {
          const warrantOpts = {
            now: now(),
            expectedOrgId,
            expectedAgentId,
            expectedActionId: actionId,
            expectedPayloadSha256,
          };
          const verified = verifyWarrant(warrant, warrantOpts);
          if (verified.ok) {
            cacheWarrant(actionId, warrant);
            try {
              await call(
                "POST",
                `/v1/actions/${encodeURIComponent(actionId)}/complete`,
                buildCompleteBody(warrant, outcome),
                undefined,
                remainingMs(),
              );
              warrantCache.delete(actionId);
              return null;
            } catch (error) {
              const fallback =
                error instanceof GovernanceError &&
                ((error.status === 409 &&
                  (error.code === "warrant_already_consumed" ||
                    error.code === "action_not_executable" ||
                    error.code === "warrant_expired")) ||
                  (error.status === 403 && error.code === "warrant_expired"));
              if (!fallback) throw error;
              warrantCache.delete(actionId);
              await postDelayedOutcome();
              return null;
            }
          }
          if (
            verified.reason === "warrant_expired" ||
            (verified.reason === "invalid_signature" && isExpiredBoundWarrant(warrant, warrantOpts))
          ) {
            await postDelayedOutcome();
            return null;
          }
          return { kind: "refused", code: verified.reason, message: `Action Ledger warrant invalid (${verified.reason})` };
        }
        await postDelayedOutcome();
        return null;
      }

      return { kind: "refused", code: "action_not_executable", message: `Action Ledger action ${actionId} is ${status || "unknown"}` };
    } catch (error) {
      const failure = failureOf(error);
      if (failure.kind === "already_settled") warrantCache.delete(actionId);
      return failure;
    }
  }

  const report = (orgId: string, requestId: string, outcome: Outcome) => {
    assertCommerceOrgAllowed(orgId);
    return reportOutcome(db, { orgId, requestId }, outcome, send, now, timeoutMs, "action_ledger");
  };

  const deliverOutcomes = (deliverOpts: { orgId?: string; limit?: number } = {}) => {
    if (deliverOpts.orgId) assertCommerceOrgAllowed(deliverOpts.orgId);
    return deliverDue(db, send, now, {
      ...deliverOpts,
      ...(commerceOrgId && !deliverOpts.orgId ? { orgId: commerceOrgId } : {}),
      sendTimeoutMs: timeoutMs,
      mode: "action_ledger",
    });
  };

  async function get(orgId: string, requestId: string): Promise<GovRequest> {
    assertCommerceOrgAllowed(orgId);
    await expireDue(db, orgId, "action_ledger", now());
    const current = await requireRequest(db, orgId, requestId);

    if (current.status === "approved" && current.claimedAt === null) {
      return revalidateRunnableApproved(current);
    }

    if (await isStaleReclaimableApproved(current)) {
      return revalidateRunnableApproved(current, { staleClaim: true });
    }

    if (isRunnable(current.status)) {
      if (!parseActionLedgerRef(current.baseRequestId)) {
        throw new GovernanceError(
          409,
          "not_authorized_by_action_ledger",
          `request ${current.id} was not authorized by Action Ledger and cannot execute in action_ledger mode`,
        );
      }
      return current;
    }

    if (current.status !== "pending") return current;
    const pendingRef = parseActionLedgerRef(current.baseRequestId);
    if (!pendingRef) return current;
    const { actionId: pendingActionId, payloadSha256: expectedPayloadSha256 } = pendingRef;

    let json: Json;
    try {
      ({ json } = await call("GET", `/v1/actions/${encodeURIComponent(pendingActionId)}`));
    } catch (error) {
      logger.warn("governance.action_ledger_refresh_failed", {
        orgId,
        requestId,
        reason: error instanceof Error ? error.message : String(error),
      });
      return current;
    }

    const actionObj = isObject(json.action) ? json.action : null;
    if (!actionObj) return current;
    validateLookupEnvelope(actionObj, pendingActionId, expectedPayloadSha256, current.action);
    const status = typeof actionObj.status === "string" ? actionObj.status : "";
    if (status === "pending_approval") return current;

    if (status === "expired") {
      return markExpiredLocally(orgId, requestId, pendingActionId);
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
      const needsHuman = current.requester.requireApproval === true || (isOwnerOnly(current.action) && current.requester.kind === "agent");
      if (needsHuman && !hasVerifiedHumanApproval(actionObj)) {
        throw new GovernanceError(
          409,
          "approval_hold_unavailable",
          `Action Ledger approved ${current.action} without a verified human decision; Commerce did not promote it`,
        );
      }
      try {
        verifyApprovedWarrant(actionObj, json.warrant, {
          actionId: pendingActionId,
          action: current.action,
          payloadSha256: expectedPayloadSha256,
        });
      } catch (error) {
        if (error instanceof GovernanceError && error.code === "warrant_expired") {
          return markExpiredLocally(orgId, requestId, pendingActionId);
        }
        throw error;
      }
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
      assertCommerceOrgAllowed(orgId);
      await expireDue(db, orgId, "action_ledger", now());
      return listRequests(db, orgId, status);
    },
    count: (orgId, status) => {
      assertCommerceOrgAllowed(orgId);
      return countRequests(db, orgId, status, now());
    },
  });
}
