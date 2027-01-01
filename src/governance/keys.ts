// The keys that identify who calls the admin API. A key is `cmk_` and 43 random characters. Only its sha256 is stored, org-scoped, with an
// optional expiry and a revoke time. A person (owner or staff) acts for themselves. An agent acts for one named person, who must be an active
// person of the same org. The shared ARCHWAY_ADMIN_TOKEN is not a key: see auth.ts.
import { createHash, randomBytes, randomUUIDv7 } from "node:crypto";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { Db, Queryable } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { govKeyOrg } from "../db/preorg.ts";
import { govKeys } from "../db/schema.ts";
import type { Actor } from "./port.ts";
import { isResourceScope, isScope } from "./staff-roles.ts";
import type { PermissionMode, Scope } from "./staff-roles.ts";

export const KEY_PREFIX = "cmk_";
export const hashKey = (key: string): string => createHash("sha256").update(key, "utf8").digest("hex");
export const looksLikeKey = (value: string): boolean => /^cmk_[A-Za-z0-9_-]{43}$/.test(value);

export { GRANTABLE_SCOPES, isGrantableScope, isRolePresetName, isScope, PERMISSION_MODES, RESOURCE_SCOPES, ROLE_PRESETS, SCOPES } from "./staff-roles.ts";
export type { GrantableScope, PermissionMode, ResourceScope, RolePreset, RolePresetName, Scope } from "./staff-roles.ts";

/** Which keys may hold each scope, and why the others may not. People already see customers' data; an owner already sees the finances and every resource. */
const RESOURCE_HOLDER = {
  may: (k: { kind: string; role: string }) => k.kind === "person" && k.role === "staff",
  refusal: "resource scopes go to a staff person's key: an owner reaches every resource and an agent follows the person it acts for",
};
const HOLDERS: Record<"customer_pii" | "finance", { may: (key: { kind: string; role: string }) => boolean; refusal: string }> = {
  customer_pii: { may: (k) => k.kind === "agent", refusal: "only an agent key takes customer_pii: people already see what their role allows" },
  finance: { may: (k) => k.kind === "agent" || k.role === "staff", refusal: "finance is granted to an agent key or a staff person's key: an owner already sees the finances" },
};

/** Why `key` may not be granted `scope`, or null when it may. */
export const scopeRefusal = (key: { kind: string; role: string }, scope: Scope): string | null => {
  const holder = isResourceScope(scope) ? RESOURCE_HOLDER : HOLDERS[scope];
  return holder.may(key) ? null : holder.refusal;
};

/** A staff key's access as an owner sets it: a mode and the scopes it holds. Only a staff person's key takes `scoped`. */
export type StaffAccess = { permissionMode: PermissionMode; scopes: readonly Scope[] };

/** Why `key` may not have `access`, or null when it may. Every scope must be one the key may hold; a scoped key needs at least one resource scope. */
export function accessRefusal(key: { kind: string; role: string }, access: StaffAccess): string | null {
  if (access.permissionMode === "scoped" && !(key.kind === "person" && key.role === "staff")) return "only a staff person's key is scoped: an owner reaches everything and an agent follows the person it acts for";
  if (access.permissionMode === "scoped" && !access.scopes.some(isResourceScope)) return "a scoped staff key needs at least one resource scope";
  if (access.permissionMode === "legacy_all" && access.scopes.some(isResourceScope)) return "resource scopes limit a scoped key only: choose permissionMode scoped";
  for (const scope of access.scopes) {
    const refused = scopeRefusal(key, scope);
    if (refused) return refused;
  }
  return null;
}

export type NewKey = {
  orgId: string; kind: "person" | "agent"; display: string; role?: "owner" | "staff"; onBehalfOf?: string; expiresAt?: Date;
  /** A person's other key (a rotation or a second device). */
  principalOf?: string;
  /** Stable ID for a verified external person across sessions. */
  principalId?: string;
  /** "console": minted by the Console exchange, so unbinding its Console store or disabling the shop revokes it (revokeConsoleKeys). */
  authSource?: "console";
  /** A staff person's access (db/0868). Without it the key is `legacy_all` with no scopes, as every key was before. */
  access?: StaffAccess;
};

export class KeyError extends Error {}

const active = (row: { revokedAt: Date | null; expiresAt: Date | null }, now: Date) => row.revokedAt === null && (row.expiresAt === null || row.expiresAt > now);

