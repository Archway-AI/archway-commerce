import { randomUUIDv7 } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, like, ne, or, sql } from "drizzle-orm";
import type { Context } from "hono";
import { Hono } from "hono";
import { assertKnownKeys, object, UserError, uuid, WriteError } from "../admin/input.ts";
import { settleBraintreeCheckout } from "../checkout/braintree.ts";
import { releaseCheckout } from "../checkout/release.ts";
import { withReadOnlyOrgTx, withTx, type Db, type Queryable, type Tx } from "../db/client.ts";
import {
  checkouts,
  orders,
  paymentAccounts,
  paymentSnapshots as snapshots,
  paymentTransactions,
  providerOperations as ops,
  refundLines,
  refunds,
} from "../db/schema.ts";
import { disableRefundedProductCards } from "../giftcards/refunded-products.ts";
import { canonicalJson } from "../governance/canonical.ts";
import type { ExecutorDeps } from "../governance/executors.ts";
import { actorFor, governedRoute, respond, validateIdempotencyKey } from "../governance/http.ts";
import { priorByKey, storeExecutionResult } from "../governance/ledger.ts";
import { personOnly, requirePerson } from "../governance/person-only.ts";
import { type Params, principalIdOf } from "../governance/port.ts";
import type { Executors, GovRuntime } from "../governance/run.ts";
import { respondError } from "../http/errors.ts";
import { MAX_ADMIN_BODY_BYTES, readBounded } from "../http/query-budget.ts";
import { subtractMinor, sumMinor } from "../money/money.ts";
import { logger } from "../ops/log.ts";
import { editFlag, withSegment } from "../orders/attention.ts";
import { recordCaptureSaleTax, settleManualOperation } from "../orders/capture.ts";
import { applyPendingRestockInTx } from "../orders/refund-restock.ts";
import { refreshFulfillmentState } from "../orders/state.ts";
import { isBraintreeRefundCorrelationTagForKey, resolveAmbiguousBraintreeRefund } from "./braintree-adapter.ts";
import {
  BRAINTREE_AMBIGUOUS_REFUND_ERROR,
  braintreeAmbiguousCandidatesSnapshotId,
  digest,
} from "./braintree-operations.ts";
import { BRAINTREE_SETTLEMENT_DECLINED_ERROR, isBraintreeGateway } from "./braintree-poller.ts";
import { LATE_CREDIT_AFTER_FAILED_REFUND_ERROR, settleDirectRefund } from "./braintree-settlement.ts";
import { applyGatewayCheckout } from "./gateway-settlement.ts";
import {
  analyzeReversalHistory,
  CHECKOUT_RELEASE_FAILED_ERROR,
  escapeSqlLike,
  isPayPalGateway,
  isPayPalRefundCorrelationTagForAttempt,
  parseReversalAttemptKey,
  parseReversalClaimKey,
  PAYPAL_AMBIGUOUS_REFUND_ERROR,
  PAYPAL_CAPTURE_PENDING_ERROR,
  PAYPAL_POST_CAPTURE_MISMATCH_ERROR,
  PAYPAL_POST_CAPTURE_MISMATCH_RECONCILING,
  PAYPAL_REFUND_FAILED_ERROR,
  paypalAmbiguousCandidatesSnapshotId,
  paypalExternalRefundSnapshotId,
  paypalPostCaptureObservationSnapshotId,
  paypalRequestSnapshotId,
  readPayPalRefundAttemptInfo,
  readPayPalRefundCurrentAttempts,
  RECONCILED_REFUND_FAILED_ERROR,
  RECONCILED_REFUND_PENDING_ERROR,
  RECONCILED_VOID_PENDING_ERROR,
  REVERSAL_CLAIM_OPERATION,
  recordPayPalRefundSettlement,
  resolveAmbiguousPayPalRefund,
  reversalClaimKey,
  serializePayPalOperation,
  verifyPayPalRefundCandidateForCurrentAttempt,
} from "./paypal-adapter.ts";
import type { Amount, Payment, PaymentGatewayPort, PaymentProviderId, Refund, RefundCandidate, Route } from "./port.ts";
import { StripeGatewayAdapter } from "./stripe-adapter.ts";
import {
  allowedResolutionsForReconciliationItem,
  assertCoherentResolveResponse,
  getReconciliationOperationSpec,
  hasPositiveManualSettlementEvidence,
  parseOrderAuthorizationOpKey,
  verifyDirectRefundAttribution,
  type ReconciliationResolution,
  type ReconciliationResolutionStatus,
  type ReconciliationResolveResponse,
  type ReconciliationResolveState,
} from "./reconciliation-contract.ts";

export { CHECKOUT_RELEASE_FAILED_ERROR, RECONCILED_VOID_PENDING_ERROR, REVERSAL_CLAIM_OPERATION, reversalClaimKey };
export type {
  ReconciliationResolution,
  ReconciliationResolutionStatus,
  ReconciliationResolveResponse,
  ReconciliationResolveState,
};

export type ReconciliationState = "reconciling" | "needs_manual_resolution" | "unknown";

export const CONFIRMED_CHECKOUT_UNSETTLED_REASON = "confirmed_checkout_unsettled";

export type ReconciliationItem = {
  operationId: string;
  provider: PaymentProviderId;
  kind: string;
  state: ReconciliationState;
  reason: string;
  lastErrorCode: string | null;
  allowedResolutions: readonly ReconciliationResolution[];
  orderId: string | null;
  orderNumber: number | null;
  checkoutId: string | null;
  providerOperationId: string | null;
  amountMinor: string | null;
  currency: string | null;
  candidates: RefundCandidate[];
  createdAt: string;
  updatedAt: string;
};

export type ReconciliationWorkerHealth = {
  oldestUnresolvedAt: string | null;
  backlogCount: number;
};

export type ReconciliationListResponse = {
  items: ReconciliationItem[];
  counts: {
    total: number;
    reconciling: number;
    needsManualResolution: number;
    unknown: number;
    unsettledConfirmed: number;
  };
  nextCursor: string | null;
  workerHealth: ReconciliationWorkerHealth;
};

export type ReconciliationListFilters = {
  provider?: PaymentProviderId;
  state?: ReconciliationState;
  limit?: number;
  cursor?: string;
};

type EncodedOpRef =
  | { kind: "op"; provider: PaymentProviderId; providerAccountId: string; merchantAccountId: string; operationKey: string }
  | { kind: "refund"; refundId: string };

type DecodedListCursor = {
  stateRank: number;
  updatedAtIso: string;
  sortId: string;
};

const PROVIDERS: readonly PaymentProviderId[] = ["stripe", "braintree", "adyen", "nmi", "authorizenet", "paypal"];
const STATES: readonly ReconciliationState[] = ["reconciling", "needs_manual_resolution", "unknown"];
const RESOLUTIONS: readonly ReconciliationResolution[] = ["confirm", "refund_or_void", "bind_candidate", "mark_failed"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURSOR_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const normUuid = (id: string) => id.replaceAll("-", "").toLowerCase();
const callOpts = { timeoutMs: 10_000, retries: 0 } as const;
const DEFAULT_LIST_LIMIT = 200;
const MAX_LIST_LIMIT = 200;

const MANUAL_ERROR_CODE_LIST = [
  BRAINTREE_AMBIGUOUS_REFUND_ERROR,
  BRAINTREE_SETTLEMENT_DECLINED_ERROR,
  PAYPAL_AMBIGUOUS_REFUND_ERROR,
  PAYPAL_POST_CAPTURE_MISMATCH_ERROR,
  RECONCILED_REFUND_FAILED_ERROR,
  LATE_CREDIT_AFTER_FAILED_REFUND_ERROR,
  "provider:conflict:shipping_address_mismatch",
  "manual_review",
  "conflict",
  "unresolved",
] as const;

const RECONCILING_ERROR_CODE_LIST = [
  PAYPAL_POST_CAPTURE_MISMATCH_RECONCILING,
  PAYPAL_CAPTURE_PENDING_ERROR,
  RECONCILED_REFUND_PENDING_ERROR,
  RECONCILED_VOID_PENDING_ERROR,
] as const;

const MANUAL_ERROR_CODES = new Set<string>(MANUAL_ERROR_CODE_LIST);
const RECONCILING_ERROR_CODES = new Set<string>(RECONCILING_ERROR_CODE_LIST);

export function encodeOperationId(ref: EncodedOpRef): string {
  if (ref.kind === "op") {
    return "op_" + Buffer.from(JSON.stringify({
      p: ref.provider,
      a: ref.providerAccountId,
      m: ref.merchantAccountId,
      k: ref.operationKey,
    })).toString("base64url");
  }
  return "rf_" + Buffer.from(JSON.stringify({ r: ref.refundId })).toString("base64url");
}

export function decodeOperationId(raw: string): EncodedOpRef | null {
  if (raw.startsWith("op_")) {
    try {
      const parsed = JSON.parse(Buffer.from(raw.slice(3), "base64url").toString("utf8")) as Record<string, unknown>;
      if (
        typeof parsed.p === "string" && (PROVIDERS as readonly string[]).includes(parsed.p) &&
        typeof parsed.a === "string" && UUID_RE.test(parsed.a) &&
        typeof parsed.m === "string" && UUID_RE.test(parsed.m) &&
        typeof parsed.k === "string" && parsed.k.length > 0 && parsed.k.length <= 255
      ) {
        return {
          kind: "op",
          provider: parsed.p as PaymentProviderId,
          providerAccountId: parsed.a,
          merchantAccountId: parsed.m,
          operationKey: parsed.k,
        };
      }
    } catch {
      return null;
    }
    return null;
  }
  if (raw.startsWith("rf_")) {
    try {
      const parsed = JSON.parse(Buffer.from(raw.slice(3), "base64url").toString("utf8")) as Record<string, unknown>;
      if (typeof parsed.r === "string" && UUID_RE.test(parsed.r)) {
        return { kind: "refund", refundId: parsed.r };
      }
    } catch {
      return null;
    }
    return null;
  }
  return null;
}

function encodeListCursor(cursor: DecodedListCursor): string {
  return Buffer.from(JSON.stringify({
    r: cursor.stateRank,
    u: cursor.updatedAtIso,
    s: cursor.sortId,
  })).toString("base64url");
}

function decodeListCursor(raw: string): DecodedListCursor {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Record<string, unknown>;
    if (
      (parsed.r === 0 || parsed.r === 1 || parsed.r === 2) &&
      typeof parsed.u === "string" && CURSOR_ISO_RE.test(parsed.u) && !Number.isNaN(Date.parse(parsed.u)) &&
      typeof parsed.s === "string" && parsed.s.length > 0 && parsed.s.length <= 512
    ) {
      return { stateRank: parsed.r, updatedAtIso: parsed.u, sortId: parsed.s };
    }
  } catch {}
  throw new UserError(400, "Invalid cursor", { field: "cursor" });
}

export const reconciliationAuditSnapshotId = (requestId: string, operationId: string) =>
  digest(["payment:reconciliation_resolve", requestId, operationId]).slice(0, 32);

export const reconciliationReversalAttemptSnapshotId = (requestDigest: string, attempt: number) =>
  digest(["payment:reconciliation_reversal_attempt", requestDigest, attempt]).slice(0, 32);

export function reversalOperationKey(
  prefix: "recon_refund" | "recon_void",
  parentOperationKey: string,
  attempt: number,
): string {
  return attempt <= 1 ? `${prefix}_${parentOperationKey}` : `${prefix}_${parentOperationKey}_a${attempt}`;
}

function buildResolveResponse(input: {
  operationId: string;
  operation: string;
  provider: PaymentProviderId;
  resolution: ReconciliationResolution;
  state: ReconciliationResolveState;
  resolutionStatus: ReconciliationResolutionStatus;
  providerStatus: string | null;
  nextDueAt: Date | null;
  providerReferenceId: string | null;
  resolvedBy: string;
  resolvedAt: Date;
  checkoutReleased?: boolean;
}): ReconciliationResolveResponse {
  const nextDueAtIso = input.nextDueAt ? input.nextDueAt.toISOString() : null;
  const resolved = input.resolutionStatus === "resolved" && nextDueAtIso === null;
  return assertCoherentResolveResponse({
    ok: true,
    operationId: input.operationId,
    operation: input.operation,
    provider: input.provider,
    resolution: input.resolution,
    state: input.state,
    resolutionStatus: input.resolutionStatus,
    resolved,
    providerStatus: input.providerStatus,
    nextDueAt: nextDueAtIso,
    providerReferenceId: input.providerReferenceId,
    resolvedBy: input.resolvedBy,
    resolvedAt: input.resolvedAt.toISOString(),
    ...(input.checkoutReleased !== undefined ? { checkoutReleased: input.checkoutReleased } : {}),
  });
}

const ORDINARY_BRAINTREE_REFUND_RESOLUTIONS: readonly ReconciliationResolution[] = Object.freeze([
  "bind_candidate",
  "mark_failed",
]);

function allowedResolutionsForListItem(
  provider: string,
  operation: string,
  lastErrorCode: string | null,
): readonly ReconciliationResolution[] {
  const base = allowedResolutionsForReconciliationItem(provider, operation);
  const normalizedProvider = typeof provider === "string" ? provider.trim().toLowerCase() : "";
  const normalizedOperation = typeof operation === "string" ? operation.trim() : "";
  if (
    normalizedProvider === "braintree"
    && normalizedOperation === "refund"
    && lastErrorCode !== LATE_CREDIT_AFTER_FAILED_REFUND_ERROR
  ) {
    return ORDINARY_BRAINTREE_REFUND_RESOLUTIONS;
  }
  return base;
}

function classifyOp(
  op: typeof ops.$inferSelect,
  isUnsettledConfirmed = false,
): { state: ReconciliationState; reason: string } {
  if (isUnsettledConfirmed) {
    return {
      state: op.nextDueAt === null ? "needs_manual_resolution" : "reconciling",
      reason: CONFIRMED_CHECKOUT_UNSETTLED_REASON,
    };
  }
  const code = op.lastErrorCode;
  if (code === CHECKOUT_RELEASE_FAILED_ERROR) {
    return {
      state: op.nextDueAt === null ? "needs_manual_resolution" : "reconciling",
      reason: code,
    };
  }
  if (code && MANUAL_ERROR_CODES.has(code)) {
    return { state: "needs_manual_resolution", reason: code };
  }
  if (code && RECONCILING_ERROR_CODES.has(code)) {
    return { state: "reconciling", reason: code };
  }
  if (op.state === "confirmed" && op.nextDueAt !== null) {
    return {
      state: "reconciling",
      reason: op.operation === "refund" || op.operation === "refund_poll"
        ? "pending_refund_settlement"
        : "pending_provider_settlement",
    };
  }
  if (op.state === "unknown" && op.nextDueAt === null) {
    return { state: "needs_manual_resolution", reason: code ?? "manual_review" };
  }
  if (op.state === "unknown" && op.nextDueAt !== null && code?.startsWith("search_")) {
    return { state: "reconciling", reason: code };
  }
  return { state: "unknown", reason: code ?? (op.state === "sent" ? "lease_expired" : "unknown_outcome") };
}

function extractAmountAndCurrency(req: Record<string, unknown> | undefined, obs: Record<string, unknown> | undefined): {
  amountMinor: string | null;
  currency: string | null;
} {
  const reqAmt = req?.amount as { minor?: unknown; currency?: unknown } | undefined;
  if (reqAmt && typeof reqAmt.minor === "string" && typeof reqAmt.currency === "string") {
    return { amountMinor: reqAmt.minor, currency: reqAmt.currency };
  }
  if (typeof req?.minor === "string" && typeof req?.currency === "string") {
    return { amountMinor: req.minor, currency: req.currency };
  }
  const obsPay = obs?.payment as { amount?: { minor?: unknown; currency?: unknown } } | undefined;
  if (obsPay?.amount && typeof obsPay.amount.minor === "string" && typeof obsPay.amount.currency === "string") {
    return { amountMinor: obsPay.amount.minor, currency: obsPay.amount.currency };
  }
  return { amountMinor: null, currency: null };
}

function extractCandidates(raw: Record<string, unknown> | undefined): RefundCandidate[] {
  if (!raw || !Array.isArray(raw.candidates)) return [];
  const out: RefundCandidate[] = [];
  for (const item of raw.candidates) {
    if (!item || typeof item !== "object") continue;
    const c = item as Record<string, unknown>;
    if (typeof c.id !== "string" || typeof c.status !== "string" || typeof c.amountMinor !== "string" || typeof c.currency !== "string") continue;
    out.push({
      id: c.id,
      status: c.status,
      amountMinor: c.amountMinor,
      currency: c.currency,
      createdAt: typeof c.createdAt === "string" ? c.createdAt : null,
      correlationTag: typeof c.correlationTag === "string" ? c.correlationTag : null,
    });
  }
  return out;
}

function buildQueueCte(orgId: string, nowIso: string, filters?: Pick<ReconciliationListFilters, "provider" | "state">) {
  const providerCheckout = filters?.provider ? sql`AND c.payment_provider = ${filters.provider}` : sql``;
  const providerOp = filters?.provider ? sql`AND o.payment_provider = ${filters.provider}` : sql``;
  const providerRefund = filters?.provider ? sql`AND r.payment_provider = ${filters.provider}` : sql``;
  const stateFilter = filters?.state ? sql`WHERE recon_state = ${filters.state}` : sql``;
  const manualCodes = sql.join(MANUAL_ERROR_CODE_LIST.map((code) => sql`${code}`), sql`, `);
  const reconcilingCodes = sql.join(RECONCILING_ERROR_CODE_LIST.map((code) => sql`${code}`), sql`, `);

  return sql`
    WITH unsettled_confirmed AS (
      SELECT
        o.org_id,
        o.payment_provider,
        o.provider_account_id,
        o.merchant_account_id,
        o.operation_key,
        min(c.id::text) AS unsettled_checkout_id
      FROM base.cm__checkouts c
      JOIN base.cm__provider_operations o
        ON o.org_id = c.org_id
       AND o.payment_provider = c.payment_provider
       AND o.provider_account_id = c.provider_account_id
       AND o.merchant_account_id = c.merchant_account_id
       AND o.operation = 'confirm'
       AND o.state = 'confirmed'
      LEFT JOIN base.cm__payment_snapshots s
        ON s.org_id = o.org_id
       AND s.id = CASE
         WHEN o.request_digest ~ '^[0-9a-fA-F]{32}' THEN left(o.request_digest, 32)::uuid
         ELSE NULL
       END
      WHERE c.org_id = ${orgId}::uuid
        AND c.status = 'open'
        AND c.payment_provider IS NOT NULL
        ${providerCheckout}
        AND (
          (o.remote_id IS NOT NULL AND c.provider_payment_id = o.remote_id)
          OR (s.money->>'checkoutId' IS NOT NULL AND c.id::text = s.money->>'checkoutId')
          OR (s.money->>'sessionId' IS NOT NULL AND c.provider_session_id = s.money->>'sessionId')
        )
        AND NOT EXISTS (
          SELECT 1
          FROM base.cm__orders ord
          WHERE ord.org_id = c.org_id
            AND (
              ord.checkout_id = c.id
              OR (
                o.remote_id IS NOT NULL
                AND ord.payment_provider = o.payment_provider
                AND ord.provider_account_id = o.provider_account_id
                AND ord.merchant_account_id = o.merchant_account_id
                AND (ord.provider_payment_id = o.remote_id OR ord.provider_charge_id = o.remote_id)
              )
            )
        )
      GROUP BY o.org_id, o.payment_provider, o.provider_account_id, o.merchant_account_id, o.operation_key
    ),
    unresolved_ops AS (
      SELECT
        o.org_id,
        o.payment_provider,
        o.provider_account_id,
        o.merchant_account_id,
        o.operation_key,
        o.operation,
        o.request_digest,
        o.state AS op_state,
        o.remote_id,
        o.next_due_at,
        o.last_error_code,
        o.created_at,
        o.updated_at,
        (uc.operation_key IS NOT NULL) AS is_unsettled_confirmed,
        uc.unsettled_checkout_id
      FROM base.cm__provider_operations o
      LEFT JOIN unsettled_confirmed uc
        ON uc.org_id = o.org_id
       AND uc.payment_provider = o.payment_provider
       AND uc.provider_account_id = o.provider_account_id
       AND uc.merchant_account_id = o.merchant_account_id
       AND uc.operation_key = o.operation_key
      WHERE o.org_id = ${orgId}::uuid
        ${providerOp}
        AND o.operation <> ${REVERSAL_CLAIM_OPERATION}
        AND (
          o.state = 'unknown'
          OR (o.state = 'sent' AND (o.lease_until IS NULL OR o.lease_until <= ${nowIso}::timestamptz))
          OR (o.state = 'confirmed' AND o.next_due_at IS NOT NULL)
          OR uc.operation_key IS NOT NULL
        )
        AND NOT (
          o.operation = 'refund'
          AND o.operation_key LIKE 'recon_refund_%'
          AND EXISTS (
            SELECT 1
            FROM base.cm__provider_operations p
            WHERE p.org_id = o.org_id
              AND p.payment_provider = o.payment_provider
              AND p.provider_account_id = o.provider_account_id
              AND p.merchant_account_id = o.merchant_account_id
              AND p.operation = 'confirm'
              AND p.last_error_code = ${RECONCILED_REFUND_PENDING_ERROR}
              AND (
                o.operation_key = 'recon_refund_' || p.operation_key
                OR left(o.operation_key, length('recon_refund_' || p.operation_key) + 1) = 'recon_refund_' || p.operation_key || '_'
              )
          )
        )
        AND NOT (
          o.operation = 'void'
          AND o.operation_key LIKE 'recon_void_%'
          AND EXISTS (
            SELECT 1
            FROM base.cm__provider_operations p
            WHERE p.org_id = o.org_id
              AND p.payment_provider = o.payment_provider
              AND p.provider_account_id = o.provider_account_id
              AND p.merchant_account_id = o.merchant_account_id
              AND p.operation = 'confirm'
              AND p.last_error_code = ${RECONCILED_VOID_PENDING_ERROR}
              AND (
                o.operation_key = 'recon_void_' || p.operation_key
                OR left(o.operation_key, length('recon_void_' || p.operation_key) + 1) = 'recon_void_' || p.operation_key || '_'
              )
          )
        )
    ),
    classified_ops AS (
      SELECT
        'op'::text AS item_kind,
        o.payment_provider,
        o.provider_account_id,
        o.merchant_account_id,
        o.operation_key,
        NULL::uuid AS refund_id,
        o.is_unsettled_confirmed,
        o.unsettled_checkout_id,
        CASE
          WHEN o.is_unsettled_confirmed THEN CASE WHEN o.next_due_at IS NULL THEN 'needs_manual_resolution' ELSE 'reconciling' END
          WHEN o.last_error_code = ${CHECKOUT_RELEASE_FAILED_ERROR} THEN CASE WHEN o.next_due_at IS NULL THEN 'needs_manual_resolution' ELSE 'reconciling' END
          WHEN o.last_error_code IN (${manualCodes}) THEN 'needs_manual_resolution'
          WHEN o.last_error_code IN (${reconcilingCodes}) THEN 'reconciling'
          WHEN o.op_state = 'confirmed' AND o.next_due_at IS NOT NULL THEN 'reconciling'
          WHEN o.op_state = 'unknown' AND o.next_due_at IS NULL THEN 'needs_manual_resolution'
          WHEN o.op_state = 'unknown' AND o.next_due_at IS NOT NULL AND o.last_error_code LIKE 'search\_%' ESCAPE '\' THEN 'reconciling'
          ELSE 'unknown'
        END AS recon_state,
        o.created_at,
        o.updated_at AS sort_updated_at,
        ('op:' || o.payment_provider || ':' || o.provider_account_id::text || ':' || o.merchant_account_id::text || ':' || o.operation_key) AS sort_id
      FROM unresolved_ops o
    ),
    unrepresented_refunds AS (
      SELECT
        'refund'::text AS item_kind,
        r.payment_provider,
        r.provider_account_id,
        r.merchant_account_id,
        NULL::text AS operation_key,
        r.id AS refund_id,
        FALSE AS is_unsettled_confirmed,
        NULL::text AS unsettled_checkout_id,
        'reconciling'::text AS recon_state,
        r.created_at,
        r.created_at AS sort_updated_at,
        ('rf:' || r.id::text) AS sort_id
      FROM base.cm__refunds r
      JOIN base.cm__orders ord
        ON ord.org_id = r.org_id
       AND ord.id = r.order_id
      WHERE r.org_id = ${orgId}::uuid
        AND r.status = 'pending'
        AND r.payment_provider IS NOT NULL
        ${providerRefund}
        AND NOT EXISTS (
          SELECT 1
          FROM unresolved_ops uo
          WHERE uo.operation_key = r.id::text
             OR (
               r.provider_refund_id IS NOT NULL
               AND uo.payment_provider = r.payment_provider
               AND uo.provider_account_id = r.provider_account_id
               AND uo.merchant_account_id = r.merchant_account_id
               AND uo.remote_id = r.provider_refund_id
             )
        )
    ),
    all_items AS (
      SELECT
        item_kind,
        payment_provider,
        provider_account_id,
        merchant_account_id,
        operation_key,
        refund_id,
        is_unsettled_confirmed,
        unsettled_checkout_id,
        recon_state,
        CASE recon_state
          WHEN 'needs_manual_resolution' THEN 0
          WHEN 'reconciling' THEN 1
          ELSE 2
        END AS state_rank,
        created_at,
        sort_updated_at,
        sort_id
      FROM (
        SELECT * FROM classified_ops
        UNION ALL
        SELECT * FROM unrepresented_refunds
      ) combined
      ${stateFilter}
    )
  `;
}

type QueuePageRow = {
  item_kind: "op" | "refund";
  payment_provider: PaymentProviderId;
  provider_account_id: string | null;
  merchant_account_id: string | null;
  operation_key: string | null;
  refund_id: string | null;
  is_unsettled_confirmed: boolean;
  unsettled_checkout_id: string | null;
  state_rank: number;
  cursor_updated_at: string;
  sort_id: string;
};

type QueueSummaryRow = {
  total: number;
  reconciling: number;
  needs_manual_resolution: number;
  unknown: number;
  unsettled_confirmed: number;
  oldest_unresolved_at: Date | string | null;
};

