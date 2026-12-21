"use server";

// The webhook screens' one door to the engine. Each call is a named operation (model.ts requestFor), never a path from the browser, so these
// screens need no entry in the admin proxy's list of allowed prefixes. A write that waits for approval, a stale version and a refusal each come back as a notice.
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import { SessionCheckUnavailable, getServerSession } from "../../../../../lib/principal.ts";
import { plainWebhookError, requestFor } from "./model.ts";
import type { WebhookOp } from "./model.ts";

export type WebhookNotice = { kind: "error"; message: string } | { kind: "pending" } | { kind: "conflict" };
export type WebhookActionResult<T = unknown> = { ok: true; data: T } | { ok: false; notice: WebhookNotice };

export async function webhookAction<T = unknown>(op: WebhookOp): Promise<WebhookActionResult<T>> {
  let session;
  try {
    session = await getServerSession();
  } catch (error) {
    if (error instanceof SessionCheckUnavailable) return { ok: false, notice: { kind: "error", message: error.message } };
    throw error;
  }
  if (!session) return { ok: false, notice: { kind: "error", message: "Your session ended. Sign in again." } };
  const request = requestFor(op);
  if ("problem" in request) return { ok: false, notice: { kind: "error", message: request.problem } };

  const res = await engineOrgFetch<T>(session, request.path, {
    method: request.method,
    ...(request.body !== undefined ? { body: request.body } : {}),
    ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
  });
  if (!res.ok) {
    if (res.status === 409 && /changed since/i.test(res.error)) return { ok: false, notice: { kind: "conflict" } };
    return { ok: false, notice: { kind: "error", message: plainWebhookError(res.status, res.error) } };
  }
  if (res.pendingApproval) return { ok: false, notice: { kind: "pending" } };
  return { ok: true, data: res.data };
}