/** Makes a key and returns it. This is the only time the key itself exists: the database keeps its hash. */
export function createKey(db: Queryable, n: NewKey, now = new Date()): Promise<{ id: string; key: string }> {
  return withOrg(n.orgId, () => createKeyFor(db, n, now));
}

async function createKeyFor(db: Queryable, n: NewKey, now: Date): Promise<{ id: string; key: string }> {
  const display = n.display.trim();
  if (!display || display.length > 200) throw new KeyError("--display is required and at most 200 characters");
  if (n.expiresAt && n.expiresAt <= now) throw new KeyError("the expiry is in the past");
  if (n.kind === "person" && (n.role !== "owner" && n.role !== "staff")) throw new KeyError("a person's role is owner or staff");
  if (n.kind === "person" && n.onBehalfOf) throw new KeyError("a person acts for no one");
  const refusedAccess = n.access ? accessRefusal({ kind: n.kind, role: n.kind === "agent" ? "agent" : n.role! }, n.access) : null;
  if (refusedAccess) throw new KeyError(refusedAccess);
  if (n.kind === "agent") {
    if (!n.onBehalfOf) throw new KeyError("an agent acts for a named person: give --on-behalf-of with that person's key id");
    const [person] = await db.select().from(govKeys).where(and(eq(govKeys.orgId, n.orgId), eq(govKeys.id, n.onBehalfOf)));
    if (!person || person.kind !== "person" || !active(person, now)) throw new KeyError("--on-behalf-of must be the id of an active person key of this org");
  }
  // A person's key is its own principal unless it is another key of a person who already has one; an agent takes the principal of the person it acts for.
  if (n.principalId && (n.kind !== "person" || n.principalOf)) throw new KeyError("An external principal must be a person without principalOf");
  let principalId = n.principalId;
  if (n.principalOf) {
    if (n.kind !== "person") throw new KeyError("only a person's key can be another key of a person");
    const [same] = await db.select().from(govKeys).where(and(eq(govKeys.orgId, n.orgId), eq(govKeys.id, n.principalOf)));
    if (!same || same.kind !== "person") throw new KeyError("--principal-of must be the id of a person key of this org");
    principalId = same.principalId;
  }
  if (n.kind === "agent") {
    const [person] = await db.select().from(govKeys).where(and(eq(govKeys.orgId, n.orgId), eq(govKeys.id, n.onBehalfOf!)));
    principalId = person!.principalId;
  }
  const key = KEY_PREFIX + randomBytes(32).toString("base64url");
  const id = randomUUIDv7();
  await db.insert(govKeys).values({
    orgId: n.orgId, id, principalId: principalId ?? id, kind: n.kind, role: n.kind === "agent" ? "agent" : n.role!, display, onBehalfOf: n.onBehalfOf ?? null, keySha256: hashKey(key), expiresAt: n.expiresAt ?? null,
    authSource: n.authSource ?? null,
    ...(n.access ? { permissionMode: n.access.permissionMode, scopes: [...new Set(n.access.scopes)] } : {}),
  });
  return { id, key };
}

/** Revokes every live key of the shop that the Console exchange minted (db/0849), and no other. Returns how many. Run bound to the shop. */
export async function revokeConsoleKeys(db: Queryable, orgId: string, now = new Date()): Promise<number> {
  const revoked = await db.update(govKeys).set({ revokedAt: now })
    .where(and(eq(govKeys.orgId, orgId), eq(govKeys.authSource, "console"), isNull(govKeys.revokedAt))).returning({ id: govKeys.id });
  return revoked.length;
}

export async function listKeys(db: Db, orgId: string) {
  const rows = await withOrg(orgId, () => db.select().from(govKeys).where(eq(govKeys.orgId, orgId)).orderBy(asc(govKeys.createdAt), asc(govKeys.id)));
  return rows.map(({ keySha256: _hash, ...row }) => row);
}

/** Revokes a key and, with it, every agent key that acts for it. Returns how many keys were revoked. */
export function revokeKey(db: Db, orgId: string, id: string, now = new Date()): Promise<number> {
  return withOrg(orgId, () => revokeKeyFor(db, orgId, id, now));
}

async function revokeKeyFor(db: Db, orgId: string, id: string, now: Date): Promise<number> {
  const revoked = await db.update(govKeys).set({ revokedAt: now }).where(and(eq(govKeys.orgId, orgId), eq(govKeys.id, id))).returning({ id: govKeys.id });
  const agents = revoked.length ? await db.update(govKeys).set({ revokedAt: now }).where(and(eq(govKeys.orgId, orgId), eq(govKeys.onBehalfOf, id))).returning({ id: govKeys.id }) : [];
  return revoked.length + agents.length;
}