export async function listPaymentReconciliationItems(
  db: Db,
  orgId: string,
  filters?: ReconciliationListFilters,
): Promise<ReconciliationListResponse> {
  const limit = filters?.limit ?? DEFAULT_LIST_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
    throw new UserError(400, `limit must be an integer between 1 and ${MAX_LIST_LIMIT}`, { field: "limit" });
  }
  const decodedCursor = filters?.cursor ? decodeListCursor(filters.cursor) : null;
  const nowIso = new Date().toISOString();
  const cte = buildQueueCte(orgId, nowIso, filters);

  const cursorWhere = decodedCursor
    ? sql`WHERE (
        state_rank > ${decodedCursor.stateRank}
        OR (state_rank = ${decodedCursor.stateRank} AND sort_updated_at < ${decodedCursor.updatedAtIso}::timestamptz)
        OR (state_rank = ${decodedCursor.stateRank} AND sort_updated_at = ${decodedCursor.updatedAtIso}::timestamptz AND sort_id > ${decodedCursor.sortId})
      )`
    : sql``;

  const [summaryRes, pageRes] = await Promise.all([
    db.execute<QueueSummaryRow>(sql`
      ${cte}
      SELECT
        count(*)::int AS total,
        count(*) FILTER (WHERE recon_state = 'reconciling')::int AS reconciling,
        count(*) FILTER (WHERE recon_state = 'needs_manual_resolution')::int AS needs_manual_resolution,
        count(*) FILTER (WHERE recon_state = 'unknown')::int AS unknown,
        count(*) FILTER (WHERE is_unsettled_confirmed)::int AS unsettled_confirmed,
        min(created_at) AS oldest_unresolved_at
      FROM all_items
    `),
    db.execute<QueuePageRow>(sql`
      ${cte}
      SELECT
        item_kind,
        payment_provider,
        provider_account_id,
        merchant_account_id,
        operation_key,
        refund_id,
        is_unsettled_confirmed,
        unsettled_checkout_id,
        state_rank,
        to_char(sort_updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_updated_at,
        sort_id
      FROM all_items
      ${cursorWhere}
      ORDER BY state_rank ASC, sort_updated_at DESC, sort_id ASC
      LIMIT ${limit + 1}
    `),
  ]);

  const summary = summaryRes.rows[0] ?? {
    total: 0,
    reconciling: 0,
    needs_manual_resolution: 0,
    unknown: 0,
    unsettled_confirmed: 0,
    oldest_unresolved_at: null,
  };
  const total = Number(summary.total ?? 0);
  const oldestUnresolvedAt = summary.oldest_unresolved_at === null || summary.oldest_unresolved_at === undefined
    ? null
    : new Date(summary.oldest_unresolved_at).toISOString();

  const rawPage = pageRes.rows;
  const hasMore = rawPage.length > limit;
  const pageRows = hasMore ? rawPage.slice(0, limit) : rawPage;
  const lastRow = hasMore ? pageRows.at(-1) : undefined;
  const nextCursor = lastRow
    ? encodeListCursor({
      stateRank: Number(lastRow.state_rank),
      updatedAtIso: lastRow.cursor_updated_at,
      sortId: lastRow.sort_id,
    })
    : null;

  const opCompositeKey = (p: string, a: string, m: string, k: string) => `${p}:${a}:${m}:${k}`;
  const pageOpKeys = [...new Set(pageRows.filter((r) => r.item_kind === "op" && r.operation_key).map((r) => r.operation_key!))];
  const pageRefundIds = [...new Set(pageRows.filter((r) => r.item_kind === "refund" && r.refund_id).map((r) => r.refund_id!))];

  const [fetchedOps, directRefundEntries] = await Promise.all([
    pageOpKeys.length > 0
      ? db.select().from(ops).where(and(eq(ops.orgId, orgId), inArray(ops.operationKey, pageOpKeys)))
      : Promise.resolve([]),
    pageRefundIds.length > 0
      ? db.select({
        refund: refunds,
        orderNumber: orders.number,
        orderCurrency: orders.currency,
        orderCheckoutId: orders.checkoutId,
      })
        .from(refunds)
        .innerJoin(orders, and(eq(orders.orgId, refunds.orgId), eq(orders.id, refunds.orderId)))
        .where(and(eq(refunds.orgId, orgId), inArray(refunds.id, pageRefundIds)))
      : Promise.resolve([]),
  ]);

  const opByComposite = new Map(
    fetchedOps.map((op) => [opCompositeKey(op.paymentProvider, op.providerAccountId, op.merchantAccountId, op.operationKey), op]),
  );
  const directRefundById = new Map(directRefundEntries.map((e) => [e.refund.id, e]));

  const pageOpObjects: typeof ops.$inferSelect[] = [];
  for (const row of pageRows) {
    if (row.item_kind !== "op" || !row.provider_account_id || !row.merchant_account_id || !row.operation_key) continue;
    const found = opByComposite.get(opCompositeKey(row.payment_provider, row.provider_account_id, row.merchant_account_id, row.operation_key));
    if (found) pageOpObjects.push(found);
  }

  const paypalRefundDigests = pageOpObjects
    .filter((op) => op.paymentProvider === "paypal" && op.operation === "refund")
    .map((op) => op.requestDigest);
  const paypalRefundAttempts = await readPayPalRefundCurrentAttempts(db, orgId, paypalRefundDigests);

  const snapshotIds = new Set<string>();
  const opUuidKeys = new Set<string>();
  const opRemoteIds = new Set<string>();
  for (const op of pageOpObjects) {
    if (/^[0-9a-f]{32}/i.test(op.requestDigest)) {
      snapshotIds.add(paypalRequestSnapshotId(op.requestDigest));
    }
    if (op.paymentProvider === "braintree") {
      snapshotIds.add(braintreeAmbiguousCandidatesSnapshotId(op.requestDigest));
    } else if (op.paymentProvider === "paypal") {
      const attempt = paypalRefundAttempts.get(op.requestDigest) ?? 1;
      snapshotIds.add(paypalAmbiguousCandidatesSnapshotId(op.requestDigest, attempt));
      snapshotIds.add(paypalPostCaptureObservationSnapshotId(op.requestDigest));
    }
    if (UUID_RE.test(op.operationKey)) opUuidKeys.add(op.operationKey);
    if (op.remoteId) opRemoteIds.add(op.remoteId);
  }

  const linkedRefundPredicates = [];
  if (opUuidKeys.size > 0) linkedRefundPredicates.push(inArray(refunds.id, [...opUuidKeys]));
  if (opRemoteIds.size > 0) linkedRefundPredicates.push(inArray(refunds.providerRefundId, [...opRemoteIds]));

  const [snapRows, linkedRefundEntries] = await Promise.all([
    snapshotIds.size > 0
      ? db.select({ id: snapshots.id, money: snapshots.money }).from(snapshots)
        .where(and(eq(snapshots.orgId, orgId), inArray(snapshots.id, [...snapshotIds])))
      : Promise.resolve([]),
    linkedRefundPredicates.length > 0
      ? db.select({
        refund: refunds,
        orderNumber: orders.number,
        orderCurrency: orders.currency,
        orderCheckoutId: orders.checkoutId,
      })
        .from(refunds)
        .innerJoin(orders, and(eq(orders.orgId, refunds.orgId), eq(orders.id, refunds.orderId)))
        .where(and(eq(refunds.orgId, orgId), or(...linkedRefundPredicates)))
      : Promise.resolve([]),
  ]);

  const snapById = new Map(snapRows.map((s) => [normUuid(s.id), s.money as Record<string, unknown>]));
  const linkedRefundByKey = new Map<string, (typeof linkedRefundEntries)[number]>();
  const linkedRefundByProviderRef = new Map<string, (typeof linkedRefundEntries)[number]>();
  for (const entry of linkedRefundEntries) {
    linkedRefundByKey.set(entry.refund.id, entry);
    if (entry.refund.providerRefundId && entry.refund.paymentProvider && entry.refund.providerAccountId && entry.refund.merchantAccountId) {
      linkedRefundByProviderRef.set(
        `${entry.refund.paymentProvider}:${entry.refund.providerAccountId}:${entry.refund.merchantAccountId}:${entry.refund.providerRefundId}`,
        entry,
      );
    }
  }

  const checkoutIds = new Set<string>();
  const orderIds = new Set<string>();
  const providerRefs = new Set<string>();
  const sessionIds = new Set<string>();
  for (const row of pageRows) {
    if (row.unsettled_checkout_id && UUID_RE.test(row.unsettled_checkout_id)) {
      checkoutIds.add(row.unsettled_checkout_id);
    }
  }
  for (const op of pageOpObjects) {
    const req = /^[0-9a-f]{32}/i.test(op.requestDigest) ? snapById.get(paypalRequestSnapshotId(op.requestDigest)) : undefined;
    const obs = op.paymentProvider === "paypal" ? snapById.get(paypalPostCaptureObservationSnapshotId(op.requestDigest)) : undefined;
    const chkId = typeof req?.checkoutId === "string" ? req.checkoutId
      : typeof obs?.checkoutId === "string" ? obs.checkoutId : null;
    if (chkId && UUID_RE.test(chkId)) checkoutIds.add(chkId);
    const parsedOrderKey = parseOrderAuthorizationOpKey(op.operationKey);
    if (parsedOrderKey) orderIds.add(parsedOrderKey.orderId);
    if (typeof req?.orderId === "string" && UUID_RE.test(req.orderId)) orderIds.add(req.orderId);
    if (typeof req?.sessionId === "string" && req.sessionId) sessionIds.add(req.sessionId);
    if (typeof req?.parentId === "string" && req.parentId) providerRefs.add(req.parentId);
    if (typeof req?.paymentId === "string" && req.paymentId) providerRefs.add(req.paymentId);
    if (op.remoteId) providerRefs.add(op.remoteId);
  }

  const orderPredicates = [];
  if (orderIds.size > 0) orderPredicates.push(inArray(orders.id, [...orderIds]));
  if (checkoutIds.size > 0) orderPredicates.push(inArray(orders.checkoutId, [...checkoutIds]));
  if (sessionIds.size > 0) orderPredicates.push(inArray(orders.providerSessionId, [...sessionIds]));
  if (providerRefs.size > 0) {
    orderPredicates.push(inArray(orders.providerPaymentId, [...providerRefs]));
    orderPredicates.push(inArray(orders.providerChargeId, [...providerRefs]));
  }
  const [matchedOrders, matchedCheckouts] = await Promise.all([
    orderPredicates.length > 0
      ? db.select({
        id: orders.id,
        number: orders.number,
        checkoutId: orders.checkoutId,
        providerSessionId: orders.providerSessionId,
        providerPaymentId: orders.providerPaymentId,
        providerChargeId: orders.providerChargeId,
        totalMinor: orders.totalMinor,
        currency: orders.currency,
      }).from(orders).where(and(eq(orders.orgId, orgId), or(...orderPredicates)))
      : Promise.resolve([]),
    checkoutIds.size > 0
      ? db.select({
        id: checkouts.id,
        totalMinor: checkouts.totalMinor,
        giftCardMinor: checkouts.giftCardMinor,
        currency: checkouts.currency,
      }).from(checkouts).where(and(eq(checkouts.orgId, orgId), inArray(checkouts.id, [...checkoutIds])))
      : Promise.resolve([]),
  ]);

  const orderById = new Map<string, (typeof matchedOrders)[number]>();
  const orderByCheckout = new Map<string, (typeof matchedOrders)[number]>();
  const orderBySession = new Map<string, (typeof matchedOrders)[number]>();
  const orderByPayment = new Map<string, (typeof matchedOrders)[number]>();
  const orderByCharge = new Map<string, (typeof matchedOrders)[number]>();
  for (const o of matchedOrders) {
    orderById.set(o.id, o);
    if (o.checkoutId) orderByCheckout.set(o.checkoutId, o);
    if (o.providerSessionId) orderBySession.set(o.providerSessionId, o);
    if (o.providerPaymentId) orderByPayment.set(o.providerPaymentId, o);
    if (o.providerChargeId) orderByCharge.set(o.providerChargeId, o);
  }
  const checkoutById = new Map(matchedCheckouts.map((c) => [c.id, c]));

  const items: ReconciliationItem[] = [];
  for (const row of pageRows) {
    if (row.item_kind === "op") {
      if (!row.provider_account_id || !row.merchant_account_id || !row.operation_key) continue;
      const op = opByComposite.get(opCompositeKey(row.payment_provider, row.provider_account_id, row.merchant_account_id, row.operation_key));
      if (!op) continue;

      const req = /^[0-9a-f]{32}/i.test(op.requestDigest) ? snapById.get(paypalRequestSnapshotId(op.requestDigest)) : undefined;
      const obs = op.paymentProvider === "paypal" ? snapById.get(paypalPostCaptureObservationSnapshotId(op.requestDigest)) : undefined;
      const candSnap = op.paymentProvider === "braintree"
        ? snapById.get(braintreeAmbiguousCandidatesSnapshotId(op.requestDigest))
        : op.paymentProvider === "paypal"
          ? snapById.get(paypalAmbiguousCandidatesSnapshotId(op.requestDigest, paypalRefundAttempts.get(op.requestDigest) ?? 1))
          : undefined;

      const linkedRefund = linkedRefundByKey.get(op.operationKey)
        ?? (op.remoteId
          ? linkedRefundByProviderRef.get(`${op.paymentProvider}:${op.providerAccountId}:${op.merchantAccountId}:${op.remoteId}`)
          : undefined);

      const checkoutId = (typeof req?.checkoutId === "string" && UUID_RE.test(req.checkoutId) ? req.checkoutId : null)
        ?? (typeof obs?.checkoutId === "string" && UUID_RE.test(obs.checkoutId) ? obs.checkoutId : null)
        ?? (row.unsettled_checkout_id && UUID_RE.test(row.unsettled_checkout_id) ? row.unsettled_checkout_id : null)
        ?? linkedRefund?.orderCheckoutId
        ?? null;
      const sessionId = typeof req?.sessionId === "string" ? req.sessionId : null;
      const parentRef = typeof req?.parentId === "string" ? req.parentId : typeof req?.paymentId === "string" ? req.paymentId : null;
      const parsedOrderKey = parseOrderAuthorizationOpKey(op.operationKey);
      const reqOrderId = parsedOrderKey?.orderId ?? (typeof req?.orderId === "string" && UUID_RE.test(req.orderId) ? req.orderId : null);

      const matchedOrder = (reqOrderId ? orderById.get(reqOrderId) : undefined)
        ?? (checkoutId ? orderByCheckout.get(checkoutId) : undefined)
        ?? (sessionId ? orderBySession.get(sessionId) : undefined)
        ?? (parentRef ? orderByPayment.get(parentRef) ?? orderByCharge.get(parentRef) : undefined)
        ?? (op.remoteId ? orderByPayment.get(op.remoteId) ?? orderByCharge.get(op.remoteId) : undefined);

      const matchedCheckout = checkoutId ? checkoutById.get(checkoutId) : undefined;
      const checkoutDueMinor = matchedCheckout?.totalMinor != null
        ? String(subtractMinor(matchedCheckout.totalMinor, matchedCheckout.giftCardMinor))
        : null;

      const extracted = extractAmountAndCurrency(req, obs);
      const amountMinor = extracted.amountMinor
        ?? (parsedOrderKey ? String(parsedOrderKey.amountMinor) : null)
        ?? (linkedRefund ? String(linkedRefund.refund.amountMinor) : null)
        ?? (matchedOrder ? String(matchedOrder.totalMinor) : null)
        ?? checkoutDueMinor;
      const currency = extracted.currency
        ?? linkedRefund?.orderCurrency
        ?? matchedOrder?.currency
        ?? matchedCheckout?.currency
        ?? null;

      const { state, reason } = classifyOp(op, Boolean(row.is_unsettled_confirmed));
      const lastErrorCode = op.lastErrorCode ?? null;
      items.push({
        operationId: encodeOperationId({
          kind: "op",
          provider: op.paymentProvider,
          providerAccountId: op.providerAccountId,
          merchantAccountId: op.merchantAccountId,
          operationKey: op.operationKey,
        }),
        provider: op.paymentProvider,
        kind: op.operation,
        state,
        reason,
        lastErrorCode,
        allowedResolutions: allowedResolutionsForListItem(op.paymentProvider, op.operation, lastErrorCode),
        orderId: linkedRefund?.refund.orderId ?? matchedOrder?.id ?? null,
        orderNumber: linkedRefund?.orderNumber ?? matchedOrder?.number ?? null,
        checkoutId,
        providerOperationId: op.remoteId ?? linkedRefund?.refund.providerRefundId ?? null,
        amountMinor,
        currency,
        candidates: extractCandidates(candSnap),
        createdAt: op.createdAt.toISOString(),
        updatedAt: op.updatedAt.toISOString(),
      });
    } else if (row.refund_id) {
      const entry = directRefundById.get(row.refund_id);
      if (!entry || !entry.refund.paymentProvider) continue;
      items.push({
        operationId: encodeOperationId({ kind: "refund", refundId: entry.refund.id }),
        provider: entry.refund.paymentProvider,
        kind: "external_refund",
        state: "reconciling",
        reason: "pending_refund_settlement",
        lastErrorCode: null,
        allowedResolutions: allowedResolutionsForListItem(entry.refund.paymentProvider, "external_refund", null),
        orderId: entry.refund.orderId,
        orderNumber: entry.orderNumber,
        checkoutId: entry.orderCheckoutId,
        providerOperationId: entry.refund.providerRefundId ?? null,
        amountMinor: String(entry.refund.amountMinor),
        currency: entry.orderCurrency,
        candidates: [],
        createdAt: entry.refund.createdAt.toISOString(),
        updatedAt: entry.refund.createdAt.toISOString(),
      });
    }
  }

  return {
    items,
    counts: {
      total,
      reconciling: Number(summary.reconciling ?? 0),
      needsManualResolution: Number(summary.needs_manual_resolution ?? 0),
      unknown: Number(summary.unknown ?? 0),
      unsettledConfirmed: Number(summary.unsettled_confirmed ?? 0),
    },
    nextCursor,
    workerHealth: {
      oldestUnresolvedAt,
      backlogCount: total,
    },
  };
}

function parseResolveBody(body: Record<string, unknown>) {
  assertKnownKeys(body, ["resolution", "providerReferenceId", "reason"]);
  const resolution = typeof body.resolution === "string" && (RESOLUTIONS as readonly string[]).includes(body.resolution)
    ? body.resolution as ReconciliationResolution
    : null;
  if (!resolution) {
    throw new UserError(400, "resolution must be confirm, refund_or_void, bind_candidate, or mark_failed", { field: "resolution" });
  }
  const rawReason = body.reason;
  if (typeof rawReason !== "string" || !rawReason.trim() || rawReason.length > 1000 || rawReason.includes("\0")) {
    throw new UserError(400, "Enter a non-empty reason (up to 1000 characters)", { field: "reason" });
  }
  const reason = rawReason.trim();
  let providerReferenceId: string | undefined;
  if (body.providerReferenceId !== undefined && body.providerReferenceId !== null) {
    if (typeof body.providerReferenceId !== "string" || !body.providerReferenceId.trim() || body.providerReferenceId.length > 255 || body.providerReferenceId.includes("\0")) {
      throw new UserError(400, "providerReferenceId must be a non-empty string", { field: "providerReferenceId" });
    }
    providerReferenceId = body.providerReferenceId.trim();
  }
  if (resolution === "bind_candidate" && !providerReferenceId) {
    throw new UserError(400, "providerReferenceId is required for bind_candidate", { field: "providerReferenceId" });
  }
  return { resolution, providerReferenceId, reason };
}

async function resolveGateway(
  db: Db,
  deps: ExecutorDeps,
  route: Route,
  currency?: string | null,
): Promise<PaymentGatewayPort | undefined> {
  const fromRegistry = deps.checkout?.registry?.(route.orgId, {
    db,
    route,
    ...(currency ? { currency } : {}),
  })?.get(route.merchantAccountId);
  if (fromRegistry) return fromRegistry;
  if (route.paymentProvider === "adyen") {
    const fromAdyen = deps.checkout?.adyenGateway?.(db, route);
    if (fromAdyen) return fromAdyen;
  }
  if (
    route.paymentProvider === "stripe"
    && deps.stripe
    && (!deps.paymentsShop || deps.paymentsShop === route.orgId)
  ) {
    const [account] = await db.select({ authMode: paymentAccounts.authMode, live: paymentAccounts.live })
      .from(paymentAccounts)
      .where(and(
        eq(paymentAccounts.orgId, route.orgId),
        eq(paymentAccounts.id, route.accountId),
        eq(paymentAccounts.paymentProvider, "stripe"),
      ))
      .limit(1);
    if (account && account.authMode === "byok" && account.live === route.live) {
      return new StripeGatewayAdapter(route, deps.stripe);
    }
  }
  const fromScheduled = (await deps.checkout?.scheduledRegistry?.(db, route.orgId))?.get(route.merchantAccountId);
  return fromScheduled;
}

async function loadOpTarget(db: Db, orgId: string, operationId: string) {
  const decoded = decodeOperationId(operationId);
  if (decoded?.kind === "op") {
    const [op] = await db.select().from(ops).where(and(
      eq(ops.orgId, orgId),
      eq(ops.paymentProvider, decoded.provider),
      eq(ops.providerAccountId, decoded.providerAccountId),
      eq(ops.merchantAccountId, decoded.merchantAccountId),
      eq(ops.operationKey, decoded.operationKey),
    )).limit(1);
    if (!op) return null;
    const [[account], [reqSnap], [obsSnap]] = await Promise.all([
      db.select({ live: paymentAccounts.live }).from(paymentAccounts).where(and(
        eq(paymentAccounts.orgId, orgId),
        eq(paymentAccounts.id, op.providerAccountId),
      )).limit(1),
      /^[0-9a-f]{32}/i.test(op.requestDigest)
        ? db.select({ money: snapshots.money }).from(snapshots).where(and(
          eq(snapshots.orgId, orgId),
          eq(snapshots.id, paypalRequestSnapshotId(op.requestDigest)),
        )).limit(1)
        : Promise.resolve([]),
      op.paymentProvider === "paypal"
        ? db.select({ money: snapshots.money }).from(snapshots).where(and(
          eq(snapshots.orgId, orgId),
          eq(snapshots.id, paypalPostCaptureObservationSnapshotId(op.requestDigest)),
        )).limit(1)
        : Promise.resolve([]),
    ]);
    const route: Route = {
      orgId,
      paymentProvider: op.paymentProvider,
      accountId: op.providerAccountId,
      merchantAccountId: op.merchantAccountId,
      live: account?.live ?? false,
    };
    return {
      kind: "op" as const,
      op,
      route,
      req: reqSnap?.money as Record<string, unknown> | undefined,
      obs: obsSnap?.money as Record<string, unknown> | undefined,
    };
  }
  if (decoded?.kind === "refund") {
    const [row] = await db.select({ refund: refunds, order: orders })
      .from(refunds)
      .innerJoin(orders, and(eq(orders.orgId, refunds.orgId), eq(orders.id, refunds.orderId)))
      .where(and(eq(refunds.orgId, orgId), eq(refunds.id, decoded.refundId)))
      .limit(1);
    if (!row || !row.refund.paymentProvider || !row.refund.providerAccountId || !row.refund.merchantAccountId) return null;
    const [account] = await db.select({ live: paymentAccounts.live }).from(paymentAccounts).where(and(
      eq(paymentAccounts.orgId, orgId),
      eq(paymentAccounts.id, row.refund.providerAccountId),
    )).limit(1);
    const route: Route = {
      orgId,
      paymentProvider: row.refund.paymentProvider,
      accountId: row.refund.providerAccountId,
      merchantAccountId: row.refund.merchantAccountId,
      live: account?.live ?? false,
    };
    return { kind: "refund" as const, refund: row.refund, order: row.order, route };
  }
  const matches = await db.select().from(ops).where(and(
    eq(ops.orgId, orgId),
    eq(ops.operationKey, operationId),
  )).limit(2);
  if (matches.length !== 1) return null;
  const op = matches[0];
  const canonical = encodeOperationId({
    kind: "op",
    provider: op.paymentProvider,
    providerAccountId: op.providerAccountId,
    merchantAccountId: op.merchantAccountId,
    operationKey: op.operationKey,
  });
  return loadOpTarget(db, orgId, canonical);
}

async function findUnsettledOpenCheckout(
  q: Queryable,
  orgId: string,
  route: Route,
  op: Pick<typeof ops.$inferSelect, "operation" | "remoteId">,
  req: Record<string, unknown> | undefined,
  obs: Record<string, unknown> | undefined,
  explicitCheckoutId?: string | null,
): Promise<{ id: string; providerSessionId: string | null; providerPaymentId: string | null } | null> {
  if (op.operation !== "confirm") return null;
  const checkoutId = (explicitCheckoutId && UUID_RE.test(explicitCheckoutId) ? explicitCheckoutId : null)
    ?? (typeof req?.checkoutId === "string" && UUID_RE.test(req.checkoutId) ? req.checkoutId : null)
    ?? (typeof obs?.checkoutId === "string" && UUID_RE.test(obs.checkoutId) ? obs.checkoutId : null);
  const sessionId = typeof req?.sessionId === "string" && req.sessionId ? req.sessionId : null;
  const remoteId = op.remoteId;
  const matchPredicates = [];
  if (checkoutId) matchPredicates.push(eq(checkouts.id, checkoutId));
  if (sessionId) matchPredicates.push(eq(checkouts.providerSessionId, sessionId));
  if (remoteId) matchPredicates.push(eq(checkouts.providerPaymentId, remoteId));
  if (!matchPredicates.length) return null;

  const [chk] = await q.select({
    id: checkouts.id,
    providerSessionId: checkouts.providerSessionId,
    providerPaymentId: checkouts.providerPaymentId,
  }).from(checkouts).where(and(
    eq(checkouts.orgId, orgId),
    eq(checkouts.paymentProvider, route.paymentProvider),
    eq(checkouts.providerAccountId, route.accountId),
    eq(checkouts.merchantAccountId, route.merchantAccountId),
    eq(checkouts.status, "open"),
    or(...matchPredicates),
  )).limit(1);
  if (!chk) return null;

  const [existingOrder] = await q.select({ id: orders.id }).from(orders).where(and(
    eq(orders.orgId, orgId),
    or(
      eq(orders.checkoutId, chk.id),
      ...(remoteId
        ? [and(
          eq(orders.paymentProvider, route.paymentProvider),
          eq(orders.providerAccountId, route.accountId),
          eq(orders.merchantAccountId, route.merchantAccountId),
          or(eq(orders.providerPaymentId, remoteId), eq(orders.providerChargeId, remoteId)),
        )]
        : []),
    ),
  )).limit(1);
  return existingOrder ? null : chk;
}

type VerifiedRefund = Refund & { correlationTag: string | null };

function normalizeVerifiedRefund(value: Refund & { correlationTag?: string | null }): VerifiedRefund {
  const tag = typeof value.correlationTag === "string" && value.correlationTag.trim()
    ? value.correlationTag.trim()
    : null;
  return { ...value, correlationTag: tag };
}

async function verifyLiveRefund(
  gateway: PaymentGatewayPort | undefined,
  route: Route,
  input: { refId: string; captureId: string; providerPaymentId: string; amount: Amount },
): Promise<VerifiedRefund | null> {
  if (route.paymentProvider === "paypal") {
    if (!gateway || !isPayPalGateway(gateway)) {
      throw new WriteError(503, "PayPal gateway unavailable for reconciliation");
    }
    const live = await gateway.retrieveRefund(input.refId, input.captureId, input.amount, callOpts);
    if (!live.ok) {
      throw new WriteError(live.error.kind === "retryable" ? 502 : 409, "Could not verify refund with PayPal");
    }
    return live.value ? normalizeVerifiedRefund(live.value) : null;
  }
  if (route.paymentProvider === "braintree") {
    if (!gateway || !isBraintreeGateway(gateway)) {
      throw new WriteError(503, "Braintree gateway unavailable for reconciliation");
    }
    const live = await gateway.retrieveRefund(input.refId, input.providerPaymentId, input.amount, callOpts);
    if (!live.ok) {
      throw new WriteError(live.error.kind === "retryable" ? 502 : 409, "Could not verify refund with Braintree");
    }
    return live.value ? normalizeVerifiedRefund(live.value) : null;
  }
  throw new WriteError(409, `Live provider verification is required to resolve ${route.paymentProvider} external refunds`);
}

function directRefundMatcher(
  provider: PaymentProviderId,
  opts?: { attempt?: number; req?: Record<string, unknown> },
): (tag: string, refundId: string) => boolean {
  if (provider === "paypal") {
    const attempt = opts?.attempt ?? 1;
    const req = opts?.req;
    return (tag, refundId) => isPayPalRefundCorrelationTagForAttempt(tag, refundId, attempt, req);
  }
  if (provider === "braintree") return isBraintreeRefundCorrelationTagForKey;
  return () => false;
}

type PayPalDirectRefundOwnership = {
  primaryOp: typeof ops.$inferSelect | null;
  req: Record<string, unknown> | undefined;
  attempt: number;
};

function isUnresolvedOwningOp(op: Pick<typeof ops.$inferSelect, "state" | "nextDueAt">): boolean {
  return op.state === "unknown" || op.state === "sent" || op.state === "prepared" || op.nextDueAt !== null;
}

