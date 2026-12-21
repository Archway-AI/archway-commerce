// An owner ends a request that Base still holds, here (BASE0B, VBASE0 HIGH 1).
//
//   POST /approvals/:id/close  cm.approval.close  {reason}  -> 200 {requestId, action, previousStatus, status, outboxClosed}
//
// When this server no longer takes Base's decisions (ARCHWAY_GOVERNANCE=standalone), a request Base made and still holds is neither decided, run nor settled here:
// Base would wait for a person who has already been asked, or for an outcome nobody sends. Ending it in Base changes nothing here (a pending request is refreshed
// from Base only in base mode, an approved or outcome-unknown one only ever ends by a report), so the owner ends it here, once, and says why:
//   * a request that is pending, approved or outcome unknown becomes `closed`, with the reason as its outcome;
//   * the outcome that was queued for Base, if any, is marked `closed` (kept, never sent: Base is told nothing);
//   * a request that already ended here keeps its end and only its queued outcome is closed;
//   * a receipt (event `closed`) names who closed it, why, and what it was; the outbox queues `approvals/close`.
// Only the shop's owner may ask, and only in standalone mode: in base mode Base decides, and ending a request behind its back is exactly what this prevents.
import { randomUUIDv7 } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Hono } from "hono";
import { uuid, WriteError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import type { Write } from "../content/executors.ts";
import type { Tx } from "../db/client.ts";
import { govOutcomeOutbox, govRequests, outbox } from "../db/schema.ts";
import { credentialOf } from "./auth.ts";
import { appendReceipt, getRequest, isRunnable, requireRequest } from "./ledger.ts";
import { GovernanceError, principalIdOf } from "./port.ts";
import type { GovRequest, Params, RequestStatus } from "./port.ts";
import type { Executors, GovRuntime } from "./run.ts";

export const MAX_REASON = 500;

/** Reads a close request: a reason, 1 to 500 characters, and nothing else. */
export function closeInput(body: Record<string, unknown>): { reason: string } {
  const { reason, ...rest } = body;
  const extra = Object.keys(rest)[0];
  if (extra) throw new WriteError(400, `${extra} is not a field of a close request: say why in reason`);
  if (typeof reason !== "string" || !reason.trim() || reason.trim().length > MAX_REASON) throw new WriteError(400, `reason must be text of 1 to ${MAX_REASON} characters: say why Base's request is ended here`);
  return { reason: reason.trim() };
}

/** What closing would do to this request, or why it cannot be closed. Reads only. */
async function whatToClose(q: Tx | Parameters<typeof getRequest>[0], current: GovRequest | undefined) {
  if (!current) throw new WriteError(404, "no such request");
  if (current.baseRequestId === null) throw new WriteError(409, "this request was made here, not by Base, so Base holds nothing for it: reject it, or let it run");
  const open = current.status === "pending" || isRunnable(current.status);
  const queued = (await (q as Tx).select({ state: govOutcomeOutbox.state }).from(govOutcomeOutbox)
    .where(and(eq(govOutcomeOutbox.orgId, current.orgId), eq(govOutcomeOutbox.requestId, current.id), eq(govOutcomeOutbox.state, "pending")))).length > 0;
  if (!open && !queued) throw new WriteError(409, `the request is ${current.status} and no outcome is queued for Base: Base holds nothing for it`);
  return { open, queued };
}

export async function closeLocally(tx: Tx, orgId: string, requestId: string, by: { id: string; display: string }, reason: string, now: Date) {
  const current = await requireRequest(tx, orgId, requestId, true);
  const { open, queued } = await whatToClose(tx, current);
  const previousStatus: RequestStatus = current.status;
  const note = `closed locally by ${by.display}: ${reason}`;
  let status: RequestStatus = current.status;
  if (open) {
    status = "closed";
    const outcome = current.action === "cm.payment.refund" && current.executor === "base" ? { unknown: true, reason: note } : { ok: false, error: note };
    await tx.update(govRequests).set({ status, outcome, updatedAt: now }).where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, requestId)));
  }
  if (queued) {
    await tx.update(govOutcomeOutbox).set({ state: "closed", lastError: `closed locally: ${reason}`, updatedAt: now })
      .where(and(eq(govOutcomeOutbox.orgId, orgId), eq(govOutcomeOutbox.requestId, requestId), eq(govOutcomeOutbox.state, "pending")));
  }
  await appendReceipt(tx, {
    orgId, requestId, mode: "standalone", action: current.action, event: "closed", requester: current.requester, approverId: by.id, note: reason, paramsSha256: current.paramsSha256,
    detail: { reason, previousStatus, closedBy: by, executor: current.executor, baseRequestId: current.baseRequestId, outboxClosed: queued },
  });
  await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "approvals/close", payload: { request_id: requestId, action: current.action, previous_status: previousStatus, reason, outbox_closed: queued } });
  return { requestId, action: current.action, previousStatus, status, outboxClosed: queued };
}

const principal = (p: Params) => p.by as { id: string; display: string };

export const closeRequestExecutors = (write: Write): Executors => ({
  "cm.approval.close": write(200, (tx, org, p: Params) => closeLocally(tx, org, uuid(p.requestId, "requestId"), principal(p), p.reason as string, new Date())),
});

export function assertCloseMode(mode: GovRuntime["gov"]["mode"]): void {
  if (mode !== "standalone") throw new GovernanceError(409, "close_in_base", "this server takes its decisions from Base, so it does not end Base's requests behind its back: end it in Base");
}

export function registerCloseRequestRoute(app: Hono, kit: AdminKit, rt: GovRuntime): void {
  app.post(`${kit.org}/approvals/:id/close`, kit.write("cm.approval.close", async (orgId, body, c) => {
    const { actor } = credentialOf(c);
    if (actor.kind !== "person" || actor.role !== "owner") throw new GovernanceError(403, "owner_only", "only an owner can end a request that Base holds");
    assertCloseMode(rt.gov.mode);
    const requestId = kit.id(c, "id");
    const { reason } = closeInput(body);
    await whatToClose(kit.db, await getRequest(kit.db, orgId, requestId));
    return { requestId, reason, by: { id: principalIdOf(actor), display: actor.display } };
  }));
}
