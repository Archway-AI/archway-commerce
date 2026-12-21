// Pure start/resume/discard lifecycle helpers for staged Order Edit drafts.
import type { CalculatedOrder } from "./engine-types.ts";
import type { AdminApiResult } from "./product-save.ts";

export type OrderEditApiCaller = <T>(
  path: string,
  init?: { method?: string; body?: unknown; idempotencyKey?: string },
) => Promise<AdminApiResult<T>>;

export type OrderEditDraftState =
  | { status: "checking" }
  | { status: "started"; session: CalculatedOrder }
  | { status: "resumed"; session: CalculatedOrder }
  | { status: "pending"; requestId: string; reason: string }
  | { status: "error"; message: string };

export type DiscardEditResult =
  | { kind: "ok" }
  | { kind: "pending"; requestId: string; reason: string }
  | { kind: "error"; message: string };

/** Checks for an existing open edit draft; resumes it if present, otherwise creates a new one. */
export async function openOrResumeOrderEdit(
  api: OrderEditApiCaller,
  orderId: string,
): Promise<OrderEditDraftState> {
  const open = await api<{ calculatedOrders?: CalculatedOrder[] }>(`/orders/${orderId}/edit-sessions`, { method: "GET" });
  const existing = open.ok && Array.isArray(open.data?.calculatedOrders) ? open.data.calculatedOrders[0] : undefined;
  if (existing) {
    return { status: "resumed", session: existing };
  }
  const created = await api<{ calculatedOrder?: CalculatedOrder }>(`/orders/${orderId}/edit-sessions`, {
    method: "POST",
    body: { by: "staff" },
    idempotencyKey: `ui-edit-begin-${orderId}-${Date.now()}-${Math.random()}`,
  });
  if (created.pending) {
    return { status: "pending", requestId: created.pending.requestId, reason: created.pending.reason };
  }
  if (!created.ok || !created.data?.calculatedOrder) {
    return { status: "error", message: created.error ?? "Could not start order edit draft." };
  }
  return { status: "started", session: created.data.calculatedOrder };
}

/** Explicitly deletes an open edit draft; callers must only leave the page on `kind === "ok"`. */
export async function discardOrderEdit(
  api: OrderEditApiCaller,
  sessionId: string,
): Promise<DiscardEditResult> {
  const res = await api(`/edit-sessions/${sessionId}/discard`, {
    method: "POST",
    body: {},
    idempotencyKey: `ui-edit-discard-${sessionId}-${Date.now()}-${Math.random()}`,
  });
  if (res.pending) {
    return { kind: "pending", requestId: res.pending.requestId, reason: res.pending.reason };
  }
  if (!res.ok) {
    return { kind: "error", message: res.error ?? "Could not discard this edit draft." };
  }
  return { kind: "ok" };
}

/** Staff-facing draft status banner text differentiating a newly started draft from a resumed draft. */
export function draftStatusCopy(status: OrderEditDraftState["status"]): { heading: string; detail: string } | null {
  if (status === "checking") {
    return {
      heading: "Checking for an open edit draft…",
      detail: "Loading any unfinished edit for this order.",
    };
  }
  if (status === "started") {
    return {
      heading: "Edit draft started",
      detail: "Changes save to this draft as you make them. Going back keeps the draft open to resume later; click Discard to delete it.",
    };
  }
  if (status === "resumed") {
    return {
      heading: "Resumed open edit draft",
      detail: "An unfinished edit draft for this order was reopened. Going back keeps the draft open; click Discard to delete it.",
    };
  }
  return null;
}

/** What the Discard confirmation says. A resumed draft may be another staff member's unfinished work, so it names who started it. */
export function discardConfirmCopy(status: OrderEditDraftState["status"], startedBy: string | null | undefined): string {
  const who = startedBy?.trim();
  if (status === "resumed") {
    return `This deletes the unfinished edit draft${who ? ` started by ${who}` : ""} and every change staged in it. It may be another staff member's work. This can't be undone.`;
  }
  return "This deletes this edit draft and every change staged in it. This can't be undone.";
}
