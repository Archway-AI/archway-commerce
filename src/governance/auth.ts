// Who is calling the admin API. Three credentials, one actor each:
//
//   a gov key (keys.ts)         the person or agent the key stands for, in the org the key belongs to
//   ARCHWAY_ADMIN_TOKEN         one shared secret that stands for no one in particular, for scripts and CI. It is bound to ONE shop
//                               (ARCHWAY_ADMIN_TOKEN_ORG): on any other shop's path, or with no shop configured, it is a 401. It reads. It
//                               writes only when ARCHWAY_ADMIN_TOKEN_WRITES=1, and then as staff in standalone mode, never as an owner, so a
//                               level 1 action waits for a person. It never approves, rejects or executes an approval, and Base mode refuses it
//                               for every governed action (Base decides who may do what, and a shared secret names nobody).
//   anything else               401
import type { Context, MiddlewareHandler } from "hono";
import type { Db } from "../db/client.ts";
import { signedOut } from "./session-revocations.ts";
import { withOrg } from "../db/org-scope.ts";
import { resolveByStaffKey, routedShopOf } from "../shop/resolve.ts";
import type { Scope } from "./keys.ts";
import type { AppGrant } from "../apps/store.ts";
import type { Actor } from "./port.ts";

/** `app`: set when the caller is an app with an access token (src/apps/credential.ts); `scopes` is then only the governance scope customer_pii, and what the app may touch is `app.scopes` (src/apps/guard.ts). */
/** `scopes`: what the key was granted (keys.ts); a person key and the shared token need none. `sharedWrites`: the shared token only, whether its shop allows it to write. */
export type Credential = { actor: Actor; sharedToken: boolean; scopes: readonly Scope[]; sharedWrites?: boolean; app?: AppGrant };

/** The shared admin token with the one shop it is bound to. Without a shop (`orgId` undefined) it authenticates nothing. */
export type SharedToken = { token?: string; orgId?: string; writes?: boolean };

export const SHARED_TOKEN_ID = "admin-token";

/** The shared token, its one shop and whether it writes, from the admin deps. */
export const sharedTokenOf = (deps: { token?: string; tokenOrgId?: string; tokenWrites?: boolean }): SharedToken => ({ token: deps.token, orgId: deps.tokenOrgId, writes: deps.tokenWrites });

/**
 * Sets `credential` on the context or answers 401. Runs on `/admin/v1/*`; the org is read from the path when there is one. The rest of the request
 * runs bound to the credential's org (withOrg): every admin read and write is that shop's.
 */
export function authenticate(db: Db, shared: SharedToken | undefined): MiddlewareHandler {
  return async (c, next) => {
    const pathname = new URL(c.req.url).pathname;
    const orgId = (/^\/admin\/v1\/orgs\/([^/]+)/.exec(pathname)?.[1] ?? "").toLowerCase();
    // The shared token is bound to one shop (src/shop/resolve.ts): any other path is the same 401 as a wrong token. GET /admin/v1/me names no
    // shop: a key answers for the org that owns it, the shared token for the shop it is bound to.
    const routed = routedShopOf(c.env);
    const verified = routed?.answer?.via === "staffKey"
      ? routed.answer.accessFor(c.req.raw, pathname === "/admin/v1/me" ? routed.orgId : orgId) : undefined;
    const found = verified ?? await resolveByStaffKey(db, orgId, c.req.header("authorization"), shared, { anyOrg: pathname === "/admin/v1/me" });
    const credential: Credential | null = !found ? null
      : found.kind === "shared" ? { sharedToken: true, sharedWrites: found.writes, scopes: [], actor: { kind: "person", id: SHARED_TOKEN_ID, display: "shared admin token", role: "staff", orgId: found.orgId } }
      : { sharedToken: false, actor: found.actor, scopes: found.scopes };
    if (!credential) return c.json(UNAUTHORIZED, 401, { "www-authenticate": "Bearer" });
    c.set("credential", credential);
    const orgOfActor = credential.actor.orgId;
    const sessionId = c.req.header(ADMIN_SESSION_HEADER);
    if (sessionId !== undefined && (!orgOfActor || !SESSION_ID.test(sessionId))) return c.json(UNAUTHORIZED, 401, { "www-authenticate": "Bearer" });
    if (!orgOfActor) return next();
    return withOrg(orgOfActor, async () => {
      // A database error propagates: a session that cannot be checked is never let through.
      if (sessionId !== undefined) {
        const prechecked = routed?.answer?.via === "staffKey"
          ? routed.answer.sessionRevokedFor(c.req.raw, orgOfActor, sessionId)
          : routed?.sessionRevokedFor?.(c.req.raw, orgOfActor, sessionId);
        const revoked = prechecked !== undefined ? prechecked : await signedOut(db, orgOfActor, sessionId);
        if (revoked) return c.json(SIGNED_OUT, 401, { "www-authenticate": "Bearer" });
      }
      await next();
    });
  };
}

/**
 * An Admin session: the Admin sends the random id sealed in its cookie with every call it makes with the person's key. The actor is still the
 * key's; the id only lets one session end at sign-out (src/admin/admin-sessions.ts) without touching the key, the person's other sessions,
 * apps or agents. A call without it (the key used directly) is checked as before.
 */
export const ADMIN_SESSION_HEADER = "x-archway-admin-session";
const SESSION_ID = /^[A-Za-z0-9_-]{16,100}$/;

const UNAUTHORIZED = { error: "unauthorized", userErrors: [{ field: null, message: "unauthorized", code: "UNAUTHORIZED" }] };
const SIGNED_OUT = { error: "session_signed_out", userErrors: [{ field: null, message: "This Admin session was signed out. Sign in again.", code: "SESSION_SIGNED_OUT" }] };

export const credentialOf = (c: Context): Credential => c.get("credential") as Credential;
