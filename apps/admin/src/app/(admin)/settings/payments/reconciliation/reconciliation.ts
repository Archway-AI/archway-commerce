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
export type ReconciliationState = "reconciling" | "needs_manual_resolution" | "unknown";
export type ReconciliationResolution = "confirm" | "refund_or_void" | "bind_candidate" | "mark_failed";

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
};

export type ReconciliationCounts = {
  total: number;
  reconciling: number;
  needsManualResolution: number;
  unknown: number;
};

export type ReconciliationQueueResponse = {
  items: ReconciliationItem[];
  counts: ReconciliationCounts;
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
};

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
    if (filters.state !== "all" && item.state !== filters.state) return false;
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
  for (const item of items) {
    if (item.state === "reconciling") reconciling += 1;
    else if (item.state === "needs_manual_resolution") needsManualResolution += 1;
    else if (item.state === "unknown") unknown += 1;
  }
  return { total: items.length, reconciling, needsManualResolution, unknown };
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
