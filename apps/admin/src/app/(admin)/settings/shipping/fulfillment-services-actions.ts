"use server";

// The fulfillment services card's one door to the engine. Each call is a named operation (fulfillment-services-model.ts serviceRequest), never a path
// from the browser, so the card needs no entry in the admin proxy's list of allowed prefixes (as the webhook screens).
import type { SaveOutcome } from "../../../../components/settings-kit.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import { SessionCheckUnavailable, getServerSession } from "../../../../lib/principal.ts";
import { serviceOutcome, serviceRequest, type ServiceOp } from "./fulfillment-services-model.ts";

export async function fulfillmentServiceAction(op: ServiceOp): Promise<SaveOutcome> {
  let session;
  try {
    session = await getServerSession();
  } catch (error) {
    if (error instanceof SessionCheckUnavailable) return { kind: "error", message: error.message, fields: {} };
    throw error;
  }
  if (!session) return { kind: "error", message: "Your session ended. Sign in again.", fields: {} };
  // Settings are a person's screens: an agent key changes services through the engine's API, where governance decides.
  if (session.principal.role === "agent") return { kind: "error", message: "Agent credentials cannot change store settings.", fields: {} };
  const request = serviceRequest(op);
  if ("problem" in request) return { kind: "error", message: request.problem, fields: {} };
  const res = await engineOrgFetch(session, request.path, {
    method: request.method,
    ...(request.body !== undefined ? { body: request.body } : {}),
    ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
  });
  return serviceOutcome(res);
}
