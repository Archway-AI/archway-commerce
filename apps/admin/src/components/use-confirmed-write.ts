"use client";

import { useRef } from "react";
import { classify } from "../lib/action-outcome.ts";
import { heldSlot, redactedFingerprint } from "../lib/held-request.ts";
import { callAdminApi } from "./governed-notice.tsx";

import type { ApprovalDetailResponse } from "../lib/engine-types.ts";

const checking = new Set<string>();

type Reply<T> = Awaited<ReturnType<typeof callAdminApi<T>>> & {
  notSent?: string;
  pending: { requestId: string; reason: string; notSent?: string } | null;
};

// Uncertain sends stay in the editor. Pending approvals follow the store and principal
// across pages, without keeping the form or the engine response in session storage.
export function useConfirmedWrite({ allowNoContent = false } = {}) {
  const requests = useRef(new Map<string, { key: string; sending: boolean }>());
  return async function write<T>(path: string, options: { method: string; body?: unknown }): Promise<Reply<T>> {
    const slotOfWrite = () => heldSlot(`confirmed:${options.method}:${path}`);
    const slot = slotOfWrite();
    const signature = JSON.stringify([slot.id, options.body]);
    const fingerprint = redactedFingerprint(signature);
    let pending = slot.get();
    const previous = requests.current.get(signature);
    const unknown: Reply<T> = { ok: false, status: 0, data: null, pending: null, requestId: null,
      error: "The request may have gone through. Retry the same request to check." };
    const stopped = (message: string): Reply<T> => ({ ...unknown, status: 409, error: message, notSent: message });
    if (previous?.sending || checking.has(slot.id)) return stopped("A request is still being checked. This change was not sent. Try again.");
    if (pending) {
      const unread = stopped("Could not check the earlier approval. This change was not sent. Try again.");
      if (!pending.requestId) return unread;
      checking.add(slot.id);
      try {
        const result = await callAdminApi<ApprovalDetailResponse>(`/approvals/${encodeURIComponent(pending.requestId)}`, {
          method: "GET", signal: AbortSignal.timeout(15000),
        });
        const approval = result.data?.approval;
        if (slotOfWrite().id !== slot.id || slot.get()?.key !== pending.key) return unread;
        if (result.status === 404) {
          slot.set(null);
          pending = null;
        } else if (!result.ok || !approval || approval.id !== pending.requestId) {
          return unread;
        } else switch (approval.status) {
          case "executed": case "rejected": case "expired": case "failed": case "closed":
            slot.set(null);
            pending = null;
            break;
          case "pending": case "approved": case "outcome_unknown":
            if (pending.fingerprint !== fingerprint) {
              const reason = "An earlier request is still waiting. This change was not sent. Try again after that request finishes.";
              return { ...stopped(reason), pending: { requestId: approval.id, reason, notSent: reason } };
            }
            break;
          default:
            return unread;
        }
      } catch {
        return unread;
      } finally {
        checking.delete(slot.id);
      }
    }
    const request = previous ?? { key: pending?.key ?? crypto.randomUUID(), sending: false };
    requests.current.set(signature, request);
    request.sending = true;
    checking.add(slot.id);
    try {
      const reply = await callAdminApi<T>(path, { ...options, idempotencyKey: request.key, signal: AbortSignal.timeout(60000) });
      if (reply.pending) {
        slot.set({ key: request.key, fingerprint, locked: false, startedAt: Date.now(), requestId: reply.pending.requestId });
      } else {
        if (!reply.data && reply.status >= 400 && reply.status < 500 && reply.status !== 408 && !previous && !pending) {
          requests.current.delete(signature);
          return { ...reply, error: `The request was refused (${reply.status}).` };
        }
        if (reply.status === 408 || reply.status === 202 || (!reply.data && !(allowNoContent && reply.status === 204))) return unknown;
        const outcome = classify(reply, pending ?? (previous ? {} : null));
        if (outcome.kind === "unknown") return unknown;
        if (outcome.kind === "refused") reply.error = outcome.message;
        if (pending) slot.set(null);
      }
      requests.current.delete(signature);
      return reply;
    } catch {
      return unknown;
    } finally {
      // An unresolved replay already has its key in the shared slot. A local
      // copy would outlive a decision made on another page.
      if (pending) requests.current.delete(signature);
      checking.delete(slot.id);
      request.sending = false;
    }
  };
}
