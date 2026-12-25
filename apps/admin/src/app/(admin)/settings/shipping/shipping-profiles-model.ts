// Pure logic for the custom shipping profiles card: what the engine answers with (src/fulfillment/profiles.ts profileView), the requests each operation
// becomes, and how an answer reads. Saved packages share the request and answer types. No React, fetch or next/* here, so a test can run all of it.
import type { SaveOutcome } from "../../../../components/settings-kit.tsx";
import type { EngineAnswer } from "./fulfillment-services-model.ts";

export type ProfileRecord = { id: string; name: string; isDefault: boolean; version: number; zoneCount: number; productCount?: number };
export type ProfilesResponse = { shippingProfiles: ProfileRecord[] };
export type ProfileView = { id: string; name: string; isDefault: boolean; version: number; zoneCount: number; productCount: number };

export const toProfileView = (r: ProfileRecord): ProfileView => ({
  id: String(r.id), name: String(r.name), isDefault: r.isDefault === true, version: Number(r.version), zoneCount: Number(r.zoneCount), productCount: Number(r.productCount ?? 0),
});

export const PROFILE_NAME_MAX = 120;
/** The most products one assignment names (src/fulfillment/profiles.ts MAX_PROFILE_PRODUCTS). */
export const MAX_PROFILE_PRODUCTS = 1000;

export function profileNameProblem(raw: string): string | null {
  const name = raw.trim();
  if (!name) return "Enter a name.";
  if (name.length > PROFILE_NAME_MAX) return `Use at most ${PROFILE_NAME_MAX} characters.`;
  return null;
}

export type CatalogRequest = { method: "POST" | "PATCH" | "PUT" | "DELETE"; path: string; body?: unknown; idempotencyKey?: string };

export type ProfileOp =
  | { kind: "create"; name: string; idempotencyKey: string }
  | { kind: "rename"; profile: ProfileView; name: string }
  | { kind: "delete"; profile: ProfileView }
  | { kind: "set_products"; id: string; productIds: string[] };

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The one place an operation becomes an engine request. Checks the input again: a server action can be called with anything. */
export function profileRequest(op: ProfileOp): CatalogRequest | { problem: string } {
  if (op.kind === "create") {
    const problem = profileNameProblem(op.name);
    return problem ? { problem } : { method: "POST", path: "/shipping-profiles", body: { name: op.name.trim() }, idempotencyKey: op.idempotencyKey };
  }
  if (op.kind === "set_products") {
    if (!UUID.test(op.id)) return { problem: "Unknown shipping profile." };
    if (!op.productIds.every((id) => UUID.test(id))) return { problem: "Unknown product." };
    const productIds = [...new Set(op.productIds)];
    if (productIds.length > MAX_PROFILE_PRODUCTS) return { problem: `Choose at most ${MAX_PROFILE_PRODUCTS} products.` };
    return { method: "PUT", path: `/shipping-profiles/${op.id}/products`, body: { productIds } };
  }
  const { profile } = op;
  if (!UUID.test(profile.id)) return { problem: "Unknown shipping profile." };
  if (profile.isDefault) return { problem: "The general profile cannot be changed here." };
  const path = `/shipping-profiles/${profile.id}`;
  if (op.kind === "delete") return { method: "DELETE", path, body: { expectedVersion: profile.version } };
  const problem = profileNameProblem(op.name);
  if (problem) return { problem };
  const name = op.name.trim();
  if (name === profile.name) return { problem: "Nothing changed." };
  return { method: "PATCH", path, body: { name, expectedVersion: profile.version } };
}

/** What the engine's answer means for a card: a stale version is a conflict, a field error lands on its field. */
export function catalogOutcome(res: EngineAnswer, noun: string): SaveOutcome {
  if (res.ok) return res.pendingApproval ? { kind: "approval", requestId: res.pendingApproval.requestId } : { kind: "saved" };
  if (res.status === 409 && /version/i.test(res.error)) return { kind: "conflict" };
  const fields: Record<string, string> = {};
  for (const e of res.userErrors ?? []) {
    const key = e.field?.[e.field.length - 1];
    if (key) fields[key] ??= e.message;
  }
  return { kind: "error", message: plainCatalogError(res.status, res.userErrors?.[0]?.message ?? res.error, noun), fields };
}

export function plainCatalogError(status: number, message: string, noun: string): string {
  if (status === 401) return "Your session ended. Sign in again.";
  if (status === 403) return `Your role cannot change ${noun}s. Ask a store owner.`;
  if (status === 404) return `This ${noun} no longer exists. Reload the page.`;
  if (status >= 500) return "The store did not confirm the change, and it may have been saved. Reload the page to check before you try again.";
  return message || `That change was not saved (${status}).`;
}

export const profileOutcome = (res: EngineAnswer): SaveOutcome => catalogOutcome(res, "shipping profile");
