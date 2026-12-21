"use server";

// The shipping label cards' one door to the engine. Each call is a named operation (lib/shipping-labels.ts labelRequest), never a path from the
// browser, so the cards need no entry in the admin proxy's list of allowed prefixes. The answer is reduced to allowlisted views before it returns.
import { engineOrgFetch } from "../../../../lib/engine.ts";
import { SessionCheckUnavailable, getServerSession } from "../../../../lib/principal.ts";
import { labelOutcome, labelRequest, type LabelOp, type LabelOutcome } from "../../../../lib/shipping-labels.ts";

export async function shippingLabelAction(op: LabelOp): Promise<LabelOutcome> {
  let session;
  try {
    session = await getServerSession();
  } catch (error) {
    if (error instanceof SessionCheckUnavailable) return { kind: "error", message: error.message };
    throw error;
  }
  if (!session) return { kind: "error", message: "Your session ended. Sign in again." };
  const request = labelRequest(op);
  if ("problem" in request) return { kind: "error", message: request.problem };
  const res = await engineOrgFetch(session, request.path, {
    method: request.method,
    body: request.body,
    ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
  });
  return labelOutcome(op.kind, res);
}
