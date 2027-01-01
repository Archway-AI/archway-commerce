import {
  classify,
  inspectRefundPayload,
  refusalText,
  sentence,
  unknownText,
  type Answer,
  type OpenTry,
  type UnknownWhy,
} from "./action-outcome.ts";
import type { CoordinatedRefundLegRequest, RefundBody } from "./refund-form.ts";
import { extractReplacementGiftCard, replacementGiftCardId, type OnceValue } from "./shown-once.ts";

export type RefundLegStatus =
  | "pending"
  | "succeeded"
  | "pending_provider"
  | "pending_approval"
  | "failed"
  | "unknown";

export type ReplacementCardData = { code?: OnceValue; cardId?: string };

export type LegReplacementCardReceipt = {
  legId: "return" | "cancel" | "single";
  label: string;
  card: { code: OnceValue } | { cardId: string };
};

export type RefundLegReceipt = {
  legId: "return" | "cancel";
  label: string;
  idempotencyKey: string;
  status: RefundLegStatus;
  providerStatus?: string | null;
  refundId: string | null;
  requestId: string | null;
  amountMinor: number;
  error: string | null;
  replacementCard: ReplacementCardData | null;
};

export type CoordinatedRefundOutcome = {
  status: "completed" | "stopped_at_first_leg" | "partial_failure" | "pending_provider";
  baseKey: string;
  receipts: RefundLegReceipt[];
};

export type RefundAnswerClassification =
  | { kind: "settled"; refundId: string | null; providerStatus: string | null }
  | { kind: "pending_provider"; refundId: string | null; providerStatus: string; message: string }
  | { kind: "pending_approval"; requestId: string; reason: string; level?: number }
  | { kind: "failed"; refundId: string | null; providerStatus: string | null; message: string }
  | { kind: "uncertain"; why: UnknownWhy | "malformed"; refundId: string | null; detail?: string };

export type PersistedCoordinatedRefundIntent = {
  version: 1;
  orderId: string;
  baseKey: string;
  fingerprint: string;
  requests: CoordinatedRefundLegRequest[];
  outcome: CoordinatedRefundOutcome;
  savedAt: number;
};

const SETTLED_STATUSES = new Set(["succeeded", "settled", "completed"]);
const FAILED_STATUSES = new Set(["failed", "canceled", "cancelled", "refused", "declined", "rejected", "voided", "error"]);
const PENDING_PROVIDER_STATUSES = new Set([
  "pending",
  "processing",
  "submitted_for_settlement",
  "settling",
  "queued",
  "requires_action",
  "unknown",
  "accepted",
]);
const VALID_LEG_STATUSES = new Set<RefundLegStatus>([
  "pending",
  "succeeded",
  "pending_provider",
  "pending_approval",
  "failed",
  "unknown",
]);
const VALID_OUTCOME_STATUSES = new Set<CoordinatedRefundOutcome["status"]>([
  "completed",
  "stopped_at_first_leg",
  "partial_failure",
  "pending_provider",
]);

function extractRefundId(data: unknown): string | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const record = data as { id?: unknown; refund?: { id?: unknown } | null };
  if (typeof record.refund?.id === "string" && record.refund.id.trim()) return record.refund.id.trim();
  if (typeof record.id === "string" && record.id.trim()) return record.id.trim();
  return null;
}

function extractCardReceipt(data: unknown): ReplacementCardData | null {
  const code = extractReplacementGiftCard(data);
  if (code) return { code };
  const cardId = replacementGiftCardId(data);
  if (cardId) return { cardId };
  return null;
}

function mergeCardReceipt(
  existing: ReplacementCardData | null,
  incoming: ReplacementCardData | null,
): ReplacementCardData | null {
  if (incoming?.code) return incoming;
  if (existing?.code) return existing;
  return incoming ?? existing ?? null;
}

function providerPendingMessage(providerStatus: string, refundId: string | null): string {
  const stateLabel = providerStatus.replace(/_/g, " ");
  const idPart = refundId ? ` (Refund ID: ${refundId})` : "";
  return `Submitted to the payment provider${idPart} and still pending settlement (${stateLabel}). Settlement has not completed yet.`;
}

