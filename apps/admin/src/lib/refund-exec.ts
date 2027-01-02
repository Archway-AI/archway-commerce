import {
  classify,
  filterOrderRefundApprovals,
  inspectRefundPayload,
  matchesOrderRefundApproval,
  refusalText,
  sentence,
  unknownText,
  type Answer,
  type OpenTry,
  type OrderApprovalRef,
  type OrderApprovalStatus,
  type RefundSettlementLeg,
  type UnknownWhy,
} from "./action-outcome.ts";
import { getHeldScope, onHeldRedact, REFUND_INTENT_STORAGE_PREFIX } from "./held-request.ts";
import type { CoordinatedRefundLegRequest, RefundBody } from "./refund-form.ts";
import { extractReplacementGiftCard, replacementGiftCardId, type OnceValue } from "./shown-once.ts";

export { filterOrderRefundApprovals, matchesOrderRefundApproval };
export type { OrderApprovalRef, OrderApprovalStatus, RefundSettlementLeg };

export type RefundLegStatus =
  | "pending"
  | "succeeded"
  | "pending_provider"
  | "pending_approval"
  | "failed"
  | "unknown";

export type ReplacementCardData = {
  code?: OnceValue;
  cardId?: string;
  last4?: string;
  amountMinor?: string;
};

export type OrderRefundRef = {
  id: string;
  stripeRefundId?: string | null;
  providerRefundId?: string | null;
  giftTransactionId?: string | null;
  status: string;
  amountMinor?: string;
  created?: string;
  refundLineItems?: readonly {
    lineItemId: string;
    quantity: number;
    restockType: "CANCEL" | "RETURN" | "NO_RESTOCK";
    locationId?: string | null;
  }[];
};

export type OrderRefundTxRef = {
  id: string;
  provider?: string;
  kind: string;
  status: string;
  amountMinor: string;
  stripeObjectId?: string | null;
  providerEventId?: string | null;
};

export type OrderRefundPlanRef = {
  requestId: string;
  refundIds: readonly string[];
  legs?: readonly RefundSettlementLeg[];
  replacementGiftCardId?: string | null;
  createdAt?: string;
};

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
  refundIds?: string[];
  settlementLegs?: RefundSettlementLeg[];
  expectedLegCount?: number;
  summaryExpectedLegCount?: number;
  requestId: string | null;
  approvalStatus?: OrderApprovalStatus | null;
  approvalTerminal?: boolean;
  amountMinor: number;
  error: string | null;
  replacementCard: ReplacementCardData | null;
};

export type CoordinatedRefundOutcome = {
  status:
    | "completed"
    | "stopped_at_first_leg"
    | "partial_failure"
    | "pending_provider"
    | "pending_approval";
  baseKey: string;
  receipts: RefundLegReceipt[];
};

export type RefundAnswerClassification =
  | { kind: "settled"; refundId: string | null; providerStatus: string | null; refundIds?: string[]; legs?: RefundSettlementLeg[] }
  | { kind: "pending_provider"; refundId: string | null; providerStatus: string; message: string; refundIds?: string[]; legs?: RefundSettlementLeg[] }
  | { kind: "pending_approval"; requestId: string; reason: string; level?: number }
  | { kind: "failed"; refundId: string | null; providerStatus: string | null; message: string; refundIds?: string[]; legs?: RefundSettlementLeg[] }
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

export type ServerRefundRecoveryItem =
  | {
      kind: "pending_approval";
      requestId: string;
      approvalStatus: "pending" | "approved" | "outcome_unknown";
      legHint: "return" | "cancel" | "single";
      label: string;
      amountMinor: number | null;
      reason: string;
      createdAt?: string;
    }
  | {
      kind: "pending_provider";
      refundId: string;
      refundIds: string[];
      requestId: string | null;
      legHint: "return" | "cancel" | "single";
      label: string;
      providerStatus: string;
      amountMinor: number | null;
      legs: RefundSettlementLeg[];
      message: string;
    }
  | {
      kind: "approval_failed";
      requestId: string;
      approvalStatus: "rejected" | "expired" | "failed" | "closed";
      legHint: "return" | "cancel" | "single";
      label: string;
      amountMinor: number | null;
      message: string;
    }
  | {
      kind: "settled";
      requestId: string | null;
      refundIds: string[];
      legHint: "return" | "cancel" | "single";
      label: string;
      amountMinor: number | null;
      message: string;
    };

export type RefundServerState = {
  refunds: readonly OrderRefundRef[];
  approvals?: readonly OrderApprovalRef[];
  refundTransactions?: readonly OrderRefundTxRef[];
  refundPlans?: readonly OrderRefundPlanRef[];
};

const SETTLED_STATUSES = new Set(["succeeded", "settled", "completed"]);
const FAILED_STATUSES = new Set(["failed", "canceled", "cancelled", "refused", "declined", "rejected", "voided", "error"]);
const TERMINAL_APPROVAL_STATUSES = new Set<OrderApprovalStatus>(["rejected", "expired", "failed", "closed"]);
const VALID_APPROVAL_STATUSES = new Set<OrderApprovalStatus>([
  "pending",
  "approved",
  "rejected",
  "executed",
  "failed",
  "expired",
  "outcome_unknown",
  "closed",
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
  "pending_approval",
]);

