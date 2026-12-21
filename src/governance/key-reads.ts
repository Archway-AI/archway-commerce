// The key directory: GET /keys lists the org's keys so an owner can see who and what can call the admin API. A key is never shown: the database holds only
// its sha256, so a row has no secret to give, and the answer names the columns it returns instead of dropping the hash from a whole row. Every key
// starts with `cmk_` (the one prefix there is: no per-key prefix is stored). `principalId` is the person a key stands for: every key of one
// person, and every agent acting for them, shares it. Only an owner may ask, as for granting a scope (key-scopes.ts).
import { and, asc, eq, gt } from "drizzle-orm";
import type { Hono } from "hono";
import { WriteError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { pageArgs, pageOf } from "../admin/paging.ts";
import { govKeys } from "../db/schema.ts";
import { credentialOf } from "./auth.ts";
import { KEY_PREFIX } from "./keys.ts";

export function registerKeyReads(app: Hono, kit: AdminKit): void {
  // GET /keys?first=&after=  ->  { keys: [{ id, principalId, kind, role, display, onBehalfOf, scopes, permissionMode, status, keyPrefix, expiresAt, revokedAt, createdAt }], pageInfo }
  app.get(`${kit.org}/keys`, kit.read(async (db, orgId, c) => {
    const { actor } = credentialOf(c);
    if (actor.kind !== "person" || actor.role !== "owner") throw new WriteError(403, "only an owner can list the keys");
    const { limit, after } = pageArgs(c);
    const rows = await db.select({
      id: govKeys.id, principalId: govKeys.principalId, kind: govKeys.kind, role: govKeys.role, display: govKeys.display, onBehalfOf: govKeys.onBehalfOf, scopes: govKeys.scopes, permissionMode: govKeys.permissionMode,
      expiresAt: govKeys.expiresAt, revokedAt: govKeys.revokedAt, createdAt: govKeys.createdAt,
    }).from(govKeys).where(and(eq(govKeys.orgId, orgId), after ? gt(govKeys.id, after) : undefined)).orderBy(asc(govKeys.id)).limit(limit + 1);
    const { items, pageInfo } = pageOf(rows, limit);
    const now = new Date();
    return { keys: items.map((k) => ({ ...k, status: k.revokedAt ? "revoked" : k.expiresAt && k.expiresAt <= now ? "expired" : "active", keyPrefix: KEY_PREFIX })), pageInfo };
  }));
}