function refundFailureMessage(providerStatus: string, rawMessage?: string): string {
  if (rawMessage && rawMessage.trim()) return sentence(rawMessage);
  const label = providerStatus === "failed" ? "failed" : `was ${providerStatus.replace(/_/g, " ")}`;
  return `The payment provider reported that this refund ${label}.`;
}

/**
 * Classifies a POST /orders/:id/refunds response into explicit financial states.
 * Never treats HTTP 2xx + pending/processing/failed/malformed responses as settled.
 */
export function classifyRefundAnswer(
  answer: Answer | null,
  open: OpenTry | null = null,
): RefundAnswerClassification {
  if (answer === null) return { kind: "uncertain", why: "lost", refundId: null };
  if (answer.pending) {
    return {
      kind: "pending_approval",
      requestId: answer.pending.requestId,
      reason: answer.pending.reason,
      ...(answer.pending.level !== undefined ? { level: answer.pending.level } : {}),
    };
  }

  const refundId = extractRefundId(answer.data);
  if (answer.ok) {
    if (!answer.data || typeof answer.data !== "object" || Array.isArray(answer.data)) {
      return {
        kind: "uncertain",
        why: "malformed",
        refundId: null,
        detail: "The engine returned an unreadable refund response.",
      };
    }

    const inspected = inspectRefundPayload(answer.data);
    if (inspected.kind === "settled") {
      return { kind: "settled", refundId: inspected.refundId, providerStatus: inspected.providerStatus };
    }
    if (inspected.kind === "pending_provider") {
      return {
        kind: "pending_provider",
        refundId: inspected.refundId,
        providerStatus: inspected.providerStatus,
        message: providerPendingMessage(inspected.providerStatus, inspected.refundId),
      };
    }
    if (inspected.kind === "pending_approval") {
      return {
        kind: "pending_approval",
        requestId: inspected.requestId,
        reason: inspected.reason,
        ...(inspected.level !== undefined ? { level: inspected.level } : {}),
      };
    }
    if (inspected.kind === "failed") {
      return {
        kind: "failed",
        refundId: inspected.refundId,
        providerStatus: inspected.providerStatus,
        message: refundFailureMessage(inspected.providerStatus, inspected.message),
      };
    }

    const record = answer.data as Record<string, unknown>;
    if (typeof record.status === "string" && record.status.trim()) {
      const normalized = record.status.trim().toLowerCase();
      if (SETTLED_STATUSES.has(normalized)) {
        return { kind: "settled", refundId, providerStatus: normalized };
      }
      if (FAILED_STATUSES.has(normalized)) {
        const msg = typeof record.error === "string" ? record.error : typeof record.message === "string" ? record.message : undefined;
        return { kind: "failed", refundId, providerStatus: normalized, message: refundFailureMessage(normalized, msg) };
      }
      if (PENDING_PROVIDER_STATUSES.has(normalized)) {
        return {
          kind: "pending_provider",
          refundId,
          providerStatus: normalized,
          message: providerPendingMessage(normalized, refundId),
        };
      }
    }

    if (answer.status === 202) {
      return {
        kind: "pending_provider",
        refundId,
        providerStatus: "accepted",
        message: providerPendingMessage("accepted", refundId),
      };
    }

    return { kind: "settled", refundId, providerStatus: null };
  }

  const outcome = classify(answer, open);
  if (outcome.kind === "pending") {
    return {
      kind: "pending_approval",
      requestId: outcome.pending.requestId,
      reason: outcome.pending.reason,
      ...(outcome.pending.level !== undefined ? { level: outcome.pending.level } : {}),
    };
  }
  if (outcome.kind === "stale") {
    return {
      kind: "failed",
      refundId,
      providerStatus: null,
      message: "This order changed since you opened it.",
    };
  }
  if (outcome.kind === "refused") {
    return {
      kind: "failed",
      refundId,
      providerStatus: null,
      message: refusalText(answer),
    };
  }
  if (outcome.kind === "unknown") {
    return {
      kind: "uncertain",
      why: outcome.why,
      refundId,
      ...(outcome.detail ? { detail: outcome.detail } : {}),
    };
  }
  return { kind: "settled", refundId, providerStatus: null };
}

