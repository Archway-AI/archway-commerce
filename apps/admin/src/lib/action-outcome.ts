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
  /** `detail`: what the answer that settled nothing said (a sign-out's "Not signed in."), for the sentence only. */
  | { kind: "unknown"; why: UnknownWhy; detail?: string };

/**
 * `elsewhere`: an earlier try is still unknown and this answer did not come from the engine about that request (a 401, a proxy's 403 or 429).
 * `unnamed`: the engine itself refused the same request again and named no request, so it has none under the key (what was sent can no longer be made as
 * sent: the order moved on). Sending it again can never settle it; the merchant may start over (LOOPFIX5).
 */
export type UnknownWhy = "lost" | "server" | "running" | "base" | "mismatch" | "elsewhere" | "unnamed" | "provider_pending";

export type RefundPayloadInspection =
  | { kind: "settled"; refundId: string | null; providerStatus: string | null }
  | { kind: "pending_provider"; refundId: string | null; providerStatus: string }
  | { kind: "pending_approval"; requestId: string; reason: string; level?: number }
  | { kind: "failed"; refundId: string | null; providerStatus: string; message?: string }
  | { kind: "not_refund" };

const SETTLED_REFUND_STATUSES = new Set(["succeeded", "settled", "completed"]);
const FAILED_REFUND_STATUSES = new Set(["failed", "canceled", "cancelled", "refused", "declined", "rejected", "voided", "error"]);

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function classifyRefundStatusValue(
  rawStatus: unknown,
  refundId: string | null,
  record: Record<string, unknown>,
  refundRecord: Record<string, unknown> | null,
): Exclude<RefundPayloadInspection, { kind: "not_refund" }> {
  const normalized = typeof rawStatus === "string" ? rawStatus.trim().toLowerCase() : "unknown";
  if (SETTLED_REFUND_STATUSES.has(normalized)) {
    return { kind: "settled", refundId, providerStatus: normalized };
  }
  if (normalized === "pending_approval") {
    const requestId = nonEmptyString(record.requestId) ?? nonEmptyString(record.approvalId) ?? refundId ?? "";
    const reason = nonEmptyString(record.reason) ?? "Waiting for approval";
    const level = typeof record.level === "number" ? record.level : undefined;
    return { kind: "pending_approval", requestId, reason, ...(level !== undefined ? { level } : {}) };
  }
  if (FAILED_REFUND_STATUSES.has(normalized)) {
    const message =
      nonEmptyString(refundRecord?.failureReason) ??
      nonEmptyString(refundRecord?.error) ??
      nonEmptyString(record.error) ??
      nonEmptyString(record.message);
    return { kind: "failed", refundId, providerStatus: normalized, ...(message ? { message } : {}) };
  }
  return { kind: "pending_provider", refundId, providerStatus: normalized || "unknown" };
}

/**
 * Inspects a 2xx JSON body for refund settlement state or governance approval envelopes.
 * Real refund responses carry `refund.status` ("succeeded" | "pending" | "failed" | null).
 * Any non-settled refund status fails closed instead of being reported as settled.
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

  if (!refundRecord) return { kind: "not_refund" };

  const refundId = nonEmptyString(refundRecord.id) ?? nonEmptyString(record.id);
  if ("status" in refundRecord && refundRecord.status !== undefined) {
    return classifyRefundStatusValue(refundRecord.status, refundId, record, refundRecord);
  }
  if (typeof record.status === "string" && record.status.trim()) {
    return classifyRefundStatusValue(record.status, refundId, record, refundRecord);
  }
  return { kind: "pending_provider", refundId, providerStatus: "unknown" };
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
    default: return `We could not confirm whether ${what} went through. The page was reloaded to show the latest. If it is not there, press the button again: the same request is sent, so it cannot happen twice.`;
  }
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The page the merchant is on went stale: what to say, and that Reload is the way out. */
export const staleText = (noun: string) => `This ${noun} changed since you opened it.`;
