import type {
  AbandonedCheckoutEmailStatus,
  AbandonedCheckoutRecoveredVia,
  AbandonedCheckoutRecoveryStatus,
} from "./engine-types.ts";

export type BadgeTone = "neutral" | "warning" | "success" | "info" | "critical";

export function recoveryStatusMeta(
  status: AbandonedCheckoutRecoveryStatus,
  via?: AbandonedCheckoutRecoveredVia | null,
): { label: string; tone: BadgeTone; detail?: string } {
  if (status === "recovered") {
    const detail = via === "payment_recovery"
      ? "Recovered from Stripe payment"
      : via === "reminder"
        ? "Recovered after reminder email"
        : via === "subsequent_order"
          ? "Recovered by subsequent order"
          : undefined;
    return { label: "Recovered", tone: "success", ...(detail ? { detail } : {}) };
  }
  return { label: "Not recovered", tone: "warning" };
}

export function emailStatusMeta(status: AbandonedCheckoutEmailStatus): { label: string; tone: BadgeTone } {
  switch (status) {
    case "sent":
      return { label: "Sent", tone: "success" };
    case "scheduled":
      return { label: "Scheduled", tone: "info" };
    case "failed":
      return { label: "Delivery failed", tone: "critical" };
    default:
      return { label: "Not sent", tone: "neutral" };
  }
}

export function checkoutStatusMeta(status: "open" | "expired" | "completed"): { label: string; tone: BadgeTone } {
  switch (status) {
    case "open":
      return { label: "Open", tone: "info" };
    case "completed":
      return { label: "Completed", tone: "success" };
    default:
      return { label: "Expired", tone: "neutral" };
  }
}

export function canRecoverCheckoutRole(
  principal: { role: string; kind?: string },
): { allowed: true } | { allowed: false; reason: string } {
  if (principal.kind === "agent" || (principal.role !== "owner" && principal.role !== "staff")) {
    return { allowed: false, reason: "Only an owner or staff member can recover a checkout order from admin." };
  }
  return { allowed: true };
}

export type RecoveryFeedback =
  | { kind: "success"; message: string; orderNumber: number }
  | { kind: "info"; message: string; orderNumber: number }
  | { kind: "approval"; message: string; approvalId?: string }
  | { kind: "error"; message: string };

export function presentRecoveryResult(status: number, body: Record<string, unknown> | null): RecoveryFeedback {
  if (status === 202) {
    const approvalId = typeof body?.requestId === "string"
      ? body.requestId
      : typeof body?.id === "string"
        ? body.id
        : undefined;
    return {
      kind: "approval",
      message: "Recovery request sent for approval.",
      ...(approvalId ? { approvalId } : {}),
    };
  }
  if (status === 403) {
    return { kind: "error", message: "You do not have permission to recover this checkout." };
  }
  if (status >= 200 && status < 300 && body) {
    const order = (body.order && typeof body.order === "object" ? body.order : null) as { number?: number } | null;
    const orderNumber = typeof order?.number === "number" ? order.number : 0;
    const outcome = body.outcome;
    if (outcome === "created") {
      return { kind: "success", message: `Recovered paid session and created Order #${orderNumber}.`, orderNumber };
    }
    if (outcome === "settled") {
      return { kind: "success", message: `Settled pending payment on Order #${orderNumber}.`, orderNumber };
    }
    if (outcome === "already_ordered") {
      return { kind: "info", message: `Already recovered as Order #${orderNumber}. No duplicate order was created.`, orderNumber };
    }
  }
  const errorText = typeof body?.error === "string" && body.error.trim()
    ? body.error
    : "Could not recover this checkout right now.";
  return { kind: "error", message: errorText };
}

/**
 * The idempotency key of one press of "Recover order from payment". It is made when the button is pressed and kept only while the engine's
 * answer is unknown (the request never answered, or the engine says it is still running), so retrying that press cannot run it twice. Any
 * other answer drops it, and the next press is a new request that asks Stripe again. One order per checkout comes from the engine (an
 * existing order answers already_ordered), not from the key.
 */
export type RecoveryAttempt = { current: string | null };

export async function sendRecovery(
  checkoutId: string,
  attempt: RecoveryAttempt,
  send: typeof fetch = fetch,
): Promise<RecoveryFeedback> {
  attempt.current ??= crypto.randomUUID();
  let res: Response;
  try {
    res = await send(`/api/admin/checkouts/${encodeURIComponent(checkoutId)}/recover`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": attempt.current },
      body: "{}",
    });
  } catch {
    return { kind: "error", message: "Could not reach the Commerce engine to check payment recovery. Press the button again to retry this attempt." };
  }
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (res.status === 409 && body?.error === "in_progress") {
    return { kind: "error", message: "This recovery attempt is still running. Press the button again in a moment to see its result." };
  }
  attempt.current = null;
  return presentRecoveryResult(res.status, body);
}

export function buildRecoveryCartUrl(
  primaryDomain: string | null | undefined,
  checkoutNumber?: string | null,
): string | null {
  const host = (primaryDomain ?? "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  if (!host) return null;
  const num = (checkoutNumber ?? "").trim();
  return num ? `https://${host}/cart?recovery=${encodeURIComponent(num)}` : `https://${host}/cart`;
}
