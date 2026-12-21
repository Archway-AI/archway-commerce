// Granting a scope to a key: the governed action cm.key.scope_grant (level 1), its route and its executor. Only an owner may ask, so an agent or a staff
// member cannot widen anyone's reach; the grant is idempotent and queues `keys/scope_grant` only when something changed. `customer_pii` (pii.ts) goes to
// agent keys only; `finance` (src/finance/routes.ts) to an agent key or a staff person's key (keys.ts scopeRefusal).
import { randomUUIDv7 } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Hono } from "hono";
import { uuid, WriteError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import type { Write } from "../content/executors.ts";
import type { Tx } from "../db/client.ts";
import { govKeys, outbox } from "../db/schema.ts";
import { credentialOf } from "./auth.ts";
import { GRANTABLE_SCOPES, isGrantableScope, scopeRefusal } from "./keys.ts";
import { GovernanceError } from "./port.ts";
import type { GrantableScope } from "./keys.ts";
import type { Executors } from "./run.ts";

export async function grantScope(tx: Tx, orgId: string, keyId: string, scope: GrantableScope) {
  const [key] = await tx.select().from(govKeys).where(and(eq(govKeys.orgId, orgId), eq(govKeys.id, keyId))).for("update");
  if (!key) throw new WriteError(404, "Key not found");
  const refused = scopeRefusal(key, scope);
  if (refused) throw new WriteError(400, refused);
  if (key.scopes.includes(scope)) return { keyId, scopes: key.scopes, changed: false };
  const scopes = [...key.scopes, scope];
  await tx.update(govKeys).set({ scopes }).where(and(eq(govKeys.orgId, orgId), eq(govKeys.id, keyId)));
  await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "keys/scope_grant", payload: { key_id: keyId, scope, scopes, display: key.display } });
  return { keyId, scopes, changed: true };
}

export const keyScopeExecutors = (write: Write): Executors => ({
  "cm.key.scope_grant": write(200, (tx, org, p) => {
    if (!isGrantableScope(p.scope)) throw new WriteError(400, `scope must be one of ${GRANTABLE_SCOPES.join(", ")}`);
    return grantScope(tx, org, uuid(p.keyId, "keyId"), p.scope);
  }),
});

export function registerKeyScopeRoutes(app: Hono, kit: AdminKit): void {
  // POST /keys/:keyId/scopes { scope }. Refused before anything is stored unless an owner asks, and unless the key and scope are real.
  app.post(`${kit.org}/keys/:keyId/scopes`, kit.write("cm.key.scope_grant", async (orgId, body, c) => {
    const { actor } = credentialOf(c);
    if (actor.kind !== "person" || actor.role !== "owner") throw new GovernanceError(403, "owner_only", "only an owner can grant a scope to a key");
    if (!isGrantableScope(body.scope)) throw new WriteError(400, `scope must be one of ${GRANTABLE_SCOPES.join(", ")}`);
    const keyId = kit.id(c, "keyId");
    const [key] = await kit.db.select({ kind: govKeys.kind, role: govKeys.role }).from(govKeys).where(and(eq(govKeys.orgId, orgId), eq(govKeys.id, keyId)));
    if (!key) throw new WriteError(404, "Key not found");
    const refused = scopeRefusal(key, body.scope);
    if (refused) throw new WriteError(400, refused);
    return { keyId, scope: body.scope };
  }));
}