async function assertPayPalDirectRefundOwnership(
  q: Queryable,
  orgId: string,
  route: Route,
  refund: Pick<typeof refunds.$inferSelect, "id" | "providerRefundId">,
  refId: string,
  resolution: ReconciliationResolution,
  opts: {
    forUpdate?: boolean;
    verified?: { id: string; correlationTag: string | null };
    expectedPrimaryOpKey?: string | null;
    expectedPrimaryOpFence?: number;
    expectedAttempt?: number;
  } = {},
): Promise<PayPalDirectRefundOwnership> {
  const remoteIds = [...new Set([refund.providerRefundId, refId, opts.verified?.id].filter((id): id is string => Boolean(id)))];
  const matchPredicates = [
    eq(ops.operationKey, refund.id),
    ...(remoteIds.length === 1
      ? [eq(ops.remoteId, remoteIds[0])]
      : remoteIds.length > 1
        ? [inArray(ops.remoteId, remoteIds)]
        : []),
  ];
  const baseQuery = q.select().from(ops).where(and(
    eq(ops.orgId, orgId),
    eq(ops.paymentProvider, route.paymentProvider),
    eq(ops.providerAccountId, route.accountId),
    eq(ops.merchantAccountId, route.merchantAccountId),
    or(...matchPredicates),
  )).orderBy(asc(ops.operationKey));
  const owningOps = opts.forUpdate ? await baseQuery.for("update") : await baseQuery;

  const unresolvedOp = owningOps.find((row) => row.operationKey === refund.id && isUnresolvedOwningOp(row))
    ?? owningOps.find((row) => isUnresolvedOwningOp(row));
  if (unresolvedOp) {
    const owningOpId = encodeOperationId({
      kind: "op",
      provider: unresolvedOp.paymentProvider,
      providerAccountId: unresolvedOp.providerAccountId,
      merchantAccountId: unresolvedOp.merchantAccountId,
      operationKey: unresolvedOp.operationKey,
    });
    throw new WriteError(
      409,
      `Pending PayPal refund ${refund.id} is owned by unresolved operation ${owningOpId}; resolve via the owning operation instead`,
    );
  }

  const foreignClaim = owningOps.find(
    (row) => row.operationKey !== refund.id
      && row.remoteId !== null
      && (row.remoteId === refId || row.remoteId === opts.verified?.id),
  );
  if (foreignClaim) {
    throw new WriteError(409, "Provider refund reference is already claimed by another operation, refund, or transaction");
  }

  const primaryOp = owningOps.find((row) => row.operationKey === refund.id && row.operation === "refund")
    ?? owningOps.find((row) => row.operationKey === refund.id)
    ?? null;

  if (opts.expectedPrimaryOpKey !== undefined) {
    const actualKey = primaryOp?.operationKey ?? null;
    if (actualKey !== opts.expectedPrimaryOpKey) {
      throw new WriteError(409, "PayPal refund operation ownership changed during reconciliation; retry");
    }
    if (primaryOp && opts.expectedPrimaryOpFence !== undefined && primaryOp.attemptFence !== opts.expectedPrimaryOpFence) {
      throw new WriteError(409, "PayPal refund operation attempt changed during reconciliation; retry");
    }
  }

  if (!primaryOp) {
    if (opts.expectedAttempt !== undefined && opts.expectedAttempt !== 1) {
      throw new WriteError(409, "PayPal refund attempt changed during reconciliation; retry");
    }
    return { primaryOp: null, req: undefined, attempt: 1 };
  }

  if (primaryOp.state === "refused" && resolution === "confirm") {
    throw new WriteError(
      409,
      `Owning PayPal refund operation for ${refund.id} is already refused; cannot confirm via direct pending refund`,
    );
  }
  if (primaryOp.state === "confirmed" && resolution === "mark_failed") {
    throw new WriteError(
      409,
      `Owning PayPal refund operation for ${refund.id} is already confirmed; cannot mark failed via direct pending refund`,
    );
  }
  if (primaryOp.remoteId && primaryOp.remoteId !== refId) {
    throw new WriteError(409, "Owning PayPal refund operation is already bound to a different provider reference");
  }

  const [reqSnap] = /^[0-9a-f]{32}/i.test(primaryOp.requestDigest)
    ? await q.select({ money: snapshots.money }).from(snapshots)
      .where(and(eq(snapshots.orgId, orgId), eq(snapshots.id, paypalRequestSnapshotId(primaryOp.requestDigest))))
      .limit(1)
    : [];
  const req = reqSnap?.money as Record<string, unknown> | undefined;
  const attemptInfo = await readPayPalRefundAttemptInfo(q, orgId, primaryOp.requestDigest);

  if (opts.expectedAttempt !== undefined && attemptInfo.attempt !== opts.expectedAttempt) {
    throw new WriteError(409, "PayPal refund attempt changed during reconciliation; retry");
  }
  if (attemptInfo.priorFailedRefundIds.includes(refId)) {
    throw new WriteError(
      409,
      `PayPal refund ${refId} belongs to a prior failed attempt and cannot bind attempt ${attemptInfo.attempt}`,
    );
  }
  if (opts.verified) {
    const eligibility = await verifyPayPalRefundCandidateForCurrentAttempt(q, orgId, primaryOp, req, opts.verified);
    if (!eligibility.ok) {
      throw new WriteError(409, eligibility.message);
    }
    if (eligibility.attempt !== attemptInfo.attempt) {
      throw new WriteError(409, "PayPal refund attempt changed during reconciliation; retry");
    }
  }
  return { primaryOp, req, attempt: attemptInfo.attempt };
}

function extractSnapshotParentPaymentId(req: Record<string, unknown> | undefined): string | null {
  if (typeof req?.paymentId === "string" && req.paymentId.trim()) return req.paymentId.trim();
  if (typeof req?.parentId === "string" && req.parentId.trim()) return req.parentId.trim();
  if (typeof req?.scope === "string" && req.scope.startsWith("payment:")) {
    const id = req.scope.slice("payment:".length).trim();
    if (id) return id;
  }
  return null;
}

type ManualSiblingSnapshot = {
  operationKey: string;
  operation: string;
  state: string;
  attemptFence: number;
};

type ManualAuthorizationContext = {
  order: typeof orders.$inferSelect | null;
  pairedOp: typeof ops.$inferSelect | null;
  siblingOps: ManualSiblingSnapshot[];
  expectedMinor: bigint | null;
  authorizationRef: string | null;
  dispatchRef: string | null;
};

async function loadManualAuthorizationContext(
  db: Db,
  orgId: string,
  route: Route,
  op: typeof ops.$inferSelect,
  req: Record<string, unknown> | undefined,
  family: "manual_capture" | "manual_void",
): Promise<ManualAuthorizationContext> {
  const isOrderOp = op.operation === "order_capture" || op.operation === "order_void";
  const pairedOperation = isOrderOp
    ? (family === "manual_capture" ? "capture" : "void")
    : (family === "manual_capture" ? "order_capture" : "order_void");
  const [pairedOp] = await db.select().from(ops).where(and(
    eq(ops.orgId, orgId),
    eq(ops.paymentProvider, route.paymentProvider),
    eq(ops.providerAccountId, route.accountId),
    eq(ops.merchantAccountId, route.merchantAccountId),
    eq(ops.operation, pairedOperation),
    isOrderOp ? eq(ops.operationKey, op.requestDigest) : eq(ops.requestDigest, op.operationKey),
  )).limit(1);

  const parsedOrderKey = parseOrderAuthorizationOpKey(op.operationKey)
    ?? (pairedOp ? parseOrderAuthorizationOpKey(pairedOp.operationKey) : null);
  const reqParentPaymentId = extractSnapshotParentPaymentId(req);
  const reqCheckoutId = typeof req?.checkoutId === "string" && UUID_RE.test(req.checkoutId) ? req.checkoutId : null;
  const reqSessionId = typeof req?.sessionId === "string" && req.sessionId.trim() ? req.sessionId.trim() : null;
  const reqOrderId = typeof req?.orderId === "string" && UUID_RE.test(req.orderId) ? req.orderId : null;
  const orderId = parsedOrderKey?.orderId ?? reqOrderId;
  const authorizationRef = (isOrderOp ? op.remoteId : pairedOp?.remoteId) ?? reqParentPaymentId ?? null;
  const dispatchRef = !isOrderOp ? op.remoteId : null;

  let order: typeof orders.$inferSelect | null = null;
  const routeWhere = and(
    eq(orders.orgId, orgId),
    eq(orders.paymentProvider, route.paymentProvider),
    eq(orders.providerAccountId, route.accountId),
    eq(orders.merchantAccountId, route.merchantAccountId),
  );
  if (orderId) {
    const [byId] = await db.select().from(orders).where(and(routeWhere, eq(orders.id, orderId))).limit(1);
    order = byId ?? null;
  } else {
    const orderLookupRef = authorizationRef ?? dispatchRef;
    const matchers = [
      ...(reqCheckoutId ? [eq(orders.checkoutId, reqCheckoutId)] : []),
      ...(reqSessionId ? [eq(orders.providerSessionId, reqSessionId)] : []),
      ...(orderLookupRef ? [eq(orders.providerPaymentId, orderLookupRef), eq(orders.providerChargeId, orderLookupRef)] : []),
    ];
    if (matchers.length > 0) {
      const matched = await db.select().from(orders).where(and(routeWhere, or(...matchers))).limit(2);
      if (matched.length > 1) {
        throw new WriteError(409, "Manual authorization operation matches multiple orders");
      }
      order = matched[0] ?? null;
    }
  }

  if (order && authorizationRef && order.providerPaymentId && order.providerPaymentId !== authorizationRef && order.providerChargeId !== authorizationRef) {
    throw new WriteError(409, "Manual authorization payment reference does not match order");
  }

  const siblingOps: ManualSiblingSnapshot[] = order
    ? await db.select({
      operationKey: ops.operationKey,
      operation: ops.operation,
      state: ops.state,
      attemptFence: ops.attemptFence,
    }).from(ops).where(and(
      eq(ops.orgId, orgId),
      eq(ops.paymentProvider, route.paymentProvider),
      eq(ops.providerAccountId, route.accountId),
      eq(ops.merchantAccountId, route.merchantAccountId),
      like(ops.operationKey, `order:${order.id}:%`),
    ))
    : [];

  const reqAmtRaw = extractAmountAndCurrency(req, undefined);
  const reqMinor = reqAmtRaw.amountMinor && /^\d+$/.test(reqAmtRaw.amountMinor) ? BigInt(reqAmtRaw.amountMinor) : null;
  const expectedMinor = family === "manual_capture"
    ? (parsedOrderKey?.amountMinor ?? reqMinor ?? order?.authorizedMinor ?? null)
    : (order?.authorizedMinor ?? parsedOrderKey?.amountMinor ?? reqMinor ?? null);
  return {
    order,
    pairedOp: pairedOp ?? null,
    siblingOps,
    expectedMinor,
    authorizationRef: authorizationRef ?? order?.providerPaymentId ?? null,
    dispatchRef,
  };
}

type PlannedReversalRefund =
  | { kind: "issue"; attempt: number; key: string; priorFailedKey?: string }
  | { kind: "resolved"; attempt: number; key: string; refund: { id: string; status: "succeeded" | "pending" } };

type ReversalTargetContext = {
  checkoutId: string | null;
  sessionId: string | null;
  expectedAmount: Amount;
};

function parseSingleUnique<T>(values: (T | null | undefined)[], equal: (a: T, b: T) => boolean, conflictMessage: string): T | null {
  let chosen: T | null = null;
  for (const val of values) {
    if (val === null || val === undefined) continue;
    if (chosen === null) {
      chosen = val;
    } else if (!equal(chosen, val)) {
      throw new WriteError(409, conflictMessage);
    }
  }
  return chosen;
}

async function loadReversalTargetContext(
  db: Db,
  orgId: string,
  route: Route,
  op: typeof ops.$inferSelect,
  req: Record<string, unknown> | undefined,
  obs: Record<string, unknown> | undefined,
  initialUnsettledCheckout: { id: string; providerSessionId: string | null; providerPaymentId: string | null } | null,
): Promise<ReversalTargetContext> {
  const reqCheckoutId = typeof req?.checkoutId === "string" && UUID_RE.test(req.checkoutId) ? req.checkoutId : null;
  const obsCheckoutId = typeof obs?.checkoutId === "string" && UUID_RE.test(obs.checkoutId) ? obs.checkoutId : null;
  const keyCheckoutRaw = op.operationKey.startsWith("paypal_confirm_")
    ? op.operationKey.slice("paypal_confirm_".length)
    : "";
  const keyCheckoutId = UUID_RE.test(keyCheckoutRaw) ? keyCheckoutRaw : null;
  const initialCheckoutId = initialUnsettledCheckout?.id ?? null;

  let checkoutId = parseSingleUnique(
    [reqCheckoutId, obsCheckoutId, keyCheckoutId, initialCheckoutId],
    (a, b) => a === b,
    "Conflicting checkout identity on payment operation",
  );

  const reqSessionId = typeof req?.sessionId === "string" && req.sessionId.trim() ? req.sessionId.trim() : null;
  const obsSessionId = typeof obs?.sessionId === "string" && obs.sessionId.trim() ? obs.sessionId.trim() : null;
  const initialSessionId = initialUnsettledCheckout?.providerSessionId ?? null;

  let sessionId = parseSingleUnique(
    [reqSessionId, obsSessionId, initialSessionId],
    (a, b) => a === b,
    "Conflicting session identity on payment operation",
  );

  const checkoutMatchers = [
    ...(checkoutId ? [eq(checkouts.id, checkoutId)] : []),
    ...(sessionId ? [eq(checkouts.providerSessionId, sessionId)] : []),
    ...(op.remoteId ? [eq(checkouts.providerPaymentId, op.remoteId)] : []),
  ];
  const matchedCheckouts = checkoutMatchers.length > 0
    ? await db.select({
      id: checkouts.id,
      providerSessionId: checkouts.providerSessionId,
      providerPaymentId: checkouts.providerPaymentId,
      totalMinor: checkouts.totalMinor,
      giftCardMinor: checkouts.giftCardMinor,
      storeCreditMinor: checkouts.storeCreditMinor,
      currency: checkouts.currency,
    }).from(checkouts).where(and(
      eq(checkouts.orgId, orgId),
      eq(checkouts.paymentProvider, route.paymentProvider),
      eq(checkouts.providerAccountId, route.accountId),
      eq(checkouts.merchantAccountId, route.merchantAccountId),
      or(...checkoutMatchers),
    )).limit(2)
    : [];
  if (matchedCheckouts.length > 1) {
    throw new WriteError(409, "Operation matches multiple checkouts; cannot establish unique ownership");
  }
  const chk = matchedCheckouts[0] ?? null;
  if (chk) {
    checkoutId = parseSingleUnique([checkoutId, chk.id], (a, b) => a === b, "Conflicting checkout identity on payment operation");
    sessionId = parseSingleUnique(
      [sessionId, chk.providerSessionId],
      (a, b) => a === b,
      "Conflicting session identity between operation and checkout",
    );
  }

  let createSessionReq: Record<string, unknown> | undefined;
  if (sessionId) {
    const [createOp] = await db.select({ requestDigest: ops.requestDigest }).from(ops).where(and(
      eq(ops.orgId, orgId),
      eq(ops.paymentProvider, route.paymentProvider),
      eq(ops.providerAccountId, route.accountId),
      eq(ops.merchantAccountId, route.merchantAccountId),
      eq(ops.operation, "createSession"),
      eq(ops.remoteId, sessionId),
    )).limit(1);
    if (createOp && /^[0-9a-f]{32}/i.test(createOp.requestDigest)) {
      const [snap] = await db.select({ money: snapshots.money }).from(snapshots).where(and(
        eq(snapshots.orgId, orgId),
        eq(snapshots.id, paypalRequestSnapshotId(createOp.requestDigest)),
      )).limit(1);
      createSessionReq = snap?.money as Record<string, unknown> | undefined;
    }
  }
  const createCheckoutId = typeof createSessionReq?.checkoutId === "string" && UUID_RE.test(createSessionReq.checkoutId)
    ? createSessionReq.checkoutId
    : null;
  checkoutId = parseSingleUnique(
    [checkoutId, createCheckoutId],
    (a, b) => a === b,
    "Conflicting checkout identity between session and operation",
  );

  const parseAmt = (raw: { amountMinor: string | null; currency: string | null }): Amount | null => {
    if (!raw.amountMinor || !raw.currency || !/^\d+$/.test(raw.amountMinor)) return null;
    const minor = BigInt(raw.amountMinor);
    return minor > 0n ? { currency: raw.currency, minor } : null;
  };
  const reqAmt = parseAmt(extractAmountAndCurrency(req, undefined));
  const obsAmt = parseAmt(extractAmountAndCurrency(undefined, obs));
  const createAmt = parseAmt(extractAmountAndCurrency(createSessionReq, undefined));
  const chkAmt: Amount | null = chk && chk.totalMinor !== null
    ? {
      currency: chk.currency,
      minor: subtractMinor(chk.totalMinor, sumMinor([chk.giftCardMinor, chk.storeCreditMinor])),
    }
    : null;
  const expectedAmount = parseSingleUnique(
    [reqAmt, obsAmt, createAmt, chkAmt && chkAmt.minor > 0n ? chkAmt : null],
    (a, b) => a.currency === b.currency && a.minor === b.minor,
    "Conflicting expected amount on payment operation",
  );

  if (!checkoutId && !sessionId) {
    throw new WriteError(409, "Operation lacks verified checkout or session ownership context; cannot reverse");
  }
  if (!expectedAmount) {
    throw new WriteError(409, "Operation lacks verified expected amount and currency; cannot reverse");
  }
  return { checkoutId, sessionId, expectedAmount };
}

function verifyReversalPaymentOwnership(params: {
  route: Route;
  gatewayRoute: Route;
  paymentRef: string;
  live: Payment;
  target: ReversalTargetContext;
}): void {
  const { route, gatewayRoute, paymentRef, live, target } = params;
  if (
    gatewayRoute.orgId !== route.orgId ||
    gatewayRoute.paymentProvider !== route.paymentProvider ||
    gatewayRoute.accountId !== route.accountId ||
    gatewayRoute.merchantAccountId !== route.merchantAccountId
  ) {
    throw new WriteError(409, "Gateway route does not match target operation");
  }
  if (!live.paymentId || (live.paymentId !== paymentRef && live.chargeId !== paymentRef)) {
    throw new WriteError(409, "Provider payment identity does not match target payment reference");
  }
  if (live.amount.currency !== target.expectedAmount.currency || live.amount.minor !== target.expectedAmount.minor) {
    throw new WriteError(
      409,
      `Provider payment amount (${live.amount.minor} ${live.amount.currency}) does not match operation expected amount (${target.expectedAmount.minor} ${target.expectedAmount.currency})`,
    );
  }
  const liveCheckoutId = typeof live.checkoutId === "string" && UUID_RE.test(live.checkoutId) ? live.checkoutId : null;
  const liveSessionId = typeof live.sessionId === "string" && live.sessionId.trim() ? live.sessionId.trim() : null;
  if (!liveCheckoutId && !liveSessionId) {
    throw new WriteError(409, "Provider payment lacks ownership metadata proving it belongs to this checkout");
  }
  if (target.checkoutId) {
    if (!liveCheckoutId) {
      throw new WriteError(409, "Provider payment lacks checkout ownership metadata");
    }
    if (liveCheckoutId !== target.checkoutId) {
      throw new WriteError(409, "Provider payment belongs to a different checkout");
    }
  }
  if (target.sessionId) {
    if (!liveSessionId) {
      throw new WriteError(409, "Provider payment lacks session ownership metadata");
    }
    if (liveSessionId !== target.sessionId) {
      throw new WriteError(409, "Provider payment belongs to a different session");
    }
  }
}

async function quarantineAmbiguousReversalParent(
  db: Db,
  route: Route,
  parentOpKey: string,
  at: Date,
  reason: string,
  childKeys: readonly string[],
): Promise<void> {
  logger.warn("reconciliation.ambiguous_reversal_history", {
    orgId: route.orgId,
    provider: route.paymentProvider,
    operationKey: parentOpKey,
    reason,
    childKeys,
  });
  await withTx(db, async (tx) => {
    const parentWhere = and(
      eq(ops.orgId, route.orgId),
      eq(ops.paymentProvider, route.paymentProvider),
      eq(ops.providerAccountId, route.accountId),
      eq(ops.merchantAccountId, route.merchantAccountId),
      eq(ops.operationKey, parentOpKey),
    );
    const [locked] = await tx.select().from(ops).where(parentWhere).for("update");
    if (!locked || locked.state === "refused") return;
    await tx.update(ops).set({
      state: "unknown",
      lastErrorCode: PAYPAL_AMBIGUOUS_REFUND_ERROR,
      leaseUntil: null,
      nextDueAt: null,
      updatedAt: at,
    }).where(parentWhere);
  }, { orgId: route.orgId });
}

async function planReversalRefundAttempt(
  db: Db,
  route: Route,
  parentOp: typeof ops.$inferSelect,
  gateway: PaymentGatewayPort,
  now: Date,
): Promise<PlannedReversalRefund> {
  const refundBase = `recon_refund_${parentOp.operationKey}`;
  const claimBase = `recon_claim_${refundBase}`;
  const [childRows, claimRows] = await Promise.all([
    db.select().from(ops).where(and(
      eq(ops.orgId, route.orgId),
      eq(ops.paymentProvider, route.paymentProvider),
      eq(ops.providerAccountId, route.accountId),
      eq(ops.merchantAccountId, route.merchantAccountId),
      eq(ops.operation, "refund"),
      or(
        eq(ops.operationKey, refundBase),
        sql`${ops.operationKey} LIKE ${escapeSqlLike(refundBase) + "\\_%"} ESCAPE '\\'`,
      ),
    )).orderBy(desc(ops.createdAt)),
    db.select().from(ops).where(and(
      eq(ops.orgId, route.orgId),
      eq(ops.paymentProvider, route.paymentProvider),
      eq(ops.providerAccountId, route.accountId),
      eq(ops.merchantAccountId, route.merchantAccountId),
      eq(ops.operation, REVERSAL_CLAIM_OPERATION),
      or(
        eq(ops.operationKey, claimBase),
        sql`${ops.operationKey} LIKE ${escapeSqlLike(claimBase) + "\\_%"} ESCAPE '\\'`,
      ),
    )).orderBy(desc(ops.createdAt)),
  ]);

  const matchedChildRows = childRows.filter(
    (row) => parseReversalAttemptKey("recon_refund", parentOp.operationKey, row.operationKey) !== null,
  );
  const childKeySet = new Set(matchedChildRows.map((row) => row.operationKey));
  for (const claim of claimRows) {
    if (claim.state === "refused" || claim.state === "confirmed") continue;
    const parsedClaim = parseReversalClaimKey("recon_refund", parentOp.operationKey, claim.operationKey);
    if (!parsedClaim) continue;
    const { claimedKey, parsed } = parsedClaim;
    if (childKeySet.has(claimedKey)) continue;
    if (claim.state === "sent" && claim.leaseUntil && claim.leaseUntil > now) {
      throw new WriteError(409, "A reversal refund attempt is already in progress");
    }
    const foundClaim = await gateway.findOperation(claimedKey, callOpts);
    if (foundClaim.ok && foundClaim.value && "status" in foundClaim.value) {
      if (foundClaim.value.status === "failed") {
        await withTx(db, async (tx) => {
          await tx.update(ops).set({
            state: "refused",
            lastErrorCode: "reconciled_failed",
            leaseUntil: null,
            nextDueAt: null,
            updatedAt: now,
          }).where(and(
            eq(ops.orgId, route.orgId),
            eq(ops.paymentProvider, route.paymentProvider),
            eq(ops.providerAccountId, route.accountId),
            eq(ops.merchantAccountId, route.merchantAccountId),
            eq(ops.operationKey, claim.operationKey),
          ));
        }, { orgId: route.orgId });
        continue;
      }
      const attemptNumber = parsed.kind === "legacy" ? Math.max(2, matchedChildRows.length + 1) : parsed.attempt;
      return {
        kind: "resolved",
        attempt: attemptNumber,
        key: claimedKey,
        refund: { id: foundClaim.value.id, status: foundClaim.value.status },
      };
    }
    if (!foundClaim.ok && foundClaim.error.kind === "retryable") {
      throw new WriteError(502, "Could not inspect in-flight reversal refund claim");
    }
    throw new WriteError(409, "Previous reversal refund claim outcome is still unknown; original attempt identity preserved");
  }

  const history = analyzeReversalHistory("recon_refund", parentOp.operationKey, matchedChildRows);
  if (history.kind === "ambiguous") {
    await quarantineAmbiguousReversalParent(
      db,
      route,
      parentOp.operationKey,
      now,
      history.reason,
      history.rows.map((r) => r.operationKey),
    );
    throw new WriteError(409, "Ambiguous reversal history quarantined for manual resolution; refusing new reversal attempt");
  }
  if (history.kind === "empty") {
    return { kind: "issue", attempt: 1, key: reversalOperationKey("recon_refund", parentOp.operationKey, 1) };
  }

  const { row: child, attemptNumber, nextAttempt } = history;
  const nextKey = reversalOperationKey("recon_refund", parentOp.operationKey, nextAttempt);

  if (child.state === "refused") {
    return { kind: "issue", attempt: nextAttempt, key: nextKey };
  }

  const found = await gateway.findOperation(child.operationKey, callOpts);
  if (found.ok && found.value && "status" in found.value) {
    if (found.value.status === "failed") {
      return { kind: "issue", attempt: nextAttempt, key: nextKey, priorFailedKey: child.operationKey };
    }
    return {
      kind: "resolved",
      attempt: attemptNumber,
      key: child.operationKey,
      refund: { id: found.value.id, status: found.value.status },
    };
  }
  if (!found.ok && found.error.kind === "retryable") {
    throw new WriteError(502, "Could not inspect active reversal refund attempt");
  }
  if (!found.ok) {
    throw new WriteError(409, "Could not confirm terminal failure of active reversal refund attempt; original attempt identity preserved");
  }
  throw new WriteError(409, "Active reversal refund attempt outcome is still unknown; wait for reconciliation before retrying");
}

async function planReversalVoidAttempt(
  db: Db,
  route: Route,
  parentOp: typeof ops.$inferSelect,
  gateway: PaymentGatewayPort,
  now: Date,
): Promise<{ kind: "issue"; attempt: number; key: string } | { kind: "resolved"; attempt: number; key: string; paymentId: string }> {
  const voidBase = `recon_void_${parentOp.operationKey}`;
  const claimBase = `recon_claim_${voidBase}`;
  const [childRows, claimRows] = await Promise.all([
    db.select().from(ops).where(and(
      eq(ops.orgId, route.orgId),
      eq(ops.paymentProvider, route.paymentProvider),
      eq(ops.providerAccountId, route.accountId),
      eq(ops.merchantAccountId, route.merchantAccountId),
      eq(ops.operation, "void"),
      or(
        eq(ops.operationKey, voidBase),
        sql`${ops.operationKey} LIKE ${escapeSqlLike(voidBase) + "\\_%"} ESCAPE '\\'`,
      ),
    )).orderBy(desc(ops.createdAt)),
    db.select().from(ops).where(and(
      eq(ops.orgId, route.orgId),
      eq(ops.paymentProvider, route.paymentProvider),
      eq(ops.providerAccountId, route.accountId),
      eq(ops.merchantAccountId, route.merchantAccountId),
      eq(ops.operation, REVERSAL_CLAIM_OPERATION),
      or(
        eq(ops.operationKey, claimBase),
        sql`${ops.operationKey} LIKE ${escapeSqlLike(claimBase) + "\\_%"} ESCAPE '\\'`,
      ),
    )).orderBy(desc(ops.createdAt)),
  ]);

  const matchedChildRows = childRows.filter(
    (row) => parseReversalAttemptKey("recon_void", parentOp.operationKey, row.operationKey) !== null,
  );
  const childKeySet = new Set(matchedChildRows.map((row) => row.operationKey));
  for (const claim of claimRows) {
    if (claim.state === "refused" || claim.state === "confirmed") continue;
    const parsedClaim = parseReversalClaimKey("recon_void", parentOp.operationKey, claim.operationKey);
    if (!parsedClaim) continue;
    const { claimedKey, parsed } = parsedClaim;
    if (childKeySet.has(claimedKey)) continue;
    if (claim.state === "sent" && claim.leaseUntil && claim.leaseUntil > now) {
      throw new WriteError(409, "A reversal void attempt is already in progress");
    }
    const foundClaim = await gateway.findOperation(claimedKey, callOpts);
    if (foundClaim.ok && foundClaim.value && "state" in foundClaim.value && foundClaim.value.state === "voided" && foundClaim.value.paymentId) {
      const attemptNumber = parsed.kind === "legacy" ? Math.max(2, matchedChildRows.length + 1) : parsed.attempt;
      return { kind: "resolved", attempt: attemptNumber, key: claimedKey, paymentId: foundClaim.value.paymentId };
    }
    if (!foundClaim.ok && foundClaim.error.kind === "retryable") {
      throw new WriteError(502, "Could not inspect in-flight reversal void claim");
    }
    throw new WriteError(409, "Previous reversal void claim outcome is still unknown; original attempt identity preserved");
  }

  const history = analyzeReversalHistory("recon_void", parentOp.operationKey, matchedChildRows);
  if (history.kind === "ambiguous") {
    await quarantineAmbiguousReversalParent(
      db,
      route,
      parentOp.operationKey,
      now,
      history.reason,
      history.rows.map((r) => r.operationKey),
    );
    throw new WriteError(409, "Ambiguous reversal void history quarantined for manual resolution; refusing new reversal attempt");
  }
  if (history.kind === "empty") {
    return { kind: "issue", attempt: 1, key: reversalOperationKey("recon_void", parentOp.operationKey, 1) };
  }

  const { row: child, attemptNumber, nextAttempt } = history;
  const nextKey = reversalOperationKey("recon_void", parentOp.operationKey, nextAttempt);
  if (child.state === "refused") {
    return { kind: "issue", attempt: nextAttempt, key: nextKey };
  }
  if (child.state === "confirmed" && child.remoteId) {
    return { kind: "resolved", attempt: attemptNumber, key: child.operationKey, paymentId: child.remoteId };
  }
  const found = await gateway.findOperation(child.operationKey, callOpts);
  if (found.ok && found.value && "state" in found.value && found.value.state === "voided" && found.value.paymentId) {
    return { kind: "resolved", attempt: attemptNumber, key: child.operationKey, paymentId: found.value.paymentId };
  }
  if (!found.ok && found.error.kind === "retryable") {
    throw new WriteError(502, "Could not inspect active reversal void attempt");
  }
  if (!found.ok) {
    throw new WriteError(409, "Could not confirm terminal failure of active reversal void attempt; original attempt identity preserved");
  }
  throw new WriteError(409, "Active reversal void attempt outcome is still unknown; wait for reconciliation before retrying");
}