/** Collects every replacement gift card receipt across all legs without dropping any leg. */
export function collectReplacementCards(receipts: readonly RefundLegReceipt[]): LegReplacementCardReceipt[] {
  const out: LegReplacementCardReceipt[] = [];
  for (const receipt of receipts) {
    if (receipt.replacementCard?.code) {
      out.push({ legId: receipt.legId, label: receipt.label, card: { code: receipt.replacementCard.code } });
    } else if (receipt.replacementCard?.cardId) {
      out.push({ legId: receipt.legId, label: receipt.label, card: { cardId: receipt.replacementCard.cardId } });
    }
  }
  return out;
}

export function coordinatedRefundIntentStorageKey(orderId: string): string {
  return `archway:refund-intent:${orderId}`;
}

const intentMirror = new Map<string, string>();

function browserSessionStorage(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

function isValidOnceValue(value: unknown): value is OnceValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    v.field === "giftCardCode" &&
    typeof v.label === "string" &&
    typeof v.value === "string" &&
    v.value.length > 0 &&
    typeof v.warning === "string"
  );
}

function parseReplacementCard(raw: unknown): ReplacementCardData | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (isValidOnceValue(rec.code)) return { code: rec.code };
  if (typeof rec.cardId === "string" && rec.cardId.length > 0) return { cardId: rec.cardId };
  return null;
}

function parseLegReceipt(raw: unknown): RefundLegReceipt | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.legId !== "return" && r.legId !== "cancel") return null;
  if (typeof r.label !== "string" || typeof r.idempotencyKey !== "string" || !r.idempotencyKey) return null;
  if (typeof r.status !== "string" || !VALID_LEG_STATUSES.has(r.status as RefundLegStatus)) return null;
  if (typeof r.amountMinor !== "number" || !Number.isFinite(r.amountMinor)) return null;
  return {
    legId: r.legId,
    label: r.label,
    idempotencyKey: r.idempotencyKey,
    status: r.status as RefundLegStatus,
    ...(typeof r.providerStatus === "string" || r.providerStatus === null ? { providerStatus: r.providerStatus } : {}),
    refundId: typeof r.refundId === "string" && r.refundId ? r.refundId : null,
    requestId: typeof r.requestId === "string" && r.requestId ? r.requestId : null,
    amountMinor: r.amountMinor,
    error: typeof r.error === "string" && r.error ? r.error : null,
    replacementCard: parseReplacementCard(r.replacementCard),
  };
}

function parseLegRequest(raw: unknown): CoordinatedRefundLegRequest | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const req = raw as Record<string, unknown>;
  if (req.legId !== "return" && req.legId !== "cancel") return null;
  if (typeof req.label !== "string" || typeof req.idempotencyKey !== "string" || !req.idempotencyKey) return null;
  if (typeof req.amountMinor !== "number" || !Number.isFinite(req.amountMinor)) return null;
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) return null;
  const body = req.body as Record<string, unknown>;
  if (!Array.isArray(body.transactions) || typeof body.notify !== "boolean") return null;
  return {
    legId: req.legId,
    label: req.label,
    idempotencyKey: req.idempotencyKey,
    amountMinor: req.amountMinor,
    body: req.body as RefundBody,
  };
}

export function parseCoordinatedRefundIntent(
  raw: string | null,
  expectedOrderId?: string,
): PersistedCoordinatedRefundIntent | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (parsed.version !== 1) return null;
    if (typeof parsed.orderId !== "string" || !parsed.orderId) return null;
    if (expectedOrderId && parsed.orderId !== expectedOrderId) return null;
    if (typeof parsed.baseKey !== "string" || !parsed.baseKey) return null;
    if (typeof parsed.fingerprint !== "string") return null;
    if (typeof parsed.savedAt !== "number" || !Number.isFinite(parsed.savedAt)) return null;
    if (!Array.isArray(parsed.requests) || parsed.requests.length === 0) return null;
    const requests = parsed.requests.map(parseLegRequest);
    if (requests.some((r) => r === null)) return null;

    const rawOutcome = parsed.outcome as Record<string, unknown> | null;
    if (!rawOutcome || typeof rawOutcome !== "object" || Array.isArray(rawOutcome)) return null;
    if (typeof rawOutcome.status !== "string" || !VALID_OUTCOME_STATUSES.has(rawOutcome.status as CoordinatedRefundOutcome["status"])) {
      return null;
    }
    if (typeof rawOutcome.baseKey !== "string" || rawOutcome.baseKey !== parsed.baseKey) return null;
    if (!Array.isArray(rawOutcome.receipts) || rawOutcome.receipts.length === 0) return null;
    const receipts = rawOutcome.receipts.map(parseLegReceipt);
    if (receipts.some((r) => r === null)) return null;

    return {
      version: 1,
      orderId: parsed.orderId,
      baseKey: parsed.baseKey,
      fingerprint: parsed.fingerprint,
      requests: requests as CoordinatedRefundLegRequest[],
      outcome: {
        status: rawOutcome.status as CoordinatedRefundOutcome["status"],
        baseKey: rawOutcome.baseKey,
        receipts: receipts as RefundLegReceipt[],
      },
      savedAt: parsed.savedAt,
    };
  } catch {
    return null;
  }
}

