// Shared by the Admin API and the engine's orders and OAuth pages. Call in the session's org scope.
import { and, count, eq, gt, sql } from "drizzle-orm";
import { type Db, type Queryable, withTx } from "../db/client.ts";
import { adminSessionRevocations } from "../db/schema.ts";
import { logger } from "../ops/log.ts";

export const MAX_LIVE_SIGN_OUTS_PER_ACTOR = 200;
const CLEANUP_BATCH = 100;

export async function signedOut(db: Queryable, orgId: string, sessionId: string): Promise<boolean> {
  const t = adminSessionRevocations;
  const [row] = await db.select({ id: t.sessionId }).from(t).where(and(eq(t.orgId, orgId), eq(t.sessionId, sessionId))).limit(1);
  return row !== undefined;
}

type Revocation = { orgId: string; sessionId: string; principalId: string; actorId: string; expiresAt: number };

export async function revokeAdminSession(db: Db, { orgId, sessionId, principalId, actorId, expiresAt }: Revocation): Promise<boolean> {
  const t = adminSessionRevocations;
  const stored = await withTx(db, async (tx) => {
    // Serializes this actor's sign-outs, so two at once cannot both pass the cap.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${orgId}), hashtext(${actorId}))`);
    const [{ live }] = await tx.select({ live: count() }).from(t).where(and(eq(t.orgId, orgId), eq(t.actorId, actorId), gt(t.expiresAt, sql`now()`)));
    if (live >= MAX_LIVE_SIGN_OUTS_PER_ACTOR) return false;
    await tx.insert(t).values({ orgId, sessionId, principalId, actorId, expiresAt: new Date(expiresAt) }).onConflictDoNothing();
    return true;
  });
  if (!stored) return false;
  try {
    await withTx(db, async (tx) => {
      await tx.execute(sql`set local statement_timeout = '2s'`);
      await tx.execute(sql`set local lock_timeout = '500ms'`);
      await tx.execute(sql`delete from base.cm__admin_session_revocations where (org_id, session_id) in (
        select org_id, session_id from base.cm__admin_session_revocations where org_id = ${orgId} and expires_at < now()
        order by expires_at limit ${CLEANUP_BATCH} for update skip locked)`);
    });
  } catch (error) {
    logger.error("admin_session.cleanup_failed", error, { orgId });
  }
  return true;
}
