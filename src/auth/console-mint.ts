import { createHash } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import { withTx } from "../db/client.ts";
import { consoleBinding } from "../db/preorg.ts";
import { orgs, shops } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { isOwnerPerson } from "../governance/port.ts";
import type { Executor } from "../governance/run.ts";
import { hasConsoleBindings, lockConsolePair, lockConsoleShop } from "./console-bindings.ts";
import { commerceRole, type ConsoleIdentity } from "./console-oidc.ts";

/** `bound`: the database's Console binding named the shop (db/0849); otherwise the static configuration did. */
type ConsoleGrant = { identity: ConsoleIdentity; issuer: string; orgId: string; expiresAt: number; bound?: boolean };

// A new key per session must still count as the same person for two-person approvals.
function principalId({ issuer, identity, orgId }: ConsoleGrant) {
  const hash = createHash("sha256").update(JSON.stringify(["console", issuer, identity.subject, orgId])).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

// Only the verifying request holds a grant. An approval or a ledger replay alone cannot mint a key.
export const consoleMint = (grant?: ConsoleGrant): Executor => async ({ db, orgId, requester }, params) => {
  if (!grant || grant.orgId !== orgId || !isOwnerPerson(requester) || requester.id !== "console:" + grant.identity.subject) {
    throw new UserError(403, "Console authorization required");
  }
  const { identity } = grant;
  const role = commerceRole(identity);
  if (params.role !== role) throw new UserError(403, "Invalid Console role");
  const display = (identity.name?.trim() || identity.email?.trim() || "Console user").slice(0, 200);
  return withTx(db, async tx => {
    // The pair lock and then the shop lock, the order cm.shop.console_bind takes them in, both held to commit and taken before the shop row.
    // A bind of this pair to another shop, or an unbind of this shop, therefore commits wholly before or after this mint, never inside it.
    await lockConsolePair(tx, identity.orgId, identity.storeId);
    await lockConsoleShop(tx, orgId);
    const [shop] = await tx.select({
      orgName: shops.name, organizationName: orgs.name, currency: shops.currency, timezone: shops.ianaTimezone,
    }).from(shops).innerJoin(orgs, eq(orgs.id, shops.orgId))
      .where(and(eq(shops.orgId, orgId), isNull(shops.disabledAt))).for("share");
    if (!shop) throw new UserError(403, "Console store unavailable");
    // The binding is read again under that lock. A pair the configuration named is refused once the database binds it, or binds the shop to any pair.
    const binding = await consoleBinding(tx, identity.orgId, identity.storeId);
    if (binding ? binding.status !== "active" || binding.orgId !== orgId : grant.bound || await hasConsoleBindings(tx, orgId)) {
      throw new UserError(403, "Console store unavailable");
    }
    const now = new Date();
    const expiresAt = new Date(Math.min(grant.expiresAt * 1000, now.getTime() + 3_600_000));
    if (expiresAt <= now) throw new UserError(403, "Console token has expired");
    const { id, key } = await createKey(tx, { orgId, kind: "person", display, role, expiresAt, principalId: principalId(grant), authSource: "console" }, now);
    const principal = { id, name: display, kind: "person", role, orgId, ...shop };
    return { status: 200, body: { keyExpiresAt: expiresAt.toISOString() }, once: { key, principal } };
  }, { orgId });
};