export const COORDINATED_REFUND_INTENT_TTL_MS = 24 * 60 * 60 * 1000;

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const totalLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(totalLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(totalLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(totalLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
}

/** Matches src/orders/refund.ts `legId(requestId, index)` so approval reconciliation finds later split payment legs. */
export function derivedRefundLegId(requestId: string, index: number): string {
  const h = sha256Hex(`${requestId}:leg:${index}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function uniqueNonEmptyStrings(values: readonly (string | null | undefined)[]): string[] {
  const out: string[] = [];
  for (const v of values) {
    if (typeof v === "string" && v.trim() && !out.includes(v.trim())) {
      out.push(v.trim());
    }
  }
  return out;
}

export function receiptRefundIds(
  receipt: Pick<RefundLegReceipt, "refundId" | "refundIds" | "settlementLegs">,
): string[] {
  const explicit = uniqueNonEmptyStrings([
    ...(receipt.refundIds ?? []),
    ...(receipt.settlementLegs?.map((leg) => leg.refundId) ?? []),
  ]);
  if (explicit.length > 0) return explicit;
  return uniqueNonEmptyStrings([receipt.refundId]);
}

function extractRefundId(data: unknown): string | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const record = data as { id?: unknown; refund?: { id?: unknown } | null };
  if (typeof record.refund?.id === "string" && record.refund.id.trim()) return record.refund.id.trim();
  if (typeof record.id === "string" && record.id.trim()) return record.id.trim();
  return null;
}

function extractReplacementAllocationMeta(data: unknown): {
  cardId?: string;
  last4?: string;
  amountMinor?: string;
} {
  if (!data || typeof data !== "object" || Array.isArray(data)) return {};
  const allocation = (data as { allocation?: unknown }).allocation;
  if (!Array.isArray(allocation)) return {};
  const replacement = allocation.find(
    (item): item is Record<string, unknown> =>
      Boolean(item && typeof item === "object" && (item as { tender?: unknown }).tender === "replacement_gift_card"),
  );
  if (!replacement) return {};
  const cardId =
    typeof replacement.giftCardId === "string" && replacement.giftCardId.trim()
      ? replacement.giftCardId.trim()
      : undefined;
  const last4 =
    typeof replacement.lastCharacters === "string" && replacement.lastCharacters.trim()
      ? replacement.lastCharacters.trim()
      : undefined;
  const rawAmt = replacement.amountMinor;
  const amountMinor =
    typeof rawAmt === "string" && rawAmt.trim()
      ? rawAmt.trim()
      : typeof rawAmt === "number" && Number.isFinite(rawAmt)
        ? String(rawAmt)
        : undefined;
  return {
    ...(cardId ? { cardId } : {}),
    ...(last4 ? { last4 } : {}),
    ...(amountMinor ? { amountMinor } : {}),
  };
}

function extractCardReceipt(data: unknown): ReplacementCardData | null {
  const code = extractReplacementGiftCard(data);
  const meta = extractReplacementAllocationMeta(data);
  const cardId = meta.cardId ?? replacementGiftCardId(data) ?? undefined;
  if (!code && !cardId && !meta.last4 && !meta.amountMinor) return null;
  return {
    ...(code ? { code } : {}),
    ...(cardId ? { cardId } : {}),
    ...(meta.last4 ? { last4: meta.last4 } : {}),
    ...(meta.amountMinor ? { amountMinor: meta.amountMinor } : {}),
  };
}

function mergeCardReceipt(
  existing: ReplacementCardData | null,
  incoming: ReplacementCardData | null,
): ReplacementCardData | null {
  if (!existing && !incoming) return null;
  const code = incoming?.code ?? existing?.code;
  const cardId = incoming?.cardId ?? existing?.cardId;
  const last4 = incoming?.last4 ?? existing?.last4;
  const amountMinor = incoming?.amountMinor ?? existing?.amountMinor;
  if (!code && !cardId && !last4 && !amountMinor) return null;
  return {
    ...(code ? { code } : {}),
    ...(cardId ? { cardId } : {}),
    ...(last4 ? { last4 } : {}),
    ...(amountMinor ? { amountMinor } : {}),
  };
}

function redactReplacementCardForStorage(card: ReplacementCardData | null): ReplacementCardData | null {
  if (!card) return null;
  const safe: ReplacementCardData = {
    ...(card.cardId ? { cardId: card.cardId } : {}),
    ...(card.last4 ? { last4: card.last4 } : {}),
    ...(card.amountMinor ? { amountMinor: card.amountMinor } : {}),
  };
  return Object.keys(safe).length > 0 ? safe : null;
}

function providerPendingMessage(
  providerStatus: string,
  refundId: string | null,
  refundIds?: readonly string[],
): string {
  const stateLabel = providerStatus.replace(/_/g, " ");
  const explicit = uniqueNonEmptyStrings(refundIds ?? []);
  const ids = explicit.length > 0 ? explicit : uniqueNonEmptyStrings([refundId]);
  const idPart =
    ids.length > 1
      ? ` (Refund IDs: ${ids.join(", ")})`
      : ids.length === 1
        ? ` (Refund ID: ${ids[0]})`
        : "";
  return `Submitted to the payment provider${idPart} and still pending settlement (${stateLabel}). Settlement has not completed yet.`;
}

function refundFailureMessage(providerStatus: string, rawMessage?: string): string {
  if (rawMessage && rawMessage.trim()) return sentence(rawMessage);
  const label = providerStatus === "failed" ? "failed" : `was ${providerStatus.replace(/_/g, " ")}`;
  return `The payment provider reported that this refund ${label}.`;
}

function approvalFailureMessage(approval: OrderApprovalRef): string {
  const note = typeof approval.decisionNote === "string" && approval.decisionNote.trim() ? approval.decisionNote.trim() : null;
  const outcomeError =
    approval.outcome && "ok" in approval.outcome && !approval.outcome.ok && approval.outcome.error.trim()
      ? approval.outcome.error.trim()
      : null;
  switch (approval.status) {
    case "rejected":
      return note
        ? `Approval request was rejected: ${sentence(note)} Retry to submit a new request or start over.`
        : "Approval request was rejected by an approver. Retry to submit a new request or start over.";
    case "expired":
      return "Approval request expired before it was approved. Retry to submit a new request or start over.";
    case "closed":
      return note
        ? `Approval request was closed without running: ${sentence(note)} Review the order before retrying.`
        : "Approval request was closed without running. Review the order before retrying.";
    case "failed":
      return outcomeError
        ? `${sentence(outcomeError)} Review the order before retrying.`
        : "The approved refund request failed to execute. Review the order before retrying.";
    default:
      return "The approval request did not complete. Review the order before retrying.";
  }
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
      return {
        kind: "settled",
        refundId: inspected.refundId,
        providerStatus: inspected.providerStatus,
        ...(inspected.refundIds ? { refundIds: inspected.refundIds } : {}),
        ...(inspected.legs ? { legs: inspected.legs } : {}),
      };
    }
    if (inspected.kind === "pending_provider") {
      return {
        kind: "pending_provider",
        refundId: inspected.refundId,
        providerStatus: inspected.providerStatus,
        message: providerPendingMessage(inspected.providerStatus, inspected.refundId, inspected.refundIds),
        ...(inspected.refundIds ? { refundIds: inspected.refundIds } : {}),
        ...(inspected.legs ? { legs: inspected.legs } : {}),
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
        ...(inspected.refundIds ? { refundIds: inspected.refundIds } : {}),
        ...(inspected.legs ? { legs: inspected.legs } : {}),
      };
    }
    if (inspected.kind === "uncertain") {
      return {
        kind: "uncertain",
        why: "malformed",
        refundId: inspected.refundId,
        detail: inspected.detail,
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
      return {
        kind: "pending_provider",
        refundId,
        providerStatus: normalized,
        message: providerPendingMessage(normalized, refundId),
      };
    }

    if (answer.status === 202) {
      return {
        kind: "pending_provider",
        refundId,
        providerStatus: "accepted",
        message: providerPendingMessage("accepted", refundId),
      };
    }

    return {
      kind: "uncertain",
      why: "malformed",
      refundId,
      detail: "The engine returned a refund response without a refund record or settlement status.",
    };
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
  return {
    kind: "uncertain",
    why: "malformed",
    refundId,
    detail: "The engine returned an unreadable refund response.",
  };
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

export function coordinatedRefundIntentStorageKey(orderId: string, scope = getHeldScope()): string {
  return `${REFUND_INTENT_STORAGE_PREFIX}${scope ? `${scope}:` : ""}${orderId}`;
}

const intentMirror = new Map<string, string>();
onHeldRedact(() => {
  intentMirror.clear();
});

function browserSessionStorage(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

function parseReplacementCard(raw: unknown): ReplacementCardData | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const cardId = typeof rec.cardId === "string" && rec.cardId.trim() ? rec.cardId.trim() : undefined;
  const last4 = typeof rec.last4 === "string" && rec.last4.trim() ? rec.last4.trim() : undefined;
  const amountMinor =
    typeof rec.amountMinor === "string" && rec.amountMinor.trim() ? rec.amountMinor.trim() : undefined;
  if (!cardId && !last4 && !amountMinor) return null;
  return {
    ...(cardId ? { cardId } : {}),
    ...(last4 ? { last4 } : {}),
    ...(amountMinor ? { amountMinor } : {}),
  };
}

function parseStoredSettlementLegs(raw: unknown): RefundSettlementLeg[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const legs: RefundSettlementLeg[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.refundId === "string" && rec.refundId.trim() &&
      typeof rec.provider === "string" && rec.provider.trim() &&
      typeof rec.status === "string" && rec.status.trim() &&
      typeof rec.amountMinor === "string" && rec.amountMinor.trim()
    ) {
      legs.push({
        refundId: rec.refundId.trim(),
        provider: rec.provider.trim(),
        status: rec.status.trim(),
        amountMinor: rec.amountMinor.trim(),
      });
    }
  }
  return legs.length > 0 ? legs : undefined;
}

function parseLegReceipt(raw: unknown): RefundLegReceipt | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.legId !== "return" && r.legId !== "cancel") return null;
  if (typeof r.label !== "string" || typeof r.idempotencyKey !== "string" || !r.idempotencyKey) return null;
  if (typeof r.status !== "string" || !VALID_LEG_STATUSES.has(r.status as RefundLegStatus)) return null;
  if (typeof r.amountMinor !== "number" || !Number.isFinite(r.amountMinor)) return null;
  const refundIds = Array.isArray(r.refundIds)
    ? uniqueNonEmptyStrings(r.refundIds.filter((v): v is string => typeof v === "string"))
    : [];
  const settlementLegs = parseStoredSettlementLegs(r.settlementLegs);
  const expectedLegCount =
    typeof r.expectedLegCount === "number" && Number.isInteger(r.expectedLegCount) && r.expectedLegCount > 0
      ? r.expectedLegCount
      : undefined;
  const summaryExpectedLegCount =
    typeof r.summaryExpectedLegCount === "number" &&
    Number.isInteger(r.summaryExpectedLegCount) &&
    r.summaryExpectedLegCount > 0
      ? r.summaryExpectedLegCount
      : undefined;
  const approvalStatus =
    typeof r.approvalStatus === "string" && VALID_APPROVAL_STATUSES.has(r.approvalStatus as OrderApprovalStatus)
      ? (r.approvalStatus as OrderApprovalStatus)
      : r.approvalStatus === null
        ? null
        : undefined;
  return {
    legId: r.legId,
    label: r.label,
    idempotencyKey: r.idempotencyKey,
    status: r.status as RefundLegStatus,
    ...(typeof r.providerStatus === "string" || r.providerStatus === null ? { providerStatus: r.providerStatus } : {}),
    refundId: typeof r.refundId === "string" && r.refundId ? r.refundId : null,
    ...(refundIds.length > 0 ? { refundIds } : {}),
    ...(settlementLegs ? { settlementLegs } : {}),
    ...(expectedLegCount !== undefined ? { expectedLegCount } : {}),
    ...(summaryExpectedLegCount !== undefined ? { summaryExpectedLegCount } : {}),
    requestId: typeof r.requestId === "string" && r.requestId ? r.requestId : null,
    ...(approvalStatus !== undefined ? { approvalStatus } : {}),
    ...(typeof r.approvalTerminal === "boolean" ? { approvalTerminal: r.approvalTerminal } : {}),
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
  now = Date.now(),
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
    if (typeof parsed.savedAt !== "number" || !Number.isFinite(parsed.savedAt) || parsed.savedAt <= 0) return null;
    if (now - parsed.savedAt > COORDINATED_REFUND_INTENT_TTL_MS) return null;
    if (!Array.isArray(parsed.requests) || parsed.requests.length === 0) return null;
    const requests = parsed.requests.map(parseLegRequest);
    if (requests.some((r) => r === null)) return null;

    const rawOutcome = parsed.outcome as Record<string, unknown> | null;
    if (!rawOutcome || typeof rawOutcome !== "object" || Array.isArray(rawOutcome)) return null;
    if (typeof rawOutcome.status !== "string" || !VALID_OUTCOME_STATUSES.has(rawOutcome.status as CoordinatedRefundOutcome["status"])) {
      return null;
    }
    if (typeof rawOutcome.baseKey !== "string" || rawOutcome.baseKey !== parsed.baseKey) return null;
    if (!Array.isArray(rawOutcome.receipts) || rawOutcome.receipts.length !== requests.length) return null;
    const receipts = rawOutcome.receipts.map(parseLegReceipt);
    if (receipts.some((r) => r === null)) return null;

    const typedRequests = requests as CoordinatedRefundLegRequest[];
    const typedReceipts = receipts as RefundLegReceipt[];
    const seenLegIds = new Set<string>();
    const seenKeys = new Set<string>();
    for (let i = 0; i < typedRequests.length; i += 1) {
      const req = typedRequests[i]!;
      const rec = typedReceipts[i]!;
      if (rec.legId !== req.legId || rec.idempotencyKey !== req.idempotencyKey) return null;
      if (seenLegIds.has(req.legId) || seenKeys.has(req.idempotencyKey)) return null;
      seenLegIds.add(req.legId);
      seenKeys.add(req.idempotencyKey);
    }

    return {
      version: 1,
      orderId: parsed.orderId,
      baseKey: parsed.baseKey,
      fingerprint: parsed.fingerprint,
      requests: typedRequests,
      outcome: {
        status: rawOutcome.status as CoordinatedRefundOutcome["status"],
        baseKey: rawOutcome.baseKey,
        receipts: typedReceipts,
      },
      savedAt: parsed.savedAt,
    };
  } catch {
    return null;
  }
}

function stripSecretsForStorage(intent: PersistedCoordinatedRefundIntent): PersistedCoordinatedRefundIntent {
  return {
    ...intent,
    outcome: {
      ...intent.outcome,
      receipts: intent.outcome.receipts.map((receipt) => ({
        ...receipt,
        replacementCard: redactReplacementCardForStorage(receipt.replacementCard),
      })),
    },
  };
}

export function saveCoordinatedRefundIntent(intent: PersistedCoordinatedRefundIntent, scope?: string): void {
  const key = coordinatedRefundIntentStorageKey(intent.orderId, scope);
  const serialized = JSON.stringify(stripSecretsForStorage(intent));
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

export function loadCoordinatedRefundIntent(orderId: string, scope?: string): PersistedCoordinatedRefundIntent | null {
  const key = coordinatedRefundIntentStorageKey(orderId, scope);
  const storage = browserSessionStorage();
  if (storage) {
    try {
      const stored = storage.getItem(key);
      if (stored !== null) {
        const parsed = parseCoordinatedRefundIntent(stored, orderId);
        if (!parsed) {
          try { storage.removeItem(key); } catch { /* ignore blocked removal */ }
        }
        return parsed;
      }
    } catch {
      /* fall through to in-memory fallback when storage is blocked */
    }
  }
  const fromMirror = intentMirror.get(key) ?? null;
  if (fromMirror === null) return null;
  const parsed = parseCoordinatedRefundIntent(fromMirror, orderId);
  if (!parsed) intentMirror.delete(key);
  return parsed;
}

export function clearCoordinatedRefundIntent(orderId: string, scope?: string): void {
  const key = coordinatedRefundIntentStorageKey(orderId, scope);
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

function positiveIntOrZero(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0;
}

type RefundIdentityResolver = {
  canonicalize: (id: string) => string;
  resolveRow: (id: string) => OrderRefundRef | undefined;
  uniqueCanonicalIds: (ids: readonly (string | null | undefined)[]) => string[];
};

/**
 * Maps every identifier belonging to a persisted order refund row (`id`, `stripeRefundId`,
 * `providerRefundId`, `giftTransactionId`) to ONE canonical identity (`row.id`).
 * Unmatched IDs stay as their trimmed value so genuinely missing rows are never collapsed.
 */
function buildRefundIdentityResolver(orderRefunds: readonly OrderRefundRef[]): RefundIdentityResolver {
  const aliasToRow = new Map<string, OrderRefundRef>();
  for (const row of orderRefunds) {
    const id = row.id.trim();
    if (id && !aliasToRow.has(id)) aliasToRow.set(id, row);
  }
  for (const row of orderRefunds) {
    for (const raw of [row.stripeRefundId, row.providerRefundId, row.giftTransactionId]) {
      if (typeof raw !== "string") continue;
      const alias = raw.trim();
      if (alias && !aliasToRow.has(alias)) aliasToRow.set(alias, row);
    }
  }

  const resolveRow = (id: string): OrderRefundRef | undefined => {
    const trimmed = id.trim();
    return trimmed ? aliasToRow.get(trimmed) : undefined;
  };

  const canonicalize = (id: string): string => {
    const trimmed = id.trim();
    if (!trimmed) return "";
    const row = aliasToRow.get(trimmed);
    return row ? row.id.trim() : trimmed;
  };

  const uniqueCanonicalIds = (ids: readonly (string | null | undefined)[]): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of ids) {
      if (typeof raw !== "string") continue;
      const canonical = canonicalize(raw);
      if (canonical && !seen.has(canonical)) {
        seen.add(canonical);
        out.push(canonical);
      }
    }
    return out;
  };

  return { canonicalize, resolveRow, uniqueCanonicalIds };
}

export function matchesOrderRefundId(
  refund: Pick<OrderRefundRef, "id" | "stripeRefundId" | "providerRefundId" | "giftTransactionId">,
  refundId: string,
): boolean {
  const trimmed = refundId.trim();
  if (!trimmed) return false;
  return (
    refund.id === trimmed ||
    (Boolean(refund.stripeRefundId) && refund.stripeRefundId === trimmed) ||
    (Boolean(refund.providerRefundId) && refund.providerRefundId === trimmed) ||
    (Boolean(refund.giftTransactionId) && refund.giftTransactionId === trimmed)
  );
}

function classifySingleStatus(status: string): "settled" | "pending_provider" | "failed" {
  const normalized = status.trim().toLowerCase();
  if (SETTLED_STATUSES.has(normalized)) return "settled";
  if (FAILED_STATUSES.has(normalized)) return "failed";
  return "pending_provider";
}

/**
 * Evaluates settlement status across one or ALL underlying refund IDs for a refund.
 * Fails closed: returns "failed" if ANY leg failed, "pending_provider" if ANY leg is still
 * pending or missing from `orderRefunds`, and "settled" ONLY when EVERY expected leg settled.
 */
export function lookupOrderRefundStatus(
  orderRefunds: readonly OrderRefundRef[],
  refundIdOrIds: string | readonly string[],
): "settled" | "pending_provider" | "failed" | null {
  const rawIds = typeof refundIdOrIds === "string"
    ? uniqueNonEmptyStrings([refundIdOrIds])
    : uniqueNonEmptyStrings(refundIdOrIds);
  if (rawIds.length === 0) return null;

  const resolver = buildRefundIdentityResolver(orderRefunds);
  const canonicalIds = resolver.uniqueCanonicalIds(rawIds);

  let foundCount = 0;
  let missingCount = 0;
  let anyPending = false;
  let anyFailed = false;

  for (const id of canonicalIds) {
    const match = resolver.resolveRow(id);
    if (!match) {
      missingCount += 1;
      continue;
    }
    foundCount += 1;
    const state = classifySingleStatus(match.status);
    if (state === "failed") anyFailed = true;
    else if (state === "pending_provider") anyPending = true;
  }

  if (anyFailed) return "failed";
  if (foundCount === 0) return null;
  if (anyPending || missingCount > 0) return "pending_provider";
  return "settled";
}

function refreshSettlementLegs(
  legs: readonly RefundSettlementLeg[] | undefined,
  orderRefunds: readonly OrderRefundRef[],
): RefundSettlementLeg[] | undefined {
  if (!legs || legs.length === 0) return legs ? [...legs] : undefined;
  const resolver = buildRefundIdentityResolver(orderRefunds);
  const byCanonical = new Map<string, RefundSettlementLeg>();
  const order: string[] = [];
  for (const leg of legs) {
    const canonical = resolver.canonicalize(leg.refundId);
    if (!canonical) continue;
    const match = resolver.resolveRow(leg.refundId);
    const updated: RefundSettlementLeg = match
      ? {
          ...leg,
          refundId: externalRefundIdOf(match),
          status: match.status,
          ...(match.amountMinor !== undefined ? { amountMinor: match.amountMinor } : {}),
        }
      : leg;
    if (!byCanonical.has(canonical)) order.push(canonical);
    byCanonical.set(canonical, updated);
  }
  return order.map((key) => byCanonical.get(key)!);
}

function summarizeReceiptsStatus(receipts: readonly RefundLegReceipt[]): CoordinatedRefundOutcome["status"] {
  if (receipts.length > 0 && receipts.every((r) => r.status === "succeeded")) return "completed";
  if (receipts.some((r) => r.status === "pending_approval")) return "pending_approval";
  if (receipts.some((r) => r.status === "pending_provider")) return "pending_provider";
  const firstNonSucceeded = receipts.findIndex((r) => r.status !== "succeeded");
  return firstNonSucceeded > 0 ? "partial_failure" : "stopped_at_first_leg";
}

function inferLegHintFromLineItems(
  items: readonly { restockType?: string }[] | undefined,
): "return" | "cancel" | "single" {
  if (!items || items.length === 0) return "single";
  const hasReturn = items.some((item) => item.restockType === "RETURN");
  const hasCancel = items.some((item) => item.restockType === "CANCEL");
  if (hasReturn && !hasCancel) return "return";
  if (hasCancel && !hasReturn) return "cancel";
  return "single";
}

function labelForLegHint(hint: "return" | "cancel" | "single"): string {
  if (hint === "return") return "Return fulfilled items";
  if (hint === "cancel") return "Cancel unfulfilled items";
  return "Refund";
}

function inferApprovalAmountMinor(approval: OrderApprovalRef): number | null {
  const raw = approval.params?.amountMinor;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) return Number(raw.trim());
  return null;
}

function inferApprovalLegHint(approval: OrderApprovalRef): "return" | "cancel" | "single" {
  const rawItems = approval.params?.refundLineItems;
  if (!Array.isArray(rawItems)) return "single";
  const items = rawItems.filter(
    (item): item is { restockType?: string } => Boolean(item && typeof item === "object"),
  );
  return inferLegHintFromLineItems(items);
}

function refundProviderOf(
  refund: OrderRefundRef,
  refundTransactions: readonly OrderRefundTxRef[],
): string {
  const matchedTx = refundTransactions.find(
    (tx) =>
      tx.kind === "refund" &&
      ((Boolean(refund.giftTransactionId) && tx.id === refund.giftTransactionId) ||
        tx.stripeObjectId === refund.id ||
        (refund.stripeRefundId && tx.stripeObjectId === refund.stripeRefundId) ||
        (refund.providerRefundId && tx.stripeObjectId === refund.providerRefundId)),
  );
  if (matchedTx?.provider) return matchedTx.provider;
  if (refund.stripeRefundId) return "stripe";
  if (refund.providerRefundId) return "provider";
  return "refund";
}

function externalRefundIdOf(refund: OrderRefundRef): string {
  return refund.providerRefundId?.trim() || refund.stripeRefundId?.trim() || refund.id.trim();
}

function toSettlementLeg(
  refund: OrderRefundRef,
  refundTransactions: readonly OrderRefundTxRef[],
  fallback?: RefundSettlementLeg,
): RefundSettlementLeg {
  return {
    refundId: externalRefundIdOf(refund),
    provider: refundProviderOf(refund, refundTransactions),
    status: refund.status,
    amountMinor: refund.amountMinor ?? fallback?.amountMinor ?? "0",
  };
}

function findRefundPlanForRequest(
  refundPlans: readonly OrderRefundPlanRef[] | undefined,
  requestId: string | null | undefined,
): OrderRefundPlanRef | null {
  if (!requestId || !refundPlans || refundPlans.length === 0) return null;
  return refundPlans.find((plan) => plan.requestId === requestId) ?? null;
}

type ApprovalOutcomeSummary = {
  refundLegCount: number | null;
  pendingLegCount: number | null;
  failedLegCount: number | null;
  status: string | null;
};

function extractApprovalOutcomeSummary(
  approval: Pick<OrderApprovalRef, "outcome"> | null | undefined,
): ApprovalOutcomeSummary {
  const outcome = approval?.outcome;
  if (!outcome || !("ok" in outcome) || !outcome.ok) {
    return { refundLegCount: null, pendingLegCount: null, failedLegCount: null, status: null };
  }
  const summary =
    outcome.summary && typeof outcome.summary === "object" && !Array.isArray(outcome.summary)
      ? outcome.summary
      : null;
  if (!summary) {
    return { refundLegCount: null, pendingLegCount: null, failedLegCount: null, status: null };
  }
  const nonNegativeInt = (value: unknown): number | null =>
    typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
  return {
    refundLegCount: nonNegativeInt(summary.refundLegCount),
    pendingLegCount: nonNegativeInt(summary.pendingLegCount),
    failedLegCount: nonNegativeInt(summary.failedLegCount),
    status: typeof summary.status === "string" && summary.status.trim() ? summary.status.trim().toLowerCase() : null,
  };
}

function extractOutcomeRefundsArray(raw: unknown): {
  ids: string[];
  legs: RefundSettlementLeg[];
} {
  if (!Array.isArray(raw)) return { ids: [], legs: [] };
  const ids: string[] = [];
  const legs: RefundSettlementLeg[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const rawId =
      (typeof rec.refundId === "string" && rec.refundId.trim()) ||
      (typeof rec.id === "string" && rec.id.trim()) ||
      (typeof rec.providerRefundId === "string" && rec.providerRefundId.trim()) ||
      (typeof rec.stripeRefundId === "string" && rec.stripeRefundId.trim()) ||
      (typeof rec.giftTransactionId === "string" && rec.giftTransactionId.trim()) ||
      "";
    if (!rawId) continue;
    if (!ids.includes(rawId)) ids.push(rawId);
    const provider =
      typeof rec.provider === "string" && rec.provider.trim()
        ? rec.provider.trim()
        : typeof rec.stripeRefundId === "string" && rec.stripeRefundId.trim()
          ? "stripe"
          : "provider";
    const status =
      typeof rec.status === "string" && rec.status.trim()
        ? rec.status.trim()
        : "pending";
    const amountMinor =
      typeof rec.amountMinor === "string" && rec.amountMinor.trim()
        ? rec.amountMinor.trim()
        : typeof rec.amountMinor === "number" && Number.isFinite(rec.amountMinor)
          ? String(rec.amountMinor)
          : "0";
    if (!legs.some((existing) => existing.refundId === rawId)) {
      legs.push({ refundId: rawId, provider, status, amountMinor });
    }
  }
  return { ids, legs };
}

function extractApprovalOutcomeRefundInfo(approval: Pick<OrderApprovalRef, "outcome"> | null | undefined): {
  refundIds: string[];
  legs: RefundSettlementLeg[];
  hasExplicitLegList: boolean;
} {
  const outcome = approval?.outcome;
  if (!outcome || !("ok" in outcome) || !outcome.ok) {
    return { refundIds: [], legs: [], hasExplicitLegList: false };
  }
  const detail = outcome.detail && typeof outcome.detail === "object" && !Array.isArray(outcome.detail)
    ? (outcome.detail as Record<string, unknown>)
    : null;
  const candidates: unknown[] = [detail?.body, detail, outcome.summary, outcome];
  const ids: string[] = [];
  const legs: RefundSettlementLeg[] = [];
  let hasExplicitLegList = false;
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const rec = candidate as Record<string, unknown>;
    const inspected = inspectRefundPayload(candidate);
    const refundsArray = extractOutcomeRefundsArray(rec.refunds);
    const hasInspectedRefund = inspected.kind !== "not_refund" && inspected.kind !== "pending_approval";
    if (!hasInspectedRefund && refundsArray.ids.length === 0) continue;
    const explicitIds = uniqueNonEmptyStrings([
      ...(hasInspectedRefund ? (inspected.refundIds ?? []) : []),
      ...(hasInspectedRefund ? (inspected.legs?.map((leg) => leg.refundId) ?? []) : []),
      ...refundsArray.ids,
    ]);
    const targetIds =
      explicitIds.length > 0
        ? explicitIds
        : hasInspectedRefund
          ? uniqueNonEmptyStrings([inspected.refundId])
          : [];
    for (const id of targetIds) {
      if (!ids.includes(id)) ids.push(id);
    }
    const candidateLegs = [
      ...(hasInspectedRefund ? (inspected.legs ?? []) : []),
      ...refundsArray.legs,
    ];
    for (const leg of candidateLegs) {
      if (!legs.some((existing) => existing.refundId === leg.refundId)) {
        legs.push(leg);
      }
    }
    if (explicitIds.length > 0) {
      hasExplicitLegList = true;
      break;
    }
  }
  return { refundIds: ids, legs, hasExplicitLegList };
}

/** Finds every order refund row belonging to a governance request (provider leg 0, uncapped derived split legs, planned IDs, and gift-card/store-credit legs). */
export function findOrderRefundsForApprovalRequest(
  requestId: string,
  orderRefunds: readonly OrderRefundRef[],
  orderRefundTransactions: readonly OrderRefundTxRef[] = [],
  knownRefundIds: readonly string[] = [],
  refundPlan: OrderRefundPlanRef | null = null,
  expectedLegCount = 0,
): OrderRefundRef[] {
  if (orderRefunds.length === 0) return [];
  const candidateIds = new Set<string>([
    requestId,
    ...uniqueNonEmptyStrings([
      ...knownRefundIds,
      ...(refundPlan?.refundIds ?? []),
      ...(refundPlan?.legs?.map((leg) => leg.refundId) ?? []),
    ]),
  ]);
  const candidateGiftTxIds = new Set<string>();

  for (const tx of orderRefundTransactions) {
    if (tx.kind === "refund" && tx.providerEventId === requestId) {
      if (tx.id) candidateGiftTxIds.add(tx.id);
      if (tx.stripeObjectId) candidateIds.add(tx.stripeObjectId);
    }
  }

  const derivedLimit = Math.max(orderRefunds.length, expectedLegCount);
  for (let i = 1; i <= derivedLimit; i += 1) {
    candidateIds.add(derivedRefundLegId(requestId, i));
  }

  const matched: OrderRefundRef[] = [];
  const seenRowIds = new Set<string>();
  for (const row of orderRefunds) {
    if (seenRowIds.has(row.id)) continue;
    if (row.giftTransactionId && candidateGiftTxIds.has(row.giftTransactionId)) {
      seenRowIds.add(row.id);
      matched.push(row);
      continue;
    }
    for (const id of candidateIds) {
      if (matchesOrderRefundId(row, id)) {
        seenRowIds.add(row.id);
        matched.push(row);
        break;
      }
    }
  }
  return matched;
}

type ApprovalRefundSettlement = {
  matchedRows: OrderRefundRef[];
  missingIds: string[];
  missingCount: number;
  expectedLegCount: number;
  summaryExpectedLegCount: number;
  ids: string[];
  legs: RefundSettlementLeg[];
  aggregate: "settled" | "pending_provider" | "failed" | null;
};

type DirectRefundSettlement = {
  matchedRows: OrderRefundRef[];
  missingIds: string[];
  expectedLegCount: number;
  summaryExpectedLegCount: number;
  ids: string[];
  legs: RefundSettlementLeg[] | undefined;
  aggregate: "settled" | "pending_provider" | "failed" | null;
};

/**
 * Evaluates authoritative settlement across EVERY expected refund leg for a request.
 * Expected IDs from explicit receipt/held IDs, approval outcome payloads, and authoritative server
 * refundPlans are canonicalized against live `orderRefunds` (`id`, `stripeRefundId`,
 * `providerRefundId`, `giftTransactionId`) so local/provider aliases for the same persisted refund
 * row are never double-counted. Proven count floors (`summaryExpectedLegCount` from scalar
 * `approval.outcome.summary.refundLegCount`, or fully resolved `refundPlan` / explicit outcome
 * lists whose IDs all match live `orderRefunds`) are persisted separately from `expectedLegCount`
 * so genuinely missing rows remain fail-closed across reload without latching unresolved
 * alias-inflated ID-list counts.
 */
function resolveApprovalRefundSettlement(args: {
  requestId: string;
  approval?: Pick<OrderApprovalRef, "outcome"> | null;
  orderRefunds: readonly OrderRefundRef[];
  orderRefundTransactions?: readonly OrderRefundTxRef[];
  knownRefundIds?: readonly string[];
  knownLegs?: readonly RefundSettlementLeg[];
  refundPlan?: OrderRefundPlanRef | null;
  expectedLegCount?: number | undefined;
  summaryExpectedLegCount?: number | undefined;
}): ApprovalRefundSettlement {
  const refundTxs = args.orderRefundTransactions ?? [];
  const resolver = buildRefundIdentityResolver(args.orderRefunds);
  const outcomeSummary = extractApprovalOutcomeSummary(args.approval);
  const outcomeInfo = extractApprovalOutcomeRefundInfo(args.approval);
  const planLegs = args.refundPlan?.legs ?? [];
  const knownLegByCanonicalId = new Map<string, RefundSettlementLeg>();
  for (const leg of [...(args.knownLegs ?? []), ...outcomeInfo.legs, ...planLegs]) {
    const canonical = resolver.canonicalize(leg.refundId);
    if (canonical) knownLegByCanonicalId.set(canonical, leg);
  }

  const rawPlanIds = uniqueNonEmptyStrings([
    ...(args.refundPlan?.refundIds ?? []),
    ...planLegs.map((leg) => leg.refundId),
  ]);
  const canonicalPlanIds = resolver.uniqueCanonicalIds(rawPlanIds);
  const canonicalOutcomeIds = resolver.uniqueCanonicalIds(outcomeInfo.refundIds);
  const authoritativeCanonicalIds =
    canonicalPlanIds.length > 0
      ? canonicalPlanIds
      : outcomeInfo.hasExplicitLegList
        ? canonicalOutcomeIds
        : [];
  const canonicalRequestId = resolver.canonicalize(args.requestId);
  const envelopeOnlyCanonicalRequestId =
    authoritativeCanonicalIds.length > 0 && !authoritativeCanonicalIds.includes(canonicalRequestId)
      ? canonicalRequestId
      : null;

  const rawKnownIds = uniqueNonEmptyStrings([
    ...(args.knownRefundIds ?? []),
    ...(args.knownLegs?.map((leg) => leg.refundId) ?? []),
  ]).filter((id) => resolver.canonicalize(id) !== envelopeOnlyCanonicalRequestId);
  const canonicalKnownIds = resolver.uniqueCanonicalIds(rawKnownIds);
  const filteredCanonicalOutcomeIds = canonicalOutcomeIds.filter((id) => id !== envelopeOnlyCanonicalRequestId);

  const declaredCanonicalIds = resolver.uniqueCanonicalIds([
    ...canonicalKnownIds,
    ...filteredCanonicalOutcomeIds,
    ...canonicalPlanIds,
  ]);
  const rawDeclaredIdsForMatching = uniqueNonEmptyStrings([
    ...rawKnownIds,
    ...outcomeInfo.refundIds,
    ...rawPlanIds,
  ]).filter((id) => resolver.canonicalize(id) !== envelopeOnlyCanonicalRequestId);

  const persistedSummaryExpectedLegCount = positiveIntOrZero(args.summaryExpectedLegCount);
  const persistedExpectedLegCount = positiveIntOrZero(args.expectedLegCount);
  const summaryLegCount =
    outcomeSummary.refundLegCount !== null && outcomeSummary.refundLegCount > 0
      ? outcomeSummary.refundLegCount
      : 0;
  // Never latch unresolved ID-list lengths into `summaryExpectedLegCount`: while a bridging refund
  // row is temporarily absent from `orderRefunds`, mixed local + provider aliases in a refund plan
  // or approval outcome body cannot collapse yet. Only count an ID list as authoritative once EVERY
  // canonical ID resolves to a persisted row in `orderRefunds`; unresolved IDs still flow fresh
  // into `requiredLegCount` via `declaredCanonicalIds` and persist in `refundIds` so missing rows
  // remain fail-closed across reload.
  const planFullyResolved =
    canonicalPlanIds.length > 0 &&
    canonicalPlanIds.every((id) => resolver.resolveRow(id) !== undefined);
  const outcomeExplicitFullyResolved =
    outcomeInfo.hasExplicitLegList &&
    filteredCanonicalOutcomeIds.length > 0 &&
    filteredCanonicalOutcomeIds.every((id) => resolver.resolveRow(id) !== undefined);
  const currentAuthoritativeLegCount = Math.max(
    summaryLegCount,
    planFullyResolved ? canonicalPlanIds.length : 0,
    outcomeExplicitFullyResolved ? filteredCanonicalOutcomeIds.length : 0,
  );
  const nextSummaryExpectedLegCount = Math.max(
    persistedSummaryExpectedLegCount,
    currentAuthoritativeLegCount,
  );
  const externalFloor =
    nextSummaryExpectedLegCount > 0
      ? nextSummaryExpectedLegCount
      : persistedExpectedLegCount;
  const requiredLegCount = Math.max(externalFloor, declaredCanonicalIds.length);

  const matchedRows = findOrderRefundsForApprovalRequest(
    args.requestId,
    args.orderRefunds,
    refundTxs,
    rawDeclaredIdsForMatching,
    args.refundPlan ?? null,
    requiredLegCount,
  );
  const matchedRowByCanonicalId = new Map<string, OrderRefundRef>();
  for (const row of matchedRows) {
    const key = row.id.trim();
    if (key && !matchedRowByCanonicalId.has(key)) matchedRowByCanonicalId.set(key, row);
  }

  const missingIds: string[] = [];
  for (const canonicalId of declaredCanonicalIds) {
    if (!matchedRowByCanonicalId.has(canonicalId)) missingIds.push(canonicalId);
  }

  const uniqueMatchedCanonicalIds = new Set(matchedRowByCanonicalId.keys());
  const verifiedSucceededCanonicalIds = new Set(
    matchedRows
      .filter((row) => classifySingleStatus(row.status) === "settled")
      .map((row) => row.id.trim()),
  );
  const countShortfall =
    requiredLegCount > uniqueMatchedCanonicalIds.size
      ? requiredLegCount - uniqueMatchedCanonicalIds.size
      : 0;
  const missingCount = Math.max(missingIds.length, countShortfall);
  // Persist only the independently established floor or proven distinct persisted rows,
  // never transient unresolved alias counts from `declaredCanonicalIds`.
  const persistedExpected = Math.max(externalFloor, uniqueMatchedCanonicalIds.size);

  const matchedLegs = matchedRows.map((row) =>
    toSettlementLeg(row, refundTxs, knownLegByCanonicalId.get(row.id.trim())),
  );
  const missingLegs: RefundSettlementLeg[] = missingIds.map((id) => {
    const meta = knownLegByCanonicalId.get(id);
    const metaFailed = meta && classifySingleStatus(meta.status) === "failed";
    return {
      refundId: id,
      provider: meta?.provider ?? "provider",
      status: metaFailed ? meta.status : "pending",
      amountMinor: meta?.amountMinor ?? "0",
    };
  });

  const legs = [...matchedLegs, ...missingLegs];
  const ids = uniqueNonEmptyStrings([...matchedLegs.map((leg) => leg.refundId), ...missingIds]);

  const allExpectedProvenSettled =
    matchedRows.length > 0 &&
    missingCount === 0 &&
    matchedRows.every((row) => classifySingleStatus(row.status) === "settled") &&
    verifiedSucceededCanonicalIds.size >= requiredLegCount &&
    requiredLegCount > 0;

  if (
    matchedRows.some((row) => classifySingleStatus(row.status) === "failed") ||
    missingLegs.some((leg) => classifySingleStatus(leg.status) === "failed") ||
    (outcomeSummary.failedLegCount !== null && outcomeSummary.failedLegCount > 0 && !allExpectedProvenSettled) ||
    (matchedRows.length === 0 &&
      missingIds.length === 0 &&
      outcomeSummary.status !== null &&
      FAILED_STATUSES.has(outcomeSummary.status))
  ) {
    return {
      matchedRows,
      missingIds,
      missingCount,
      expectedLegCount: persistedExpected,
      summaryExpectedLegCount: nextSummaryExpectedLegCount,
      ids,
      legs,
      aggregate: "failed",
    };
  }

  const summaryPendingUnproven =
    outcomeSummary.pendingLegCount !== null &&
    outcomeSummary.pendingLegCount > 0 &&
    (!allExpectedProvenSettled || verifiedSucceededCanonicalIds.size < outcomeSummary.pendingLegCount);

  const summaryStatusUnproven =
    canonicalPlanIds.length === 0 &&
    (outcomeSummary.status === "unknown" ||
      (outcomeSummary.status === "pending" && outcomeSummary.refundLegCount === null));

  if (
    missingCount > 0 ||
    matchedRows.some((row) => classifySingleStatus(row.status) === "pending_provider") ||
    summaryPendingUnproven ||
    summaryStatusUnproven
  ) {
    return {
      matchedRows,
      missingIds,
      missingCount,
      expectedLegCount: persistedExpected,
      summaryExpectedLegCount: nextSummaryExpectedLegCount,
      ids,
      legs,
      aggregate: "pending_provider",
    };
  }

  if (matchedRows.length === 0 && missingIds.length === 0) {
    return {
      matchedRows,
      missingIds,
      missingCount,
      expectedLegCount: persistedExpected,
      summaryExpectedLegCount: nextSummaryExpectedLegCount,
      ids,
      legs,
      aggregate: null,
    };
  }

  if (requiredLegCount > verifiedSucceededCanonicalIds.size) {
    return {
      matchedRows,
      missingIds,
      missingCount: requiredLegCount - verifiedSucceededCanonicalIds.size,
      expectedLegCount: persistedExpected,
      summaryExpectedLegCount: nextSummaryExpectedLegCount,
      ids,
      legs,
      aggregate: "pending_provider",
    };
  }

  return {
    matchedRows,
    missingIds,
    missingCount,
    expectedLegCount: persistedExpected,
    summaryExpectedLegCount: nextSummaryExpectedLegCount,
    ids,
    legs,
    aggregate: "settled",
  };
}

/**
 * Evaluates settlement for a direct (no `requestId`) receipt against live `orderRefunds`,
 * canonicalizing local/provider aliases so duplicate aliases for the same row collapse cleanly
 * while preserving genuinely missing expected legs.
 */
function resolveDirectRefundSettlement(args: {
  orderRefunds: readonly OrderRefundRef[];
  knownRefundIds?: readonly string[];
  knownLegs?: readonly RefundSettlementLeg[];
  expectedLegCount?: number | undefined;
  summaryExpectedLegCount?: number | undefined;
}): DirectRefundSettlement {
  const resolver = buildRefundIdentityResolver(args.orderRefunds);
  const rawKnownIds = uniqueNonEmptyStrings([
    ...(args.knownRefundIds ?? []),
    ...(args.knownLegs?.map((leg) => leg.refundId) ?? []),
  ]);
  const canonicalKnownIds = resolver.uniqueCanonicalIds(rawKnownIds);

  const persistedSummaryExpected = positiveIntOrZero(args.summaryExpectedLegCount);
  const persistedExpected = positiveIntOrZero(args.expectedLegCount);
  const externalFloor =
    persistedSummaryExpected > 0
      ? persistedSummaryExpected
      : persistedExpected;
  const requiredLegCount = Math.max(externalFloor, canonicalKnownIds.length);

  const matchedRows: OrderRefundRef[] = [];
  const seenRowIds = new Set<string>();
  const missingIds: string[] = [];
  for (const canonicalId of canonicalKnownIds) {
    const row = resolver.resolveRow(canonicalId);
    if (!row) {
      missingIds.push(canonicalId);
      continue;
    }
    const rowKey = row.id.trim();
    if (!seenRowIds.has(rowKey)) {
      seenRowIds.add(rowKey);
      matchedRows.push(row);
    }
  }

  const nextLegs = refreshSettlementLegs(args.knownLegs, args.orderRefunds);
  const ids = uniqueNonEmptyStrings([...matchedRows.map(externalRefundIdOf), ...missingIds]);
  const verifiedSucceededCanonicalIds = new Set(
    matchedRows
      .filter((row) => classifySingleStatus(row.status) === "settled")
      .map((row) => row.id.trim()),
  );
  // Persist only the independently established floor or proven distinct persisted rows,
  // never transient unresolved alias counts from `canonicalKnownIds`.
  const persistedExpectedLegCount = Math.max(externalFloor, seenRowIds.size);

  if (matchedRows.some((row) => classifySingleStatus(row.status) === "failed")) {
    return {
      matchedRows,
      missingIds,
      expectedLegCount: persistedExpectedLegCount,
      summaryExpectedLegCount: persistedSummaryExpected,
      ids,
      legs: nextLegs,
      aggregate: "failed",
    };
  }
  if (matchedRows.length === 0) {
    return {
      matchedRows,
      missingIds,
      expectedLegCount: persistedExpectedLegCount,
      summaryExpectedLegCount: persistedSummaryExpected,
      ids,
      legs: nextLegs,
      aggregate: null,
    };
  }
  if (
    missingIds.length > 0 ||
    matchedRows.some((row) => classifySingleStatus(row.status) === "pending_provider") ||
    verifiedSucceededCanonicalIds.size < requiredLegCount
  ) {
    return {
      matchedRows,
      missingIds,
      expectedLegCount: persistedExpectedLegCount,
      summaryExpectedLegCount: persistedSummaryExpected,
      ids,
      legs: nextLegs,
      aggregate: "pending_provider",
    };
  }
  return {
    matchedRows,
    missingIds,
    expectedLegCount: persistedExpectedLegCount,
    summaryExpectedLegCount: persistedSummaryExpected,
    ids,
    legs: nextLegs,
    aggregate: "settled",
  };
}

/** Reconciles a single `pending_approval` leg receipt against its authoritative governance request, refund plan, and resulting order refunds. */
export function reconcileApprovalReceipt(
  receipt: RefundLegReceipt,
  approval: OrderApprovalRef,
  orderRefunds: readonly OrderRefundRef[],
  orderRefundTransactions: readonly OrderRefundTxRef[] = [],
  refundPlans: readonly OrderRefundPlanRef[] = [],
): RefundLegReceipt {
  if (approval.status === "pending") {
    return {
      ...receipt,
      status: "pending_approval",
      providerStatus: "pending_approval",
      approvalStatus: "pending",
      approvalTerminal: false,
      error: approval.reason || receipt.error || "Waiting for approval",
    };
  }

  if (approval.status === "approved") {
    return {
      ...receipt,
      status: "pending_approval",
      providerStatus: "approved",
      approvalStatus: "approved",
      approvalTerminal: false,
      error: "Approved and waiting to run. Open the approval request to finish execution before continuing.",
    };
  }

  if (approval.status === "outcome_unknown") {
    return {
      ...receipt,
      status: "unknown",
      providerStatus: "outcome_unknown",
      approvalStatus: "outcome_unknown",
      approvalTerminal: false,
      error: "The approved refund ran, but its outcome could not be confirmed. Do not submit a duplicate refund until it settles.",
    };
  }

  if (TERMINAL_APPROVAL_STATUSES.has(approval.status)) {
    return {
      ...receipt,
      status: "failed",
      providerStatus: approval.status,
      approvalStatus: approval.status,
      approvalTerminal: true,
      error: approvalFailureMessage(approval),
    };
  }

  // approval.status === "executed": verify ALL expected refund legs on the order.
  const plan = findRefundPlanForRequest(refundPlans, approval.id);
  const resolved = resolveApprovalRefundSettlement({
    requestId: approval.id,
    approval,
    orderRefunds,
    orderRefundTransactions,
    knownRefundIds: receiptRefundIds(receipt),
    ...(receipt.settlementLegs ? { knownLegs: receipt.settlementLegs } : {}),
    ...(receipt.expectedLegCount !== undefined ? { expectedLegCount: receipt.expectedLegCount } : {}),
    ...(receipt.summaryExpectedLegCount !== undefined
      ? { summaryExpectedLegCount: receipt.summaryExpectedLegCount }
      : {}),
    refundPlan: plan,
  });

  if (resolved.aggregate === null || (resolved.aggregate === "pending_provider" && resolved.matchedRows.length === 0 && resolved.ids.length === 0)) {
    return {
      ...receipt,
      status: "pending_provider",
      providerStatus: "awaiting_order_record",
      ...(resolved.expectedLegCount > 0 ? { expectedLegCount: resolved.expectedLegCount } : {}),
      ...(resolved.summaryExpectedLegCount > 0
        ? { summaryExpectedLegCount: resolved.summaryExpectedLegCount }
        : {}),
      approvalStatus: "executed",
      approvalTerminal: false,
      error: "Approval executed, but the resulting refund record has not appeared on the order yet. Refresh status to confirm settlement before continuing.",
    };
  }

  const { matchedRows, missingCount, expectedLegCount, summaryExpectedLegCount, ids, legs, aggregate } = resolved;
  const primaryId = ids[0] ?? receipt.refundId;

  if (aggregate === "settled") {
    return {
      ...receipt,
      status: "succeeded",
      providerStatus: "succeeded",
      refundId: primaryId,
      ...(ids.length > 0 ? { refundIds: ids } : {}),
      ...(legs.length > 0 ? { settlementLegs: legs } : {}),
      ...(expectedLegCount > 0 ? { expectedLegCount } : {}),
      ...(summaryExpectedLegCount > 0 ? { summaryExpectedLegCount } : {}),
      approvalStatus: "executed",
      approvalTerminal: false,
      error: null,
    };
  }

  if (aggregate === "failed") {
    const failedRow = matchedRows.find((row) => classifySingleStatus(row.status) === "failed");
    const failedLeg = legs.find((leg) => classifySingleStatus(leg.status) === "failed");
    const failedStatus = failedRow?.status.trim().toLowerCase() ?? failedLeg?.status.trim().toLowerCase() ?? "failed";
    return {
      ...receipt,
      status: "failed",
      providerStatus: failedStatus,
      refundId: primaryId,
      ...(ids.length > 0 ? { refundIds: ids } : {}),
      ...(legs.length > 0 ? { settlementLegs: legs } : {}),
      ...(expectedLegCount > 0 ? { expectedLegCount } : {}),
      ...(summaryExpectedLegCount > 0 ? { summaryExpectedLegCount } : {}),
      approvalStatus: "executed",
      approvalTerminal: true,
      error: refundFailureMessage(failedStatus),
    };
  }

  const pendingRow = matchedRows.find((row) => classifySingleStatus(row.status) === "pending_provider");
  const pendingStatus =
    pendingRow?.status.trim().toLowerCase() || (missingCount > 0 ? "awaiting_order_record" : "pending");
  return {
    ...receipt,
    status: "pending_provider",
    providerStatus: pendingStatus,
    refundId: primaryId,
    ...(ids.length > 0 ? { refundIds: ids } : {}),
    ...(legs.length > 0 ? { settlementLegs: legs } : {}),
    ...(expectedLegCount > 0 ? { expectedLegCount } : {}),
    ...(summaryExpectedLegCount > 0 ? { summaryExpectedLegCount } : {}),
    approvalStatus: "executed",
    approvalTerminal: false,
    error: providerPendingMessage(pendingStatus, primaryId, ids),
  };
}

/**
 * Reconciles a persisted coordinated intent against authoritative server order refunds, refund plans, AND governance approvals.
 * Evaluates ALL `refundIds`/`settlementLegs` for `pending_provider` legs and checks governance + resulting order
 * refunds for `pending_approval` legs.
 */
export function reconcileIntentWithServerState(
  intent: PersistedCoordinatedRefundIntent,
  server: RefundServerState,
): PersistedCoordinatedRefundIntent {
  const orderRefunds = server.refunds;
  const orderApprovals = server.approvals ?? [];
  const refundTxs = server.refundTransactions ?? [];
  const refundPlans = server.refundPlans ?? [];
  if (orderRefunds.length === 0 && orderApprovals.length === 0 && refundPlans.length === 0) return intent;

  let changed = false;
  const receiptChanged = (prev: RefundLegReceipt, next: RefundLegReceipt): boolean =>
    next.status !== prev.status ||
    next.providerStatus !== prev.providerStatus ||
    next.refundId !== prev.refundId ||
    next.expectedLegCount !== prev.expectedLegCount ||
    next.summaryExpectedLegCount !== prev.summaryExpectedLegCount ||
    next.error !== prev.error ||
    next.approvalStatus !== prev.approvalStatus ||
    next.approvalTerminal !== prev.approvalTerminal ||
    JSON.stringify(next.refundIds ?? []) !== JSON.stringify(prev.refundIds ?? []) ||
    JSON.stringify(next.settlementLegs ?? []) !== JSON.stringify(prev.settlementLegs ?? []);

  const receipts = intent.outcome.receipts.map((receipt) => {
    if (receipt.status === "pending_approval" && receipt.requestId) {
      const approval = orderApprovals.find((a) => a.id === receipt.requestId);
      if (!approval) return receipt;
      const next = reconcileApprovalReceipt(receipt, approval, orderRefunds, refundTxs, refundPlans);
      if (receiptChanged(receipt, next)) {
        changed = true;
        return next;
      }
      return receipt;
    }

    if (receipt.status === "pending_provider") {
      const plan = findRefundPlanForRequest(refundPlans, receipt.requestId);
      if (receipt.requestId) {
        const approval = orderApprovals.find((a) => a.id === receipt.requestId) ?? null;
        if (approval || receipt.approvalStatus === "executed") {
          const effectiveApproval = approval ?? {
            id: receipt.requestId,
            action: "cm.payment.refund",
            status: "executed" as const,
            reason: receipt.error ?? "",
            params: {},
          };
          const next = reconcileApprovalReceipt(receipt, effectiveApproval, orderRefunds, refundTxs, refundPlans);
          if (receiptChanged(receipt, next)) {
            changed = true;
            return next;
          }
          return receipt;
        }

        const resolved = resolveApprovalRefundSettlement({
          requestId: receipt.requestId,
          orderRefunds,
          orderRefundTransactions: refundTxs,
          knownRefundIds: receiptRefundIds(receipt),
          ...(receipt.settlementLegs ? { knownLegs: receipt.settlementLegs } : {}),
          ...(receipt.expectedLegCount !== undefined ? { expectedLegCount: receipt.expectedLegCount } : {}),
          ...(receipt.summaryExpectedLegCount !== undefined
            ? { summaryExpectedLegCount: receipt.summaryExpectedLegCount }
            : {}),
          refundPlan: plan,
        });
        if (resolved.aggregate === null) return receipt;
        const {
          matchedRows,
          missingCount,
          expectedLegCount,
          summaryExpectedLegCount,
          ids,
          legs,
          aggregate,
        } = resolved;
        const primaryId = ids[0] ?? receipt.refundId;
        const shared = {
          ...receipt,
          refundId: primaryId,
          ...(ids.length > 0 ? { refundIds: ids } : {}),
          ...(legs.length > 0 ? { settlementLegs: legs } : {}),
          ...(expectedLegCount > 0 ? { expectedLegCount } : {}),
          ...(summaryExpectedLegCount > 0 ? { summaryExpectedLegCount } : {}),
        };
        let next: RefundLegReceipt;
        if (aggregate === "settled") {
          next = { ...shared, status: "succeeded", providerStatus: "succeeded", error: null };
        } else if (aggregate === "failed") {
          const failedRow = matchedRows.find((row) => classifySingleStatus(row.status) === "failed");
          const failedLeg = legs.find((leg) => classifySingleStatus(leg.status) === "failed");
          const failedStatus = failedRow?.status.trim().toLowerCase() ?? failedLeg?.status.trim().toLowerCase() ?? "failed";
          next = { ...shared, status: "failed", providerStatus: failedStatus, error: refundFailureMessage(failedStatus) };
        } else {
          const pendingRow = matchedRows.find((row) => classifySingleStatus(row.status) === "pending_provider");
          const pendingStatus =
            pendingRow?.status.trim().toLowerCase() || (missingCount > 0 ? "awaiting_order_record" : "pending");
          next = {
            ...shared,
            status: "pending_provider",
            providerStatus: matchedRows.length > 0 ? pendingStatus : (receipt.providerStatus ?? pendingStatus),
            error: matchedRows.length > 0 ? providerPendingMessage(pendingStatus, primaryId, ids) : receipt.error,
          };
        }
        if (receiptChanged(receipt, next)) {
          changed = true;
          return next;
        }
        return receipt;
      }
      const effectiveIds = receiptRefundIds(receipt);
      if (effectiveIds.length === 0 || orderRefunds.length === 0) return receipt;

      const resolvedDirect = resolveDirectRefundSettlement({
        orderRefunds,
        knownRefundIds: effectiveIds,
        ...(receipt.settlementLegs ? { knownLegs: receipt.settlementLegs } : {}),
        ...(receipt.expectedLegCount !== undefined ? { expectedLegCount: receipt.expectedLegCount } : {}),
        ...(receipt.summaryExpectedLegCount !== undefined
          ? { summaryExpectedLegCount: receipt.summaryExpectedLegCount }
          : {}),
      });
      if (resolvedDirect.aggregate === null) return receipt;

      const {
        matchedRows,
        expectedLegCount,
        summaryExpectedLegCount,
        ids,
        legs: nextLegs,
        aggregate,
      } = resolvedDirect;
      const primaryId = ids[0] ?? receipt.refundId;
      const sharedDirect = {
        ...receipt,
        refundId: primaryId,
        ...(ids.length > 0 && (receipt.refundIds !== undefined || ids.length > 1) ? { refundIds: ids } : {}),
        ...(nextLegs ? { settlementLegs: nextLegs } : {}),
        ...(expectedLegCount > 0 && (receipt.expectedLegCount !== undefined || expectedLegCount > 1)
          ? { expectedLegCount }
          : {}),
        ...(summaryExpectedLegCount > 0 ? { summaryExpectedLegCount } : {}),
      };
      let next: RefundLegReceipt;
      if (aggregate === "settled") {
        next = {
          ...sharedDirect,
          status: "succeeded" as const,
          providerStatus: "succeeded",
          error: null,
        };
      } else if (aggregate === "failed") {
        const failedMatch = matchedRows.find((r) => classifySingleStatus(r.status) === "failed");
        const failedStatus = failedMatch?.status.trim().toLowerCase() ?? "failed";
        next = {
          ...sharedDirect,
          status: "failed" as const,
          providerStatus: failedStatus,
          error: refundFailureMessage(failedStatus),
        };
      } else {
        next = sharedDirect;
      }
      if (receiptChanged(receipt, next)) {
        changed = true;
        return next;
      }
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

/**
 * Reconciles a persisted coordinated intent against the latest server order refunds (e.g. after reload).
 * Promotes a `pending_provider` leg to `succeeded` ONLY when ALL underlying refund legs settled, or `failed`
 * if ANY underlying leg failed.
 */
export function reconcileIntentWithOrderRefunds(
  intent: PersistedCoordinatedRefundIntent,
  orderRefunds: readonly OrderRefundRef[],
): PersistedCoordinatedRefundIntent {
  return reconcileIntentWithServerState(intent, { refunds: orderRefunds });
}

/**
 * Derives authoritative server-side recovery items directly from order refunds, refund plans, and governance approvals.
 * Works with ZERO browser storage (new tab, different browser, expired session).
 */
export function deriveServerRefundRecovery(args: {
  orderId: string;
  orderNumber: number;
  legacyId?: string | null;
  refunds: readonly OrderRefundRef[];
  approvals?: readonly OrderApprovalRef[];
  refundTransactions?: readonly OrderRefundTxRef[];
  refundPlans?: readonly OrderRefundPlanRef[];
  trackedApprovalIds?: ReadonlySet<string>;
  trackedRefundIds?: ReadonlySet<string>;
  excludeRequestIds?: ReadonlySet<string>;
  excludeRefundIds?: ReadonlySet<string>;
}): ServerRefundRecoveryItem[] {
  const items: ServerRefundRecoveryItem[] = [];
  const orderApprovals = filterOrderRefundApprovals(
    args.approvals ?? [],
    args.orderId,
    args.orderNumber,
    args.legacyId,
  );
  const refundTxs = args.refundTransactions ?? [];
  const refundPlans = args.refundPlans ?? [];
  const resolver = buildRefundIdentityResolver(args.refunds);
  const coveredRefundRows = new Set<string>();
  const handledRequestIds = new Set<string>();
  const excludeReq = args.excludeRequestIds ?? new Set<string>();
  const excludeRef = args.excludeRefundIds ?? new Set<string>();
  const excludedCanonicalRefs = new Set([...excludeRef].map((id) => resolver.canonicalize(id)).filter(Boolean));
  const trackedCanonicalRefs = new Set(
    [...(args.trackedRefundIds ?? [])].map((id) => resolver.canonicalize(id)).filter(Boolean),
  );
  const isExcludedRefundId = (id: string): boolean => {
    const trimmed = id.trim();
    if (!trimmed) return false;
    return excludeRef.has(trimmed) || excludedCanonicalRefs.has(resolver.canonicalize(trimmed));
  };
  const isTrackedRefundId = (id: string): boolean => {
    const trimmed = id.trim();
    if (!trimmed) return false;
    return Boolean(args.trackedRefundIds?.has(trimmed)) || trackedCanonicalRefs.has(resolver.canonicalize(trimmed));
  };

  for (const approval of orderApprovals) {
    handledRequestIds.add(approval.id);
    if (excludeReq.has(approval.id)) continue;
    const legHint = inferApprovalLegHint(approval);
    const label = labelForLegHint(legHint);
    const amountMinor = inferApprovalAmountMinor(approval);
    const tracked = args.trackedApprovalIds?.has(approval.id) ?? false;

    if (approval.status === "pending" || approval.status === "approved" || approval.status === "outcome_unknown") {
      items.push({
        kind: "pending_approval",
        requestId: approval.id,
        approvalStatus: approval.status,
        legHint,
        label,
        amountMinor,
        reason:
          approval.status === "approved"
            ? "Approved and waiting to execute. Open the approval request to finish execution."
            : approval.status === "outcome_unknown"
              ? "The approved refund ran, but its outcome could not be confirmed. Do not submit a duplicate refund until it settles."
              : approval.reason || "Waiting for owner approval",
        ...(approval.createdAt ? { createdAt: approval.createdAt } : {}),
      });
      continue;
    }

    if (approval.status === "executed") {
      const plan = findRefundPlanForRequest(refundPlans, approval.id);
      const resolved = resolveApprovalRefundSettlement({
        requestId: approval.id,
        approval,
        orderRefunds: args.refunds,
        orderRefundTransactions: refundTxs,
        refundPlan: plan,
      });
      const { matchedRows, missingCount, ids, legs, aggregate } = resolved;
      const excludedByRefund = missingCount === 0 && ids.length > 0 && ids.every(isExcludedRefundId);
      if (excludedByRefund) {
        for (const row of matchedRows) coveredRefundRows.add(row.id);
        continue;
      }
      if (aggregate === "pending_provider") {
        for (const row of matchedRows) coveredRefundRows.add(row.id);
        const pendingRow = matchedRows.find((row) => classifySingleStatus(row.status) === "pending_provider");
        const pendingStatus =
          pendingRow?.status.trim().toLowerCase() || (missingCount > 0 ? "awaiting_order_record" : "pending");
        items.push({
          kind: "pending_provider",
          refundId: ids[0] ?? approval.id,
          refundIds: ids.length > 0 ? ids : [approval.id],
          requestId: approval.id,
          legHint,
          label,
          providerStatus: pendingStatus,
          amountMinor,
          legs,
          message: providerPendingMessage(pendingStatus, ids[0] ?? approval.id, ids),
        });
      } else if (aggregate === "settled" && tracked) {
        for (const row of matchedRows) coveredRefundRows.add(row.id);
        items.push({
          kind: "settled",
          requestId: approval.id,
          refundIds: ids,
          legHint,
          label,
          amountMinor,
          message: `${label} approval (${approval.id}) was executed and all refund legs settled.`,
        });
      } else if (aggregate === "failed" && tracked) {
        for (const row of matchedRows) coveredRefundRows.add(row.id);
        items.push({
          kind: "approval_failed",
          requestId: approval.id,
          approvalStatus: "failed",
          legHint,
          label,
          amountMinor,
          message: "The approved refund executed, but the payment provider reported that a refund leg failed. Review the order before retrying.",
        });
      } else if (matchedRows.length === 0 && tracked) {
        items.push({
          kind: "pending_provider",
          refundId: approval.id,
          refundIds: [approval.id],
          requestId: approval.id,
          legHint,
          label,
          providerStatus: "awaiting_order_record",
          amountMinor,
          legs: [],
          message: "Approval executed, but the resulting refund record has not appeared on the order yet. Refresh status to confirm.",
        });
      }
      continue;
    }

    if (TERMINAL_APPROVAL_STATUSES.has(approval.status) && tracked) {
      items.push({
        kind: "approval_failed",
        requestId: approval.id,
        approvalStatus: approval.status as "rejected" | "expired" | "failed" | "closed",
        legHint,
        label,
        amountMinor,
        message: approvalFailureMessage(approval),
      });
    }
  }

  for (const plan of refundPlans) {
    if (handledRequestIds.has(plan.requestId) || excludeReq.has(plan.requestId)) continue;
    const resolved = resolveApprovalRefundSettlement({
      requestId: plan.requestId,
      orderRefunds: args.refunds,
      orderRefundTransactions: refundTxs,
      refundPlan: plan,
    });
    const { matchedRows, missingIds, ids, legs, aggregate } = resolved;
    if (ids.length > 0 && ids.every(isExcludedRefundId)) {
      for (const row of matchedRows) coveredRefundRows.add(row.id);
      continue;
    }
    if (aggregate !== "pending_provider") continue;
    for (const row of matchedRows) coveredRefundRows.add(row.id);
    const pendingRow = matchedRows.find((row) => classifySingleStatus(row.status) === "pending_provider");
    const pendingStatus =
      pendingRow?.status.trim().toLowerCase() || (missingIds.length > 0 ? "awaiting_order_record" : "pending");
    const legHint = inferLegHintFromLineItems(
      matchedRows.flatMap((row) => row.refundLineItems ?? []),
    );
    const totalAmountMinor = legs.reduce((sum, leg) => sum + (/^\d+$/.test(leg.amountMinor) ? Number(leg.amountMinor) : 0), 0);
    items.push({
      kind: "pending_provider",
      refundId: ids[0] ?? plan.requestId,
      refundIds: ids,
      requestId: plan.requestId,
      legHint,
      label: labelForLegHint(legHint),
      providerStatus: pendingStatus,
      amountMinor: totalAmountMinor > 0 ? totalAmountMinor : null,
      legs,
      message: providerPendingMessage(pendingStatus, ids[0] ?? plan.requestId, ids),
    });
  }

  for (const refund of args.refunds) {
    if (coveredRefundRows.has(refund.id)) continue;
    const extId = externalRefundIdOf(refund);
    if (isExcludedRefundId(refund.id) || isExcludedRefundId(extId)) continue;
    const statusKind = classifySingleStatus(refund.status);
    const legHint = inferLegHintFromLineItems(refund.refundLineItems);
    const label = labelForLegHint(legHint);
    const amountMinor = refund.amountMinor && /^\d+$/.test(refund.amountMinor) ? Number(refund.amountMinor) : null;
    const leg = toSettlementLeg(refund, refundTxs);

    if (statusKind === "pending_provider") {
      items.push({
        kind: "pending_provider",
        refundId: extId,
        refundIds: [extId],
        requestId: null,
        legHint,
        label,
        providerStatus: refund.status.trim().toLowerCase() || "pending",
        amountMinor,
        legs: [leg],
        message: providerPendingMessage(refund.status.trim().toLowerCase() || "pending", extId),
      });
    } else if (statusKind === "settled" && (isTrackedRefundId(refund.id) || isTrackedRefundId(extId))) {
      items.push({
        kind: "settled",
        requestId: null,
        refundIds: [extId],
        legHint,
        label,
        amountMinor,
        message: `Refund ${extId} has settled at the payment provider.`,
      });
    }
  }

  return items;
}

/**
 * When a coordinated leg failed due to a definitively ended governance approval (`rejected`, `expired`,
 * `closed`, `failed`), the engine permanently refuses reuse of that leg's idempotency key.
 * Rotates ONLY that terminally ended leg's key while preserving `baseKey` and all other legs.
 */
export function prepareCoordinatedIntentForRetry(
  intent: PersistedCoordinatedRefundIntent,
): PersistedCoordinatedRefundIntent {
  let rotated = false;
  const nextRequests = intent.requests.map((req, idx) => {
    const rec = intent.outcome.receipts[idx];
    if (!rec || rec.status !== "failed" || !rec.approvalTerminal) return req;
    const match = /:r(\d+)$/.exec(req.idempotencyKey);
    const nextAttempt = match ? Number(match[1]) + 1 : 1;
    const baseLegKey = match ? req.idempotencyKey.slice(0, match.index) : req.idempotencyKey;
    rotated = true;
    return { ...req, idempotencyKey: `${baseLegKey}:r${nextAttempt}` };
  });
  if (!rotated) return intent;

  const nextReceipts: RefundLegReceipt[] = intent.outcome.receipts.map((rec, idx) => {
    const nextReq = nextRequests[idx]!;
    if (nextReq.idempotencyKey === rec.idempotencyKey) return rec;
    const {
      refundIds: _ids,
      settlementLegs: _legs,
      expectedLegCount: _expectedLegCount,
      summaryExpectedLegCount: _summaryExpectedLegCount,
      ...base
    } = rec;
    void _ids;
    void _legs;
    void _expectedLegCount;
    void _summaryExpectedLegCount;
    return {
      ...base,
      idempotencyKey: nextReq.idempotencyKey,
      status: "pending" as const,
      providerStatus: null,
      refundId: null,
      requestId: null,
      approvalStatus: null,
      approvalTerminal: false,
      error: null,
    };
  });

  return {
    ...intent,
    requests: nextRequests,
    outcome: {
      ...intent.outcome,
      status: summarizeReceiptsStatus(nextReceipts),
      receipts: nextReceipts,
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
      const keepPaused =
        existing?.status === "pending_provider" || existing?.status === "pending_approval";
      return {
        legId: leg.legId,
        label: leg.label,
        idempotencyKey: leg.idempotencyKey,
        status: keepPaused ? existing.status : "unknown",
        providerStatus: existing?.providerStatus ?? null,
        refundId: existing?.refundId ?? null,
        ...(existing?.refundIds ? { refundIds: existing.refundIds } : {}),
        ...(existing?.settlementLegs ? { settlementLegs: existing.settlementLegs } : {}),
        ...(existing?.expectedLegCount !== undefined ? { expectedLegCount: existing.expectedLegCount } : {}),
        ...(existing?.summaryExpectedLegCount !== undefined
          ? { summaryExpectedLegCount: existing.summaryExpectedLegCount }
          : {}),
        requestId: existing?.requestId ?? null,
        ...(existing?.approvalStatus !== undefined ? { approvalStatus: existing.approvalStatus } : {}),
        ...(existing?.approvalTerminal !== undefined ? { approvalTerminal: existing.approvalTerminal } : {}),
        amountMinor: leg.amountMinor,
        error: keepPaused ? existing.error : unknownText(leg.label.toLowerCase(), "lost"),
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
  checkRefundStatus?: (refundId: string) => Promise<"settled" | "pending_provider" | "pending" | "failed" | null>;
  checkRefundIdsStatus?: (refundIds: readonly string[], requestId?: string | null) => Promise<{
    status: "settled" | "pending_provider" | "pending" | "failed" | null;
    refunds?: readonly OrderRefundRef[];
    refundTransactions?: readonly OrderRefundTxRef[];
    refundPlans?: readonly OrderRefundPlanRef[];
  } | null>;
  checkApprovalStatus?: (requestId: string) => Promise<{
    approval: OrderApprovalRef | null;
    refunds?: readonly OrderRefundRef[];
    refundTransactions?: readonly OrderRefundTxRef[];
    refundPlans?: readonly OrderRefundPlanRef[];
  } | null>;
  onProgress?: (outcome: CoordinatedRefundOutcome) => void;
}): Promise<CoordinatedRefundOutcome> {
  const receipts: RefundLegReceipt[] = args.legs.map((leg) => {
    const existing = args.priorReceipts?.find(
      (r) => r.legId === leg.legId && r.idempotencyKey === leg.idempotencyKey,
    );
    if (existing?.status === "succeeded") return existing;
    const preservedStatus: RefundLegStatus =
      existing?.status === "pending_provider" || existing?.status === "pending_approval"
        ? existing.status
        : "pending";
    return {
      legId: leg.legId,
      label: leg.label,
      idempotencyKey: leg.idempotencyKey,
      status: preservedStatus,
      ...(existing?.providerStatus !== undefined ? { providerStatus: existing.providerStatus } : {}),
      refundId: existing?.refundId ?? null,
      ...(existing?.refundIds ? { refundIds: existing.refundIds } : {}),
      ...(existing?.settlementLegs ? { settlementLegs: existing.settlementLegs } : {}),
      ...(existing?.expectedLegCount !== undefined ? { expectedLegCount: existing.expectedLegCount } : {}),
      ...(existing?.summaryExpectedLegCount !== undefined
        ? { summaryExpectedLegCount: existing.summaryExpectedLegCount }
        : {}),
      requestId: existing?.requestId ?? null,
      ...(existing?.approvalStatus !== undefined ? { approvalStatus: existing.approvalStatus } : {}),
      ...(existing?.approvalTerminal !== undefined ? { approvalTerminal: existing.approvalTerminal } : {}),
      amountMinor: leg.amountMinor,
      error:
        preservedStatus === "pending_provider" || preservedStatus === "pending_approval"
          ? existing?.error ?? null
          : null,
      replacementCard: existing?.replacementCard ?? null,
    };
  });

  const emitProgressBeforeNextLeg = (idx: number) => {
    if (idx + 1 >= args.legs.length) return;
    const snapshot = receipts.map((r, rIdx) =>
      rIdx === idx + 1
        ? { ...r, status: "unknown" as const, error: unknownText(r.label.toLowerCase(), "lost") }
        : r,
    );
    args.onProgress?.({
      status: summarizeReceiptsStatus(snapshot),
      baseKey: args.baseKey,
      receipts: snapshot,
    });
  };

  for (let i = 0; i < args.legs.length; i += 1) {
    const leg = args.legs[i]!;
    const current = receipts[i]!;
    if (current.status === "succeeded") continue;

    const prior = args.priorReceipts?.find(
      (r) => r.legId === leg.legId && r.idempotencyKey === leg.idempotencyKey,
    );

    if (current.status === "pending_approval") {
      const checked =
        current.requestId && args.checkApprovalStatus
          ? await args.checkApprovalStatus(current.requestId).catch(() => null)
          : null;
      if (!checked || !checked.approval) {
        return {
          status: "pending_approval",
          baseKey: args.baseKey,
          receipts,
        };
      }
      const reconciled = reconcileApprovalReceipt(
        current,
        checked.approval,
        checked.refunds ?? [],
        checked.refundTransactions ?? [],
        checked.refundPlans ?? [],
      );
      receipts[i] = reconciled;
      if (reconciled.status === "succeeded") {
        emitProgressBeforeNextLeg(i);
        continue;
      }
      if (reconciled.status === "pending_approval") {
        return {
          status: "pending_approval",
          baseKey: args.baseKey,
          receipts,
        };
      }
      if (reconciled.status === "pending_provider") {
        return {
          status: "pending_provider",
          baseKey: args.baseKey,
          receipts,
        };
      }
      const anyPriorSucceeded = receipts.slice(0, i).some((r) => r.status === "succeeded");
      return {
        status: anyPriorSucceeded ? "partial_failure" : "stopped_at_first_leg",
        baseKey: args.baseKey,
        receipts,
      };
    }

    if (current.status === "pending_provider") {
      const idsToCheck = receiptRefundIds(current);
      const hasAttachedApproval = Boolean(
        current.requestId &&
        current.approvalStatus !== undefined &&
        current.approvalStatus !== null,
      );

      // Whenever an approval ID is attached to an unfinished provider step, always refresh approval
      // evidence before deciding settlement. On transient failure, fail closed (stay pending).
      if (hasAttachedApproval && current.requestId && args.checkApprovalStatus) {
        const checked = await args.checkApprovalStatus(current.requestId).catch(() => null);
        if (!checked || !checked.approval) {
          return {
            status: "pending_provider",
            baseKey: args.baseKey,
            receipts,
          };
        }
        const reconciled = reconcileApprovalReceipt(
          current,
          checked.approval,
          checked.refunds ?? [],
          checked.refundTransactions ?? [],
          checked.refundPlans ?? [],
        );
        receipts[i] = reconciled;
        if (reconciled.status === "succeeded") {
          emitProgressBeforeNextLeg(i);
          continue;
        }
        if (reconciled.status === "pending_approval") {
          return {
            status: "pending_approval",
            baseKey: args.baseKey,
            receipts,
          };
        }
        if (reconciled.status === "pending_provider") {
          return {
            status: "pending_provider",
            baseKey: args.baseKey,
            receipts,
          };
        }
        const anyPriorSucceeded = receipts.slice(0, i).some((r) => r.status === "succeeded");
        return {
          status: anyPriorSucceeded ? "partial_failure" : "stopped_at_first_leg",
          baseKey: args.baseKey,
          receipts,
        };
      }

      const persistedSummaryExpectedCount = positiveIntOrZero(current.summaryExpectedLegCount);
      const persistedExpectedCount = positiveIntOrZero(current.expectedLegCount);
      const initialExternalFloor =
        persistedSummaryExpectedCount > 0
          ? persistedSummaryExpectedCount
          : persistedExpectedCount;
      const effectiveIds = idsToCheck.length > 0 ? idsToCheck : current.requestId ? [current.requestId] : [];
      let checked: "settled" | "pending_provider" | "pending" | "failed" | null = null;
      let latestOrderRefunds: readonly OrderRefundRef[] | undefined;
      let latestRefundTxs: readonly OrderRefundTxRef[] | undefined;
      let latestPlan: OrderRefundPlanRef | null = null;
      let expandedIds = effectiveIds;
      let resolvedExpectedLegCount = initialExternalFloor;
      let resolvedSummaryExpectedLegCount = persistedSummaryExpectedCount;
      let resolvedLegs: RefundSettlementLeg[] | undefined;

      if (effectiveIds.length > 0 && args.checkRefundIdsStatus) {
        const res = await args.checkRefundIdsStatus(effectiveIds, current.requestId).catch(() => null);
        checked = res?.status ?? null;
        latestOrderRefunds = res?.refunds;
        latestRefundTxs = res?.refundTransactions;
        if (res?.refundPlans && current.requestId) {
          latestPlan = findRefundPlanForRequest(res.refundPlans, current.requestId);
        }

        if (latestOrderRefunds) {
          if (current.requestId) {
            const resolved = resolveApprovalRefundSettlement({
              requestId: current.requestId,
              orderRefunds: latestOrderRefunds,
              orderRefundTransactions: latestRefundTxs ?? [],
              knownRefundIds: idsToCheck,
              ...(current.settlementLegs ? { knownLegs: current.settlementLegs } : {}),
              refundPlan: latestPlan,
              ...(current.expectedLegCount !== undefined ? { expectedLegCount: current.expectedLegCount } : {}),
              ...(current.summaryExpectedLegCount !== undefined
                ? { summaryExpectedLegCount: current.summaryExpectedLegCount }
                : {}),
            });
            resolvedExpectedLegCount = resolved.expectedLegCount;
            resolvedSummaryExpectedLegCount = resolved.summaryExpectedLegCount;
            checked = resolved.aggregate;
            if (resolved.ids.length > 0) expandedIds = resolved.ids;
            if (resolved.legs.length > 0) resolvedLegs = resolved.legs;
          } else {
            const resolvedDirect = resolveDirectRefundSettlement({
              orderRefunds: latestOrderRefunds,
              knownRefundIds: idsToCheck,
              ...(current.settlementLegs ? { knownLegs: current.settlementLegs } : {}),
              ...(current.expectedLegCount !== undefined ? { expectedLegCount: current.expectedLegCount } : {}),
              ...(current.summaryExpectedLegCount !== undefined
                ? { summaryExpectedLegCount: current.summaryExpectedLegCount }
                : {}),
            });
            resolvedExpectedLegCount = resolvedDirect.expectedLegCount;
            resolvedSummaryExpectedLegCount = resolvedDirect.summaryExpectedLegCount;
            checked = resolvedDirect.aggregate;
            if (resolvedDirect.ids.length > 0) expandedIds = resolvedDirect.ids;
            resolvedLegs = resolvedDirect.legs;
          }
        } else {
          if (latestPlan) {
            const planIds = uniqueNonEmptyStrings([
              ...latestPlan.refundIds,
              ...(latestPlan.legs?.map((leg) => leg.refundId) ?? []),
            ]);
            const envelopeOnlyRequestId =
              planIds.length > 0 && current.requestId && !planIds.includes(current.requestId)
                ? current.requestId
                : null;
            if (planIds.length > 0) {
              expandedIds = uniqueNonEmptyStrings([
                ...idsToCheck.filter((id) => id !== envelopeOnlyRequestId),
                ...planIds,
              ]);
            }
          }
          const planIntroducedUncheckedId = expandedIds.some((id) => !effectiveIds.includes(id));
          if (
            checked === "settled" &&
            (planIntroducedUncheckedId || resolvedExpectedLegCount > expandedIds.length)
          ) {
            checked = "pending_provider";
          }
        }
      } else if (effectiveIds.length > 0 && args.checkRefundStatus) {
        const results = await Promise.all(
          effectiveIds.map((id) => args.checkRefundStatus!(id).catch(() => null)),
        );
        if (results.some((r) => r === "failed")) {
          checked = "failed";
        } else if (results.every((r) => r === "settled")) {
          checked = effectiveIds.length >= resolvedExpectedLegCount ? "settled" : "pending_provider";
        } else if (results.some((r) => r === "pending_provider" || r === "pending" || r === "settled")) {
          checked = "pending_provider";
        } else {
          checked = null;
        }
      }

      const nextLegs = resolvedLegs
        ?? (latestOrderRefunds
          ? refreshSettlementLegs(current.settlementLegs, latestOrderRefunds)
          : current.settlementLegs);
      const nextRefundIds = expandedIds.length > 0 ? expandedIds : current.refundIds;
      const primaryRefundId = nextRefundIds?.[0] ?? current.refundId;

      if (checked === "settled") {
        receipts[i] = {
          ...current,
          status: "succeeded",
          providerStatus: "succeeded",
          refundId: primaryRefundId,
          ...(nextRefundIds && nextRefundIds.length > 0 ? { refundIds: nextRefundIds } : {}),
          ...(nextLegs ? { settlementLegs: nextLegs } : {}),
          ...(resolvedExpectedLegCount > 0 ? { expectedLegCount: resolvedExpectedLegCount } : {}),
          ...(resolvedSummaryExpectedLegCount > 0
            ? { summaryExpectedLegCount: resolvedSummaryExpectedLegCount }
            : {}),
          error: null,
        };
        emitProgressBeforeNextLeg(i);
        continue;
      }
      if (checked === "failed") {
        receipts[i] = {
          ...current,
          status: "failed",
          providerStatus: "failed",
          refundId: primaryRefundId,
          ...(nextRefundIds && nextRefundIds.length > 0 ? { refundIds: nextRefundIds } : {}),
          ...(nextLegs ? { settlementLegs: nextLegs } : {}),
          ...(resolvedExpectedLegCount > 0 ? { expectedLegCount: resolvedExpectedLegCount } : {}),
          ...(resolvedSummaryExpectedLegCount > 0
            ? { summaryExpectedLegCount: resolvedSummaryExpectedLegCount }
            : {}),
          error: refundFailureMessage("failed"),
        };
        const anyPriorSucceeded = receipts.slice(0, i).some((r) => r.status === "succeeded");
        return {
          status: anyPriorSucceeded ? "partial_failure" : "stopped_at_first_leg",
          baseKey: args.baseKey,
          receipts,
        };
      }
      receipts[i] = {
        ...current,
        refundId: primaryRefundId,
        ...(nextRefundIds && nextRefundIds.length > 0 ? { refundIds: nextRefundIds } : {}),
        ...(nextLegs ? { settlementLegs: nextLegs } : {}),
        ...(resolvedExpectedLegCount > 0 ? { expectedLegCount: resolvedExpectedLegCount } : {}),
        ...(resolvedSummaryExpectedLegCount > 0
          ? { summaryExpectedLegCount: resolvedSummaryExpectedLegCount }
          : {}),
      };
      return {
        status: "pending_provider",
        baseKey: args.baseKey,
        receipts,
      };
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
      const mergedIds = uniqueNonEmptyStrings([...(classified.refundIds ?? []), ...(prior?.refundIds ?? [])]);
      const legsOut = classified.legs ?? prior?.settlementLegs;
      const summaryExpectedCount = positiveIntOrZero(prior?.summaryExpectedLegCount);
      const expectedCount =
        summaryExpectedCount > 0
          ? summaryExpectedCount
          : positiveIntOrZero(prior?.expectedLegCount);
      receipts[i] = {
        ...current,
        status: "succeeded",
        providerStatus: classified.providerStatus,
        refundId: classified.refundId ?? prior?.refundId ?? null,
        ...(mergedIds.length > 0 ? { refundIds: mergedIds } : {}),
        ...(legsOut ? { settlementLegs: legsOut } : {}),
        ...(expectedCount > 0 ? { expectedLegCount: expectedCount } : {}),
        ...(summaryExpectedCount > 0 ? { summaryExpectedLegCount: summaryExpectedCount } : {}),
        requestId: answer?.requestId ?? prior?.requestId ?? null,
        error: null,
        replacementCard,
      };
      emitProgressBeforeNextLeg(i);
      continue;
    }

    if (classified.kind === "pending_provider") {
      const mergedIds = uniqueNonEmptyStrings([...(classified.refundIds ?? []), ...(prior?.refundIds ?? [])]);
      const legsOut = classified.legs ?? prior?.settlementLegs;
      const summaryExpectedCount = positiveIntOrZero(prior?.summaryExpectedLegCount);
      const expectedCount =
        summaryExpectedCount > 0
          ? summaryExpectedCount
          : positiveIntOrZero(prior?.expectedLegCount);
      receipts[i] = {
        ...current,
        status: "pending_provider",
        providerStatus: classified.providerStatus,
        refundId: classified.refundId ?? prior?.refundId ?? null,
        ...(mergedIds.length > 0 ? { refundIds: mergedIds } : {}),
        ...(legsOut ? { settlementLegs: legsOut } : {}),
        ...(expectedCount > 0 ? { expectedLegCount: expectedCount } : {}),
        ...(summaryExpectedCount > 0 ? { summaryExpectedLegCount: summaryExpectedCount } : {}),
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
        approvalStatus: "pending",
        approvalTerminal: false,
        error: classified.reason,
        replacementCard,
      };
      return {
        status: "pending_approval",
        baseKey: args.baseKey,
        receipts,
      };
    }

    if (classified.kind === "failed") {
      const mergedIds = uniqueNonEmptyStrings([...(classified.refundIds ?? []), ...(prior?.refundIds ?? [])]);
      const legsOut = classified.legs ?? prior?.settlementLegs;
      receipts[i] = {
        ...current,
        status: "failed",
        providerStatus: classified.providerStatus,
        refundId: classified.refundId ?? prior?.refundId ?? null,
        ...(mergedIds.length > 0 ? { refundIds: mergedIds } : {}),
        ...(legsOut ? { settlementLegs: legsOut } : {}),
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
