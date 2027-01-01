import type { BadgeTone } from "../../../../../components/ui.tsx";
import { formatMoney } from "../../../../../lib/format.ts";
import { interpretResponse, unknownOutcomeMessage, type SettingsWriteResult } from "../../../../../lib/settings-write.ts";

export type ReconciliationProvider = "paypal" | "braintree" | "stripe" | "adyen" | "nmi" | "authorizenet";
export type ReconciliationKind =
  | "confirm"
  | "capture"
  | "authorize"
  | "void"
  | "refund"
  | "refund_poll"
  | "external_refund"
  | "createSession";
export type ReconciliationState =
  | "reconciling"
  | "needs_manual_resolution"
  | "unknown"
  | "unsettled_confirmed"
  | "settled";
export type ReconciliationResolution = "confirm" | "refund_or_void" | "bind_candidate" | "mark_failed";

export type SettlementStage =
  | "unresolved_provider"
  | "provider_confirmed_awaiting_order"
  | "locally_settled";

export type ReconciliationCandidate = {
  id: string;
  status: string;
  amountMinor: string;
  currency: string;
  createdAt: string | null;
  correlationTag?: string | null | undefined;
};

export type ReconciliationItem = {
  operationId: string;
  provider: ReconciliationProvider;
  kind: ReconciliationKind | (string & {});
  state: ReconciliationState;
  reason: string;
  orderId: string | null;
  orderNumber: number | null;
  checkoutId: string | null;
  providerOperationId: string | null;
  amountMinor: string | null;
  currency: string | null;
  candidates: ReconciliationCandidate[];
  createdAt: string;
  updatedAt: string;
  settlementStatus?: SettlementStage | "awaiting_local_order" | "settled" | (string & {}) | null;
  providerConfirmed?: boolean | null;
  locallySettled?: boolean | null;
};

export type ReconciliationCounts = {
  total: number;
  reconciling: number;
  needsManualResolution: number;
  unknown: number;
  unsettledConfirmed?: number;
};

export type ReconciliationWorkerHealth = {
  oldestUnresolvedAt?: string | null;
  backlogCount?: number;
  lastSuccessAt?: string | null;
  status?: "healthy" | "degraded" | "stalled" | (string & {});
};

export type ReconciliationQueueResponse = {
  items: ReconciliationItem[];
  counts: ReconciliationCounts;
  workerHealth?: ReconciliationWorkerHealth | null;
  nextCursor?: string | null;
};

export type ResolveReconciliationRequest = {
  resolution: ReconciliationResolution;
  providerReferenceId?: string;
  reason: string;
};

export type ResolveReconciliationResponse = {
  ok: true;
  operationId: string;
  provider: ReconciliationProvider;
  resolution: ReconciliationResolution;
  state: string;
  providerReferenceId: string | null;
  resolvedBy: string;
  resolvedAt: string;
  checkoutReleased?: boolean;
};

export type ReconciliationFilters = {
  provider: "all" | ReconciliationProvider;
  state: "all" | ReconciliationState;
  kind: "all" | ReconciliationKind;
  query: string;
};

export const PROVIDER_LABELS: Record<ReconciliationProvider, string> = {
  paypal: "PayPal",
  braintree: "Braintree",
  stripe: "Stripe",
  adyen: "Adyen",
  nmi: "NMI",
  authorizenet: "Authorize.Net",
};

export const KIND_LABELS: Record<ReconciliationKind, string> = {
  confirm: "Payment confirmation",
  capture: "Capture",
  authorize: "Authorization",
  void: "Void",
  refund: "Refund",
  refund_poll: "Refund poll",
  external_refund: "External refund",
  createSession: "Session creation",
};

export function providerLabel(provider: string): string {
  return (PROVIDER_LABELS as Record<string, string | undefined>)[provider] ?? provider;
}

export function kindLabel(kind: string): string {
  return (KIND_LABELS as Record<string, string | undefined>)[kind] ?? kind;
}

export function formatReconciliationAmount(amountMinor: string | null, currency: string | null): string {
  if (amountMinor === null || amountMinor === "") return "—";
  if (!currency || currency.trim().length !== 3) return `${amountMinor} minor units`;
  return formatMoney(amountMinor, currency);
}

export const STATE_META: Record<ReconciliationState, { label: string; tone: BadgeTone }> = {
  needs_manual_resolution: { label: "Needs manual resolution", tone: "danger" },
  unknown: { label: "Outcome unknown", tone: "warning" },
  reconciling: { label: "Reconciling", tone: "info" },
  unsettled_confirmed: { label: "Provider confirmed · awaiting order", tone: "warning" },
  settled: { label: "Locally settled", tone: "success" },
};

