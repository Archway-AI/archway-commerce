// Minting and revoking keys over HTTP, for owners only (the people who already list keys with GET /keys and grant scopes in key-scopes.ts).
//   POST /keys             cm.key.mint    {kind: person|agent, display, role?: owner|staff, onBehalfOf?, expiresAt?}  -> 201 {id, kind, role, display, ..., key}
//   POST /keys/:id/revoke  cm.key.revoke                                                                              -> 200 {id, revoked: n}
// The secret is the answer's `once`: the caller who ran the action gets `key` in the response and nothing else ever holds it. The database keeps
// its sha256, the stored request and its receipts keep the key's id and display name. A replay of a stored mint answers without `key`.
// A key cannot revoke itself or any other key of its own person: an owner must not lock their own door; another owner's key does that.
import { randomUUIDv7 } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { Hono } from "hono";
import { uuid, WriteError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import type { Write } from "../content/executors.ts";
import type { Tx } from "../db/client.ts";
import { govKeys, outbox } from "../db/schema.ts";
import { credentialOf } from "./auth.ts";
import { createKey, KeyError } from "./keys.ts";
import { GovernanceError, principalIdOf } from "./port.ts";
import type { Params } from "./port.ts";
import type { Executors } from "./run.ts";

const requireOwner = (c: Parameters<typeof credentialOf>[0], what: string) => {
  const { actor } = credentialOf(c);
  if (actor.kind !== "person" || actor.role !== "owner") throw new GovernanceError(403, "owner_only", `only an owner can ${what}`);
  return actor;
};

export type MintPlan = { kind: "person" | "agent"; display: string; role?: "owner" | "staff"; onBehalfOf?: string; expiresAt?: string };

/** Reads a mint request; every mistake is a 400 that names the field. */
export function mintInput(body: Record<string, unknown>): MintPlan {
  const { kind, display, role, onBehalfOf, expiresAt, ...rest } = body;
  const extra = Object.keys(rest)[0];
  if (extra) throw new WriteError(400, `${extra} is not a field of a key`);
  if (kind !== "person" && kind !== "agent") throw new WriteError(400, "kind must be person or agent");
  if (typeof display !== "string" || !display.trim() || display.trim().length > 200) throw new WriteError(400, "display must be text of 1 to 200 characters");
  const plan: MintPlan = { kind, display: display.trim() };
  if (kind === "person") {
    if (role !== "owner" && role !== "staff") throw new WriteError(400, "role must be owner or staff for a person's key");
    if (onBehalfOf !== undefined) throw new WriteError(400, "a person acts for no one: onBehalfOf is for an agent key");
    plan.role = role;
  } else {
    if (role !== undefined) throw new WriteError(400, "an agent key has no role of its own");
    plan.onBehalfOf = uuid(onBehalfOf, "onBehalfOf");
  }
  if (expiresAt !== undefined && expiresAt !== null) {
    if (typeof expiresAt !== "string" || Number.isNaN(Date.parse(expiresAt))) throw new WriteError(400, "expiresAt must be an ISO 8601 date and time");
    if (new Date(expiresAt) <= new Date()) throw new WriteError(400, "expiresAt is in the past");
    plan.expiresAt = new Date(expiresAt).toISOString();
  }
  return plan;
}

async function mint(tx: Tx, orgId: string, plan: MintPlan) {
  try {
    const made = await createKey(tx, { orgId, kind: plan.kind, display: plan.display, role: plan.role, onBehalfOf: plan.onBehalfOf, expiresAt: plan.expiresAt ? new Date(plan.expiresAt) : undefined });
    await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "keys/mint", payload: { key_id: made.id, kind: plan.kind, role: plan.kind === "agent" ? "agent" : plan.role, display: plan.display, on_behalf_of: plan.onBehalfOf ?? null, expires_at: plan.expiresAt ?? null } });
    return made;
  } catch (error) {
    if (error instanceof KeyError) throw new WriteError(400, error.message);
    throw error;
  }
}

/** Revokes the key and the agent keys that act for it. A key already revoked is left as it is (the same end state). */
export async function revoke(tx: Tx, orgId: string, keyId: string, requesterPrincipal: string) {
  const [key] = await tx.select().from(govKeys).where(and(eq(govKeys.orgId, orgId), eq(govKeys.id, keyId))).for("update");
  if (!key) throw new WriteError(404, "Key not found");
  if (key.principalId === requesterPrincipal) throw new WriteError(409, "this key belongs to the person asking: another owner has to revoke it, so nobody locks themselves out");
  if (key.revokedAt) return { id: keyId, revoked: 0, status: "revoked" as const };
  const now = new Date();
  const ids = [keyId];
  if (key.kind === "person") for (const a of await tx.select({ id: govKeys.id }).from(govKeys).where(and(eq(govKeys.orgId, orgId), eq(govKeys.onBehalfOf, keyId)))) ids.push(a.id);
  const done = await tx.update(govKeys).set({ revokedAt: now }).where(and(eq(govKeys.orgId, orgId), inArray(govKeys.id, ids))).returning({ id: govKeys.id });
  await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "keys/revoke", payload: { key_id: keyId, display: key.display, revoked: done.length } });
  return { id: keyId, revoked: done.length, status: "revoked" as const };
}

export const keyAdminExecutors = (write: Write): Executors => {
  return {
    "cm.key.mint": write(201, async (tx, org, p: Params) => {
      const plan = mintInput(p.plan as Record<string, unknown>);
      const made = await mint(tx, org, plan);
      return { id: made.id, ...plan, key: made.key };
    }, ({ key, ...body }) => ({ body, once: { key } })),
    "cm.key.revoke": write(200, (tx, org, p: Params) => revoke(tx, org, uuid(p.keyId, "keyId"), p.requesterPrincipalId as string)),
  };
};

export function registerKeyAdminRoutes(app: Hono, kit: AdminKit): void {
  app.post(`${kit.org}/keys`, kit.write("cm.key.mint", async (orgId, body, c) => {
    requireOwner(c, "mint a key");
    const plan = mintInput(body);
    if (plan.kind === "agent") {
      const [person] = await kit.db.select({ kind: govKeys.kind }).from(govKeys).where(and(eq(govKeys.orgId, orgId), eq(govKeys.id, plan.onBehalfOf!)));
      if (!person || person.kind !== "person") throw new WriteError(400, "onBehalfOf must be the id of a person key of this shop");
    }
    return { plan };
  }));
  app.post(`${kit.org}/keys/:keyId/revoke`, kit.write("cm.key.revoke", async (orgId, _body, c) => {
    const actor = requireOwner(c, "revoke a key");
    const keyId = kit.id(c, "keyId");
    const [key] = await kit.db.select({ principalId: govKeys.principalId }).from(govKeys).where(and(eq(govKeys.orgId, orgId), eq(govKeys.id, keyId)));
    if (!key) throw new WriteError(404, "Key not found");
    if (key.principalId === principalIdOf(actor)) throw new WriteError(409, "this key belongs to the person asking: another owner has to revoke it, so nobody locks themselves out");
    return { keyId, requesterPrincipalId: principalIdOf(actor) };
  }));
}