export function saveCoordinatedRefundIntent(intent: PersistedCoordinatedRefundIntent): void {
  const key = coordinatedRefundIntentStorageKey(intent.orderId);
  const serialized = JSON.stringify(intent);
  const storage = browserSessionStorage();
  if (storage) {
    try {
      storage.setItem(key, serialized);
      intentMirror.delete(key);
      return;
    } catch {
      /* fall through to in-memory fallback when storage is full or blocked */
    }
  }
  intentMirror.set(key, serialized);
}

export function loadCoordinatedRefundIntent(orderId: string): PersistedCoordinatedRefundIntent | null {
  const key = coordinatedRefundIntentStorageKey(orderId);
  const storage = browserSessionStorage();
  if (storage) {
    try {
      const stored = storage.getItem(key);
      if (stored !== null) return parseCoordinatedRefundIntent(stored, orderId);
    } catch {
      /* fall through to in-memory fallback when storage is blocked */
    }
  }
  return parseCoordinatedRefundIntent(intentMirror.get(key) ?? null, orderId);
}

export function clearCoordinatedRefundIntent(orderId: string): void {
  const key = coordinatedRefundIntentStorageKey(orderId);
  intentMirror.delete(key);
  const storage = browserSessionStorage();
  if (storage) {
    try {
      storage.removeItem(key);
    } catch {
      /* ignore blocked storage */
    }
  }
}

function summarizeReceiptsStatus(receipts: readonly RefundLegReceipt[]): CoordinatedRefundOutcome["status"] {
  if (receipts.length > 0 && receipts.every((r) => r.status === "succeeded")) return "completed";
  if (receipts.some((r) => r.status === "pending_provider")) return "pending_provider";
  const firstNonSucceeded = receipts.findIndex((r) => r.status !== "succeeded");
  return firstNonSucceeded > 0 ? "partial_failure" : "stopped_at_first_leg";
}

/**
 * Reconciles a persisted coordinated intent against the latest server order refunds (e.g. after reload).
 * Promotes a `pending_provider` leg to `succeeded` or `failed` when the engine's refund record settled.
 */
export function reconcileIntentWithOrderRefunds(
  intent: PersistedCoordinatedRefundIntent,
  orderRefunds: readonly { id: string; stripeRefundId?: string | null; status: string }[],
): PersistedCoordinatedRefundIntent {
  if (orderRefunds.length === 0) return intent;
  let changed = false;
  const receipts = intent.outcome.receipts.map((receipt) => {
    if (receipt.status !== "pending_provider" || !receipt.refundId) return receipt;
    const match = orderRefunds.find(
      (r) => r.id === receipt.refundId || (r.stripeRefundId && r.stripeRefundId === receipt.refundId),
    );
    if (!match) return receipt;
    const normalized = match.status.trim().toLowerCase();
    if (SETTLED_STATUSES.has(normalized)) {
      changed = true;
      return {
        ...receipt,
        status: "succeeded" as const,
        providerStatus: normalized,
        error: null,
      };
    }
    if (FAILED_STATUSES.has(normalized)) {
      changed = true;
      return {
        ...receipt,
        status: "failed" as const,
        providerStatus: normalized,
        error: refundFailureMessage(normalized),
      };
    }
    return receipt;
  });

  if (!changed) return intent;
  return {
    ...intent,
    outcome: {
      ...intent.outcome,
      status: summarizeReceiptsStatus(receipts),
      receipts,
    },
    savedAt: Date.now(),
  };
}

