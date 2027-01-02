// What an admin write came to, as the merchant needs to hear it. One model for every governed action in the admin: Refund, Returns, Cancel, Hold,
// Comments, the draft's Mark as paid, Complete and payment link, the order-level Mark as paid, and the edit commit.
//
// An answer is one of three things, never a fourth:
//   done     the engine did it.
//   refused  the engine definitely did not do it (a 4xx that is not "still running"). The merchant can change the request and send it again.
//   unknown  the engine may or may not have done it: the browser lost the answer, the engine said 5xx, it said it is still running the request,
//            or the answer was not the engine's answer about that request at all (a sign-out, a proxy's 429).
//
// THE PREMISE THIS FILE USED TO ASSUME, AND NO LONGER DOES (LOOPFIX4). Rounds 1 to 3 treated the Idempotency-Key as living as long as the form that sent
// it: a ref in the form, a hook in the dialog. Every review found a way to end the form's life with the outcome still open (close the dialog, reload,
// sign out and in, open a second tab), and each time the key was on the losing side and the merchant's next press made a second refund. An unknown
// outcome is a fact about the ORDER: "a refund of this amount may have been made". The key follows that intention (lib/held-request.ts holds it,
// outside the form, in sessionStorage) and is let go only when the engine answers about that request: done, or a refusal that names it.
// Until then the same request is sent again (lesson 37), and the screen says the outcome could not be confirmed (lessons 2 and 8).
// Pure on purpose: a table test pins every sentence.

/** The shape `callAdminApi` returns. `null` stands for a call that threw: the browser never got an answer. */
export type Answer = {
  ok: boolean;
  status: number;
  data: unknown;
  pending: { requestId: string; reason: string; level?: number } | null;
  error: string | null;
  /** The governance request the engine named in its answer (`x-governance-request`). */
  requestId?: string | null;
};

export type Outcome =
  | { kind: "done" }
  /** Held for an approver. The request exists; the same key finds it again. */
  | { kind: "pending"; pending: NonNullable<Answer["pending"]> }
  /** The record changed since the page was read (a version check failed). Reload, then send again. */
  | { kind: "stale" }
  | { kind: "refused"; message: string }
  /** `detail`: what the answer that settled nothing said (a sign-out's "Not signed in."), for the sentence only. `ended`: the engine's request is over, so its key cannot settle it. */
  | { kind: "unknown"; why: UnknownWhy; detail?: string; ended?: true };

/**
 * `elsewhere`: an earlier try is still unknown and this answer did not come from the engine about that request (a 401, a proxy's 403 or 429).
 * `unnamed`: the engine itself refused the same request again and named no request, so it has none under the key (what was sent can no longer be made as
 * sent: the order moved on). Sending it again can never settle it; the merchant may start over (LOOPFIX5).
 */
export type UnknownWhy = "lost" | "server" | "running" | "base" | "mismatch" | "elsewhere" | "unnamed" | "provider_pending";

export type RefundSettlementLeg = {
  refundId: string;
  provider: string;
  status: string;
  amountMinor: string;
};

export type OrderApprovalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "executed"
  | "failed"
  | "expired"
  | "outcome_unknown"
  | "closed";

export type OrderApprovalRef = {
  id: string;
  action: string;
  status: OrderApprovalStatus;
  level?: number;
  reason: string;
  decisionNote?: string | null;
  decidedAt?: string | null;
  params: Record<string, unknown>;
  outcome?: { ok: true; detail?: unknown; summary?: Record<string, unknown> } | { ok: false; error: string } | { unknown: true; reason: string } | null;
  createdAt?: string;
  expiresAt?: string;
};

export function matchesOrderRefundApproval(
  approval: Pick<OrderApprovalRef, "action" | "params">,
  orderId: string,
  orderNumber: number,
  legacyId?: string | null,
): boolean {
  if (approval.action !== "cm.payment.refund") return false;
  const params = approval.params ?? {};
  const idOrNumber = typeof params.idOrNumber === "string" ? params.idOrNumber.trim() : "";
  const paramOrderId = typeof params.orderId === "string" ? params.orderId.trim() : "";
  const orderGid = legacyId ? `gid://shopify/Order/${legacyId}` : null;
  const candidates = [idOrNumber, paramOrderId].filter(Boolean);
  return candidates.some(
    (ref) =>
      ref === orderId ||
      ref === String(orderNumber) ||
      (legacyId ? ref === legacyId : false) ||
      (orderGid ? ref === orderGid : false),
  );
}