export const SETTLEMENT_STAGE_META: Record<
  SettlementStage,
  { label: string; shortLabel: string; tone: BadgeTone; description: string }
> = {
  unresolved_provider: {
    label: "Unresolved at provider",
    shortLabel: "Unresolved provider operation",
    tone: "warning",
    description: "Provider outcome is not yet confirmed.",
  },
  provider_confirmed_awaiting_order: {
    label: "Provider confirmed · awaiting order",
    shortLabel: "Awaiting local order settlement",
    tone: "warning",
    description: "The provider confirmed funds, but no local order has settled yet.",
  },
  locally_settled: {
    label: "Locally settled order",
    shortLabel: "Locally settled order",
    tone: "success",
    description: "The local order is committed and settled.",
  },
};

/**
 * Classifies a queue item into one of three merchant-facing settlement stages:
 * `locally_settled` (the operation or order settled locally),
 * `provider_confirmed_awaiting_order` (the provider confirmed funds, awaiting local order settlement),
 * or `unresolved_provider` (the provider outcome is still unknown, reconciling, or needs manual resolution).
 */
export function settlementStageOf(item: ReconciliationItem): SettlementStage {
  if (
    item.state === "settled" ||
    item.settlementStatus === "locally_settled" ||
    item.settlementStatus === "settled" ||
    item.locallySettled === true
  ) {
    return "locally_settled";
  }

  if (
    item.state === "unsettled_confirmed" ||
    item.reason === "confirmed_checkout_unsettled" ||
    item.settlementStatus === "provider_confirmed_awaiting_order" ||
    item.settlementStatus === "awaiting_local_order" ||
    (item.providerConfirmed === true && !item.orderId) ||
    (item.orderId === null &&
      item.providerOperationId !== null &&
      (item.kind === "confirm" || item.kind === "capture") &&
      /after_capture|confirmed|unsettled/i.test(item.reason))
  ) {
    return "provider_confirmed_awaiting_order";
  }

  return "unresolved_provider";
}

export function isUnsettledConfirmedItem(item: ReconciliationItem): boolean {
  return (
    item.reason === "confirmed_checkout_unsettled" ||
    settlementStageOf(item) === "provider_confirmed_awaiting_order"
  );
}

export function isResolutionStillPending(res: ResolveReconciliationResponse): boolean {
  return res.state === "reconciling" || res.state === "needs_manual_resolution" || res.checkoutReleased === false;
}

export function applyPendingResolutionToItem(
  item: ReconciliationItem,
  res: ResolveReconciliationResponse,
): ReconciliationItem {
  const nextState: ReconciliationState =
    res.state === "needs_manual_resolution" ? "needs_manual_resolution" : "reconciling";
  const nextReason =
    res.checkoutReleased === false
      ? "checkout_release_failed"
      : res.resolution === "refund_or_void"
        ? "reconciled_refund_pending"
        : item.reason;
  return {
    ...item,
    state: nextState,
    reason: nextReason,
    providerOperationId: res.providerReferenceId ?? item.providerOperationId,
    updatedAt: res.resolvedAt || item.updatedAt,
  };
}

export function workerHealthTone(status?: string | null): BadgeTone {
  const normalized = (status ?? "").trim().toLowerCase();
  if (normalized === "healthy" || normalized === "ok") return "success";
  if (normalized === "degraded" || normalized === "lagging" || normalized === "warning") return "warning";
  if (normalized === "stalled" || normalized === "error" || normalized === "unhealthy") return "danger";
  return "neutral";
}

export type ResolutionOption = {
  value: ReconciliationResolution;
  label: string;
  description: string;
};

export const RESOLUTION_OPTIONS: readonly ResolutionOption[] = [
  {
    value: "bind_candidate",
    label: "Bind to provider candidate",
    description: "Link this pending operation to a verified PayPal, Braintree, or Stripe transaction ID.",
  },
  {
    value: "confirm",
    label: "Confirm operation",
    description: "Mark the operation confirmed after verifying settlement in the provider dashboard.",
  },
  {
    value: "refund_or_void",
    label: "Refund or void payment",
    description: "Reverse an ambiguous capture or authorization (for example, after a shipping address mismatch).",
  },
  {
    value: "mark_failed",
    label: "Mark as failed",
    description: "Close the operation as failed after verifying no funds moved at the provider.",
  },
];

export function defaultResolutionFor(item: ReconciliationItem): ReconciliationResolution {
  if (item.candidates.length > 0) return "bind_candidate";
  if (!["refund", "refund_poll", "external_refund"].includes(item.kind) && /address.*mismatch/i.test(item.reason)) {
    return "refund_or_void";
  }
  return "confirm";
}