/** Builds an initial in-flight snapshot to persist BEFORE firing network requests so reloads never mint fresh keys. */
export function createInFlightCoordinatedIntent(args: {
  orderId: string;
  baseKey: string;
  fingerprint: string;
  requests: readonly CoordinatedRefundLegRequest[];
  priorReceipts?: readonly RefundLegReceipt[];
}): PersistedCoordinatedRefundIntent {
  let markedInFlight = false;
  const receipts: RefundLegReceipt[] = args.requests.map((leg) => {
    const existing = args.priorReceipts?.find(
      (r) => r.legId === leg.legId && r.idempotencyKey === leg.idempotencyKey,
    );
    if (existing?.status === "succeeded") return existing;
    if (!markedInFlight) {
      markedInFlight = true;
      return {
        legId: leg.legId,
        label: leg.label,
        idempotencyKey: leg.idempotencyKey,
        status: existing?.status === "pending_provider" ? "pending_provider" : "unknown",
        providerStatus: existing?.providerStatus ?? null,
        refundId: existing?.refundId ?? null,
        requestId: existing?.requestId ?? null,
        amountMinor: leg.amountMinor,
        error:
          existing?.status === "pending_provider"
            ? existing.error
            : unknownText(leg.label.toLowerCase(), "lost"),
        replacementCard: existing?.replacementCard ?? null,
      };
    }
    return {
      legId: leg.legId,
      label: leg.label,
      idempotencyKey: leg.idempotencyKey,
      status: "pending",
      providerStatus: null,
      refundId: null,
      requestId: null,
      amountMinor: leg.amountMinor,
      error: null,
      replacementCard: existing?.replacementCard ?? null,
    };
  });

  return {
    version: 1,
    orderId: args.orderId,
    baseKey: args.baseKey,
    fingerprint: args.fingerprint,
    requests: [...args.requests],
    outcome: {
      status: summarizeReceiptsStatus(receipts),
      baseKey: args.baseKey,
      receipts,
    },
    savedAt: Date.now(),
  };
}