export function filterOrderRefundApprovals(
  approvals: readonly OrderApprovalRef[],
  orderId: string,
  orderNumber: number,
  legacyId?: string | null,
): OrderApprovalRef[] {
  return approvals
    .filter((a) => matchesOrderRefundApproval(a, orderId, orderNumber, legacyId))
    .sort((a, b) => Date.parse(b.createdAt ?? "") - Date.parse(a.createdAt ?? ""));
}

export type RefundPayloadInspection =
  | { kind: "settled"; refundId: string | null; providerStatus: string | null; refundIds?: string[]; legs?: RefundSettlementLeg[] }
  | { kind: "pending_provider"; refundId: string | null; providerStatus: string; refundIds?: string[]; legs?: RefundSettlementLeg[] }
  | { kind: "pending_approval"; requestId: string; reason: string; level?: number }
  | { kind: "failed"; refundId: string | null; providerStatus: string; message?: string; refundIds?: string[]; legs?: RefundSettlementLeg[] }
  | { kind: "uncertain"; refundId: string | null; providerStatus: string; detail: string; refundIds?: string[]; legs?: RefundSettlementLeg[] }
  | { kind: "not_refund" };

const SETTLED_REFUND_STATUSES = new Set(["succeeded", "settled", "completed"]);
const FAILED_REFUND_STATUSES = new Set(["failed", "canceled", "cancelled", "refused", "declined", "rejected", "voided", "error"]);

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

type ParsedLegsDetail = {
  provided: boolean;
  legs: RefundSettlementLeg[];
  hasInvalidEntry: boolean;
  hasDuplicateId: boolean;
  nonArray: boolean;
};

function parseRefundSettlementLegsDetailed(raw: unknown): ParsedLegsDetail {
  if (raw === undefined || raw === null) {
    return { provided: false, legs: [], hasInvalidEntry: false, hasDuplicateId: false, nonArray: false };
  }
  if (!Array.isArray(raw)) {
    return { provided: true, legs: [], hasInvalidEntry: true, hasDuplicateId: false, nonArray: true };
  }
  const legs: RefundSettlementLeg[] = [];
  const seenIds = new Set<string>();
  let hasInvalidEntry = false;
  let hasDuplicateId = false;

  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      hasInvalidEntry = true;
      continue;
    }
    const rec = item as Record<string, unknown>;
    const refundId = nonEmptyString(rec.refundId);
    const provider = nonEmptyString(rec.provider);
    const status = nonEmptyString(rec.status);
    const amountMinor =
      typeof rec.amountMinor === "string" && rec.amountMinor.trim()
        ? rec.amountMinor.trim()
        : typeof rec.amountMinor === "number" && Number.isFinite(rec.amountMinor)
          ? String(rec.amountMinor)
          : null;
    if (!refundId || !provider || !status || amountMinor === null) {
      hasInvalidEntry = true;
      continue;
    }
    if (seenIds.has(refundId)) {
      hasDuplicateId = true;
      continue;
    }
    seenIds.add(refundId);
    legs.push({ refundId, provider, status, amountMinor });
  }
  return { provided: true, legs, hasInvalidEntry, hasDuplicateId, nonArray: false };
}

type ParsedIdsDetail = {
  provided: boolean;
  ids: string[];
  hasInvalidEntry: boolean;
  hasDuplicateId: boolean;
  nonArray: boolean;
};

function parseRefundIdListDetailed(raw: unknown): ParsedIdsDetail {
  if (raw === undefined || raw === null) {
    return { provided: false, ids: [], hasInvalidEntry: false, hasDuplicateId: false, nonArray: false };
  }
  if (!Array.isArray(raw)) {
    return { provided: true, ids: [], hasInvalidEntry: true, hasDuplicateId: false, nonArray: true };
  }
  const ids: string[] = [];
  let hasInvalidEntry = false;
  let hasDuplicateId = false;
  for (const item of raw) {
    const id = nonEmptyString(item);
    if (!id) {
      hasInvalidEntry = true;
      continue;
    }
    if (ids.includes(id)) {
      hasDuplicateId = true;
      continue;
    }
    ids.push(id);
  }
  return { provided: true, ids, hasInvalidEntry, hasDuplicateId, nonArray: false };
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((id) => setA.has(id));
}