/** The actor a key stands for in this org, and the scopes its key holds; null when the key is unknown, revoked, expired, another org's, or acts for a person who no longer can. */
export async function accessForKey(db: Queryable, orgId: string, key: string, now = new Date()): Promise<{ actor: Actor; scopes: Scope[] } | null> {
  if (!looksLikeKey(key)) return null;
  return withOrg(orgId, async () => {
    const [row] = await db.select().from(govKeys).where(and(eq(govKeys.orgId, orgId), eq(govKeys.keySha256, hashKey(key))));
    if (!row || !active(row, now)) return null;
    if (row.kind === "agent") {
      const [person] = await db.select().from(govKeys).where(and(eq(govKeys.orgId, orgId), eq(govKeys.id, row.onBehalfOf!)));
      if (!person || !active(person, now)) return null;
    }
    const scopes = row.scopes.filter(isScope);
    const actor: Actor = {
      kind: row.kind, id: row.id, principalId: row.principalId, display: row.display, role: row.role, orgId, ...(row.onBehalfOf ? { onBehalfOf: row.onBehalfOf } : {}),
      ...(isScopedStaff(row) ? { staffScopes: scopes } : {}),
    };
    return { actor, scopes };
  });
}

/** A staff person's key in `scoped` mode: limited to the resource scopes it holds. Any other key (an owner, an agent, a `legacy_all` staff key) is not. */
const isScopedStaff = (row: { kind: string; role: string; permissionMode: PermissionMode }): boolean => row.kind === "person" && row.role === "staff" && row.permissionMode === "scoped";

export async function actorForKey(db: Db, orgId: string, key: string, now = new Date()): Promise<Actor | null> {
  return (await accessForKey(db, orgId, key, now))?.actor ?? null;
}

export type PersonKey = { orgId: string; id: string; principalId: string; keySha256: string; display: string; role: "owner" | "staff"; permissionMode: PermissionMode };

const asPerson = (row: typeof govKeys.$inferSelect | undefined, now: Date): PersonKey | null =>
  row && row.kind === "person" && (row.role === "owner" || row.role === "staff") && active(row, now)
    ? { orgId: row.orgId, id: row.id, keySha256: row.keySha256, display: row.display, role: row.role, principalId: row.principalId, permissionMode: row.permissionMode } : null;

/** The active owner or unscoped staff key a browser typed in to sign in to the orders pages: its org is the key's own. Agent keys and scoped staff keys never sign in. */
export async function personForSignIn(db: Db, key: string, now = new Date()): Promise<PersonKey | null> {
  if (!looksLikeKey(key)) return null;
  const orgId = await govKeyOrg(db, hashKey(key));
  if (!orgId) return null;
  const [row] = await withOrg(orgId, () => db.select().from(govKeys).where(and(eq(govKeys.orgId, orgId), eq(govKeys.keySha256, hashKey(key)))));
  const person = asPerson(row, now);
  return person && person.permissionMode !== "scoped" ? person : null;
}

/** The same key again, by id, for a session cookie: a revoked, expired or rotated-away key ends the session at once. */
export async function personById(db: Db, orgId: string, id: string, now = new Date()): Promise<PersonKey | null> {
  const [row] = await withOrg(orgId, () => db.select().from(govKeys).where(and(eq(govKeys.orgId, orgId), eq(govKeys.id, id))));
  return asPerson(row, now);
}

const KEY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether `id` is the key of a person who is an owner of this org now (not revoked, not expired). Anything else is not: a staff key, an agent key, Base's "base". */
export async function isOwnerKeyNow(db: Db, orgId: string, id: string | null, now = new Date()): Promise<boolean> {
  return id !== null && KEY_ID.test(id) && (await personById(db, orgId, id, now))?.role === "owner";
}

/** What a key stands for in whichever org owns it (GET /admin/v1/me), with its scopes: accessForKey in the key's own org. */
export async function accessForAnyOrgKey(db: Queryable, key: string, now = new Date()): Promise<{ actor: Actor; scopes: Scope[] } | null> {
  if (!looksLikeKey(key)) return null;
  const orgId = await govKeyOrg(db, hashKey(key));
  return orgId ? accessForKey(db, orgId, key, now) : null;
}