export async function executeCoordinatedRefund(args: {
  baseKey: string;
  legs: readonly CoordinatedRefundLegRequest[];
  priorReceipts?: readonly RefundLegReceipt[];
  call: (body: RefundBody, idempotencyKey: string) => Promise<Answer>;
  checkRefundStatus?: (refundId: string) => Promise<"settled" | "pending_provider" | "failed" | null>;
  onProgress?: (outcome: CoordinatedRefundOutcome) => void;
}): Promise<CoordinatedRefundOutcome> {
  const receipts: RefundLegReceipt[] = args.legs.map((leg) => {
    const existing = args.priorReceipts?.find(
      (r) => r.legId === leg.legId && r.idempotencyKey === leg.idempotencyKey,
    );
    if (existing?.status === "succeeded") return existing;
    return {
      legId: leg.legId,
      label: leg.label,
      idempotencyKey: leg.idempotencyKey,
      status: existing?.status === "pending_provider" ? "pending_provider" : "pending",
      ...(existing?.providerStatus !== undefined ? { providerStatus: existing.providerStatus } : {}),
      refundId: existing?.refundId ?? null,
      requestId: existing?.requestId ?? null,
      amountMinor: leg.amountMinor,
      error: existing?.status === "pending_provider" ? existing.error : null,
      replacementCard: existing?.replacementCard ?? null,
    };
  });

  for (let i = 0; i < args.legs.length; i += 1) {
    const leg = args.legs[i]!;
    const current = receipts[i]!;
    if (current.status === "succeeded") continue;

    const prior = args.priorReceipts?.find(
      (r) => r.legId === leg.legId && r.idempotencyKey === leg.idempotencyKey,
    );

    if (current.status === "pending_provider" && current.refundId && args.checkRefundStatus) {
      const checked = await args.checkRefundStatus(current.refundId).catch(() => null);
      if (checked === "settled") {
        receipts[i] = {
          ...current,
          status: "succeeded",
          providerStatus: "succeeded",
          error: null,
        };
        if (i + 1 < args.legs.length) {
          const snapshot = receipts.map((r, idx) =>
            idx === i + 1
              ? { ...r, status: "unknown" as const, error: unknownText(r.label.toLowerCase(), "lost") }
              : r,
          );
          args.onProgress?.({
            status: summarizeReceiptsStatus(snapshot),
            baseKey: args.baseKey,
            receipts: snapshot,
          });
        }
        continue;
      }
      if (checked === "pending_provider") {
        return {
          status: "pending_provider",
          baseKey: args.baseKey,
          receipts,
        };
      }
      if (checked === "failed") {
        receipts[i] = {
          ...current,
          status: "failed",
          providerStatus: "failed",
          error: refundFailureMessage("failed"),
        };
        const anyPriorSucceeded = receipts.slice(0, i).some((r) => r.status === "succeeded");
        return {
          status: anyPriorSucceeded ? "partial_failure" : "stopped_at_first_leg",
          baseKey: args.baseKey,
          receipts,
        };
      }
    }

    let answer: Answer | null = null;
    try {
      answer = await args.call(leg.body, leg.idempotencyKey);
    } catch {
      answer = null;
    }

    const openTry: OpenTry | null = prior?.status === "unknown" ? { requestId: prior.requestId ?? null } : null;
    const classified = classifyRefundAnswer(answer, openTry);
    const replacementCard = mergeCardReceipt(prior?.replacementCard ?? null, extractCardReceipt(answer?.data));

    if (classified.kind === "settled") {
      receipts[i] = {
        ...current,
        status: "succeeded",
        providerStatus: classified.providerStatus,
        refundId: classified.refundId ?? prior?.refundId ?? null,
        requestId: answer?.requestId ?? prior?.requestId ?? null,
        error: null,
        replacementCard,
      };
      if (i + 1 < args.legs.length) {
        const snapshot = receipts.map((r, idx) =>
          idx === i + 1
            ? { ...r, status: "unknown" as const, error: unknownText(r.label.toLowerCase(), "lost") }
            : r,
        );
        args.onProgress?.({
          status: summarizeReceiptsStatus(snapshot),
          baseKey: args.baseKey,
          receipts: snapshot,
        });
      }
      continue;
    }

    if (classified.kind === "pending_provider") {
      receipts[i] = {
        ...current,
        status: "pending_provider",
        providerStatus: classified.providerStatus,
        refundId: classified.refundId ?? prior?.refundId ?? null,
        requestId: answer?.requestId ?? prior?.requestId ?? null,
        error: classified.message,
        replacementCard,
      };
      return {
        status: "pending_provider",
        baseKey: args.baseKey,
        receipts,
      };
    }

    if (classified.kind === "pending_approval") {
      receipts[i] = {
        ...current,
        status: "pending_approval",
        providerStatus: "pending_approval",
        refundId: prior?.refundId ?? null,
        requestId: classified.requestId,
        error: classified.reason,
        replacementCard,
      };
    } else if (classified.kind === "failed") {
      receipts[i] = {
        ...current,
        status: "failed",
        providerStatus: classified.providerStatus,
        refundId: classified.refundId ?? prior?.refundId ?? null,
        requestId: answer?.requestId ?? prior?.requestId ?? null,
        error: classified.message,
        replacementCard,
      };
    } else {
      receipts[i] = {
        ...current,
        status: "unknown",
        providerStatus: null,
        refundId: classified.refundId ?? prior?.refundId ?? null,
        requestId: answer?.requestId ?? prior?.requestId ?? null,
        error:
          classified.why === "malformed"
            ? "We received an unreadable response for this refund step. Reload the order to check whether it went through before retrying with the same key."
            : unknownText(leg.label.toLowerCase(), classified.why, classified.detail),
        replacementCard,
      };
    }

    const anyPriorSucceeded = receipts.slice(0, i).some((r) => r.status === "succeeded");
    return {
      status: anyPriorSucceeded ? "partial_failure" : "stopped_at_first_leg",
      baseKey: args.baseKey,
      receipts,
    };
  }

  return { status: "completed", baseKey: args.baseKey, receipts };
}