function sameLegs(a: readonly RefundSettlementLeg[], b: readonly RefundSettlementLeg[]): boolean {
  if (a.length !== b.length) return false;
  const byId = new Map(a.map((leg) => [leg.refundId, leg.status.trim().toLowerCase()]));
  return b.every((leg) => byId.get(leg.refundId) === leg.status.trim().toLowerCase());
}

function collectRefundIds(
  rawIds: readonly string[],
  legs: readonly RefundSettlementLeg[],
): string[] {
  if (rawIds.length === 0 && legs.length === 0) return [];
  const ids: string[] = [];
  for (const id of [...rawIds, ...legs.map((l) => l.refundId)]) {
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

function classifyRefundStatusValue(
  rawStatus: unknown,
  refundId: string | null,
  record: Record<string, unknown>,
  refundRecord: Record<string, unknown> | null,
  refundIds: string[],
  legs: RefundSettlementLeg[],
  integrity: {
    declaredIds: readonly string[];
    legsProvided: boolean;
    idsProvided: boolean;
    inconsistentReason: string | null;
  },
): Exclude<RefundPayloadInspection, { kind: "not_refund" }> {
  const extra = {
    ...(refundIds.length > 0 ? { refundIds } : {}),
    ...(legs.length > 0 ? { legs } : {}),
  };

  const normalized = typeof rawStatus === "string" && rawStatus.trim() ? rawStatus.trim().toLowerCase() : null;
  if (normalized === "pending_approval") {
    const requestId = nonEmptyString(record.requestId) ?? nonEmptyString(record.approvalId) ?? refundId ?? "";
    const reason = nonEmptyString(record.reason) ?? "Waiting for approval";
    const level = typeof record.level === "number" ? record.level : undefined;
    return { kind: "pending_approval", requestId, reason, ...(level !== undefined ? { level } : {}) };
  }

  if (integrity.inconsistentReason) {
    return {
      kind: "uncertain",
      refundId,
      providerStatus: "inconsistent",
      detail: integrity.inconsistentReason,
      ...extra,
    };
  }

  const legById = new Map(legs.map((leg) => [leg.refundId, leg]));
  const missingDeclaredIds =
    integrity.declaredIds.length > 0
      ? integrity.legsProvided
        ? integrity.declaredIds.filter((id) => !legById.has(id))
        : integrity.declaredIds.filter((id) => id !== refundId)
      : [];
  const extraLegIds =
    integrity.declaredIds.length > 0
      ? legs.filter((leg) => !integrity.declaredIds.includes(leg.refundId)).map((leg) => leg.refundId)
      : [];

  if (extraLegIds.length > 0) {
    return {
      kind: "uncertain",
      refundId,
      providerStatus: "inconsistent",
      detail: "Refund payload included settlement legs that do not match the declared refundIds.",
      ...extra,
    };
  }

  if (integrity.legsProvided && legs.length === 0 && (integrity.declaredIds.length > 0 || (normalized !== null && SETTLED_REFUND_STATUSES.has(normalized)))) {
    return {
      kind: "uncertain",
      refundId,
      providerStatus: "incomplete_legs",
      detail: "Refund payload returned an empty legs array without settled leg evidence.",
      ...extra,
    };
  }

  if (integrity.idsProvided && integrity.declaredIds.length === 0 && normalized !== null && SETTLED_REFUND_STATUSES.has(normalized)) {
    return {
      kind: "uncertain",
      refundId,
      providerStatus: "incomplete_legs",
      detail: "Refund payload declared an empty refundIds array alongside a settled status.",
      ...extra,
    };
  }

  if (missingDeclaredIds.length > 0) {
    if (normalized === null || SETTLED_REFUND_STATUSES.has(normalized)) {
      return {
        kind: "uncertain",
        refundId,
        providerStatus: "incomplete_legs",
        detail: "Refund payload is missing settlement legs for one or more declared refundIds.",
        ...extra,
      };
    }
    const failedLeg = legs.find((l) => FAILED_REFUND_STATUSES.has(l.status.trim().toLowerCase()));
    if (failedLeg || FAILED_REFUND_STATUSES.has(normalized)) {
      const failedStatus = failedLeg ? failedLeg.status.trim().toLowerCase() : normalized;
      const message =
        nonEmptyString(refundRecord?.failureReason) ??
        nonEmptyString(refundRecord?.error) ??
        nonEmptyString(record.error) ??
        nonEmptyString(record.message);
      return { kind: "failed", refundId, providerStatus: failedStatus, ...(message ? { message } : {}), ...extra };
    }
    return { kind: "pending_provider", refundId, providerStatus: normalized, ...extra };
  }

  if (legs.length > 0) {
    const failedLeg = legs.find((l) => FAILED_REFUND_STATUSES.has(l.status.trim().toLowerCase()));
    if (failedLeg) {
      const failedStatus = failedLeg.status.trim().toLowerCase();
      const message =
        nonEmptyString(refundRecord?.failureReason) ??
        nonEmptyString(refundRecord?.error) ??
        nonEmptyString(record.error) ??
        nonEmptyString(record.message);
      return { kind: "failed", refundId, providerStatus: failedStatus, ...(message ? { message } : {}), ...extra };
    }
    const pendingLeg = legs.find((l) => !SETTLED_REFUND_STATUSES.has(l.status.trim().toLowerCase()));
    if (pendingLeg) {
      const pendingStatus = pendingLeg.status.trim().toLowerCase() || "pending";
      return { kind: "pending_provider", refundId, providerStatus: pendingStatus, ...extra };
    }
  }

  if (normalized !== null && SETTLED_REFUND_STATUSES.has(normalized)) {
    return { kind: "settled", refundId, providerStatus: normalized, ...extra };
  }
  if (normalized !== null && FAILED_REFUND_STATUSES.has(normalized)) {
    const message =
      nonEmptyString(refundRecord?.failureReason) ??
      nonEmptyString(refundRecord?.error) ??
      nonEmptyString(record.error) ??
      nonEmptyString(record.message);
    return { kind: "failed", refundId, providerStatus: normalized, ...(message ? { message } : {}), ...extra };
  }
  return { kind: "pending_provider", refundId, providerStatus: normalized ?? "unknown", ...extra };
}

/**
 * Inspects a 2xx JSON body for refund settlement state or governance approval envelopes.
 * Real refund responses carry `refund.status` ("succeeded" | "pending" | "failed" | null)
 * and may include multi-leg `refundIds` and `legs`. Any missing, duplicate, contradictory,
 * or non-settled leg or status fails closed.
 */
export function inspectRefundPayload(data: unknown): RefundPayloadInspection {
  if (!data || typeof data !== "object" || Array.isArray(data)) return { kind: "not_refund" };
  const record = data as Record<string, unknown>;
  const rawRefund = record.refund;
  const refundRecord =
    rawRefund && typeof rawRefund === "object" && !Array.isArray(rawRefund)
      ? (rawRefund as Record<string, unknown>)
      : null;

  if (record.status === "pending_approval" || (nonEmptyString(record.approvalId) && !refundRecord)) {
    const requestId = nonEmptyString(record.requestId) ?? nonEmptyString(record.approvalId) ?? "";
    const reason = nonEmptyString(record.reason) ?? "Waiting for approval";
    const level = typeof record.level === "number" ? record.level : undefined;
    return { kind: "pending_approval", requestId, reason, ...(level !== undefined ? { level } : {}) };
  }

  const refundLegsInfo = parseRefundSettlementLegsDetailed(refundRecord?.legs);
  const topLegsInfo = parseRefundSettlementLegsDetailed(record.legs);
  const legsInfo = refundLegsInfo.provided ? refundLegsInfo : topLegsInfo;

  const refundIdsInfo = parseRefundIdListDetailed(refundRecord?.refundIds);
  const topIdsInfo = parseRefundIdListDetailed(record.refundIds);
  const idsInfo = refundIdsInfo.provided ? refundIdsInfo : topIdsInfo;

  if (!refundRecord && !legsInfo.provided && !idsInfo.provided) return { kind: "not_refund" };

  const legs = legsInfo.legs;
  const rawIds = idsInfo.ids;
  const refundId = nonEmptyString(refundRecord?.id) ?? nonEmptyString(record.id) ?? rawIds[0] ?? legs[0]?.refundId ?? null;
  const refundIds = collectRefundIds(rawIds, legs);

  let inconsistentReason: string | null = null;
  if (refundLegsInfo.nonArray || topLegsInfo.nonArray) {
    inconsistentReason = "Refund payload included a non-array legs field.";
  } else if (refundIdsInfo.nonArray || topIdsInfo.nonArray) {
    inconsistentReason = "Refund payload included a non-array refundIds field.";
  } else if (refundLegsInfo.hasDuplicateId || topLegsInfo.hasDuplicateId) {
    inconsistentReason = "Refund payload contained duplicate refund leg IDs.";
  } else if (refundLegsInfo.hasInvalidEntry || topLegsInfo.hasInvalidEntry) {
    inconsistentReason = "Refund payload contained an incomplete or blank refund leg entry.";
  } else if (refundIdsInfo.hasDuplicateId || topIdsInfo.hasDuplicateId) {
    inconsistentReason = "Refund payload contained duplicate entries in refundIds.";
  } else if (refundIdsInfo.hasInvalidEntry || topIdsInfo.hasInvalidEntry) {
    inconsistentReason = "Refund payload contained a blank or invalid entry in refundIds.";
  } else if (refundLegsInfo.provided && topLegsInfo.provided && !sameLegs(refundLegsInfo.legs, topLegsInfo.legs)) {
    inconsistentReason = "Refund payload had conflicting legs lists between refund and envelope.";
  } else if (refundIdsInfo.provided && topIdsInfo.provided && !sameStringSet(refundIdsInfo.ids, topIdsInfo.ids)) {
    inconsistentReason = "Refund payload had conflicting refundIds lists between refund and envelope.";
  } else if (
    refundRecord &&
    typeof refundRecord.status === "string" &&
    refundRecord.status.trim() &&
    typeof record.status === "string" &&
    record.status.trim() &&
    refundRecord.status.trim().toLowerCase() !== record.status.trim().toLowerCase()
  ) {
    inconsistentReason = "Refund payload had conflicting top-level and refund status values.";
  }

  const integrity = {
    declaredIds: rawIds,
    legsProvided: legsInfo.provided,
    idsProvided: idsInfo.provided,
    inconsistentReason,
  };

  if (refundRecord && "status" in refundRecord && refundRecord.status !== undefined) {
    return classifyRefundStatusValue(refundRecord.status, refundId, record, refundRecord, refundIds, legs, integrity);
  }
  if (typeof record.status === "string" && record.status.trim()) {
    return classifyRefundStatusValue(record.status, refundId, record, refundRecord, refundIds, legs, integrity);
  }
  if (inconsistentReason) {
    return {
      kind: "uncertain",
      refundId,
      providerStatus: "inconsistent",
      detail: inconsistentReason,
      ...(refundIds.length > 0 ? { refundIds } : {}),
      ...(legs.length > 0 ? { legs } : {}),
    };
  }
  if (legs.length > 0) {
    const allSettled = legs.every((l) => SETTLED_REFUND_STATUSES.has(l.status.trim().toLowerCase()));
    return classifyRefundStatusValue(
      allSettled ? "succeeded" : "pending",
      refundId,
      record,
      refundRecord,
      refundIds,
      legs,
      integrity,
    );
  }
  return {
    kind: "pending_provider",
    refundId,
    providerStatus: "unknown",
    ...(refundIds.length > 0 ? { refundIds } : {}),
  };
}

/** One full stop at the end, never two: engine messages arrive with and without one. */
export function sentence(text: string): string {
  const t = text.trim();
  return /[.!?]$/.test(t) ? t : `${t}.`;
}

const codeOf = (a: Answer): string | undefined => {
  const code = (a.data as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
};

/** The engine's word for a refusal or a still-running request, from `error` (a code such as `in_progress`) or `code` (a governance code). */
const wordOf = (a: Answer): string => (codeOf(a) ?? a.error ?? "").trim();

const STALE = /^Version conflict\b/;

/** Merchant text for engine refusals that arrive as a bare code, never as a sentence. Keyed by the code. */
const REFUSALS: Record<string, string> = {
  request_failed: "The engine could not complete that request. Reload the order to see where it stands before you try again.",
  request_rejected: "An approver rejected this request.",
  request_expired: "This request expired before it ran. Start it again.",
  request_closed: "This request was closed without running.",
  shared_token_refused: "This sign-in cannot make changes. Sign in with your own staff key.",
};

/** What a definite refusal says. Engine sentences pass through (they are written for people); a bare code never reaches the screen. */
export function refusalText(a: Pick<Answer, "error" | "status" | "data">): string {
  const code = codeOf({ ...a, ok: false, pending: null });
  const error = (a.error ?? "").trim();
  const known = (code && REFUSALS[code]) || REFUSALS[error];
  if (known) return known;
  if (!error || (!/\s/.test(error) && /^[a-z][a-z0-9_]*\.?$/i.test(error))) return "That did not go through. Reload the page and try again.";
  return sentence(error);
}

/**
 * What an earlier try of this same action left open: the facts a later answer is judged against. `requestId` is the governance request that try
 * named, when an answer of it ever did (a 5xx or a "still running" carries it; a lost answer does not).
 */
export type OpenTry = { requestId?: string | null };

/** The engine's answer about the request a key names carries that request's id; a proxy's, a gateway's and the front door's never do. */
/**
 * A refusal only the engine writes: its own 4xx bodies carry `userErrors` beside `error` (src/admin/input.ts, refusalBody). The front door's answers (a 401, a
 * 403, a 429, a path or body it refused itself) never do, and a 401, 403 or 429 is never read as the engine's, whatever its body says.
 */
const engineRefused = (a: Answer) =>
  a.status >= 400 && a.status < 500 && a.status !== 401 && a.status !== 403 && a.status !== 429 && Array.isArray((a.data as { userErrors?: unknown } | null)?.userErrors);

const namesRequest = (a: Answer, open: OpenTry) => Boolean(a.requestId) && (!open.requestId || a.requestId === open.requestId);

/**
 * What happened, from the browser's side. A null answer is a call that threw (network drop, abort, timeout).
 * `open`: an earlier try of this action is still unknown. Then a definite refusal counts only when the engine's answer names the request:
 * a 401, 403 or 429 from the front door, or any 4xx from a proxy, says nothing about the earlier try, so it settles nothing and the key stays (LOOPFIX4).
 */
export function classify(answer: Answer | null, open: OpenTry | null = null): Outcome {
  if (answer === null) return { kind: "unknown", why: "lost" };
  if (answer.pending) return { kind: "pending", pending: answer.pending };
  if (answer.ok) {
    const refundState = inspectRefundPayload(answer.data);
    if (refundState.kind === "pending_approval") {
      return {
        kind: "pending",
        pending: {
          requestId: refundState.requestId,
          reason: refundState.reason,
          ...(refundState.level !== undefined ? { level: refundState.level } : {}),
        },
      };
    }
    if (refundState.kind === "pending_provider") {
      return { kind: "unknown", why: "provider_pending", detail: refundState.providerStatus };
    }
    if (refundState.kind === "uncertain") {
      return { kind: "unknown", why: "server", detail: refundState.detail };
    }
    if (refundState.kind === "failed") {
      const msg = refundState.message
        ? sentence(refundState.message)
        : `The payment provider reported that the refund ${refundState.providerStatus === "failed" ? "failed" : `was ${refundState.providerStatus.replace(/_/g, " ")}`}.`;
      return { kind: "refused", message: msg };
    }
    return { kind: "done" };
  }
  const word = wordOf(answer);
  if (answer.status >= 500) return { kind: "unknown", why: "server" };
  if (answer.status === 409 && word === "in_progress") return { kind: "unknown", why: "running" };
  // Base runs the money: the request is with Base and Commerce did not run it, so this tab cannot say it happened or did not.
  if (answer.status === 409 && word === "executed_by_base") return { kind: "unknown", why: "base" };
  // The key was used for other parameters: an earlier try of this action is still open. Never read that as a refusal that frees the key.
  if (answer.status === 409 && word === "idempotency_conflict") return { kind: "unknown", why: "mismatch" };
  if (open && !namesRequest(answer, open)) {
    const said = (answer.error ?? "").trim();
    const detail = /\s/.test(said) ? { detail: sentence(said) } : {};
    return { kind: "unknown", why: engineRefused(answer) ? "unnamed" : "elsewhere", ...detail };
  }
  if (answer.status === 409 && STALE.test(answer.error ?? "")) return { kind: "stale" };
  return { kind: "refused", message: refusalText(answer) };
}

/** Keep the key through every answer that leaves the outcome open; replace it after a definite one (and after done, so a deliberate second action is a new request). */
export const keyAfter = (o: Outcome): "keep" | "replace" => (o.kind === "unknown" || o.kind === "pending" ? "keep" : "replace");

/** The merchant's clock for "sent at": the time of day, in their own locale. */
export const atTime = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

/** While an outcome is unknown, the request that is sent again must be the same request. A changed form is a different action and waits for the first to be settled. */
export const notSentText = (startedAt: number) =>
  `Your earlier request could not be confirmed, so this one was not sent. Set the form back to what you sent at ${atTime(startedAt)} and press the button: the same request is sent, so it cannot happen twice.`;

/** The same, for a held request that sending again can never settle (the engine refused it, or it is with Base): the other way out is named. */
export const notSentOrStartOverText = (startedAt: number) => `${notSentText(startedAt)} Or press Start over to make a new request instead.`;

/** The earlier try's details are no longer on screen (a sign-out took them out of storage) and the merchant sent something else, which is not sent. */
export const forgottenText = (startedAt: number) =>
  `Your earlier request, sent at ${atTime(startedAt)}, could not be confirmed, and what you changed is not the same request, so it was not sent. If you do not remember what you sent, look at this order's refunds and payments on this page. Then press Start over to make a new request.`;

/** What a screen says when it opens (a dialog opened again, a page reloaded) and finds an earlier try of its action still unknown. `what` as in `unknownText`. */
export const resumedText = (what: string, startedAt: number) =>
  `An earlier try of ${what}, sent at ${atTime(startedAt)}, could not be confirmed. If the page does not show it, press the button again with the same details: the same request is sent, so it cannot happen twice.`;

/** The sentence for an unknown outcome. `what` names the action ("the refund"); the screen has already been re-read (except for `elsewhere`, which says nothing new about the order). */
export function unknownText(what: string, why: UnknownWhy, detail?: string): string {
  switch (why) {
    case "running": return `${cap(what)} is still being recorded. The page was reloaded to show the latest. If it is not there yet, wait a moment and press the button again: the same request is sent, so it cannot happen twice.`;
    case "base": return `${cap(what)} is run by Base, and its result has not come back. The page was reloaded to show the latest.`;
    case "unnamed": return `${sentence(detail || "The engine refused that request")} The engine has no record of ${what} from your earlier try. Press Start over to make a new request.`;
    case "mismatch": return `We could not confirm an earlier try of ${what}. Reload the page to see what happened before you start again.`;
    case "elsewhere": return `${sentence(detail || "That did not go through")} That was not the engine's answer about ${what}, so we still could not confirm whether it went through. If you were signed out, sign in again. Then press the button again: the same request is sent, so it cannot happen twice.`;
    case "provider_pending": {
      const stateLabel = detail ? detail.replace(/_/g, " ") : "pending";
      return `${cap(what)} was submitted to the payment provider (${stateLabel}) and has not settled yet. The page was reloaded to show the latest. Check Payment reconciliation or wait for provider settlement before taking further action.`;
    }
    default: return `${detail ? `${sentence(detail)} ` : ""}We could not confirm whether ${what} went through. The page was reloaded to show the latest. If it is not there, press the button again: the same request is sent, so it cannot happen twice.`;
  }
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The page the merchant is on went stale: what to say, and that Reload is the way out. */
export const staleText = (noun: string) => `This ${noun} changed since you opened it.`;