export function filterReconciliationItems(
  items: readonly ReconciliationItem[],
  filters: ReconciliationFilters,
): ReconciliationItem[] {
  const needle = filters.query.trim().toLowerCase();
  return items.filter((item) => {
    if (filters.provider !== "all" && item.provider !== filters.provider) return false;
    if (filters.state !== "all") {
      if (filters.state === "unsettled_confirmed") {
        if (!isUnsettledConfirmedItem(item)) {
          return false;
        }
      } else if (item.state !== filters.state) {
        return false;
      }
    }
    if (filters.kind !== "all" && item.kind !== filters.kind) return false;
    if (!needle) return true;
    const haystacks = [
      item.operationId,
      item.reason,
      item.orderId ?? "",
      item.orderNumber !== null ? `#${item.orderNumber}` : "",
      item.orderNumber !== null ? String(item.orderNumber) : "",
      item.checkoutId ?? "",
      item.providerOperationId ?? "",
      ...item.candidates.flatMap((c) => [c.id, c.correlationTag ?? ""]),
    ];
    return haystacks.some((value) => value.toLowerCase().includes(needle));
  });
}

export function recomputeReconciliationCounts(items: readonly ReconciliationItem[]): ReconciliationCounts {
  let reconciling = 0;
  let needsManualResolution = 0;
  let unknown = 0;
  let unsettledConfirmed = 0;
  for (const item of items) {
    if (item.state === "reconciling") reconciling += 1;
    else if (item.state === "needs_manual_resolution") needsManualResolution += 1;
    else if (item.state === "unknown") unknown += 1;
    if (isUnsettledConfirmedItem(item)) unsettledConfirmed += 1;
  }
  return {
    total: items.length,
    reconciling,
    needsManualResolution,
    unknown,
    ...(unsettledConfirmed > 0 ? { unsettledConfirmed } : {}),
  };
}

export function decrementReconciliationCounts(
  counts: ReconciliationCounts,
  removed: ReconciliationItem | ReconciliationState,
): ReconciliationCounts {
  const removedState = typeof removed === "string" ? removed : removed.state;
  const wasUnsettledConfirmed =
    typeof removed === "string" ? removed === "unsettled_confirmed" : isUnsettledConfirmedItem(removed);
  const next: ReconciliationCounts = {
    total: Math.max(0, counts.total - 1),
    reconciling: removedState === "reconciling" ? Math.max(0, counts.reconciling - 1) : counts.reconciling,
    needsManualResolution:
      removedState === "needs_manual_resolution"
        ? Math.max(0, counts.needsManualResolution - 1)
        : counts.needsManualResolution,
    unknown: removedState === "unknown" ? Math.max(0, counts.unknown - 1) : counts.unknown,
    ...(counts.unsettledConfirmed !== undefined
      ? {
          unsettledConfirmed: wasUnsettledConfirmed
            ? Math.max(0, counts.unsettledConfirmed - 1)
            : counts.unsettledConfirmed,
        }
      : {}),
  };
  return next;
}

export function transitionReconciliationCounts(
  counts: ReconciliationCounts,
  before: ReconciliationItem,
  after: ReconciliationItem,
): ReconciliationCounts {
  const delta = (state: ReconciliationState) =>
    (after.state === state ? 1 : 0) - (before.state === state ? 1 : 0);
  const unsettledDelta =
    (isUnsettledConfirmedItem(after) ? 1 : 0) - (isUnsettledConfirmedItem(before) ? 1 : 0);
  return {
    total: counts.total,
    reconciling: Math.max(0, counts.reconciling + delta("reconciling")),
    needsManualResolution: Math.max(0, counts.needsManualResolution + delta("needs_manual_resolution")),
    unknown: Math.max(0, counts.unknown + delta("unknown")),
    ...(counts.unsettledConfirmed !== undefined
      ? { unsettledConfirmed: Math.max(0, counts.unsettledConfirmed + unsettledDelta) }
      : {}),
  };
}

const BACKEND_RECONCILIATION_STATES = new Set<string>([
  "reconciling",
  "needs_manual_resolution",
  "unknown",
]);

export function mergeReconciliationPages(
  existing: readonly ReconciliationItem[],
  incoming: readonly ReconciliationItem[],
): ReconciliationItem[] {
  const byId = new Map<string, number>();
  const merged: ReconciliationItem[] = [];
  for (const item of existing) {
    byId.set(item.operationId, merged.length);
    merged.push(item);
  }
  for (const item of incoming) {
    const idx = byId.get(item.operationId);
    if (idx !== undefined) {
      merged[idx] = item;
    } else {
      byId.set(item.operationId, merged.length);
      merged.push(item);
    }
  }
  return merged;
}

