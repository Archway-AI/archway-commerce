// An Admin session (the person's key plus the session id in x-archway-admin-session, see src/governance/auth.ts) and its end at sign-out.
//   GET  /session                          204 while the session is live (authenticate already refused a signed-out one); 400 without the header
//   POST /session/sign-out {expiresAt}     records the session as signed out until expiresAt (epoch ms, when its cookie expires); 204,
//                                          or 429 when the credential already holds MAX_LIVE_SIGN_OUTS_PER_ACTOR live rows
// Not governed: signing out changes no shop data and needs no one's approval.
//
// The table stays bounded. A row lives at most MAX_SIGN_OUT_AHEAD_MS. One actor (the key or shared token, not the person, so an agent cannot use
// up its person's quota) holds at most MAX_LIVE_SIGN_OUTS_PER_ACTOR live rows. Each sign-out adds at most one row, then removes up to
// CLEANUP_BATCH of the shop's expired rows in its own short transaction, which can fail without undoing the sign-out.
import { eq } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { shops } from "../db/schema.ts";
import { MAX_LIVE_SIGN_OUTS_PER_ACTOR, revokeAdminSession } from "../governance/session-revocations.ts";
import { ADMIN_SESSION_HEADER, credentialOf } from "../governance/auth.ts";
import { principalIdOf } from "../governance/port.ts";
import { errorBody, respondError } from "../http/errors.ts";
import type { AdminKit } from "./kit.ts";

/** The Admin session lifetime plus 5 minutes of clock skew. Moves together with the Admin app's SESSION_TTL_SECONDS (12 h). */
export const MAX_SIGN_OUT_AHEAD_MS = (12 * 60 + 5) * 60 * 1000;
/** Far more live sign-outs than one person makes in a session lifetime. */
export { MAX_LIVE_SIGN_OUTS_PER_ACTOR };

export function registerAdminSessionRoutes(app: Hono, kit: AdminKit): void {
  const { db, org, readBody } = kit;
  const refuse = (c: Context, message: string) => c.json(errorBody(400, message), 400);
  const sessionOf = (c: Context) => c.req.header(ADMIN_SESSION_HEADER);

  app.get(`${org}/session`, async (c) => {
    if (sessionOf(c) === undefined) return refuse(c, `${ADMIN_SESSION_HEADER} is required`);
    const orgId = credentialOf(c).actor.orgId!;
    const [shop] = await db.select({ timezone: shops.ianaTimezone }).from(shops).where(eq(shops.orgId, orgId));
    c.header("X-Archway-Shop-Timezone", shop?.timezone || "UTC");
    return c.body(null, 204);
  });

  app.post(`${org}/session/sign-out`, async (c) => {
    const sessionId = sessionOf(c);
    if (sessionId === undefined) return refuse(c, `${ADMIN_SESSION_HEADER} is required`);
    let expiresAt: unknown;
    try {
      expiresAt = (await readBody(c)).expiresAt;
    } catch (error) {
      const refused = respondError(c, error);
      if (refused) return refused;
      throw error;
    }
    const now = Date.now();
    if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt > now + MAX_SIGN_OUT_AHEAD_MS) {
      return refuse(c, "expiresAt must be an integer time in epoch milliseconds, at most 12 hours 5 minutes ahead");
    }
    if (expiresAt <= now) return c.body(null, 204);
    const { actor } = credentialOf(c);
    const orgId = actor.orgId!;
    const stored = await revokeAdminSession(db, { orgId, sessionId, principalId: principalIdOf(actor), actorId: actor.id, expiresAt });
    if (!stored) {
      const message = `This key already has ${MAX_LIVE_SIGN_OUTS_PER_ACTOR} signed-out Admin sessions that have not expired. Try again after some expire.`;
      return c.json(errorBody(429, message), 429);
    }
    return c.body(null, 204);
  });
}
