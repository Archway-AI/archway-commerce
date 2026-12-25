"use server";

// The shipping profiles and saved packages cards' one door to the engine. Each call is a named operation (shipping-profiles-model.ts profileRequest,
// saved-packages-model.ts packageRequest), never a path from the browser, so these cards need no entry in the admin proxy's list of allowed prefixes.
import type { SaveOutcome } from "../../../../components/settings-kit.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import { SessionCheckUnavailable, getServerSession } from "../../../../lib/principal.ts";
import { packageOutcome, packageRequest, type PackageOp } from "./saved-packages-model.ts";
import { UUID, profileOutcome, profileRequest, type CatalogRequest, type ProfileOp } from "./shipping-profiles-model.ts";

const fail = (message: string): SaveOutcome => ({ kind: "error", message, fields: {} });

async function writableSession() {
  try {
    const session = await getServerSession();
    if (!session) return { problem: "Your session ended. Sign in again." };
    // Settings are a person's screens: an agent key changes shipping through the engine's API, where governance decides.
    if (session.principal.role === "agent") return { problem: "Agent credentials cannot change store settings." };
    return { session };
  } catch (error) {
    if (error instanceof SessionCheckUnavailable) return { problem: error.message };
    throw error;
  }
}

async function send(request: CatalogRequest | { problem: string }, outcome: typeof profileOutcome): Promise<SaveOutcome> {
  if ("problem" in request) return fail(request.problem);
  const gate = await writableSession();
  if (!gate.session) return fail(gate.problem);
  const res = await engineOrgFetch(gate.session, request.path, {
    method: request.method,
    ...(request.body !== undefined ? { body: request.body } : {}),
    ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
  });
  return outcome(res);
}

export async function shippingProfileAction(op: ProfileOp): Promise<SaveOutcome> {
  return send(profileRequest(op), profileOutcome);
}

export async function savedPackageAction(op: PackageOp): Promise<SaveOutcome> {
  return send(packageRequest(op), packageOutcome);
}

/** The product ids a profile holds now, for the assignment dialog. */
export async function shippingProfileProductIds(id: string): Promise<{ ok: true; productIds: string[] } | { ok: false; message: string }> {
  if (!UUID.test(id)) return { ok: false, message: "Unknown shipping profile." };
  const gate = await writableSession();
  if (!gate.session) return { ok: false, message: gate.problem };
  const res = await engineOrgFetch<{ shippingProfile?: { productIds?: unknown } }>(gate.session, `/shipping-profiles/${id}`);
  const ids = res.ok ? res.data?.shippingProfile?.productIds : undefined;
  if (!Array.isArray(ids)) return { ok: false, message: "The products could not be loaded. Reload the page." };
  return { ok: true, productIds: ids.filter((p): p is string => typeof p === "string") };
}