export async function fetchReconciliationPage(args: {
  cursor: string;
  provider?: "all" | ReconciliationProvider;
  state?: "all" | ReconciliationState;
}): Promise<{ ok: true; data: ReconciliationQueueResponse } | { ok: false; error: string }> {
  const params = new URLSearchParams();
  params.set("cursor", args.cursor);
  if (args.provider && args.provider !== "all") params.set("provider", args.provider);
  if (args.state && BACKEND_RECONCILIATION_STATES.has(args.state)) params.set("state", args.state);

  let res: Response;
  try {
    res = await fetch(`/api/admin/payments/reconciliation?${params.toString()}`, { method: "GET" });
  } catch {
    return { ok: false, error: "Could not load more payment operations. Check your connection and try again." };
  }

  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    const msg = typeof json?.error === "string" && json.error.trim()
      ? json.error.trim()
      : `Could not load more payment operations (${res.status}).`;
    return { ok: false, error: msg };
  }
  if (!json || !Array.isArray(json.items)) {
    return { ok: false, error: "The server returned an unexpected reconciliation page response." };
  }

  const items = json.items as ReconciliationItem[];
  const rawCounts = json.counts as ReconciliationCounts | undefined;
  const counts =
    rawCounts && typeof rawCounts.total === "number"
      ? rawCounts
      : recomputeReconciliationCounts(items);
  const nextCursor = typeof json.nextCursor === "string" && json.nextCursor.trim() ? json.nextCursor.trim() : null;
  const workerHealth =
    json.workerHealth && typeof json.workerHealth === "object" && !Array.isArray(json.workerHealth)
      ? (json.workerHealth as ReconciliationWorkerHealth)
      : undefined;

  return {
    ok: true,
    data: {
      items,
      counts,
      nextCursor,
      ...(workerHealth !== undefined ? { workerHealth } : {}),
    },
  };
}

function stableDigest(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(13, "0");
}

export function reconciliationIdempotencyKey(
  operationId: string,
  body: ResolveReconciliationRequest,
): string {
  const safeOp = operationId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
  const digest = stableDigest(JSON.stringify([operationId, body.resolution, body.providerReferenceId ?? "", body.reason]));
  return `recon-${safeOp}-${body.resolution}-${digest}`;
}

export type BuildResolutionResult =
  | { ok: true; body: ResolveReconciliationRequest; idempotencyKey: string }
  | { ok: false; error: string };

export function buildResolutionPayload(
  item: ReconciliationItem,
  draft: {
    resolution: ReconciliationResolution;
    providerReferenceId?: string | null | undefined;
    reason: string;
  },
): BuildResolutionResult {
  const reason = (draft.reason ?? "").trim();
  if (!reason) {
    return { ok: false, error: "Enter an audit reason explaining how this operation was verified." };
  }

  const providerReferenceId = (draft.providerReferenceId ?? "").trim();
  if (draft.resolution === "bind_candidate") {
    if (!providerReferenceId) {
      return {
        ok: false,
        error: item.candidates.length > 0
          ? "Select a matching provider candidate before binding."
          : "Enter the provider reference ID to bind to this operation.",
      };
    }
  }

  const body: ResolveReconciliationRequest = {
    resolution: draft.resolution,
    ...(providerReferenceId ? { providerReferenceId } : {}),
    reason,
  };
  return {
    ok: true,
    body,
    idempotencyKey: reconciliationIdempotencyKey(item.operationId, body),
  };
}

export async function resolveReconciliationOperation(
  operationId: string,
  body: ResolveReconciliationRequest,
  idempotencyKey: string,
): Promise<SettingsWriteResult<ResolveReconciliationResponse>> {
  let res: Response;
  try {
    res = await fetch(`/api/admin/payments/reconciliation/${encodeURIComponent(operationId)}/resolve`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": idempotencyKey,
      },
      body: JSON.stringify(body),
    });
  } catch {
    return { kind: "error", message: unknownOutcomeMessage(true), userErrors: [] };
  }
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (
    !json ||
    res.status >= 500 ||
    res.status === 408 ||
    (res.status === 409 && json.error === "in_progress") ||
    (res.status === 202 && json.status !== "pending_approval")
  ) {
    return { kind: "error", message: unknownOutcomeMessage(true), userErrors: [] };
  }
  return interpretResponse<ResolveReconciliationResponse>(res.status, json);
}