async function assertRefundRefUnclaimedInTx(
  tx: Tx,
  orgId: string,
  route: Route,
  opKey: string,
  refId: string,
): Promise<void> {
  const [claimedOp, claimedRefund, claimedTx] = await Promise.all([
    tx.select({ key: ops.operationKey }).from(ops).where(and(
      eq(ops.orgId, orgId),
      eq(ops.paymentProvider, route.paymentProvider),
      eq(ops.providerAccountId, route.accountId),
      eq(ops.merchantAccountId, route.merchantAccountId),
      ne(ops.operationKey, opKey),
      eq(ops.remoteId, refId),
    )).limit(1),
    tx.select({ id: refunds.id }).from(refunds).where(and(
      eq(refunds.orgId, orgId),
      eq(refunds.paymentProvider, route.paymentProvider),
      eq(refunds.providerAccountId, route.accountId),
      eq(refunds.merchantAccountId, route.merchantAccountId),
      ...(UUID_RE.test(opKey) ? [ne(refunds.id, opKey)] : []),
      eq(refunds.providerRefundId, refId),
    )).limit(1),
    tx.select({ id: paymentTransactions.id }).from(paymentTransactions).where(and(
      eq(paymentTransactions.orgId, orgId),
      eq(paymentTransactions.provider, route.paymentProvider),
      eq(paymentTransactions.providerAccountId, route.accountId),
      eq(paymentTransactions.merchantAccountId, route.merchantAccountId),
      eq(paymentTransactions.providerObjectId, refId),
      or(isNull(paymentTransactions.providerEventId), ne(paymentTransactions.providerEventId, opKey)),
    )).limit(1),
  ]);
  if (claimedOp.length > 0 || claimedRefund.length > 0 || claimedTx.length > 0) {
    throw new WriteError(409, "Provider refund reference is already claimed by another operation, refund, or transaction");
  }
}

type VerifiedUnboundRefundOwnership = {
  refund: Refund;
  correlationTag: string | null;
  attempt: number | null;
};

async function verifyUnboundRefundReferenceOwnership(params: {
  db: Db;
  orgId: string;
  route: Route;
  op: typeof ops.$inferSelect;
  req: Record<string, unknown> | undefined;
  gateway: PaymentGatewayPort;
  providerReferenceId: string;
  captureId: string;
  parentId: string;
  expectedAmount: Amount;
  expectedStatus: "failed" | "succeeded";
}): Promise<VerifiedUnboundRefundOwnership> {
  const { db, orgId, route, op, req, gateway, providerReferenceId, captureId, parentId, expectedAmount, expectedStatus } = params;
  const [existingOp, existingRefund, existingTx] = await Promise.all([
    db.select({ key: ops.operationKey }).from(ops).where(and(
      eq(ops.orgId, orgId),
      eq(ops.paymentProvider, route.paymentProvider),
      eq(ops.providerAccountId, route.accountId),
      eq(ops.merchantAccountId, route.merchantAccountId),
      ne(ops.operationKey, op.operationKey),
      eq(ops.remoteId, providerReferenceId),
    )).limit(1),
    db.select({ id: refunds.id }).from(refunds).where(and(
      eq(refunds.orgId, orgId),
      eq(refunds.paymentProvider, route.paymentProvider),
      eq(refunds.providerAccountId, route.accountId),
      eq(refunds.merchantAccountId, route.merchantAccountId),
      ...(UUID_RE.test(op.operationKey) ? [ne(refunds.id, op.operationKey)] : []),
      eq(refunds.providerRefundId, providerReferenceId),
    )).limit(1),
    db.select({ id: paymentTransactions.id }).from(paymentTransactions).where(and(
      eq(paymentTransactions.orgId, orgId),
      eq(paymentTransactions.provider, route.paymentProvider),
      eq(paymentTransactions.providerAccountId, route.accountId),
      eq(paymentTransactions.merchantAccountId, route.merchantAccountId),
      eq(paymentTransactions.providerObjectId, providerReferenceId),
      or(isNull(paymentTransactions.providerEventId), ne(paymentTransactions.providerEventId, op.operationKey)),
    )).limit(1),
  ]);
  if (existingOp.length > 0 || existingRefund.length > 0 || existingTx.length > 0) {
    throw new WriteError(409, "Provider refund reference is already claimed by another operation, refund, or transaction");
  }

  const preAttemptInfo = route.paymentProvider === "paypal"
    ? await readPayPalRefundAttemptInfo(db, orgId, op.requestDigest)
    : null;
  const found = await gateway.findOperation(op.operationKey, callOpts);
  if (found.ok && found.value && "status" in found.value) {
    if (found.value.id !== providerReferenceId) {
      throw new WriteError(409, `${route.paymentProvider} refund reference does not match correlated refund for this operation`);
    }
    if (found.value.amount.currency !== expectedAmount.currency || found.value.amount.minor !== expectedAmount.minor) {
      throw new WriteError(409, `${route.paymentProvider} refund amount does not match operation`);
    }
    if (found.value.status !== expectedStatus) {
      throw new WriteError(
        409,
        `${route.paymentProvider} refund is ${found.value.status}, cannot ${expectedStatus === "succeeded" ? "confirm" : "mark failed"}`,
      );
    }
    const foundTag = "correlationTag" in found.value && typeof (found.value as { correlationTag?: unknown }).correlationTag === "string"
      ? ((found.value as { correlationTag: string }).correlationTag.trim() || null)
      : null;
    if (route.paymentProvider === "paypal") {
      const eligibility = await verifyPayPalRefundCandidateForCurrentAttempt(db, orgId, op, req, {
        id: found.value.id,
        correlationTag: foundTag,
      });
      if (!eligibility.ok) {
        throw new WriteError(409, eligibility.message);
      }
      if (preAttemptInfo && eligibility.attempt !== preAttemptInfo.attempt) {
        throw new WriteError(409, "PayPal refund attempt changed during reconciliation; retry");
      }
      return { refund: found.value, correlationTag: foundTag, attempt: eligibility.attempt };
    }
    return { refund: found.value, correlationTag: foundTag, attempt: null };
  }
  if (!found.ok && found.error.kind === "retryable") {
    throw new WriteError(502, `Could not verify ${route.paymentProvider} refund ownership`);
  }
  if (!found.ok && found.error.kind === "provider" && found.error.reason === "ambiguous_refund") {
    const ppAttemptInfo = route.paymentProvider === "paypal"
      ? await readPayPalRefundAttemptInfo(db, orgId, op.requestDigest)
      : null;
    if (preAttemptInfo && ppAttemptInfo && ppAttemptInfo.attempt !== preAttemptInfo.attempt) {
      throw new WriteError(409, "PayPal refund attempt changed during reconciliation; retry");
    }
    const candSnapId = route.paymentProvider === "paypal"
      ? paypalAmbiguousCandidatesSnapshotId(op.requestDigest, ppAttemptInfo!.attempt)
      : route.paymentProvider === "braintree"
        ? braintreeAmbiguousCandidatesSnapshotId(op.requestDigest)
        : null;
    const [candSnap] = candSnapId
      ? await db.select({ money: snapshots.money }).from(snapshots)
        .where(and(eq(snapshots.orgId, orgId), eq(snapshots.id, candSnapId))).limit(1)
      : [];
    const candidates = extractCandidates(candSnap?.money as Record<string, unknown> | undefined);
    const matchedCandidate = candidates.find(
      (c) => c.id === providerReferenceId
        && c.amountMinor === String(expectedAmount.minor)
        && c.currency === expectedAmount.currency,
    );
    if (!matchedCandidate) {
      throw new WriteError(409, `${route.paymentProvider} refund reference is not a verified candidate for this operation`);
    }
    const verified = await verifyLiveRefund(gateway, route, {
      refId: providerReferenceId,
      captureId,
      providerPaymentId: parentId,
      amount: expectedAmount,
    });
    if (!verified || verified.status !== expectedStatus) {
      throw new WriteError(
        409,
        `${route.paymentProvider} refund is ${verified?.status ?? "missing"}, cannot ${expectedStatus === "succeeded" ? "confirm" : "mark failed"}`,
      );
    }
    if (route.paymentProvider === "paypal") {
      const eligibility = await verifyPayPalRefundCandidateForCurrentAttempt(db, orgId, op, req, {
        id: verified.id,
        correlationTag: verified.correlationTag,
      });
      if (!eligibility.ok) {
        throw new WriteError(409, eligibility.message);
      }
      if (ppAttemptInfo && eligibility.attempt !== ppAttemptInfo.attempt) {
        throw new WriteError(409, "PayPal refund attempt changed during reconciliation; retry");
      }
      return { refund: verified, correlationTag: verified.correlationTag, attempt: eligibility.attempt };
    }
    return { refund: verified, correlationTag: verified.correlationTag, attempt: null };
  }
  throw new WriteError(
    409,
    `${route.paymentProvider} refund reference could not be correlated with this unbound operation`,
  );
}

function hasActiveOpLease(row: typeof ops.$inferSelect, now: Date): boolean {
  return row.state !== "confirmed" && row.state !== "refused" && row.leaseUntil !== null && row.leaseUntil > now;
}

function revalidateLockedManualAuthorizationOps(params: {
  op: typeof ops.$inferSelect;
  manualCtx: ManualAuthorizationContext;
  lockedOps: readonly (typeof ops.$inferSelect)[];
  lockedOrderId: string | null;
  mode: "confirm" | "mark_failed";
  family: "manual_capture" | "manual_void";
  resolvedAt: Date;
  verifiedProviderStatus?: string;
}): typeof ops.$inferSelect | undefined {
  const { op, manualCtx, lockedOps, lockedOrderId, mode, family, resolvedAt, verifiedProviderStatus } = params;
  const initialPaired = manualCtx.pairedOp;
  const dispatchCandidateKey = (op.operation === "order_capture" || op.operation === "order_void") && op.requestDigest
    ? op.requestDigest
    : null;
  let lockedPaired: typeof ops.$inferSelect | undefined;
  if (initialPaired) {
    lockedPaired = lockedOps.find((row) => row.operationKey === initialPaired.operationKey);
    if (!lockedPaired || lockedPaired.attemptFence !== initialPaired.attemptFence) {
      throw new WriteError(409, "Paired manual authorization operation attempt changed during reconciliation; retry");
    }
    if (hasActiveOpLease(lockedPaired, resolvedAt)) {
      throw new WriteError(
        409,
        `Paired manual authorization operation has an active lease; wait for lease expiry before ${mode === "confirm" ? "confirming" : "marking failed"}`,
      );
    }
    if (mode === "mark_failed" && lockedPaired.state === "confirmed") {
      throw new WriteError(409, "Paired manual authorization operation is already confirmed");
    }
    if (mode === "confirm" && lockedPaired.state === "refused") {
      throw new WriteError(409, "Paired manual authorization operation is already refused");
    }
  } else if (dispatchCandidateKey) {
    const lateDispatch = lockedOps.find((row) => row.operationKey === dispatchCandidateKey);
    if (lateDispatch && (mode === "confirm" || lateDispatch.state !== "refused")) {
      throw new WriteError(
        409,
        lateDispatch.state === "refused"
          ? "Paired manual authorization operation is already refused"
          : "A new manual authorization dispatch appeared during reconciliation; retry",
      );
    }
  }

  if (lockedOrderId) {
    const orderPrefix = `order:${lockedOrderId}:`;
    const initialSiblings = new Map(manualCtx.siblingOps.map((row) => [row.operationKey, row]));
    for (const row of lockedOps) {
      if (row.operationKey === op.operationKey || row.operationKey === initialPaired?.operationKey) continue;
      if (!row.operationKey.startsWith(orderPrefix)) continue;
      if (hasActiveOpLease(row, resolvedAt)) {
        throw new WriteError(409, "Another manual authorization attempt is currently in progress on this order");
      }
      const priorSibling = initialSiblings.get(row.operationKey);
      if (!priorSibling) {
        throw new WriteError(409, "A new manual authorization sibling operation appeared during reconciliation; retry");
      }
      if (row.attemptFence !== priorSibling.attemptFence) {
        throw new WriteError(409, "Another manual authorization operation attempt changed during reconciliation; retry");
      }
      if (
        mode === "confirm"
        && (row.operation === "order_capture" || row.operation === "order_void")
        && row.state === "confirmed"
      ) {
        throw new WriteError(409, "Another manual authorization operation is already confirmed on this order");
      }
      if (
        mode === "mark_failed"
        && family === "manual_capture"
        && verifiedProviderStatus === "authorized"
        && row.operation === "order_capture"
        && row.state === "confirmed"
      ) {
        throw new WriteError(409, "Order capture was confirmed on another operation during reconciliation");
      }
    }
  }
  return lockedPaired;
}

async function revalidateLockedOp(
  tx: Tx,
  orgId: string,
  route: Route,
  lockedOp: typeof ops.$inferSelect | undefined,
  req: Record<string, unknown> | undefined,
  obs: Record<string, unknown> | undefined,
  opts: {
    allowConfirmedUnsettled?: boolean;
    allowPendingReversal?: boolean;
    expectedRemoteId?: string;
    allowRefusedJustDiscovered?: boolean;
    expectedAttemptFence?: number;
    rejectActiveLease?: boolean;
    now?: Date;
  } = {},
) {
  if (!lockedOp) throw new WriteError(404, "Payment reconciliation operation not found");
  if (lockedOp.state === "refused") {
    const justDiscoveredFailedRefund = Boolean(
      opts.allowRefusedJustDiscovered
      && lockedOp.operation === "refund"
      && lockedOp.lastErrorCode === PAYPAL_REFUND_FAILED_ERROR
      && opts.expectedRemoteId
      && lockedOp.remoteId === opts.expectedRemoteId,
    );
    if (!justDiscoveredFailedRefund) throw new WriteError(409, "Operation is already refused");
  }
  if ((lockedOp.lastErrorCode === RECONCILED_REFUND_PENDING_ERROR || lockedOp.lastErrorCode === RECONCILED_VOID_PENDING_ERROR)
      && !opts.allowPendingReversal) {
    throw new WriteError(409, "Reversal is already pending; wait for settlement before resolving");
  }
  if (opts.expectedRemoteId && lockedOp.remoteId && lockedOp.remoteId !== opts.expectedRemoteId) {
    throw new WriteError(409, "Operation is already bound to a different provider reference");
  }
  if (opts.expectedAttemptFence !== undefined && lockedOp.attemptFence !== opts.expectedAttemptFence) {
    throw new WriteError(409, "Operation attempt changed during reconciliation; retry");
  }
  if (opts.rejectActiveLease && hasActiveOpLease(lockedOp, opts.now ?? new Date())) {
    throw new WriteError(409, "Operation has an active lease; wait for lease expiry before resolving");
  }
  if (lockedOp.state === "confirmed" && lockedOp.nextDueAt === null) {
    const unsettled = opts.allowConfirmedUnsettled
      ? await findUnsettledOpenCheckout(tx, orgId, route, lockedOp, req, obs)
      : null;
    if (!unsettled) throw new WriteError(409, "Operation is already confirmed and settled");
  }
  return lockedOp;
}

async function lockAndRevalidateOp(
  tx: Tx,
  orgId: string,
  route: Route,
  opWhere: ReturnType<typeof and>,
  req: Record<string, unknown> | undefined,
  obs: Record<string, unknown> | undefined,
  opts: {
    allowConfirmedUnsettled?: boolean;
    allowPendingReversal?: boolean;
    expectedRemoteId?: string;
    allowRefusedJustDiscovered?: boolean;
    expectedAttemptFence?: number;
    rejectActiveLease?: boolean;
    now?: Date;
  } = {},
) {
  const [lockedOp] = await tx.select().from(ops).where(opWhere).for("update");
  return revalidateLockedOp(tx, orgId, route, lockedOp, req, obs, opts);
}

export function paymentReconciliationExecutors(deps: ExecutorDeps): Executors {
  return {
    "cm.payment.reconciliation_resolve": personOnly("resolve a payment reconciliation item", async ({ db, orgId, requestId, requester }, params) => {
      const operationId = typeof params.operationId === "string" && params.operationId.trim() ? params.operationId.trim() : "";
      if (!operationId || operationId.length > 512) throw new UserError(400, "Invalid operationId", { field: "operationId" });
      const { resolution, providerReferenceId, reason } = parseResolveBody({
        resolution: params.resolution,
        ...(params.providerReferenceId !== undefined ? { providerReferenceId: params.providerReferenceId } : {}),
        reason: params.reason,
      });

      const target = await loadOpTarget(db, orgId, operationId);
      if (!target) throw new WriteError(404, "Payment reconciliation operation not found");

      const resolvedBy = principalIdOf(requester);
      const resolvedAt = new Date();
      const auditId = reconciliationAuditSnapshotId(requestId, operationId);
      const recordAuditSnapshot = (
        tx: Tx,
        currency: string,
        provider: PaymentProviderId,
        providerRef: string | null,
        extra: Record<string, unknown> = {},
      ) => tx.insert(snapshots).values({
        orgId,
        id: auditId,
        money: {
          kind: "payment_reconciliation_resolution",
          requestId,
          operationId,
          provider,
          resolution,
          providerReferenceId: providerRef,
          reason,
          resolvedBy,
          actorDisplay: requester.display,
          resolvedAt: resolvedAt.toISOString(),
          ...extra,
        },
        currency,
        lines: [],
        tax: {},
        createdAt: resolvedAt,
      }).onConflictDoNothing();

      if (target.kind === "refund") {
        const { refund, order, route } = target;
        if (refund.status !== "pending") {
          throw new WriteError(409, `Refund is already ${refund.status}`);
        }
        const captureId = order.providerChargeId ?? refund.providerPaymentId;
        const refId = providerReferenceId ?? refund.providerRefundId;
        const providerPaymentId = refund.providerPaymentId;
        if (!allowedResolutionsForReconciliationItem(route.paymentProvider, "external_refund").includes(resolution)) {
          throw new WriteError(409, `${resolution} is not valid for a ${route.paymentProvider} pending external refund`);
        }
        if (!refId || !providerPaymentId || !captureId) {
          throw new WriteError(409, "Pending refund lacks provider reference identity");
        }
        if (refund.providerRefundId && providerReferenceId && refund.providerRefundId !== providerReferenceId) {
          throw new WriteError(409, "Pending refund is already bound to a different provider reference");
        }
        let prePayPalOwnership: PayPalDirectRefundOwnership | null = null;
        if (route.paymentProvider === "paypal") {
          prePayPalOwnership = await assertPayPalDirectRefundOwnership(db, orgId, route, refund, refId, resolution);
        }
        const gateway = await resolveGateway(db, deps, route, order.currency);
        const expectedAmount: Amount = { currency: order.currency, minor: refund.amountMinor };
        const verified = await verifyLiveRefund(gateway, route, { refId, captureId, providerPaymentId, amount: expectedAmount });

        const targetStatus = resolution === "confirm" ? "succeeded" : "failed";
        if (!verified || verified.status !== targetStatus) {
          throw new WriteError(
            409,
            `${route.paymentProvider} refund is ${verified?.status ?? "missing"}, cannot ${resolution === "confirm" ? "confirm" : "mark failed"}`,
          );
        }
        if (route.paymentProvider === "paypal" && prePayPalOwnership?.primaryOp) {
          const eligibility = await verifyPayPalRefundCandidateForCurrentAttempt(
            db,
            orgId,
            prePayPalOwnership.primaryOp,
            prePayPalOwnership.req,
            { id: verified.id, correlationTag: verified.correlationTag },
          );
          if (!eligibility.ok) {
            throw new WriteError(409, eligibility.message);
          }
          if (eligibility.attempt !== prePayPalOwnership.attempt) {
            throw new WriteError(409, "PayPal refund attempt changed during reconciliation; retry");
          }
        }
        const attribution = verifyDirectRefundAttribution({
          provider: route.paymentProvider,
          refundId: refund.id,
          alreadyBound: Boolean(refund.providerRefundId),
          correlationTag: verified.correlationTag,
          matchesRefundKey: directRefundMatcher(
            route.paymentProvider,
            prePayPalOwnership ? { attempt: prePayPalOwnership.attempt, req: prePayPalOwnership.req } : undefined,
          ),
        });
        if (!attribution.ok) {
          throw new WriteError(409, attribution.message);
        }
        const body = buildResolveResponse({
          operationId,
          operation: "external_refund",
          provider: route.paymentProvider,
          resolution,
          state: resolution === "confirm" ? "confirmed" : "refused",
          resolutionStatus: "resolved",
          providerStatus: verified.status,
          nextDueAt: null,
          providerReferenceId: refId,
          resolvedBy,
          resolvedAt,
        });
        await withTx(db, async (tx) => {
          if (route.paymentProvider === "paypal") {
            await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${digest([
              route.orgId,
              route.merchantAccountId,
              "paypal:capture:" + captureId,
            ])},0))`);
          }
          // Global lock order: orders -> refunds -> provider_operations.
          await tx.select({ id: orders.id }).from(orders)
            .where(and(eq(orders.orgId, orgId), eq(orders.id, order.id))).for("update");
          const [lockedRefund] = await tx.select().from(refunds)
            .where(and(eq(refunds.orgId, orgId), eq(refunds.id, refund.id))).for("update");
          if (!lockedRefund) throw new WriteError(404, "Pending refund not found");
          if (lockedRefund.status !== "pending") throw new WriteError(409, `Refund is already ${lockedRefund.status}`);
          if (lockedRefund.providerRefundId && lockedRefund.providerRefundId !== refId) {
            throw new WriteError(409, "Pending refund is already bound to a different provider reference");
          }
          let lockedPayPalOwnership: PayPalDirectRefundOwnership | null = null;
          if (route.paymentProvider === "paypal") {
            lockedPayPalOwnership = await assertPayPalDirectRefundOwnership(tx, orgId, route, lockedRefund, refId, resolution, {
              forUpdate: true,
              verified: { id: verified.id, correlationTag: verified.correlationTag },
              expectedPrimaryOpKey: prePayPalOwnership?.primaryOp?.operationKey ?? null,
              expectedPrimaryOpFence: prePayPalOwnership?.primaryOp?.attemptFence,
              expectedAttempt: prePayPalOwnership?.attempt,
            });
          }
          const lockedAttribution = verifyDirectRefundAttribution({
            provider: route.paymentProvider,
            refundId: lockedRefund.id,
            alreadyBound: Boolean(lockedRefund.providerRefundId),
            correlationTag: verified.correlationTag,
            matchesRefundKey: directRefundMatcher(
              route.paymentProvider,
              lockedPayPalOwnership ? { attempt: lockedPayPalOwnership.attempt, req: lockedPayPalOwnership.req } : undefined,
            ),
          });
          if (!lockedAttribution.ok) {
            throw new WriteError(409, lockedAttribution.message);
          }
          if (!lockedRefund.providerRefundId) {
            await assertRefundRefUnclaimedInTx(tx, orgId, route, lockedRefund.id, refId);
            await tx.update(refunds).set({ providerRefundId: refId })
              .where(and(eq(refunds.orgId, orgId), eq(refunds.id, lockedRefund.id), isNull(refunds.providerRefundId)));
          }
          await recordAuditSnapshot(tx, order.currency, route.paymentProvider, refId, {
            verifiedProviderStatus: verified.status,
            correlationTag: verified.correlationTag,
          });
          if (route.paymentProvider === "paypal") {
            await tx.insert(snapshots).values({
              orgId,
              id: paypalExternalRefundSnapshotId(route, refId, targetStatus),
              money: {
                kind: "paypal_external_refund_observation",
                value: serializePayPalOperation({ id: refId, paymentId: captureId, amount: expectedAmount, status: targetStatus }),
                observedAt: resolvedAt.toISOString(),
              },
              currency: order.currency,
              lines: [],
              tax: {},
              createdAt: resolvedAt,
            }).onConflictDoNothing();
          }
          await settleDirectRefund(tx, {
            kind: "refund",
            route,
            version: 1,
            eventId: `reconcile:${requestId}`,
            occurredAt: resolvedAt.toISOString(),
            providerPaymentId,
            providerChargeId: captureId,
            providerRefundId: refId,
            refund: { id: refId, paymentId: providerPaymentId, amount: expectedAmount, status: targetStatus },
          }, resolvedAt);
          await storeExecutionResult(tx, orgId, requestId, { status: 200, body });
        }, { orgId });
        return { status: 200, body };
      }

      const { op, route, req, obs } = target;
      const baseOpSpec = getReconciliationOperationSpec(op.operation);
      if (!baseOpSpec) {
        throw new WriteError(409, `Operation kind ${op.operation} cannot be resolved through payment reconciliation`);
      }
      if (!allowedResolutionsForReconciliationItem(route.paymentProvider, op.operation).includes(resolution)) {
        throw new WriteError(409, `${resolution} is not valid for ${route.paymentProvider} ${op.operation} operations`);
      }
      if (op.state === "refused") {
        throw new WriteError(409, "Operation is already refused");
      }
      const initialUnsettledCheckout = op.state === "confirmed" && op.operation === "confirm"
        ? await findUnsettledOpenCheckout(db, orgId, route, op, req, obs)
        : null;
      if (op.state === "confirmed" && op.nextDueAt === null && !initialUnsettledCheckout) {
        throw new WriteError(409, "Operation is already confirmed and settled");
      }
      const opWhere = and(
        eq(ops.orgId, orgId),
        eq(ops.paymentProvider, route.paymentProvider),
        eq(ops.providerAccountId, route.accountId),
        eq(ops.merchantAccountId, route.merchantAccountId),
        eq(ops.operationKey, op.operationKey),
      );
      const { currency } = extractAmountAndCurrency(req, obs);
      const auditCurrency = currency ?? "USD";

      if (resolution === "bind_candidate") {
        if (op.operation !== "refund" || (route.paymentProvider !== "braintree" && route.paymentProvider !== "paypal")) {
          throw new WriteError(409, "bind_candidate is only valid for Braintree or PayPal refund operations");
        }
        if (op.remoteId && op.remoteId !== providerReferenceId) {
          throw new WriteError(409, "Operation is already bound to a different provider reference");
        }
        const gateway = await resolveGateway(db, deps, route, currency);
        let bound;
        if (route.paymentProvider === "braintree") {
          if (!gateway || !isBraintreeGateway(gateway)) throw new WriteError(503, "Braintree gateway unavailable for reconciliation");
          bound = await resolveAmbiguousBraintreeRefund(gateway, {
            operationKey: op.operationKey,
            refundTransactionId: providerReferenceId!,
            actor: resolvedBy,
            reason,
          }, callOpts);
        } else {
          if (!gateway || !isPayPalGateway(gateway)) throw new WriteError(503, "PayPal gateway unavailable for reconciliation");
          bound = await resolveAmbiguousPayPalRefund(gateway, {
            operationKey: op.operationKey,
            refundId: providerReferenceId!,
            actor: resolvedBy,
            reason,
          }, callOpts);
        }
        if (!bound.ok) {
          const status = bound.error.kind === "retryable" ? 502 : bound.error.code === "invalid" ? 400 : 409;
          throw new WriteError(status, `Could not bind ${route.paymentProvider === "braintree" ? "Braintree" : "PayPal"} refund candidate`);
        }
        let body!: ReconciliationResolveResponse;
        await withTx(db, async (tx) => {
          const [latestOp] = await tx.select().from(ops).where(opWhere).limit(1);
          const providerStatus = bound.value.status;
          if (providerStatus === "pending") {
            const nextDue = latestOp?.nextDueAt ?? resolvedAt;
            body = buildResolveResponse({
              operationId,
              operation: op.operation,
              provider: route.paymentProvider,
              resolution,
              state: "reconciling",
              resolutionStatus: "ownership_bound_pending",
              providerStatus,
              nextDueAt: nextDue,
              providerReferenceId: bound.value.id,
              resolvedBy,
              resolvedAt,
            });
          } else if (providerStatus === "failed") {
            body = buildResolveResponse({
              operationId,
              operation: op.operation,
              provider: route.paymentProvider,
              resolution,
              state: "needs_manual_resolution",
              resolutionStatus: "provider_failed",
              providerStatus,
              nextDueAt: null,
              providerReferenceId: bound.value.id,
              resolvedBy,
              resolvedAt,
            });
          } else if (latestOp?.lastErrorCode === LATE_CREDIT_AFTER_FAILED_REFUND_ERROR) {
            body = buildResolveResponse({
              operationId,
              operation: op.operation,
              provider: route.paymentProvider,
              resolution,
              state: "needs_manual_resolution",
              resolutionStatus: "local_settlement_pending",
              providerStatus,
              nextDueAt: null,
              providerReferenceId: bound.value.id,
              resolvedBy,
              resolvedAt,
            });
          } else if (latestOp?.nextDueAt) {
            body = buildResolveResponse({
              operationId,
              operation: op.operation,
              provider: route.paymentProvider,
              resolution,
              state: "reconciling",
              resolutionStatus: "local_settlement_pending",
              providerStatus,
              nextDueAt: latestOp.nextDueAt,
              providerReferenceId: bound.value.id,
              resolvedBy,
              resolvedAt,
            });
          } else {
            body = buildResolveResponse({
              operationId,
              operation: op.operation,
              provider: route.paymentProvider,
              resolution,
              state: "confirmed",
              resolutionStatus: "resolved",
              providerStatus,
              nextDueAt: null,
              providerReferenceId: bound.value.id,
              resolvedBy,
              resolvedAt,
            });
          }
          await recordAuditSnapshot(tx, bound.value.amount.currency, route.paymentProvider, bound.value.id, {
            operationKey: op.operationKey,
            refundStatus: bound.value.status,
            resolutionStatus: body.resolutionStatus,
            resolved: body.resolved,
          });
          await storeExecutionResult(tx, orgId, requestId, { status: 200, body });
        }, { orgId });
        return { status: 200, body };
      }

      if (resolution === "confirm") {
        if (op.lastErrorCode === RECONCILED_REFUND_PENDING_ERROR || op.lastErrorCode === RECONCILED_VOID_PENDING_ERROR) {
          throw new WriteError(409, "Reversal is already pending; wait for settlement before resolving");
        }
        if (op.lastErrorCode === CHECKOUT_RELEASE_FAILED_ERROR) {
          throw new WriteError(409, "Payment was already reversed; retry checkout release instead of confirming");
        }
        if (op.operation === "confirm" && op.lastErrorCode === PAYPAL_AMBIGUOUS_REFUND_ERROR) {
          throw new WriteError(409, "Ambiguous reversal history must be resolved before confirming payment");
        }

        if (op.operation === "refund" && op.lastErrorCode === LATE_CREDIT_AFTER_FAILED_REFUND_ERROR) {
          const refId = providerReferenceId ?? op.remoteId;
          if (!refId) throw new WriteError(409, "Late credit finding lacks provider refund reference");
          if (op.remoteId && providerReferenceId && op.remoteId !== providerReferenceId) {
            throw new WriteError(409, "Provider refund reference does not match late credit finding");
          }
          const [priorRow] = await db.select({ refund: refunds, order: orders })
            .from(refunds)
            .innerJoin(orders, and(eq(orders.orgId, refunds.orgId), eq(orders.id, refunds.orderId)))
            .where(and(
              eq(refunds.orgId, orgId),
              eq(refunds.paymentProvider, route.paymentProvider),
              eq(refunds.providerAccountId, route.accountId),
              eq(refunds.merchantAccountId, route.merchantAccountId),
              eq(refunds.providerRefundId, refId),
            ))
            .limit(1);
          if (!priorRow || !priorRow.refund.providerPaymentId) {
            throw new WriteError(409, "Linked failed refund record not found");
          }
          const captureId = priorRow.order.providerChargeId ?? priorRow.refund.providerPaymentId;
          const expectedAmount: Amount = { currency: priorRow.order.currency, minor: priorRow.refund.amountMinor };
          const gateway = await resolveGateway(db, deps, route, priorRow.order.currency);
          const verified = await verifyLiveRefund(gateway, route, {
            refId,
            captureId,
            providerPaymentId: priorRow.refund.providerPaymentId,
            amount: expectedAmount,
          });
          if (!verified || verified.status !== "succeeded") {
            throw new WriteError(409, `${route.paymentProvider} refund is ${verified?.status ?? "missing"}, cannot confirm late credit`);
          }
          const body = buildResolveResponse({
            operationId,
            operation: op.operation,
            provider: route.paymentProvider,
            resolution,
            state: "confirmed",
            resolutionStatus: "resolved",
            providerStatus: verified.status,
            nextDueAt: null,
            providerReferenceId: verified.id,
            resolvedBy,
            resolvedAt,
          });
          await withTx(db, async (tx) => {
            const [lockedOrder] = await tx.select().from(orders)
              .where(and(eq(orders.orgId, orgId), eq(orders.id, priorRow.order.id))).for("update");
            const [lockedRefund] = await tx.select().from(refunds)
              .where(and(eq(refunds.orgId, orgId), eq(refunds.id, priorRow.refund.id))).for("update");
            await lockAndRevalidateOp(tx, orgId, route, opWhere, req, obs, { expectedRemoteId: verified.id });
            if (!lockedOrder || !lockedRefund) throw new WriteError(409, "Linked refund or order no longer exists");
            if (lockedRefund.status === "failed") {
              const refundedMinor = sumMinor([lockedOrder.refundedMinor, expectedAmount.minor]);
              if (refundedMinor > lockedOrder.capturedMinor) {
                throw new WriteError(409, "Confirmed late credit exceeds order captured amount");
              }
              const financialStatus = refundedMinor === 0n ? "paid" : refundedMinor === lockedOrder.capturedMinor ? "refunded" : "partially_refunded";
              await tx.update(refunds).set({ status: "succeeded", version: sql`${refunds.version} + 1` })
                .where(and(eq(refunds.orgId, orgId), eq(refunds.id, lockedRefund.id)));
              await tx.insert(paymentTransactions).values({
                orgId,
                id: randomUUIDv7(),
                orderId: lockedOrder.id,
                provider: route.paymentProvider,
                providerAccountId: route.accountId,
                merchantAccountId: route.merchantAccountId,
                providerPaymentId: priorRow.refund.providerPaymentId,
                providerChargeId: captureId,
                providerObjectId: verified.id,
                providerEventId: `reconcile:${requestId}`,
                kind: "refund",
                status: "succeeded",
                amountMinor: expectedAmount.minor,
                currency: lockedOrder.currency,
                providerCurrency: lockedOrder.currency,
                createdAt: resolvedAt,
              });
              const [updatedOrder] = await tx.update(orders).set({
                refundedMinor,
                updatedAt: resolvedAt,
                version: sql`${orders.version} + 1`,
                ...(["paid", "partially_refunded", "refunded"].includes(lockedOrder.financialStatus) ? { financialStatus } : {}),
              }).where(and(eq(orders.orgId, orgId), eq(orders.id, lockedOrder.id))).returning();
              await disableRefundedProductCards(tx, orgId, lockedOrder.id, financialStatus === "refunded");
              if (updatedOrder) await applyPendingRestockInTx(tx, orgId, updatedOrder, lockedRefund.id, resolvedAt);
            }
            await recordAuditSnapshot(tx, expectedAmount.currency, route.paymentProvider, verified.id, {
              operationKey: op.operationKey,
              lateCreditResolved: true,
              verifiedProviderStatus: verified.status,
            });
            await tx.update(ops).set({
              state: "confirmed",
              remoteId: verified.id,
              lastErrorCode: null,
              leaseUntil: null,
              nextDueAt: null,
              updatedAt: resolvedAt,
            }).where(opWhere);
            await storeExecutionResult(tx, orgId, requestId, { status: 200, body });
          }, { orgId });
          return { status: 200, body };
        }

        if (route.paymentProvider === "paypal" && op.operation === "confirm") {
          const gateway = await resolveGateway(db, deps, route, currency);
          if (!gateway || !isPayPalGateway(gateway)) throw new WriteError(503, "PayPal gateway unavailable for reconciliation");
          const sessionId = (typeof req?.sessionId === "string" && req.sessionId ? req.sessionId : null)
            ?? initialUnsettledCheckout?.providerSessionId
            ?? null;
          if (!sessionId) throw new WriteError(409, "PayPal session identity missing on operation");
          const live = await gateway.retrieveSessionStatus(sessionId, callOpts);
          if (!live.ok) throw new WriteError(live.error.kind === "retryable" ? 502 : 409, "Could not retrieve PayPal order");
          const payment = live.value;
          const ppCheckoutId = UUID_RE.test(payment.checkoutId) ? payment.checkoutId : initialUnsettledCheckout?.id ?? null;
          const [ppCheckoutMeta] = ppCheckoutId
            ? await db.select({ captureMethod: checkouts.captureMethod }).from(checkouts).where(and(
              eq(checkouts.orgId, orgId),
              eq(checkouts.id, ppCheckoutId),
            )).limit(1)
            : [];
          const ppConfirmSpec = getReconciliationOperationSpec(op.operation, { captureMethod: ppCheckoutMeta?.captureMethod });
          if (!payment.paymentId || !ppConfirmSpec || !ppConfirmSpec.confirmPaymentStates.includes(payment.state)) {
            throw new WriteError(409, `PayPal payment state is ${payment.state}, cannot confirm`);
          }
          if ((op.remoteId && payment.paymentId !== op.remoteId) || (providerReferenceId && payment.paymentId !== providerReferenceId)) {
            throw new WriteError(409, "PayPal payment reference does not match operation");
          }
          let body!: ReconciliationResolveResponse;
          await withTx(db, async (tx) => {
            const targetCheckoutId = UUID_RE.test(payment.checkoutId) ? payment.checkoutId : initialUnsettledCheckout?.id ?? null;
            // Global lock order: orders -> provider_operations -> checkouts.
            const orderMatchers = [
              ...(targetCheckoutId ? [eq(orders.checkoutId, targetCheckoutId)] : []),
              eq(orders.providerPaymentId, payment.paymentId!),
              ...(payment.chargeId ? [eq(orders.providerChargeId, payment.chargeId)] : []),
              eq(orders.providerSessionId, sessionId),
            ];
            await tx.select({ id: orders.id }).from(orders).where(and(
              eq(orders.orgId, orgId),
              eq(orders.paymentProvider, "paypal"),
              eq(orders.providerAccountId, route.accountId),
              eq(orders.merchantAccountId, route.merchantAccountId),
              or(...orderMatchers),
            )).orderBy(orders.id).for("update");
            const lockedOp = await lockAndRevalidateOp(tx, orgId, route, opWhere, req, obs, {
              allowConfirmedUnsettled: true,
              expectedRemoteId: payment.paymentId!,
            });
            await tx.update(ops).set({
              state: "confirmed",
              remoteId: payment.paymentId,
              lastErrorCode: null,
              leaseUntil: null,
              nextDueAt: resolvedAt,
              updatedAt: resolvedAt,
            }).where(opWhere);
            if (targetCheckoutId) {
              const [existingChk] = await tx.select({ id: checkouts.id }).from(checkouts).where(and(
                eq(checkouts.orgId, orgId),
                eq(checkouts.id, targetCheckoutId),
                eq(checkouts.paymentProvider, "paypal"),
                eq(checkouts.providerAccountId, route.accountId),
                eq(checkouts.merchantAccountId, route.merchantAccountId),
              )).limit(1);
              if (existingChk) {
                await applyGatewayCheckout(tx, route, { ...payment, checkoutId: targetCheckoutId }, resolvedAt, { shippingVerified: true });
              }
            }
            const stillUnsettled = await findUnsettledOpenCheckout(
              tx,
              orgId,
              route,
              { ...lockedOp, remoteId: payment.paymentId },
              req,
              obs,
              targetCheckoutId,
            );
            const nextDue = stillUnsettled ? resolvedAt : null;
            await tx.update(ops).set({
              nextDueAt: nextDue,
              updatedAt: resolvedAt,
            }).where(opWhere);
            body = buildResolveResponse({
              operationId,
              operation: op.operation,
              provider: route.paymentProvider,
              resolution,
              state: stillUnsettled ? "reconciling" : "confirmed",
              resolutionStatus: stillUnsettled ? "local_settlement_pending" : "resolved",
              providerStatus: payment.state,
              nextDueAt: nextDue,
              providerReferenceId: payment.paymentId,
              resolvedBy,
              resolvedAt,
            });
            await recordAuditSnapshot(tx, payment.amount.currency, route.paymentProvider, payment.paymentId, {
              operationKey: op.operationKey,
              localCheckoutSettled: !stillUnsettled,
              resolutionStatus: body.resolutionStatus,
              resolved: body.resolved,
            });
            await storeExecutionResult(tx, orgId, requestId, { status: 200, body });
          }, { orgId });
          return { status: 200, body };
        }

        if (op.operation === "refund" && route.paymentProvider === "paypal") {
          const gateway = await resolveGateway(db, deps, route, currency);
          if (!gateway || !isPayPalGateway(gateway)) throw new WriteError(503, "PayPal gateway unavailable for reconciliation");
          const refId = providerReferenceId ?? op.remoteId;
          const captureId = typeof req?.paymentId === "string" ? req.paymentId : null;
          const amt = extractAmountAndCurrency(req, obs);
          if (!refId || !captureId || !amt.amountMinor || !amt.currency) {
            throw new WriteError(409, "Refund identity missing; use bind_candidate with a valid providerReferenceId");
          }
          const expectedAmount: Amount = { currency: amt.currency, minor: BigInt(amt.amountMinor) };
          if (UUID_RE.test(op.operationKey)) {
            const [linkedLocal] = await db.select({ refund: refunds, order: orders })
              .from(refunds)
              .innerJoin(orders, and(eq(orders.orgId, refunds.orgId), eq(orders.id, refunds.orderId)))
              .where(and(
                eq(refunds.orgId, orgId),
                eq(refunds.paymentProvider, "paypal"),
                eq(refunds.providerAccountId, route.accountId),
                eq(refunds.merchantAccountId, route.merchantAccountId),
                eq(refunds.id, op.operationKey),
              ))
              .limit(1);
            if (linkedLocal) {
              if (linkedLocal.refund.providerRefundId && linkedLocal.refund.providerRefundId !== refId) {
                throw new WriteError(409, "PayPal refund is already bound to a different provider reference");
              }
              if (linkedLocal.refund.amountMinor !== expectedAmount.minor || linkedLocal.order.currency !== expectedAmount.currency) {
                throw new WriteError(409, "PayPal refund amount does not match local refund record");
              }
              if (linkedLocal.order.providerChargeId && linkedLocal.order.providerChargeId !== captureId && linkedLocal.order.providerPaymentId !== captureId) {
                throw new WriteError(409, "PayPal refund capture does not match order capture");
              }
            }
          }
          if (hasActiveOpLease(op, resolvedAt)) {
            throw new WriteError(409, "Operation has an active lease; wait for lease expiry before resolving");
          }
          let refund: Refund;
          let refundCorrelationTag: string | null = null;
          let verifiedRefundAttempt: number | null = null;
          if (!op.remoteId && providerReferenceId) {
            const verified = await verifyUnboundRefundReferenceOwnership({
              db,
              orgId,
              route,
              op,
              req,
              gateway,
              providerReferenceId,
              captureId,
              parentId: captureId,
              expectedAmount,
              expectedStatus: "succeeded",
            });
            refund = verified.refund;
            refundCorrelationTag = verified.correlationTag;
            verifiedRefundAttempt = verified.attempt;
          } else {
            const live = await gateway.retrieveRefund(refId, captureId, expectedAmount, callOpts);
            if (!live.ok || !live.value) throw new WriteError(live.ok ? 409 : live.error.kind === "retryable" ? 502 : 409, "Could not verify PayPal refund");
            refund = live.value;
            refundCorrelationTag = live.value.correlationTag;
            if (refund.status !== "succeeded") throw new WriteError(409, `PayPal refund status is ${refund.status}`);
            const eligibility = await verifyPayPalRefundCandidateForCurrentAttempt(db, orgId, op, req, {
              id: refund.id,
              correlationTag: refundCorrelationTag,
            });
            if (!eligibility.ok) {
              throw new WriteError(409, eligibility.message);
            }
            verifiedRefundAttempt = eligibility.attempt;
          }
          let body!: ReconciliationResolveResponse;
          await withTx(db, async (tx) => {
            await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${digest([
              route.orgId,
              route.merchantAccountId,
              "paypal:capture:" + captureId,
            ])},0))`);
            // Global lock order: orders -> refunds -> provider_operations.
            const [order] = await tx.select().from(orders).where(and(
              eq(orders.orgId, orgId),
              eq(orders.paymentProvider, "paypal"),
              eq(orders.providerAccountId, route.accountId),
              eq(orders.merchantAccountId, route.merchantAccountId),
              or(eq(orders.providerChargeId, captureId), eq(orders.providerPaymentId, captureId)),
            )).for("update");
            if (order?.providerPaymentId) {
              await tx.select({ id: refunds.id }).from(refunds).where(and(
                eq(refunds.orgId, orgId),
                eq(refunds.orderId, order.id),
                eq(refunds.providerPaymentId, order.providerPaymentId),
                UUID_RE.test(op.operationKey)
                  ? or(eq(refunds.id, op.operationKey), eq(refunds.providerRefundId, refund.id))
                  : eq(refunds.providerRefundId, refund.id),
              )).orderBy(refunds.id).for("update");
            }
            const lockedOp = await lockAndRevalidateOp(tx, orgId, route, opWhere, req, obs, {
              expectedRemoteId: refund.id,
              expectedAttemptFence: op.attemptFence,
              rejectActiveLease: true,
              now: resolvedAt,
            });
            const lockedEligibility = await verifyPayPalRefundCandidateForCurrentAttempt(tx, orgId, lockedOp, req, {
              id: refund.id,
              correlationTag: refundCorrelationTag,
            });
            if (!lockedEligibility.ok) {
              throw new WriteError(409, lockedEligibility.message);
            }
            if (verifiedRefundAttempt !== null && lockedEligibility.attempt !== verifiedRefundAttempt) {
              throw new WriteError(409, "PayPal refund attempt changed during reconciliation; retry");
            }
            await assertRefundRefUnclaimedInTx(tx, orgId, route, lockedOp.operationKey, refund.id);
            await recordPayPalRefundSettlement(tx, route, lockedOp, refund, resolvedAt);
            if (order?.providerPaymentId) {
              if (UUID_RE.test(op.operationKey)) {
                await tx.update(refunds).set({ providerRefundId: refund.id }).where(and(
                  eq(refunds.orgId, orgId),
                  eq(refunds.orderId, order.id),
                  eq(refunds.id, op.operationKey),
                  eq(refunds.providerPaymentId, order.providerPaymentId),
                  isNull(refunds.providerRefundId),
                ));
              }
              await settleDirectRefund(tx, {
                kind: "refund",
                route,
                version: 1,
                eventId: op.operationKey,
                occurredAt: resolvedAt.toISOString(),
                providerPaymentId: order.providerPaymentId,
                providerChargeId: captureId,
                providerRefundId: refund.id,
                refund: { ...refund, paymentId: order.providerPaymentId },
              }, resolvedAt);
            }
            const [latestOp] = await tx.select().from(ops).where(opWhere).limit(1);
            if (latestOp?.lastErrorCode === LATE_CREDIT_AFTER_FAILED_REFUND_ERROR) {
              body = buildResolveResponse({
                operationId,
                operation: op.operation,
                provider: route.paymentProvider,
                resolution,
                state: "needs_manual_resolution",
                resolutionStatus: "local_settlement_pending",
                providerStatus: refund.status,
                nextDueAt: null,
                providerReferenceId: refund.id,
                resolvedBy,
                resolvedAt,
              });
            } else if (latestOp?.nextDueAt) {
              body = buildResolveResponse({
                operationId,
                operation: op.operation,
                provider: route.paymentProvider,
                resolution,
                state: "reconciling",
                resolutionStatus: "local_settlement_pending",
                providerStatus: refund.status,
                nextDueAt: latestOp.nextDueAt,
                providerReferenceId: refund.id,
                resolvedBy,
                resolvedAt,
              });
            } else {
              body = buildResolveResponse({
                operationId,
                operation: op.operation,
                provider: route.paymentProvider,
                resolution,
                state: "confirmed",
                resolutionStatus: "resolved",
                providerStatus: refund.status,
                nextDueAt: null,
                providerReferenceId: refund.id,
                resolvedBy,
                resolvedAt,
              });
            }
            await recordAuditSnapshot(tx, refund.amount.currency, route.paymentProvider, refund.id, {
              operationKey: op.operationKey,
              resolutionStatus: body.resolutionStatus,
              resolved: body.resolved,
            });
            await storeExecutionResult(tx, orgId, requestId, { status: 200, body });
          }, { orgId });
          return { status: 200, body };
        }

        if (baseOpSpec.family === "refund") {
          throw new WriteError(
            409,
            route.paymentProvider === "braintree"
              ? "Cannot generically confirm a Braintree refund operation; use bind_candidate to verify and settle the refund"
              : "Cannot generically confirm a refund operation without live provider verification and refund settlement",
          );
        }

        if (baseOpSpec.family === "manual_capture" || baseOpSpec.family === "manual_void") {
          const manualFamily = baseOpSpec.family;
          const manualCtx = await loadManualAuthorizationContext(db, orgId, route, op, req, manualFamily);
          const gateway = await resolveGateway(db, deps, route, manualCtx.order?.currency ?? currency);
          if (!gateway) {
            throw new WriteError(503, `${route.paymentProvider} gateway unavailable for reconciliation`);
          }
          const targetOrder = manualCtx.order;
          const targetOrderPaymentId = targetOrder?.providerPaymentId;
          if (!targetOrder || !targetOrderPaymentId) {
            throw new WriteError(409, `No manual-capture order found for ${op.operation} operation`);
          }
          if (targetOrder.captureMethod === "automatic") {
            throw new WriteError(409, `Order does not use manual capture; cannot confirm ${op.operation}`);
          }
          if (
            gateway.route.orgId !== route.orgId ||
            gateway.route.paymentProvider !== route.paymentProvider ||
            gateway.route.accountId !== route.accountId ||
            gateway.route.merchantAccountId !== route.merchantAccountId
          ) {
            throw new WriteError(409, "Gateway route does not match target operation");
          }

          if (hasActiveOpLease(op, resolvedAt)) {
            throw new WriteError(409, "Operation has an active lease; wait for lease expiry before resolving");
          }
          if (manualCtx.pairedOp && hasActiveOpLease(manualCtx.pairedOp, resolvedAt)) {
            throw new WriteError(409, "Paired manual authorization operation has an active lease; wait for lease expiry before confirming");
          }

          const authRef = manualCtx.authorizationRef ?? targetOrderPaymentId;
          const dispatchRef = manualCtx.dispatchRef;
          const paymentLookupId = route.paymentProvider === "adyen"
            ? targetOrderPaymentId
            : (op.operation === "capture" || op.operation === "void")
              ? (dispatchRef ?? authRef)
              : authRef;
          const live = await gateway.retrievePayment(paymentLookupId, callOpts);
          if (!live.ok) {
            throw new WriteError(live.error.kind === "retryable" ? 502 : 409, `Could not verify ${route.paymentProvider} payment`);
          }
          const verifiedPayment: Payment | null = live.value;

          if (!verifiedPayment || !verifiedPayment.paymentId) {
            throw new WriteError(409, `Could not verify ${route.paymentProvider} ${op.operation} with provider`);
          }

          const isPayPalCapturedAuth = route.paymentProvider === "paypal"
            && baseOpSpec.family === "manual_capture"
            && verifiedPayment.state === "paid"
            && Boolean(
              verifiedPayment.chargeId
              && verifiedPayment.paymentId === verifiedPayment.chargeId
              && (
                (dispatchRef && verifiedPayment.paymentId === dispatchRef)
                || (targetOrder.providerSessionId && verifiedPayment.sessionId === targetOrder.providerSessionId)
              ),
            );
          const paymentRefMatches =
            verifiedPayment.paymentId === authRef
            || verifiedPayment.chargeId === authRef
            || (dispatchRef !== null && (verifiedPayment.paymentId === dispatchRef || verifiedPayment.chargeId === dispatchRef))
            || isPayPalCapturedAuth;
          if (!paymentRefMatches) {
            throw new WriteError(409, `${route.paymentProvider} payment reference does not match operation`);
          }
          if (
            route.paymentProvider === "adyen"
            && op.operation === "capture"
            && dispatchRef
            && verifiedPayment.chargeId !== dispatchRef
          ) {
            throw new WriteError(409, "Adyen capture reference does not match operation");
          }
          if (
            providerReferenceId
            && verifiedPayment.paymentId !== providerReferenceId
            && verifiedPayment.chargeId !== providerReferenceId
            && !(isPayPalCapturedAuth && targetOrder.providerPaymentId === providerReferenceId)
            && !(route.paymentProvider === "adyen" && dispatchRef && dispatchRef === providerReferenceId)
          ) {
            throw new WriteError(409, `${route.paymentProvider} payment reference does not match operation`);
          }
          if (verifiedPayment.checkoutId && targetOrder.checkoutId && verifiedPayment.checkoutId !== targetOrder.checkoutId) {
            throw new WriteError(409, "Provider payment checkout identity does not match order");
          }
          if (verifiedPayment.sessionId && targetOrder.providerSessionId && verifiedPayment.sessionId !== targetOrder.providerSessionId) {
            throw new WriteError(409, "Provider payment session identity does not match order");
          }
          if (verifiedPayment.amount.currency !== targetOrder.currency) {
            throw new WriteError(409, "Provider payment currency does not match order");
          }
          if (manualCtx.expectedMinor !== null && verifiedPayment.amount.minor !== manualCtx.expectedMinor) {
            throw new WriteError(409, "Provider payment amount does not match authorization operation");
          }
          if (!baseOpSpec.confirmPaymentStates.includes(verifiedPayment.state)) {
            throw new WriteError(
              409,
              `${route.paymentProvider} payment state is ${verifiedPayment.state}, cannot confirm ${op.operation}`,
            );
          }

          const refId = verifiedPayment.paymentId;
          const isOrderOp = op.operation === "order_capture" || op.operation === "order_void";
          let body!: ReconciliationResolveResponse;
          let settledOrderAfter: typeof orders.$inferSelect | undefined;
          let capturedNow = false;

          await withTx(db, async (tx) => {
            await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${digest([
              orgId,
              route.paymentProvider,
              route.accountId,
              route.merchantAccountId,
              "recon_payment_bind:" + (targetOrder.providerPaymentId ?? refId),
            ])},0))`);

            // Global lock order: orders -> refunds -> provider_operations sorted by operationKey -> checkouts.
            const orderMatchers = [
              eq(orders.id, targetOrder.id),
              eq(orders.providerPaymentId, refId),
              ...(verifiedPayment.chargeId ? [eq(orders.providerChargeId, verifiedPayment.chargeId)] : []),
            ];
            const lockedOrders = await tx.select().from(orders).where(and(
              eq(orders.orgId, orgId),
              eq(orders.paymentProvider, route.paymentProvider),
              eq(orders.providerAccountId, route.accountId),
              eq(orders.merchantAccountId, route.merchantAccountId),
              or(...orderMatchers),
            )).orderBy(asc(orders.id)).for("update");

            const lockedOrder = lockedOrders.find((ord) => ord.id === targetOrder.id);
            if (!lockedOrder || lockedOrder.captureMethod === "automatic" || !lockedOrder.providerPaymentId) {
              throw new WriteError(409, `Manual-capture order is unavailable for ${op.operation}`);
            }
            for (const ord of lockedOrders) {
              if (ord.id !== lockedOrder.id && (ord.providerPaymentId === refId || ord.providerChargeId === refId)) {
                throw new WriteError(409, "Provider payment reference is already owned by another order");
              }
            }

            const foreignTxs = await tx.select({ orderId: paymentTransactions.orderId }).from(paymentTransactions).where(and(
              eq(paymentTransactions.orgId, orgId),
              eq(paymentTransactions.provider, route.paymentProvider),
              eq(paymentTransactions.providerAccountId, route.accountId),
              eq(paymentTransactions.merchantAccountId, route.merchantAccountId),
              ne(paymentTransactions.orderId, lockedOrder.id),
              or(
                eq(paymentTransactions.providerPaymentId, refId),
                eq(paymentTransactions.providerChargeId, refId),
                eq(paymentTransactions.providerObjectId, refId),
              ),
            )).limit(1);
            if (foreignTxs.length > 0) {
              throw new WriteError(409, "Provider payment reference is already claimed by another payment transaction");
            }

            const scopedOpsWhere = and(
              eq(ops.orgId, orgId),
              eq(ops.paymentProvider, route.paymentProvider),
              eq(ops.providerAccountId, route.accountId),
              eq(ops.merchantAccountId, route.merchantAccountId),
            );
            const dispatchCandidateKey = isOrderOp && op.requestDigest ? op.requestDigest : null;
            const lockedOps = await tx.select().from(ops).where(and(
              scopedOpsWhere,
              or(
                eq(ops.operationKey, op.operationKey),
                ...(manualCtx.pairedOp ? [eq(ops.operationKey, manualCtx.pairedOp.operationKey)] : []),
                ...(dispatchCandidateKey ? [eq(ops.operationKey, dispatchCandidateKey)] : []),
                like(ops.operationKey, `order:${lockedOrder.id}:%`),
                eq(ops.remoteId, refId),
              ),
            )).orderBy(asc(ops.operationKey)).for("update");
            const expectedOpRemoteId = isOrderOp
              ? (isPayPalCapturedAuth && op.remoteId === lockedOrder.providerPaymentId
                ? lockedOrder.providerPaymentId
                : refId)
              : (route.paymentProvider === "adyen" && dispatchRef
                ? dispatchRef
                : refId);
            const lockedOp = await revalidateLockedOp(
              tx,
              orgId,
              route,
              lockedOps.find((row) => row.operationKey === op.operationKey),
              req,
              obs,
              {
                expectedRemoteId: expectedOpRemoteId,
                expectedAttemptFence: op.attemptFence,
                rejectActiveLease: true,
                now: resolvedAt,
              },
            );
            const lockedPairedOp = revalidateLockedManualAuthorizationOps({
              op,
              manualCtx,
              lockedOps,
              lockedOrderId: lockedOrder.id,
              mode: "confirm",
              family: manualFamily,
              resolvedAt,
            });
            const foreignOp = lockedOps.find((row) => {
              if (row.operationKey === op.operationKey || row.operationKey === lockedPairedOp?.operationKey) return false;
              if (row.remoteId !== refId || row.state === "refused") return false;
              return row.operation === op.operation || row.operation === "refund" || row.operation === "refund_poll";
            });
            if (foreignOp) {
              throw new WriteError(409, "Provider payment reference is already claimed by another operation");
            }

            const wasAuthorized = lockedOrder.financialStatus === "authorized";
            if (wasAuthorized) {
              await settleManualOperation(
                tx,
                lockedOrder,
                lockedOrder.providerPaymentId,
                baseOpSpec.family === "manual_capture" ? "paid" : "voided",
                verifiedPayment.amount,
                resolvedAt,
                verifiedPayment.chargeId,
                undefined,
                op.operation === "capture" && !lockedPairedOp
                  ? { operationKey: op.operationKey, amountMinor: verifiedPayment.amount.minor }
                  : undefined,
              );
            }

            const [settledOrder] = await tx.select().from(orders).where(and(
              eq(orders.orgId, orgId),
              eq(orders.id, lockedOrder.id),
            )).limit(1);
            const settledTxs = settledOrder
              ? await tx.select({ id: paymentTransactions.id }).from(paymentTransactions).where(and(
                eq(paymentTransactions.orgId, orgId),
                eq(paymentTransactions.orderId, settledOrder.id),
                eq(paymentTransactions.kind, baseOpSpec.settledTransactionKind!),
                eq(paymentTransactions.status, "succeeded"),
              )).limit(1)
              : [];
            if (
              !settledOrder
              || !hasPositiveManualSettlementEvidence(manualFamily, settledOrder, settledTxs.length > 0)
            ) {
              throw new WriteError(
                409,
                `Local order settlement did not complete for ${op.operation}; order financialStatus is ${settledOrder?.financialStatus ?? "missing"}`,
              );
            }

            capturedNow = wasAuthorized && baseOpSpec.family === "manual_capture";
            settledOrderAfter = settledOrder;
            await tx.update(ops).set({
              state: "confirmed",
              remoteId: isOrderOp
                ? (lockedOp.remoteId ?? lockedOrder.providerPaymentId)
                : (route.paymentProvider === "adyen" ? (lockedOp.remoteId ?? verifiedPayment.chargeId ?? refId) : refId),
              lastErrorCode: null,
              leaseUntil: null,
              nextDueAt: null,
              updatedAt: resolvedAt,
            }).where(opWhere);
            if (lockedPairedOp && lockedPairedOp.state !== "confirmed" && lockedPairedOp.state !== "refused") {
              const pairedIsOrderOp = lockedPairedOp.operation === "order_capture" || lockedPairedOp.operation === "order_void";
              await tx.update(ops).set({
                state: "confirmed",
                remoteId: pairedIsOrderOp
                  ? (lockedPairedOp.remoteId ?? lockedOrder.providerPaymentId)
                  : (route.paymentProvider === "adyen" ? (lockedPairedOp.remoteId ?? verifiedPayment.chargeId ?? refId) : refId),
                lastErrorCode: null,
                leaseUntil: null,
                nextDueAt: null,
                updatedAt: resolvedAt,
              }).where(and(scopedOpsWhere, eq(ops.operationKey, lockedPairedOp.operationKey)));
            }

            body = buildResolveResponse({
              operationId,
              operation: op.operation,
              provider: route.paymentProvider,
              resolution,
              state: "confirmed",
              resolutionStatus: "resolved",
              providerStatus: verifiedPayment.state,
              nextDueAt: null,
              providerReferenceId: refId,
              resolvedBy,
              resolvedAt,
            });
            await recordAuditSnapshot(tx, verifiedPayment.amount.currency, route.paymentProvider, refId, {
              operationKey: op.operationKey,
              orderId: settledOrder.id,
              orderFinancialStatus: settledOrder.financialStatus,
              localOrderSettled: true,
              resolutionStatus: body.resolutionStatus,
              resolved: body.resolved,
            });
            await storeExecutionResult(tx, orgId, requestId, { status: 200, body });
          }, { orgId });

          if (capturedNow && settledOrderAfter) {
            await recordCaptureSaleTax(db, settledOrderAfter, { stripe: deps.stripe, checkout: deps.checkout });
          }
          return { status: 200, body };
        }

        const gateway = await resolveGateway(db, deps, route, currency);
        if (!gateway) {
          throw new WriteError(503, `${route.paymentProvider} gateway unavailable for reconciliation`);
        }

        let verifiedPayment: Payment;
        let braintreeRawStatus: string | null = null;
        if (route.paymentProvider === "braintree" && isBraintreeGateway(gateway) && op.operation === "confirm") {
          if (op.remoteId) {
            const inspected = await gateway.inspect(op.remoteId, callOpts);
            if (!inspected.ok) {
              throw new WriteError(inspected.error.kind === "retryable" ? 502 : 409, "Could not verify Braintree payment");
            }
            verifiedPayment = inspected.value.payment;
            braintreeRawStatus = inspected.value.status;
          } else {
            const found = await gateway.findOperation(op.operationKey, callOpts);
            if (!found.ok) {
              throw new WriteError(found.error.kind === "retryable" ? 502 : 409, "Could not verify Braintree payment");
            }
            if (!found.value || "status" in found.value) {
              throw new WriteError(409, "Braintree payment could not be verified on this operation");
            }
            verifiedPayment = found.value;
            if (verifiedPayment.paymentId) {
              const inspected = await gateway.inspect(verifiedPayment.paymentId, callOpts);
              if (inspected.ok) braintreeRawStatus = inspected.value.status;
            }
          }
        } else {
          const refId = providerReferenceId ?? op.remoteId;
          let livePayment: Payment | null = null;
          if (op.remoteId) {
            const live = await gateway.retrievePayment(op.remoteId, callOpts);
            if (!live.ok) {
              throw new WriteError(live.error.kind === "retryable" ? 502 : 409, `Could not verify ${route.paymentProvider} payment`);
            }
            livePayment = live.value;
          } else {
            const found = await gateway.findOperation(op.operationKey, callOpts);
            if (!found.ok) {
              throw new WriteError(found.error.kind === "retryable" ? 502 : 409, `Could not verify ${route.paymentProvider} operation`);
            }
            if (found.value && !("status" in found.value)) {
              livePayment = found.value;
            } else if (refId) {
              const live = await gateway.retrievePayment(refId, callOpts);
              if (!live.ok) {
                throw new WriteError(live.error.kind === "retryable" ? 502 : 409, `Could not verify ${route.paymentProvider} payment`);
              }
              livePayment = live.value;
            }
          }
          if (!livePayment) {
            throw new WriteError(409, `Could not verify ${route.paymentProvider} payment confirmation with provider`);
          }
          verifiedPayment = livePayment;
        }

        if (!verifiedPayment.paymentId) {
          throw new WriteError(409, `${route.paymentProvider} payment lacks a provider payment reference`);
        }
        if ((op.remoteId && verifiedPayment.paymentId !== op.remoteId) ||
            (providerReferenceId && verifiedPayment.paymentId !== providerReferenceId)) {
          throw new WriteError(409, `${route.paymentProvider} payment reference does not match operation`);
        }
        const checkoutIdForMode = UUID_RE.test(verifiedPayment.checkoutId)
          ? verifiedPayment.checkoutId
          : (typeof req?.checkoutId === "string" && UUID_RE.test(req.checkoutId) ? req.checkoutId : initialUnsettledCheckout?.id ?? null);
        const [checkoutModeRow] = checkoutIdForMode
          ? await db.select({ captureMethod: checkouts.captureMethod }).from(checkouts).where(and(
            eq(checkouts.orgId, orgId),
            eq(checkouts.id, checkoutIdForMode),
          )).limit(1)
          : [];
        const confirmOpSpec = getReconciliationOperationSpec(op.operation, { captureMethod: checkoutModeRow?.captureMethod });
        if (!confirmOpSpec || !confirmOpSpec.confirmPaymentStates.includes(verifiedPayment.state)) {
          throw new WriteError(409, `${route.paymentProvider} payment state is ${verifiedPayment.state}, cannot confirm`);
        }

        const refId = verifiedPayment.paymentId;
        // M3: Require positive ownership agreement (checkoutId/sessionId/amount/currency) before binding an unbound op or operator-supplied reference.
        if (!op.remoteId || providerReferenceId) {
          if (op.operation === "confirm") {
            const confirmTargetCtx = await loadReversalTargetContext(db, orgId, route, op, req, obs, initialUnsettledCheckout);
            verifyReversalPaymentOwnership({
              route,
              gatewayRoute: gateway.route,
              paymentRef: refId,
              live: verifiedPayment,
              target: confirmTargetCtx,
            });
          } else {
            if (
              gateway.route.orgId !== route.orgId ||
              gateway.route.paymentProvider !== route.paymentProvider ||
              gateway.route.accountId !== route.accountId ||
              gateway.route.merchantAccountId !== route.merchantAccountId
            ) {
              throw new WriteError(409, "Gateway route does not match target operation");
            }
            const reqCheckoutId = typeof req?.checkoutId === "string" && UUID_RE.test(req.checkoutId) ? req.checkoutId : null;
            const reqSessionId = typeof req?.sessionId === "string" && req.sessionId.trim() ? req.sessionId.trim() : null;
            const reqParentPaymentId = typeof req?.paymentId === "string" && req.paymentId.trim() ? req.paymentId.trim() : null;
            const reqAmtRaw = extractAmountAndCurrency(req, obs);
            const reqAmount: Amount | null = reqAmtRaw.amountMinor && reqAmtRaw.currency && /^\d+$/.test(reqAmtRaw.amountMinor)
              ? { currency: reqAmtRaw.currency, minor: BigInt(reqAmtRaw.amountMinor) }
              : null;
            if (!reqCheckoutId && !reqSessionId && !reqParentPaymentId) {
              throw new WriteError(409, "Operation lacks verified ownership context; cannot bind provider reference");
            }
            if (reqParentPaymentId && verifiedPayment.paymentId !== reqParentPaymentId && verifiedPayment.chargeId !== reqParentPaymentId) {
              throw new WriteError(409, "Provider payment does not match parent payment reference on operation");
            }
            const liveCheckoutId = typeof verifiedPayment.checkoutId === "string" && UUID_RE.test(verifiedPayment.checkoutId)
              ? verifiedPayment.checkoutId
              : null;
            const liveSessionId = typeof verifiedPayment.sessionId === "string" && verifiedPayment.sessionId.trim()
              ? verifiedPayment.sessionId.trim()
              : null;
            if (reqCheckoutId && (!liveCheckoutId || liveCheckoutId !== reqCheckoutId)) {
              throw new WriteError(409, "Provider payment checkout identity does not match operation");
            }
            if (reqSessionId && (!liveSessionId || liveSessionId !== reqSessionId)) {
              throw new WriteError(409, "Provider payment session identity does not match operation");
            }
            if (reqAmount && (verifiedPayment.amount.currency !== reqAmount.currency || verifiedPayment.amount.minor !== reqAmount.minor)) {
              throw new WriteError(409, "Provider payment amount or currency does not match operation");
            }
          }
        }

        let body!: ReconciliationResolveResponse;
        await withTx(db, async (tx) => {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${digest([
            orgId,
            route.paymentProvider,
            route.accountId,
            route.merchantAccountId,
            "recon_payment_bind:" + refId,
          ])},0))`);
          const targetCheckoutId = UUID_RE.test(verifiedPayment.checkoutId)
            ? verifiedPayment.checkoutId
            : (typeof req?.checkoutId === "string" && UUID_RE.test(req.checkoutId) ? req.checkoutId : initialUnsettledCheckout?.id ?? null);
          const targetSessionId = verifiedPayment.sessionId
            ?? (typeof req?.sessionId === "string" && req.sessionId ? req.sessionId : initialUnsettledCheckout?.providerSessionId ?? null);

          // Global lock order: orders -> refunds -> provider_operations sorted by operationKey -> checkouts.
          const orderMatchers = [
            ...(targetCheckoutId ? [eq(orders.checkoutId, targetCheckoutId)] : []),
            eq(orders.providerPaymentId, refId),
            ...(verifiedPayment.chargeId ? [eq(orders.providerChargeId, verifiedPayment.chargeId)] : []),
            ...(targetSessionId ? [eq(orders.providerSessionId, targetSessionId)] : []),
          ];
          const lockedOrders = await tx.select({
            id: orders.id,
            checkoutId: orders.checkoutId,
            providerSessionId: orders.providerSessionId,
            providerPaymentId: orders.providerPaymentId,
            providerChargeId: orders.providerChargeId,
          }).from(orders).where(and(
            eq(orders.orgId, orgId),
            eq(orders.paymentProvider, route.paymentProvider),
            eq(orders.providerAccountId, route.accountId),
            eq(orders.merchantAccountId, route.merchantAccountId),
            or(...orderMatchers),
          )).orderBy(asc(orders.id)).for("update");

          const ownedOrderIds = new Set(
            lockedOrders
              .filter((ord) =>
                (targetCheckoutId && ord.checkoutId === targetCheckoutId)
                || (targetSessionId && ord.providerSessionId === targetSessionId))
              .map((ord) => ord.id),
          );
          for (const ord of lockedOrders) {
            const claimsRef = ord.providerPaymentId === refId || ord.providerChargeId === refId;
            if (claimsRef && !ownedOrderIds.has(ord.id)) {
              throw new WriteError(409, "Provider payment reference is already owned by another order");
            }
          }

          const refTxs = await tx.select({
            id: paymentTransactions.id,
            orderId: paymentTransactions.orderId,
          }).from(paymentTransactions).where(and(
            eq(paymentTransactions.orgId, orgId),
            eq(paymentTransactions.provider, route.paymentProvider),
            eq(paymentTransactions.providerAccountId, route.accountId),
            eq(paymentTransactions.merchantAccountId, route.merchantAccountId),
            or(
              eq(paymentTransactions.providerPaymentId, refId),
              eq(paymentTransactions.providerChargeId, refId),
              eq(paymentTransactions.providerObjectId, refId),
            ),
          ));
          for (const existingTx of refTxs) {
            if (!ownedOrderIds.has(existingTx.orderId) || (op.operation === "confirm" && !op.remoteId)) {
              throw new WriteError(409, "Provider payment reference is already claimed by another payment transaction");
            }
          }

          const [conflictingRefund] = await tx.select({
            id: refunds.id,
            orderId: refunds.orderId,
            providerRefundId: refunds.providerRefundId,
          }).from(refunds).where(and(
            eq(refunds.orgId, orgId),
            eq(refunds.paymentProvider, route.paymentProvider),
            eq(refunds.providerAccountId, route.accountId),
            eq(refunds.merchantAccountId, route.merchantAccountId),
            op.operation === "confirm" && !op.remoteId
              ? or(eq(refunds.providerRefundId, refId), eq(refunds.providerPaymentId, refId))
              : eq(refunds.providerRefundId, refId),
          )).limit(1);
          if (conflictingRefund && (conflictingRefund.providerRefundId === refId || !ownedOrderIds.has(conflictingRefund.orderId))) {
            throw new WriteError(409, "Provider payment reference conflicts with an existing refund record");
          }

          const scopedOpsWhere = and(
            eq(ops.orgId, orgId),
            eq(ops.paymentProvider, route.paymentProvider),
            eq(ops.providerAccountId, route.accountId),
            eq(ops.merchantAccountId, route.merchantAccountId),
          );
          const lockedOps = await tx.select().from(ops).where(and(
            scopedOpsWhere,
            or(
              eq(ops.operationKey, op.operationKey),
              eq(ops.remoteId, refId),
            ),
          )).orderBy(asc(ops.operationKey)).for("update");
          const lockedOp = await revalidateLockedOp(
            tx,
            orgId,
            route,
            lockedOps.find((row) => row.operationKey === op.operationKey),
            req,
            obs,
            {
              allowConfirmedUnsettled: op.operation === "confirm",
              expectedRemoteId: refId,
            },
          );
          const foreignOp = lockedOps.find((row) => {
            if (row.operationKey === op.operationKey || row.remoteId !== refId) return false;
            if (op.operation === "confirm") {
              return ["confirm", "authorize", "capture", "chargeMit", "refund", "refund_poll"].includes(row.operation);
            }
            return row.operation === op.operation || row.operation === "refund" || row.operation === "refund_poll";
          });
          if (foreignOp) {
            throw new WriteError(409, "Provider payment reference is already claimed by another operation");
          }

          const foreignCheckouts = await tx.select({ id: checkouts.id }).from(checkouts).where(and(
            eq(checkouts.orgId, orgId),
            eq(checkouts.paymentProvider, route.paymentProvider),
            eq(checkouts.providerAccountId, route.accountId),
            eq(checkouts.merchantAccountId, route.merchantAccountId),
            eq(checkouts.providerPaymentId, refId),
          )).orderBy(asc(checkouts.id)).for("update");
          if (foreignCheckouts.some((chk) => !targetCheckoutId || chk.id !== targetCheckoutId)) {
            throw new WriteError(409, "Provider payment reference is already owned by another checkout");
          }

          await tx.update(ops).set({
            state: "confirmed",
            remoteId: refId,
            lastErrorCode: null,
            leaseUntil: null,
            nextDueAt: resolvedAt,
            updatedAt: resolvedAt,
          }).where(opWhere);

          if (op.operation === "confirm") {
            if (targetCheckoutId && targetSessionId && ["braintree", "nmi", "authorizenet"].includes(route.paymentProvider)) {
              await tx.update(checkouts).set({ providerPaymentId: refId }).where(and(
                eq(checkouts.orgId, orgId),
                eq(checkouts.id, targetCheckoutId),
                eq(checkouts.paymentProvider, route.paymentProvider),
                eq(checkouts.providerAccountId, route.accountId),
                eq(checkouts.merchantAccountId, route.merchantAccountId),
                eq(checkouts.providerSessionId, targetSessionId),
                isNull(checkouts.providerPaymentId),
              ));
              const settlementPayment: Payment = { ...verifiedPayment, checkoutId: targetCheckoutId, sessionId: targetSessionId };
              if (route.paymentProvider === "braintree") {
                await settleBraintreeCheckout(tx, route, settlementPayment, resolvedAt);
              } else {
                await applyGatewayCheckout(tx, route, settlementPayment, resolvedAt);
              }
            }
            const stillUnsettled = await findUnsettledOpenCheckout(
              tx,
              orgId,
              route,
              { ...lockedOp, remoteId: refId },
              req,
              obs,
              targetCheckoutId,
            );
            const keepPolling = Boolean(
              stillUnsettled
              || verifiedPayment.settlementPending
              || (route.paymentProvider === "braintree" && braintreeRawStatus !== "settled"),
            );
            const nextDue = keepPolling ? resolvedAt : null;
            await tx.update(ops).set({
              nextDueAt: nextDue,
              updatedAt: resolvedAt,
            }).where(opWhere);
            body = buildResolveResponse({
              operationId,
              operation: op.operation,
              provider: route.paymentProvider,
              resolution,
              state: keepPolling ? "reconciling" : "confirmed",
              resolutionStatus: stillUnsettled
                ? "local_settlement_pending"
                : keepPolling
                  ? "provider_pending"
                  : "resolved",
              providerStatus: braintreeRawStatus ?? verifiedPayment.state,
              nextDueAt: nextDue,
              providerReferenceId: refId,
              resolvedBy,
              resolvedAt,
            });
            await recordAuditSnapshot(tx, verifiedPayment.amount.currency, route.paymentProvider, refId, {
              operationKey: op.operationKey,
              localCheckoutSettled: !stillUnsettled,
              resolutionStatus: body.resolutionStatus,
              resolved: body.resolved,
            });
          } else {
            const nextDue = verifiedPayment.settlementPending ? resolvedAt : null;
            await tx.update(ops).set({
              nextDueAt: nextDue,
              updatedAt: resolvedAt,
            }).where(opWhere);
            body = buildResolveResponse({
              operationId,
              operation: op.operation,
              provider: route.paymentProvider,
              resolution,
              state: verifiedPayment.settlementPending ? "reconciling" : "confirmed",
              resolutionStatus: verifiedPayment.settlementPending ? "provider_pending" : "resolved",
              providerStatus: verifiedPayment.state,
              nextDueAt: nextDue,
              providerReferenceId: refId,
              resolvedBy,
              resolvedAt,
            });
            await recordAuditSnapshot(tx, verifiedPayment.amount.currency, route.paymentProvider, refId, {
              operationKey: op.operationKey,
              resolutionStatus: body.resolutionStatus,
              resolved: body.resolved,
            });
          }
          await storeExecutionResult(tx, orgId, requestId, { status: 200, body });
        }, { orgId });
        return { status: 200, body };
      }

      if (resolution === "refund_or_void") {
        if (op.operation !== "confirm") {
          throw new WriteError(409, "refund_or_void is only valid for payment confirm operations");
        }
        if (op.lastErrorCode === PAYPAL_AMBIGUOUS_REFUND_ERROR) {
          throw new WriteError(409, "Ambiguous reversal history quarantined for manual resolution; refusing new reversal attempt");
        }
        if (op.remoteId && providerReferenceId && op.remoteId !== providerReferenceId) {
          throw new WriteError(409, "Provider payment reference does not match operation");
        }
        const gateway = await resolveGateway(db, deps, route, currency);
        if (!gateway) throw new WriteError(503, `${route.paymentProvider} gateway unavailable for reconciliation`);

        const targetCtx = await loadReversalTargetContext(db, orgId, route, op, req, obs, initialUnsettledCheckout);

        let paymentRef = op.remoteId ?? providerReferenceId ?? null;
        if (!op.remoteId && route.paymentProvider === "braintree" && isBraintreeGateway(gateway)) {
          const recovered = await gateway.findOperation(op.operationKey, callOpts);
          if (!recovered.ok) {
            throw new WriteError(recovered.error.kind === "retryable" ? 502 : 409, "Could not inspect Braintree payment");
          }
          if (recovered.value && !("status" in recovered.value) && recovered.value.paymentId) {
            if (providerReferenceId && recovered.value.paymentId !== providerReferenceId) {
              throw new WriteError(409, "Braintree payment reference does not match operation");
            }
            paymentRef = recovered.value.paymentId;
          }
        }
        if (!op.remoteId && route.paymentProvider === "paypal" && isPayPalGateway(gateway) && targetCtx.sessionId) {
          const sessionLive = await gateway.retrieveSessionStatus(targetCtx.sessionId, callOpts);
          if (!sessionLive.ok) {
            throw new WriteError(sessionLive.error.kind === "retryable" ? 502 : 409, "Could not inspect PayPal order ownership");
          }
          if (sessionLive.value.paymentId) {
            if (providerReferenceId && sessionLive.value.paymentId !== providerReferenceId) {
              throw new WriteError(409, "PayPal payment reference does not match operation session");
            }
            paymentRef = paymentRef ?? sessionLive.value.paymentId;
          } else if (providerReferenceId) {
            throw new WriteError(409, "PayPal session does not own the supplied payment reference");
          }
        }
        if (!paymentRef) throw new WriteError(409, "No provider payment reference is recorded on this operation");

        const live = await gateway.retrievePayment(paymentRef, callOpts);
        if (!live.ok) throw new WriteError(live.error.kind === "retryable" ? 502 : 409, "Could not inspect provider payment");

        let livePayment = live.value;
        if (
          route.paymentProvider === "paypal"
          && isPayPalGateway(gateway)
          && targetCtx.sessionId
          && !livePayment.checkoutId
          && livePayment.sessionId === targetCtx.sessionId
        ) {
          const sessionLive = await gateway.retrieveSessionStatus(targetCtx.sessionId, callOpts);
          if (!sessionLive.ok) {
            throw new WriteError(sessionLive.error.kind === "retryable" ? 502 : 409, "Could not inspect PayPal order ownership");
          }
          if (sessionLive.value.paymentId === paymentRef && sessionLive.value.checkoutId) {
            livePayment = { ...livePayment, checkoutId: sessionLive.value.checkoutId };
          }
        }

        // P0-1: Establish positive ownership BEFORE inspecting payment state or issuing any reversal.
        verifyReversalPaymentOwnership({
          route,
          gatewayRoute: gateway.route,
          paymentRef,
          live: livePayment,
          target: targetCtx,
        });

        if (livePayment.state === "processing") {
          throw new WriteError(409, "Payment capture is still pending; wait for settlement before refunding");
        }
        if (livePayment.state === "declined" || livePayment.state === "expired") {
          throw new WriteError(409, `Payment is already ${livePayment.state}; use mark_failed instead`);
        }
        if (!["authorized", "paid", "voided"].includes(livePayment.state)) {
          throw new WriteError(409, `Cannot reverse payment in state ${livePayment.state}`);
        }

        const reversalAmount = targetCtx.expectedAmount;
        let reversalRef: string = paymentRef;
        let reversalCode = "reconciled_voided";
        let reversalProviderStatus: string = livePayment.state;
        let reversalPending = false;
        let reversalAttempt: number | undefined;
        let reversalKey: string | undefined;
        let activeClaimKey: string | null = null;
        let priorOpSnapshot: { state: string; lastErrorCode: string | null; nextDueAt: Date | null } | null = null;

        const claimReversalOwnershipAndPersist = async (
          plan?: { kind: "refund" | "void"; attempt: number; key: string; priorFailedKey?: string },
        ) => {
          const claimKey = plan ? reversalClaimKey(plan.key) : null;
          const claimLeaseUntil = new Date(resolvedAt.getTime() + callOpts.timeoutMs);
          await withTx(db, async (tx) => {
            await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${digest([
              orgId,
              route.paymentProvider,
              route.accountId,
              route.merchantAccountId,
              "recon_reversal:" + paymentRef,
            ])},0))`);

            // Global lock order: orders -> refunds -> provider_operations sorted by operationKey -> customers -> carts -> checkouts.
            const orderMatchers = [
              ...(targetCtx.checkoutId ? [eq(orders.checkoutId, targetCtx.checkoutId)] : []),
              ...(targetCtx.sessionId ? [eq(orders.providerSessionId, targetCtx.sessionId)] : []),
              eq(orders.providerPaymentId, paymentRef),
              eq(orders.providerChargeId, paymentRef),
            ];
            const lockedOrders = await tx.select({
              id: orders.id,
              checkoutId: orders.checkoutId,
              providerSessionId: orders.providerSessionId,
              providerPaymentId: orders.providerPaymentId,
              providerChargeId: orders.providerChargeId,
            }).from(orders).where(and(
              eq(orders.orgId, orgId),
              eq(orders.paymentProvider, route.paymentProvider),
              eq(orders.providerAccountId, route.accountId),
              eq(orders.merchantAccountId, route.merchantAccountId),
              or(...orderMatchers),
            )).orderBy(asc(orders.id)).for("update");

            for (const ord of lockedOrders) {
              const matchesPayment = ord.providerPaymentId === paymentRef || ord.providerChargeId === paymentRef;
              const matchesTargetCheckout = Boolean(targetCtx.checkoutId && ord.checkoutId === targetCtx.checkoutId);
              const matchesTargetSession = Boolean(targetCtx.sessionId && ord.providerSessionId === targetCtx.sessionId);
              if (matchesPayment && !matchesTargetCheckout && !matchesTargetSession) {
                throw new WriteError(409, "Provider payment reference is already owned by another order");
              }
              if (matchesTargetCheckout || matchesTargetSession) {
                throw new WriteError(409, "Order is already placed for this checkout; issue an order refund instead");
              }
            }

            const [foreignTx] = await tx.select({ orderId: paymentTransactions.orderId })
              .from(paymentTransactions)
              .where(and(
                eq(paymentTransactions.orgId, orgId),
                eq(paymentTransactions.provider, route.paymentProvider),
                eq(paymentTransactions.providerAccountId, route.accountId),
                eq(paymentTransactions.merchantAccountId, route.merchantAccountId),
                inArray(paymentTransactions.kind, ["sale", "capture", "authorization"]),
                or(
                  eq(paymentTransactions.providerPaymentId, paymentRef),
                  eq(paymentTransactions.providerChargeId, paymentRef),
                  eq(paymentTransactions.providerObjectId, paymentRef),
                ),
              ))
              .limit(1);
            if (foreignTx) {
              throw new WriteError(409, "Provider payment reference is already owned by an order payment transaction");
            }

            const scopedOpsWhere = and(
              eq(ops.orgId, orgId),
              eq(ops.paymentProvider, route.paymentProvider),
              eq(ops.providerAccountId, route.accountId),
              eq(ops.merchantAccountId, route.merchantAccountId),
            );
            const planPrefix = plan ? (plan.kind === "refund" ? "recon_refund" as const : "recon_void" as const) : null;
            const planBase = planPrefix ? `${planPrefix}_${op.operationKey}` : null;
            const claimBase = planBase ? `recon_claim_${planBase}` : null;
            const priorFailedClaimKey = plan?.priorFailedKey ? reversalClaimKey(plan.priorFailedKey) : null;
            const lockedOps = await tx.select().from(ops).where(and(
              scopedOpsWhere,
              or(
                eq(ops.operationKey, op.operationKey),
                and(eq(ops.remoteId, paymentRef), inArray(ops.operation, ["confirm", "authorize", "capture", "chargeMit"])),
                ...(plan && planBase && claimBase
                  ? [
                    and(
                      eq(ops.operation, plan.kind),
                      or(
                        eq(ops.operationKey, planBase),
                        sql`${ops.operationKey} LIKE ${escapeSqlLike(planBase) + "\\_%"} ESCAPE '\\'`,
                      ),
                    ),
                    and(
                      eq(ops.operation, REVERSAL_CLAIM_OPERATION),
                      or(
                        eq(ops.operationKey, claimBase),
                        sql`${ops.operationKey} LIKE ${escapeSqlLike(claimBase) + "\\_%"} ESCAPE '\\'`,
                      ),
                    ),
                    eq(ops.operationKey, claimKey!),
                    ...(plan.priorFailedKey ? [eq(ops.operationKey, plan.priorFailedKey)] : []),
                    ...(priorFailedClaimKey ? [eq(ops.operationKey, priorFailedClaimKey)] : []),
                  ]
                  : []),
              ),
            )).orderBy(asc(ops.operationKey)).for("update");

            const lockedParent = lockedOps.find((row) => row.operationKey === op.operationKey);
            const validatedParent = await revalidateLockedOp(tx, orgId, route, lockedParent, req, obs, {
              allowConfirmedUnsettled: true,
              allowPendingReversal: true,
              expectedRemoteId: paymentRef,
            });
            if (validatedParent.lastErrorCode === PAYPAL_AMBIGUOUS_REFUND_ERROR) {
              throw new WriteError(409, "Ambiguous reversal history quarantined for manual resolution; refusing new reversal attempt");
            }

            const foreignOwnerOp = lockedOps.find(
              (row) => row.operationKey !== op.operationKey
                && row.remoteId === paymentRef
                && ["confirm", "authorize", "capture", "chargeMit"].includes(row.operation),
            );
            if (foreignOwnerOp) {
              throw new WriteError(409, "Provider payment reference is already owned by another operation");
            }

            if (plan && planPrefix) {
              const lockedChildren = lockedOps.filter(
                (row) => row.operation === plan.kind
                  && parseReversalAttemptKey(planPrefix, op.operationKey, row.operationKey) !== null,
              );
              const lockedHistory = analyzeReversalHistory(
                planPrefix,
                op.operationKey,
                lockedChildren,
              );
              if (lockedHistory.kind === "ambiguous") {
                throw new WriteError(409, "Ambiguous reversal history requires manual resolution before issuing another reversal");
              }
              const refusedChildKeys = new Set(
                lockedChildren.filter((row) => row.state === "refused").map((row) => row.operationKey),
              );
              if (lockedHistory.kind === "latest" && lockedHistory.row.state !== "refused") {
                if (plan.priorFailedKey && lockedHistory.row.operationKey === plan.priorFailedKey) {
                  await tx.update(ops).set({
                    state: "refused",
                    lastErrorCode: "reconciled_failed",
                    leaseUntil: null,
                    nextDueAt: null,
                    updatedAt: resolvedAt,
                  }).where(and(scopedOpsWhere, eq(ops.operationKey, plan.priorFailedKey)));
                  if (priorFailedClaimKey) {
                    await tx.update(ops).set({
                      state: "refused",
                      lastErrorCode: "reconciled_failed",
                      leaseUntil: null,
                      nextDueAt: null,
                      updatedAt: resolvedAt,
                    }).where(and(
                      scopedOpsWhere,
                      eq(ops.operation, REVERSAL_CLAIM_OPERATION),
                      eq(ops.operationKey, priorFailedClaimKey),
                    ));
                  }
                  refusedChildKeys.add(plan.priorFailedKey);
                } else {
                  throw new WriteError(409, "A reversal attempt is already active for this operation");
                }
              }
              if (lockedHistory.nextAttempt !== plan.attempt) {
                throw new WriteError(409, "Concurrent reversal attempt changed attempt sequence; retry reconciliation");
              }

              const staleClaimKeysToRetire: string[] = [];
              let conflictingClaim: typeof ops.$inferSelect | undefined;
              for (const row of lockedOps) {
                if (row.operation !== REVERSAL_CLAIM_OPERATION) continue;
                const parsedClaim = parseReversalClaimKey(planPrefix, op.operationKey, row.operationKey);
                if (!parsedClaim) continue;
                if (row.state === "refused" || row.state === "confirmed") continue;
                if (refusedChildKeys.has(parsedClaim.claimedKey) || parsedClaim.claimedKey === plan.priorFailedKey) {
                  staleClaimKeysToRetire.push(row.operationKey);
                  continue;
                }
                if (row.operationKey !== claimKey || (row.state === "sent" && row.leaseUntil && row.leaseUntil > resolvedAt)) {
                  conflictingClaim = row;
                  break;
                }
              }
              if (conflictingClaim) {
                throw new WriteError(409, "A reversal attempt is already in progress for this operation");
              }
              if (staleClaimKeysToRetire.length > 0) {
                await tx.update(ops).set({
                  state: "refused",
                  lastErrorCode: "reconciled_failed",
                  leaseUntil: null,
                  nextDueAt: null,
                  updatedAt: resolvedAt,
                }).where(and(
                  scopedOpsWhere,
                  eq(ops.operation, REVERSAL_CLAIM_OPERATION),
                  inArray(ops.operationKey, staleClaimKeysToRetire),
                ));
              }
            }

            const checkoutLockMatchers = [
              ...(targetCtx.checkoutId ? [eq(checkouts.id, targetCtx.checkoutId)] : []),
              eq(checkouts.providerPaymentId, paymentRef),
            ];
            const lockedCheckouts = await tx.select({
              id: checkouts.id,
              status: checkouts.status,
              providerPaymentId: checkouts.providerPaymentId,
            }).from(checkouts).where(and(
              eq(checkouts.orgId, orgId),
              eq(checkouts.paymentProvider, route.paymentProvider),
              eq(checkouts.providerAccountId, route.accountId),
              eq(checkouts.merchantAccountId, route.merchantAccountId),
              or(...checkoutLockMatchers),
            )).orderBy(asc(checkouts.id)).for("update");

            for (const chk of lockedCheckouts) {
              if (chk.providerPaymentId === paymentRef && (!targetCtx.checkoutId || chk.id !== targetCtx.checkoutId)) {
                throw new WriteError(409, "Provider payment reference is already owned by another checkout");
              }
              if (targetCtx.checkoutId && chk.id === targetCtx.checkoutId && chk.status === "completed") {
                throw new WriteError(409, "Checkout is already completed; issue an order refund instead");
              }
            }

            if (plan && claimKey) {
              priorOpSnapshot = {
                state: validatedParent.state,
                lastErrorCode: validatedParent.lastErrorCode,
                nextDueAt: validatedParent.nextDueAt,
              };
              const claimDigest = digest([
                route,
                REVERSAL_CLAIM_OPERATION,
                plan.key,
                {
                  parentOperationKey: op.operationKey,
                  paymentRef,
                  reversalKind: plan.kind,
                  attempt: plan.attempt,
                  checkoutId: targetCtx.checkoutId,
                  amount: { currency: reversalAmount.currency, minor: String(reversalAmount.minor) },
                },
              ]);
              await tx.insert(snapshots).values({
                orgId,
                id: claimDigest.slice(0, 32),
                money: {
                  kind: REVERSAL_CLAIM_OPERATION,
                  reversalKey: plan.key,
                  reversalKind: plan.kind,
                  attempt: plan.attempt,
                  parentOperationKey: op.operationKey,
                  paymentRef,
                  checkoutId: targetCtx.checkoutId,
                  sessionId: targetCtx.sessionId,
                  amount: { currency: reversalAmount.currency, minor: String(reversalAmount.minor) },
                  priorState: validatedParent.state,
                  priorLastErrorCode: validatedParent.lastErrorCode,
                  priorNextDueAt: validatedParent.nextDueAt?.toISOString() ?? null,
                  claimedAt: resolvedAt.toISOString(),
                },
                currency: reversalAmount.currency,
                lines: [],
                tax: {},
                createdAt: resolvedAt,
              }).onConflictDoNothing();

              const existingClaim = lockedOps.find((row) => row.operationKey === claimKey);
              if (existingClaim) {
                await tx.update(ops).set({
                  state: "sent",
                  remoteId: paymentRef,
                  attemptFence: existingClaim.attemptFence + 1,
                  leaseUntil: claimLeaseUntil,
                  nextDueAt: resolvedAt,
                  lastErrorCode: null,
                  updatedAt: resolvedAt,
                }).where(and(scopedOpsWhere, eq(ops.operationKey, claimKey)));
              } else {
                await tx.insert(ops).values({
                  orgId,
                  paymentProvider: route.paymentProvider,
                  providerAccountId: route.accountId,
                  merchantAccountId: route.merchantAccountId,
                  operationKey: claimKey,
                  operation: REVERSAL_CLAIM_OPERATION,
                  requestDigest: claimDigest,
                  state: "sent",
                  remoteId: paymentRef,
                  attemptFence: 1,
                  leaseUntil: claimLeaseUntil,
                  nextDueAt: resolvedAt,
                  lastErrorCode: null,
                  createdAt: resolvedAt,
                  updatedAt: resolvedAt,
                });
              }

              await tx.update(ops).set({
                state: "unknown",
                remoteId: validatedParent.remoteId ?? paymentRef,
                lastErrorCode: plan.kind === "void" ? RECONCILED_VOID_PENDING_ERROR : RECONCILED_REFUND_PENDING_ERROR,
                leaseUntil: claimLeaseUntil,
                nextDueAt: new Date(resolvedAt.getTime() + 5 * 60_000),
                updatedAt: resolvedAt,
              }).where(opWhere);
            }
          }, { orgId });
          activeClaimKey = claimKey;
        };

        const finalizeFailedClaim = async (opts: {
          outcomeUnknown: boolean;
          reversalKind: "refund" | "void";
          failedRefundId?: string;
          attempt?: number;
          key?: string;
        }) => {
          if (!activeClaimKey) return;
          const scopedOpsWhere = and(
            eq(ops.orgId, orgId),
            eq(ops.paymentProvider, route.paymentProvider),
            eq(ops.providerAccountId, route.accountId),
            eq(ops.merchantAccountId, route.merchantAccountId),
          );
          const keysToLock = [
            op.operationKey,
            activeClaimKey,
            ...(opts.failedRefundId && opts.key ? [opts.key] : []),
          ].sort();
          await withTx(db, async (tx) => {
            await tx.select({ key: ops.operationKey }).from(ops).where(and(
              scopedOpsWhere,
              inArray(ops.operationKey, keysToLock),
            )).orderBy(asc(ops.operationKey)).for("update");
            if (opts.failedRefundId && opts.key) {
              await tx.update(ops).set({
                state: "refused",
                lastErrorCode: "reconciled_failed",
                leaseUntil: null,
                nextDueAt: null,
                updatedAt: resolvedAt,
              }).where(and(scopedOpsWhere, eq(ops.operationKey, opts.key)));
            }
            if (opts.outcomeUnknown) {
              await tx.update(ops).set({
                state: "unknown",
                leaseUntil: null,
                nextDueAt: resolvedAt,
                updatedAt: resolvedAt,
              }).where(and(scopedOpsWhere, eq(ops.operationKey, activeClaimKey!)));
              await tx.update(ops).set({
                state: "unknown",
                lastErrorCode: opts.reversalKind === "void" ? RECONCILED_VOID_PENDING_ERROR : RECONCILED_REFUND_PENDING_ERROR,
                leaseUntil: null,
                nextDueAt: resolvedAt,
                updatedAt: resolvedAt,
              }).where(opWhere);
            } else {
              await tx.update(ops).set({
                state: "refused",
                lastErrorCode: "reconciled_failed",
                leaseUntil: null,
                nextDueAt: null,
                updatedAt: resolvedAt,
              }).where(and(scopedOpsWhere, eq(ops.operationKey, activeClaimKey!)));
              if (priorOpSnapshot) {
                await tx.update(ops).set({
                  state: priorOpSnapshot.state,
                  lastErrorCode: priorOpSnapshot.lastErrorCode,
                  leaseUntil: null,
                  nextDueAt: priorOpSnapshot.nextDueAt,
                  updatedAt: resolvedAt,
                }).where(opWhere);
              }
            }
            if (opts.failedRefundId && opts.attempt !== undefined && opts.key) {
              await tx.insert(snapshots).values({
                orgId,
                id: reconciliationReversalAttemptSnapshotId(op.requestDigest, opts.attempt),
                money: {
                  kind: "payment_reconciliation_reversal_attempt",
                  operationKey: op.operationKey,
                  provider: route.paymentProvider,
                  paymentReferenceId: paymentRef,
                  reversalAttempt: opts.attempt,
                  refundOperationKey: opts.key,
                  providerReferenceId: opts.failedRefundId,
                  status: "failed",
                  recordedAt: resolvedAt.toISOString(),
                },
                currency: reversalAmount.currency,
                lines: [],
                tax: {},
                createdAt: resolvedAt,
              }).onConflictDoNothing();
            }
          }, { orgId });
        };

        if (livePayment.state === "authorized") {
          const voidPlan = await planReversalVoidAttempt(db, route, op, gateway, resolvedAt);
          reversalAttempt = voidPlan.attempt;
          reversalKey = voidPlan.key;
          if (voidPlan.kind === "resolved") {
            reversalRef = voidPlan.paymentId;
            reversalProviderStatus = "voided";
            activeClaimKey = reversalClaimKey(voidPlan.key);
          } else {
            await claimReversalOwnershipAndPersist({ kind: "void", attempt: voidPlan.attempt, key: voidPlan.key });
            const voided = await gateway.void({ key: voidPlan.key, paymentId: paymentRef }, callOpts);
            if (!voided.ok) {
              const outcomeUnknown = voided.error.kind === "retryable"
                ? voided.error.outcome === "unknown"
                : voided.error.kind === "provider"
                  ? voided.error.unknown
                  : false;
              await finalizeFailedClaim({ outcomeUnknown, reversalKind: "void" });
              throw new WriteError(voided.error.kind === "retryable" ? 502 : 409, "Provider void failed");
            }
            reversalRef = voided.value.paymentId ?? paymentRef;
            reversalProviderStatus = "voided";
          }
          reversalCode = "reconciled_voided";
        } else if (livePayment.state === "paid") {
          const refundPlan = await planReversalRefundAttempt(db, route, op, gateway, resolvedAt);
          reversalAttempt = refundPlan.attempt;
          reversalKey = refundPlan.key;
          if (refundPlan.kind === "resolved") {
            reversalRef = refundPlan.refund.id;
            reversalProviderStatus = refundPlan.refund.status;
            activeClaimKey = reversalClaimKey(refundPlan.key);
            if (refundPlan.refund.status === "pending") {
              reversalPending = true;
              reversalCode = RECONCILED_REFUND_PENDING_ERROR;
            } else {
              reversalCode = "reconciled_refunded";
            }
          } else {
            await claimReversalOwnershipAndPersist({
              kind: "refund",
              attempt: refundPlan.attempt,
              key: refundPlan.key,
              priorFailedKey: refundPlan.priorFailedKey,
            });
            const refunded = await gateway.refund({
              key: refundPlan.key,
              paymentId: paymentRef,
              amount: reversalAmount,
            }, callOpts);
            if (!refunded.ok) {
              const outcomeUnknown = refunded.error.kind === "retryable"
                ? refunded.error.outcome === "unknown"
                : refunded.error.kind === "provider"
                  ? refunded.error.unknown
                  : false;
              await finalizeFailedClaim({ outcomeUnknown, reversalKind: "refund" });
              throw new WriteError(refunded.error.kind === "retryable" ? 502 : 409, "Provider refund failed");
            }
            if (refunded.value.status === "failed") {
              await finalizeFailedClaim({
                outcomeUnknown: false,
                reversalKind: "refund",
                failedRefundId: refunded.value.id,
                attempt: refundPlan.attempt,
                key: refundPlan.key,
              });
              throw new WriteError(409, "Provider refund failed");
            }
            reversalRef = refunded.value.id;
            reversalProviderStatus = refunded.value.status;
            if (refunded.value.status === "pending") {
              reversalPending = true;
              reversalCode = RECONCILED_REFUND_PENDING_ERROR;
            } else {
              reversalCode = "reconciled_refunded";
            }
          }
        } else {
          // Already voided at provider: still verify DB ownership uniqueness before closing.
          await claimReversalOwnershipAndPersist(undefined);
          reversalProviderStatus = livePayment.state;
        }

        const checkoutId = targetCtx.checkoutId;

        if (reversalPending) {
          const body = buildResolveResponse({
            operationId,
            operation: op.operation,
            provider: route.paymentProvider,
            resolution,
            state: "reconciling",
            resolutionStatus: "provider_pending",
            providerStatus: reversalProviderStatus,
            nextDueAt: resolvedAt,
            providerReferenceId: reversalRef,
            resolvedBy,
            resolvedAt,
          });
          await withTx(db, async (tx) => {
            const scopedOpsWhere = and(
              eq(ops.orgId, orgId),
              eq(ops.paymentProvider, route.paymentProvider),
              eq(ops.providerAccountId, route.accountId),
              eq(ops.merchantAccountId, route.merchantAccountId),
            );
            const keysToLock = [op.operationKey, ...(activeClaimKey ? [activeClaimKey] : [])].sort();
            const lockedRows = await tx.select().from(ops).where(and(
              scopedOpsWhere,
              inArray(ops.operationKey, keysToLock),
            )).orderBy(asc(ops.operationKey)).for("update");
            await revalidateLockedOp(
              tx,
              orgId,
              route,
              lockedRows.find((r) => r.operationKey === op.operationKey),
              req,
              obs,
              { allowConfirmedUnsettled: true, allowPendingReversal: true, expectedRemoteId: paymentRef },
            );
            if (activeClaimKey) {
              await tx.update(ops).set({
                state: "confirmed",
                leaseUntil: null,
                nextDueAt: null,
                updatedAt: resolvedAt,
              }).where(and(scopedOpsWhere, eq(ops.operationKey, activeClaimKey)));
            }
            await recordAuditSnapshot(tx, reversalAmount.currency, route.paymentProvider, reversalRef, {
              operationKey: op.operationKey,
              paymentReferenceId: paymentRef,
              reversalCode,
              reversalAttempt,
              refundOperationKey: reversalKey,
              refundStatus: "pending",
              checkoutId,
              pollNextDueAt: resolvedAt.toISOString(),
              alertOnFailure: true,
              resolutionStatus: body.resolutionStatus,
              resolved: body.resolved,
            });
            await tx.update(ops).set({
              state: "unknown",
              remoteId: op.remoteId ?? paymentRef,
              lastErrorCode: RECONCILED_REFUND_PENDING_ERROR,
              leaseUntil: null,
              nextDueAt: resolvedAt,
              updatedAt: resolvedAt,
            }).where(opWhere);
            await storeExecutionResult(tx, orgId, requestId, { status: 200, body });
          }, { orgId });
          return { status: 200, body };
        }

        const baseResponseBody = buildResolveResponse({
          operationId,
          operation: op.operation,
          provider: route.paymentProvider,
          resolution,
          state: "refused",
          resolutionStatus: "resolved",
          providerStatus: reversalProviderStatus,
          nextDueAt: null,
          providerReferenceId: reversalRef,
          resolvedBy,
          resolvedAt,
        });
        let responseBody: ReconciliationResolveResponse = baseResponseBody;
        const ORDER_PLACED_RETRY = Symbol("order_placed_retry");
        const runReversalTx = () => withTx(db, async (tx) => {
          responseBody = baseResponseBody;
          // Global lock order: orders -> provider_operations sorted by operationKey -> (customers -> carts ->) checkouts.
          const [placedOrder] = checkoutId
            ? await tx.select().from(orders)
              .where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, checkoutId))).for("update")
            : [];
          const scopedOpsWhere = and(
            eq(ops.orgId, orgId),
            eq(ops.paymentProvider, route.paymentProvider),
            eq(ops.providerAccountId, route.accountId),
            eq(ops.merchantAccountId, route.merchantAccountId),
          );
          const keysToLock = [op.operationKey, ...(activeClaimKey ? [activeClaimKey] : [])].sort();
          const lockedRows = await tx.select().from(ops).where(and(
            scopedOpsWhere,
            inArray(ops.operationKey, keysToLock),
          )).orderBy(asc(ops.operationKey)).for("update");
          await revalidateLockedOp(
            tx,
            orgId,
            route,
            lockedRows.find((r) => r.operationKey === op.operationKey),
            req,
            obs,
            { allowConfirmedUnsettled: true, allowPendingReversal: true, expectedRemoteId: paymentRef },
          );
          if (activeClaimKey) {
            await tx.update(ops).set({
              state: "confirmed",
              leaseUntil: null,
              nextDueAt: null,
              updatedAt: resolvedAt,
            }).where(and(scopedOpsWhere, eq(ops.operationKey, activeClaimKey)));
          }
          await tx.update(ops).set({
            state: "refused",
            remoteId: op.remoteId ?? paymentRef,
            lastErrorCode: reversalCode,
            leaseUntil: null,
            nextDueAt: null,
            updatedAt: resolvedAt,
          }).where(opWhere);

          let checkoutReleased = true;
          let orderAlreadyPlaced = false;
          if (checkoutId) {
            const [chkRow] = route.paymentProvider === "paypal"
              ? await tx.select({
                providerSessionId: checkouts.providerSessionId,
                providerPaymentId: checkouts.providerPaymentId,
              }).from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId))).limit(1)
              : [];
            const releaseSessionId = targetCtx.sessionId
              ?? chkRow?.providerSessionId
              ?? null;
            const releaseExpect = route.paymentProvider === "paypal" && !chkRow?.providerPaymentId
              ? {
                stripeSessionId: releaseSessionId,
                route: {
                  paymentProvider: route.paymentProvider,
                  providerAccountId: route.accountId,
                  merchantAccountId: route.merchantAccountId,
                },
                paypalRefused: true,
              }
              : undefined;
            const released = await releaseCheckout(tx, orgId, checkoutId, releaseExpect, undefined, paymentRef);
            if (!released) {
              const [chk] = await tx.select({ status: checkouts.status }).from(checkouts)
                .where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId))).limit(1);
              if (chk?.status === "open") {
                checkoutReleased = false;
                logger.warn("reconciliation.checkout_release_failed", {
                  orgId,
                  provider: route.paymentProvider,
                  operationKey: op.operationKey,
                  checkoutId,
                  paymentRef,
                });
                await tx.update(ops).set({
                  state: "unknown",
                  lastErrorCode: CHECKOUT_RELEASE_FAILED_ERROR,
                  leaseUntil: null,
                  nextDueAt: resolvedAt,
                  updatedAt: resolvedAt,
                }).where(opWhere);
                responseBody = buildResolveResponse({
                  operationId,
                  operation: op.operation,
                  provider: route.paymentProvider,
                  resolution,
                  state: "reconciling",
                  resolutionStatus: "checkout_release_pending",
                  providerStatus: reversalProviderStatus,
                  nextDueAt: resolvedAt,
                  providerReferenceId: reversalRef,
                  resolvedBy,
                  resolvedAt,
                  checkoutReleased: false,
                });
              } else if (chk?.status === "completed") {
                if (!placedOrder) throw ORDER_PLACED_RETRY;
                orderAlreadyPlaced = true;
                const prefix = `${route.paymentProvider} payment reversed after order placement`;
                await editFlag(tx, placedOrder, (current) => withSegment(current, prefix, `${prefix}. Review manually.`), resolvedAt);
              }
            }
          }
          await recordAuditSnapshot(tx, reversalAmount.currency, route.paymentProvider, reversalRef, {
            operationKey: op.operationKey,
            paymentReferenceId: paymentRef,
            reversalCode,
            ...(reversalAttempt !== undefined ? { reversalAttempt } : {}),
            ...(reversalKey ? { reversalOperationKey: reversalKey } : {}),
            checkoutReleased,
            resolutionStatus: responseBody.resolutionStatus,
            resolved: responseBody.resolved,
            ...(orderAlreadyPlaced ? { orderAlreadyPlaced: true } : {}),
          });
          await storeExecutionResult(tx, orgId, requestId, { status: 200, body: responseBody });
        }, { orgId });
        try {
          await runReversalTx();
        } catch (err) {
          if (err !== ORDER_PLACED_RETRY) throw err;
          await runReversalTx();
        }
        return { status: 200, body: responseBody };
      }

      if (op.lastErrorCode === RECONCILED_REFUND_PENDING_ERROR || op.lastErrorCode === RECONCILED_VOID_PENDING_ERROR) {
        throw new WriteError(409, "Reversal is already pending; wait for settlement before resolving");
      }
      if (op.lastErrorCode === CHECKOUT_RELEASE_FAILED_ERROR) {
        throw new WriteError(409, "Checkout release is pending retry; use refund_or_void to retry release");
      }
      if (op.operation === "confirm" && op.lastErrorCode === PAYPAL_AMBIGUOUS_REFUND_ERROR) {
        throw new WriteError(409, "Ambiguous reversal history cannot be marked failed without resolving child reversal attempts");
      }
      if (op.remoteId && providerReferenceId && op.remoteId !== providerReferenceId) {
        throw new WriteError(409, `${route.paymentProvider} provider reference does not match operation`);
      }

      // P0-2: Require POSITIVE provider evidence of terminal failure across ALL operations and providers.
      let manualFailCtx: ManualAuthorizationContext | null = null;
      if (baseOpSpec.family === "manual_capture" || baseOpSpec.family === "manual_void") {
        manualFailCtx = await loadManualAuthorizationContext(db, orgId, route, op, req, baseOpSpec.family);
        if (hasActiveOpLease(op, resolvedAt)) {
          throw new WriteError(409, "Operation has an active lease; wait for lease expiry before resolving");
        }
        if (manualFailCtx.pairedOp && hasActiveOpLease(manualFailCtx.pairedOp, resolvedAt)) {
          throw new WriteError(409, "Paired manual authorization operation has an active lease; wait for lease expiry before marking failed");
        }
      }
      const isPayPalRefund = route.paymentProvider === "paypal" && op.operation === "refund";
      if (isPayPalRefund && hasActiveOpLease(op, resolvedAt)) {
        throw new WriteError(409, "Operation has an active lease; wait for lease expiry before resolving");
      }
      const gateway = await resolveGateway(db, deps, route, manualFailCtx?.order?.currency ?? currency);
      if (!gateway) {
        throw new WriteError(503, `${route.paymentProvider} gateway unavailable to verify terminal failure before marking failed`);
      }
      let verifiedProviderStatus: string;
      let verifiedRefId: string | null = providerReferenceId ?? op.remoteId ?? null;
      let refundAdvisoryScope: string | null = null;
      let discoveredFailedViaFindOp = false;
      let verifiedPayPalRefundCorrelationTag: string | null = null;
      let verifiedPayPalRefundAttempt: number | null = null;
      let pairedManualOpKeyToRetire: string | null = null;
      let observedPaymentForManual: Payment | null = null;

      if (baseOpSpec.family === "refund") {
        const refIdForCheck = providerReferenceId ?? op.remoteId;
        const [linkedRow] = UUID_RE.test(op.operationKey)
          ? await db.select({ refund: refunds, order: orders })
            .from(refunds)
            .innerJoin(orders, and(eq(orders.orgId, refunds.orgId), eq(orders.id, refunds.orderId)))
            .where(and(
              eq(refunds.orgId, orgId),
              eq(refunds.paymentProvider, route.paymentProvider),
              eq(refunds.providerAccountId, route.accountId),
              eq(refunds.merchantAccountId, route.merchantAccountId),
              eq(refunds.id, op.operationKey),
            ))
            .limit(1)
          : op.remoteId
            ? await db.select({ refund: refunds, order: orders })
              .from(refunds)
              .innerJoin(orders, and(eq(orders.orgId, refunds.orgId), eq(orders.id, refunds.orderId)))
              .where(and(
                eq(refunds.orgId, orgId),
                eq(refunds.paymentProvider, route.paymentProvider),
                eq(refunds.providerAccountId, route.accountId),
                eq(refunds.merchantAccountId, route.merchantAccountId),
                eq(refunds.providerRefundId, op.remoteId),
              ))
              .limit(1)
            : [];
        if (linkedRow?.refund.providerRefundId && providerReferenceId && linkedRow.refund.providerRefundId !== providerReferenceId) {
          throw new WriteError(409, `${route.paymentProvider} refund is already bound to a different provider reference`);
        }
        const extracted = extractAmountAndCurrency(req, obs);
        const parentId = (typeof req?.parentId === "string" && req.parentId ? req.parentId : null)
          ?? (typeof req?.paymentId === "string" && req.paymentId ? req.paymentId : null)
          ?? linkedRow?.refund.providerPaymentId
          ?? null;
        const captureId = linkedRow?.order.providerChargeId ?? parentId;
        refundAdvisoryScope = captureId ?? parentId;
        const amtMinor = extracted.amountMinor ?? (linkedRow ? String(linkedRow.refund.amountMinor) : null);
        const amtCurrency = extracted.currency ?? linkedRow?.order.currency ?? null;

        if ((route.paymentProvider === "paypal" || route.paymentProvider === "braintree") && refIdForCheck) {
          if (!parentId || !captureId || !amtMinor || !amtCurrency) {
            throw new WriteError(409, `Cannot verify ${route.paymentProvider} refund failure without parent payment and amount`);
          }
          const expectedAmount: Amount = { currency: amtCurrency, minor: BigInt(amtMinor) };
          if (linkedRow && (linkedRow.refund.amountMinor !== expectedAmount.minor || linkedRow.order.currency !== expectedAmount.currency)) {
            throw new WriteError(409, `${route.paymentProvider} refund amount does not match local refund record`);
          }
          if (!op.remoteId && providerReferenceId) {
            // H4: Reject operator-supplied providerReferenceId on unbound refund ops unless correlated/eligible AND unclaimed.
            const verified = await verifyUnboundRefundReferenceOwnership({
              db,
              orgId,
              route,
              op,
              req,
              gateway,
              providerReferenceId,
              captureId,
              parentId,
              expectedAmount,
              expectedStatus: "failed",
            });
            discoveredFailedViaFindOp = true;
            verifiedProviderStatus = verified.refund.status;
            verifiedRefId = verified.refund.id;
            verifiedPayPalRefundCorrelationTag = verified.correlationTag;
            verifiedPayPalRefundAttempt = verified.attempt;
          } else {
            const verified = await verifyLiveRefund(gateway, route, {
              refId: refIdForCheck,
              captureId,
              providerPaymentId: parentId,
              amount: expectedAmount,
            });
            if (!verified || verified.status !== "failed") {
              throw new WriteError(409, `${route.paymentProvider} refund is ${verified?.status ?? "missing"}, cannot mark failed`);
            }
            if (isPayPalRefund) {
              const eligibility = await verifyPayPalRefundCandidateForCurrentAttempt(db, orgId, op, req, {
                id: verified.id,
                correlationTag: verified.correlationTag,
              });
              if (!eligibility.ok) {
                throw new WriteError(409, eligibility.message);
              }
              verifiedPayPalRefundCorrelationTag = verified.correlationTag;
              verifiedPayPalRefundAttempt = eligibility.attempt;
            }
            verifiedProviderStatus = verified.status;
            verifiedRefId = verified.id;
          }
        } else {
          const preAttemptInfo = isPayPalRefund
            ? await readPayPalRefundAttemptInfo(db, orgId, op.requestDigest)
            : null;
          const found = await gateway.findOperation(op.operationKey, callOpts);
          if (!found.ok) {
            throw new WriteError(
              found.error.kind === "retryable" ? 502 : 409,
              `Could not verify ${route.paymentProvider} refund state before marking failed`,
            );
          }
          if (!found.value || !("status" in found.value)) {
            throw new WriteError(
              409,
              `${route.paymentProvider} provider lookup returned no refund failure evidence; cannot mark failed`,
            );
          }
          if (found.value.status !== "failed") {
            throw new WriteError(409, `${route.paymentProvider} refund is ${found.value.status}, cannot mark failed`);
          }
          if (refIdForCheck && found.value.id !== refIdForCheck) {
            throw new WriteError(409, `${route.paymentProvider} refund reference does not match observed provider refund`);
          }
          if (isPayPalRefund) {
            const foundTag = "correlationTag" in found.value && typeof (found.value as { correlationTag?: unknown }).correlationTag === "string"
              ? ((found.value as { correlationTag: string }).correlationTag.trim() || null)
              : null;
            const eligibility = await verifyPayPalRefundCandidateForCurrentAttempt(db, orgId, op, req, {
              id: found.value.id,
              correlationTag: foundTag,
            });
            if (!eligibility.ok) {
              throw new WriteError(409, eligibility.message);
            }
            if (preAttemptInfo && eligibility.attempt !== preAttemptInfo.attempt) {
              throw new WriteError(409, "PayPal refund attempt changed during reconciliation; retry");
            }
            verifiedPayPalRefundCorrelationTag = foundTag;
            verifiedPayPalRefundAttempt = eligibility.attempt;
          }
          discoveredFailedViaFindOp = true;
          verifiedProviderStatus = found.value.status;
          verifiedRefId = found.value.id;
        }
      } else {
        let observedPayment: Payment | null = null;
        if (manualFailCtx) {
          pairedManualOpKeyToRetire = manualFailCtx.pairedOp?.operationKey ?? null;
        }
        const paymentLookupId = manualFailCtx
          ? (route.paymentProvider === "adyen"
            ? (manualFailCtx.order?.providerPaymentId ?? manualFailCtx.authorizationRef)
            : (manualFailCtx.dispatchRef ?? manualFailCtx.authorizationRef))
          : op.remoteId;
        if (paymentLookupId) {
          const live = await gateway.retrievePayment(paymentLookupId, callOpts);
          if (!live.ok) {
            throw new WriteError(
              live.error.kind === "retryable" ? 502 : 409,
              `Could not verify ${route.paymentProvider} payment state before marking failed`,
            );
          }
          observedPayment = live.value;
        } else if (route.paymentProvider === "paypal" && op.operation === "confirm" && typeof req?.sessionId === "string" && req.sessionId) {
          const live = await gateway.retrieveSessionStatus(req.sessionId, callOpts);
          if (!live.ok) {
            throw new WriteError(
              live.error.kind === "retryable" ? 502 : 409,
              "Could not verify PayPal session state before marking failed",
            );
          }
          observedPayment = live.value;
        } else {
          const found = await gateway.findOperation(op.operationKey, callOpts);
          if (!found.ok) {
            throw new WriteError(
              found.error.kind === "retryable" ? 502 : 409,
              `Could not verify ${route.paymentProvider} payment state before marking failed`,
            );
          }
          if (found.value && "state" in found.value) {
            observedPayment = found.value;
          }
        }
        if (!observedPayment) {
          throw new WriteError(
            409,
            `${route.paymentProvider} provider lookup returned no terminal failure evidence; cannot mark failed`,
          );
        }
        if (
          providerReferenceId
          && observedPayment.paymentId
          && observedPayment.paymentId !== providerReferenceId
          && observedPayment.chargeId !== providerReferenceId
          && !(route.paymentProvider === "adyen" && manualFailCtx?.dispatchRef === providerReferenceId)
          && !(route.paymentProvider === "paypal" && manualFailCtx?.order?.providerPaymentId === providerReferenceId)
        ) {
          throw new WriteError(409, `${route.paymentProvider} payment reference does not match observed provider payment`);
        }
        if (observedPayment.settlementPending) {
          throw new WriteError(
            409,
            `Cannot mark ${op.operation} failed while provider settlement is still pending`,
          );
        }
        if (
          route.paymentProvider === "adyen"
          && (baseOpSpec.family === "manual_capture" || baseOpSpec.family === "manual_void")
          && observedPayment.state === "authorized"
        ) {
          const adyenDispatchOp = (op.operation === "order_capture" || op.operation === "order_void")
            ? manualFailCtx?.pairedOp ?? null
            : op;
          if (adyenDispatchOp?.state !== "refused") {
            throw new WriteError(
              409,
              `Adyen ${baseOpSpec.family === "manual_capture" ? "capture" : "void"} dispatch is still active; wait for provider confirmation before marking failed`,
            );
          }
        }
        if (!baseOpSpec.markFailedPaymentStates.includes(observedPayment.state)) {
          throw new WriteError(
            409,
            `Cannot mark ${op.operation} failed while provider state is ${observedPayment.state}; use refund_or_void or confirm`,
          );
        }
        if (baseOpSpec.family === "manual_void" && observedPayment.state === "paid") {
          const targetOrder = manualFailCtx?.order ?? null;
          if (!targetOrder || targetOrder.captureMethod === "automatic" || !targetOrder.providerPaymentId) {
            throw new WriteError(
              409,
              `Cannot mark ${op.operation} failed as paid without a manual-capture order to reconcile`,
            );
          }
          if (observedPayment.checkoutId && targetOrder.checkoutId && observedPayment.checkoutId !== targetOrder.checkoutId) {
            throw new WriteError(409, "Provider payment checkout identity does not match order");
          }
          if (observedPayment.sessionId && targetOrder.providerSessionId && observedPayment.sessionId !== targetOrder.providerSessionId) {
            throw new WriteError(409, "Provider payment session identity does not match order");
          }
          if (observedPayment.amount.currency !== targetOrder.currency) {
            throw new WriteError(409, "Provider payment currency does not match order");
          }
          if (observedPayment.amount.minor <= 0n || observedPayment.amount.minor > targetOrder.authorizedMinor) {
            throw new WriteError(409, "Provider payment amount does not match authorized order");
          }
        }
        observedPaymentForManual = observedPayment;
        verifiedProviderStatus = observedPayment.state;
        verifiedRefId = observedPayment.paymentId ?? verifiedRefId;
      }

      const refId = verifiedRefId;
      const isManualAuthFail = baseOpSpec.family === "manual_capture" || baseOpSpec.family === "manual_void";
      const reconcilePaidVoid = baseOpSpec.family === "manual_void" && verifiedProviderStatus === "paid";
      let capturedNowAfterPaidVoid = false;
      let settledOrderAfterPaidVoid: typeof orders.$inferSelect | undefined;
      const body = buildResolveResponse({
        operationId,
        operation: op.operation,
        provider: route.paymentProvider,
        resolution,
        state: "refused",
        resolutionStatus: "resolved",
        providerStatus: verifiedProviderStatus,
        nextDueAt: null,
        providerReferenceId: refId,
        resolvedBy,
        resolvedAt,
      });
      await withTx(db, async (tx) => {
        if (baseOpSpec.family === "refund" && (refundAdvisoryScope || refId)) {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${digest([
            orgId,
            route.paymentProvider,
            route.accountId,
            route.merchantAccountId,
            "recon_refund_bind:" + (refundAdvisoryScope ?? refId!),
          ])},0))`);
        }
        if (isManualAuthFail && manualFailCtx?.order) {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${digest([
            orgId,
            route.paymentProvider,
            route.accountId,
            route.merchantAccountId,
            "recon_payment_bind:" + (manualFailCtx.order.providerPaymentId ?? refId ?? manualFailCtx.order.id),
          ])},0))`);
        }
        // Global lock order: orders -> refunds -> provider_operations sorted by operationKey.
        let lockedOrd: typeof orders.$inferSelect | undefined;
        let lockedPendingRefund: typeof refunds.$inferSelect | undefined;
        let lockedManualOrder: typeof orders.$inferSelect | undefined;
        if (isManualAuthFail && manualFailCtx?.order) {
          const orderMatchers = [
            eq(orders.id, manualFailCtx.order.id),
            ...(reconcilePaidVoid && refId ? [eq(orders.providerPaymentId, refId)] : []),
            ...(reconcilePaidVoid && observedPaymentForManual?.chargeId
              ? [eq(orders.providerChargeId, observedPaymentForManual.chargeId)]
              : []),
          ];
          const lockedOrders = await tx.select().from(orders).where(and(
            eq(orders.orgId, orgId),
            eq(orders.paymentProvider, route.paymentProvider),
            eq(orders.providerAccountId, route.accountId),
            eq(orders.merchantAccountId, route.merchantAccountId),
            or(...orderMatchers),
          )).orderBy(asc(orders.id)).for("update");
          lockedManualOrder = lockedOrders.find((ord) => ord.id === manualFailCtx!.order!.id);
          if (!lockedManualOrder || !lockedManualOrder.providerPaymentId) {
            throw new WriteError(409, `Manual-capture order is unavailable for ${op.operation}`);
          }
          if (reconcilePaidVoid && refId) {
            for (const ord of lockedOrders) {
              if (ord.id !== lockedManualOrder.id && (ord.providerPaymentId === refId || ord.providerChargeId === refId)) {
                throw new WriteError(409, "Provider payment reference is already owned by another order");
              }
            }
            const foreignTxs = await tx.select({ orderId: paymentTransactions.orderId }).from(paymentTransactions).where(and(
              eq(paymentTransactions.orgId, orgId),
              eq(paymentTransactions.provider, route.paymentProvider),
              eq(paymentTransactions.providerAccountId, route.accountId),
              eq(paymentTransactions.merchantAccountId, route.merchantAccountId),
              ne(paymentTransactions.orderId, lockedManualOrder.id),
              or(
                eq(paymentTransactions.providerPaymentId, refId),
                eq(paymentTransactions.providerChargeId, refId),
                eq(paymentTransactions.providerObjectId, refId),
              ),
            )).limit(1);
            if (foreignTxs.length > 0) {
              throw new WriteError(409, "Provider payment reference is already claimed by another payment transaction");
            }
          }
        }
        if (op.operation === "refund" && UUID_RE.test(op.operationKey)) {
          const [pendingRefund] = await tx.select({ orderId: refunds.orderId }).from(refunds).where(and(
            eq(refunds.orgId, orgId),
            eq(refunds.id, op.operationKey),
            eq(refunds.status, "pending"),
          )).limit(1);
          if (pendingRefund) {
            [lockedOrd] = await tx.select().from(orders)
              .where(and(eq(orders.orgId, orgId), eq(orders.id, pendingRefund.orderId))).for("update");
            [lockedPendingRefund] = await tx.select().from(refunds).where(and(
              eq(refunds.orgId, orgId),
              eq(refunds.id, op.operationKey),
              eq(refunds.status, "pending"),
            )).for("update");
          }
        }
        if (lockedPendingRefund?.providerRefundId && refId && lockedPendingRefund.providerRefundId !== refId) {
          throw new WriteError(409, "Pending refund is already bound to a different provider reference");
        }
        const scopedOpsWhere = and(
          eq(ops.orgId, orgId),
          eq(ops.paymentProvider, route.paymentProvider),
          eq(ops.providerAccountId, route.accountId),
          eq(ops.merchantAccountId, route.merchantAccountId),
        );
        const claimKeyToRetire = op.operation === "refund" && op.operationKey.startsWith("recon_refund_")
          ? reversalClaimKey(op.operationKey)
          : null;
        const dispatchCandidateKey = (op.operation === "order_capture" || op.operation === "order_void") && op.requestDigest
          ? op.requestDigest
          : null;
        const keysToLock = [
          ...new Set([
            op.operationKey,
            ...(claimKeyToRetire ? [claimKeyToRetire] : []),
            ...(pairedManualOpKeyToRetire ? [pairedManualOpKeyToRetire] : []),
            ...(dispatchCandidateKey ? [dispatchCandidateKey] : []),
          ]),
        ].sort();
        const opLockPredicate = lockedManualOrder
          ? or(
              inArray(ops.operationKey, keysToLock),
              like(ops.operationKey, `order:${lockedManualOrder.id}:%`),
              ...(reconcilePaidVoid && refId ? [eq(ops.remoteId, refId)] : []),
            )
          : inArray(ops.operationKey, keysToLock);
        const lockedOps = await tx.select().from(ops).where(and(
          scopedOpsWhere,
          opLockPredicate,
        )).orderBy(asc(ops.operationKey)).for("update");
        const preserveExistingRemoteId = (
          route.paymentProvider === "paypal"
          && (baseOpSpec.family === "manual_capture" || baseOpSpec.family === "manual_void")
          && verifiedProviderStatus === "paid"
        ) || (
          route.paymentProvider === "adyen"
          && (op.operation === "capture" || op.operation === "void")
          && Boolean(op.remoteId)
        );
        const lockedOp = await revalidateLockedOp(
          tx,
          orgId,
          route,
          lockedOps.find((row) => row.operationKey === op.operationKey),
          req,
          obs,
          {
            expectedRemoteId: preserveExistingRemoteId ? (op.remoteId ?? undefined) : (refId ?? undefined),
            allowRefusedJustDiscovered: discoveredFailedViaFindOp,
            ...(isManualAuthFail || isPayPalRefund
              ? { expectedAttemptFence: op.attemptFence, rejectActiveLease: true, now: resolvedAt }
              : {}),
          },
        );
        if (isPayPalRefund && refId) {
          const lockedEligibility = await verifyPayPalRefundCandidateForCurrentAttempt(tx, orgId, lockedOp, req, {
            id: refId,
            correlationTag: verifiedPayPalRefundCorrelationTag,
          });
          if (!lockedEligibility.ok) {
            throw new WriteError(409, lockedEligibility.message);
          }
          if (verifiedPayPalRefundAttempt !== null && lockedEligibility.attempt !== verifiedPayPalRefundAttempt) {
            throw new WriteError(409, "PayPal refund attempt changed during reconciliation; retry");
          }
        }
        if (isManualAuthFail && manualFailCtx) {
          revalidateLockedManualAuthorizationOps({
            op,
            manualCtx: manualFailCtx,
            lockedOps,
            lockedOrderId: lockedManualOrder?.id ?? null,
            mode: "mark_failed",
            family: baseOpSpec.family as "manual_capture" | "manual_void",
            resolvedAt,
            verifiedProviderStatus,
          });
        }
        if (baseOpSpec.family === "refund" && refId) {
          await assertRefundRefUnclaimedInTx(tx, orgId, route, op.operationKey, refId);
        }
        await tx.update(ops).set({
          state: "refused",
          ...(refId && !lockedOp.remoteId ? { remoteId: refId } : {}),
          lastErrorCode: "reconciled_failed",
          leaseUntil: null,
          nextDueAt: null,
          updatedAt: resolvedAt,
        }).where(opWhere);
        if (pairedManualOpKeyToRetire) {
          const lockedPaired = lockedOps.find((row) => row.operationKey === pairedManualOpKeyToRetire);
          if (lockedPaired && lockedPaired.state !== "confirmed" && lockedPaired.state !== "refused") {
            await tx.update(ops).set({
              state: "refused",
              lastErrorCode: "reconciled_failed",
              leaseUntil: null,
              nextDueAt: null,
              updatedAt: resolvedAt,
            }).where(and(scopedOpsWhere, eq(ops.operationKey, pairedManualOpKeyToRetire)));
          }
        }
        if (reconcilePaidVoid && lockedManualOrder && observedPaymentForManual) {
          const wasAuthorized = lockedManualOrder.financialStatus === "authorized";
          if (wasAuthorized) {
            await settleManualOperation(
              tx,
              lockedManualOrder,
              lockedManualOrder.providerPaymentId!,
              "paid",
              observedPaymentForManual.amount,
              resolvedAt,
              observedPaymentForManual.chargeId,
              undefined,
              { operationKey: op.operationKey, amountMinor: observedPaymentForManual.amount.minor },
            );
          }
          const [settledOrder] = await tx.select().from(orders).where(and(
            eq(orders.orgId, orgId),
            eq(orders.id, lockedManualOrder.id),
          )).limit(1);
          const settledTxs = settledOrder
            ? await tx.select({ id: paymentTransactions.id }).from(paymentTransactions).where(and(
              eq(paymentTransactions.orgId, orgId),
              eq(paymentTransactions.orderId, settledOrder.id),
              eq(paymentTransactions.kind, "capture"),
              eq(paymentTransactions.status, "succeeded"),
            )).limit(1)
            : [];
          if (!settledOrder || !hasPositiveManualSettlementEvidence("manual_capture", settledOrder, settledTxs.length > 0)) {
            throw new WriteError(
              409,
              `Provider reports paid for ${op.operation}, but local capture settlement did not complete (order financialStatus is ${settledOrder?.financialStatus ?? "missing"})`,
            );
          }
          capturedNowAfterPaidVoid = wasAuthorized;
          settledOrderAfterPaidVoid = settledOrder;
        }
        await recordAuditSnapshot(tx, auditCurrency, route.paymentProvider, refId, {
          operationKey: op.operationKey,
          verifiedProviderStatus,
          resolutionStatus: body.resolutionStatus,
          resolved: body.resolved,
          ...(settledOrderAfterPaidVoid
            ? {
                orderId: settledOrderAfterPaidVoid.id,
                orderFinancialStatus: settledOrderAfterPaidVoid.financialStatus,
                reconciledPaidCapture: true,
              }
            : {}),
        });
        if (claimKeyToRetire) {
          await tx.update(ops).set({
            state: "refused",
            lastErrorCode: "reconciled_failed",
            leaseUntil: null,
            nextDueAt: null,
            updatedAt: resolvedAt,
          }).where(and(scopedOpsWhere, eq(ops.operation, REVERSAL_CLAIM_OPERATION), eq(ops.operationKey, claimKeyToRetire)));
        }
        if (lockedPendingRefund) {
          const [failedRefund] = await tx.update(refunds).set({
            status: "failed",
            ...(refId && !lockedPendingRefund.providerRefundId ? { providerRefundId: refId } : {}),
            version: sql`${refunds.version} + 1`,
          }).where(and(
            eq(refunds.orgId, orgId),
            eq(refunds.id, lockedPendingRefund.id),
            eq(refunds.status, "pending"),
          )).returning();
          if (failedRefund && lockedOrd) {
            const [hadCancel] = await tx.select({ id: refundLines.orderLineId }).from(refundLines).where(and(
              eq(refundLines.orgId, orgId),
              eq(refundLines.orderId, failedRefund.orderId),
              eq(refundLines.restockType, "CANCEL"),
              eq(refundLines.refundId, failedRefund.id),
            )).limit(1);
            if (hadCancel) await refreshFulfillmentState(tx, lockedOrd, resolvedAt);
          }
        }
        await storeExecutionResult(tx, orgId, requestId, { status: 200, body });
      }, { orgId });
      if (capturedNowAfterPaidVoid && settledOrderAfterPaidVoid) {
        await recordCaptureSaleTax(db, settledOrderAfterPaidVoid, deps);
      }
      return { status: 200, body };
    }),
  };
}

async function readAdminBody(c: Context) {
  const text = await readBounded(c.req.raw, MAX_ADMIN_BODY_BYTES);
  if (text === null) throw new WriteError(413, `the request body is too large (the limit is ${MAX_ADMIN_BODY_BYTES} bytes)`);
  if (!text.trim()) return {};
  try {
    return object(JSON.parse(text), "body");
  } catch (error) {
    throw error instanceof WriteError ? error : new WriteError(400, "body must be JSON");
  }
}

function parseEnumFilter<T extends string>(raw: string | undefined, allowed: readonly T[], field: string): T | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  if (!(allowed as readonly string[]).includes(value)) {
    throw new UserError(400, `Invalid ${field} filter`, { field });
  }
  return value as T;
}

function parseLimitFilter(raw: string | undefined): number | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  if (!/^\d+$/.test(value)) {
    throw new UserError(400, `limit must be an integer between 1 and ${MAX_LIST_LIMIT}`, { field: "limit" });
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_LIST_LIMIT) {
    throw new UserError(400, `limit must be an integer between 1 and ${MAX_LIST_LIMIT}`, { field: "limit" });
  }
  return parsed;
}

export function paymentReconciliationRoutes(db: Db, rt: GovRuntime): Hono {
  const app = new Hono();
  const basePath = "/admin/v1/orgs/:orgId/payments/reconciliation";

  app.get(basePath, async (c) => {
    try {
      const orgId = uuid(c.req.param("orgId"), "orgId");
      const provider = parseEnumFilter(c.req.query("provider"), PROVIDERS, "provider");
      const state = parseEnumFilter(c.req.query("state"), STATES, "state");
      const limit = parseLimitFilter(c.req.query("limit"));
      const cursor = c.req.query("cursor")?.trim() || undefined;
      const data = await withReadOnlyOrgTx(db, orgId, () =>
        listPaymentReconciliationItems(db, orgId, { provider, state, limit, cursor }),
      );
      return c.json(data);
    } catch (error) {
      const refused = respondError(c, error);
      if (refused) return refused;
      throw error;
    }
  });

  app.post(`${basePath}/:operationId/resolve`, governedRoute(rt, ["cm.payment.reconciliation_resolve"], async (c, run) => {
    try {
      const orgId = uuid(c.req.param("orgId"), "orgId");
      const actor = { ...actorFor(rt, c), orgId };
      requirePerson(actor, "resolve a payment reconciliation item");
      const rawKey = c.req.header("idempotency-key");
      if (!rawKey || !rawKey.trim()) {
        throw new UserError(400, "Idempotency-Key header is required", { field: "Idempotency-Key" });
      }
      const idempotencyKey = validateIdempotencyKey(rawKey);
      const operationId = c.req.param("operationId")?.trim() ?? "";
      if (!operationId || operationId.length > 512) {
        throw new UserError(400, "Invalid operationId", { field: "operationId" });
      }
      const body = await readAdminBody(c);
      const parsed = parseResolveBody(body);
      const plannedParams: Params = {
        operationId,
        resolution: parsed.resolution,
        ...(parsed.providerReferenceId !== undefined ? { providerReferenceId: parsed.providerReferenceId } : {}),
        reason: parsed.reason,
      };
      const prior = await priorByKey(db, orgId, idempotencyKey);
      const params = prior && prior.action === "cm.payment.reconciliation_resolve"
        && canonicalJson(prior.params) === canonicalJson(plannedParams)
        ? prior.params
        : plannedParams;
      return respond(c, await run({ action: "cm.payment.reconciliation_resolve", params, actor, idempotencyKey }));
    } catch (error) {
      const refused = respondError(c, error);
      if (refused) return refused;
      throw error;
    }
  }));

  return app;
}
