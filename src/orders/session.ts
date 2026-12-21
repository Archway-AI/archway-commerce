// Each sign-in gets a new id. Its signature depends on both the server secret and the
// person's current key hash, so rotating either ends the session.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { PersonKey } from "../governance/keys.ts";

export const COOKIE = "archway_admin";
export const TTL_SECONDS = 12 * 60 * 60;
type SessionKey = Pick<PersonKey, "keySha256" | "orgId" | "id">;
type Secret = string | Buffer;

// Live startup requires ARCHWAY_SECRETS_KEY. Local sessions last at most one process.
const ephemeral = randomBytes(32);
const serverSecret = (): Secret => process.env.ARCHWAY_ADMIN_SESSION_SECRET?.trim() || process.env.ARCHWAY_SECRETS_KEY?.trim() || ephemeral;

function mac(key: SessionKey, expires: number, sid: string, secret: Secret) {
  const signingKey = createHmac("sha256", secret).update(key.keySha256).digest();
  return createHmac("sha256", signingKey).update(`archway-admin-session:${expires}:${key.orgId}:${key.id}:${sid}`).digest("hex");
}

export function sessionValue(key: SessionKey, nowMs = Date.now(), secret: Secret = serverSecret()): string {
  const expires = Math.floor(nowMs / 1000) + TTL_SECONDS;
  const sid = randomBytes(16).toString("hex");
  return `${expires}.${key.orgId}.${key.id}.${sid}.${mac(key, expires, sid, secret)}`;
}

const SHAPE = /^(\d{1,12})\.([0-9a-f-]{36})\.([0-9a-f-]{36})\.([0-9a-f]{32})\.([0-9a-f]{64})$/;

/** Unverified claims. Use only for lookup until sessionValid succeeds. */
export function sessionClaim(value: string | undefined, nowMs = Date.now()) {
  const match = value ? SHAPE.exec(value) : null;
  if (!match) return null;
  const expires = Number(match[1]);
  if (expires * 1000 <= nowMs || expires * 1000 > nowMs + TTL_SECONDS * 1000 + 60_000) return null;
  return { expires, orgId: match[2], id: match[3], sid: match[4], signature: match[5] };
}

export function sessionValid(value: string | undefined, key: SessionKey | null, nowMs = Date.now(), secret: Secret = serverSecret()): boolean {
  const claim = sessionClaim(value, nowMs);
  if (!claim || !key || claim.orgId !== key.orgId || claim.id !== key.id) return false;
  return timingSafeEqual(Buffer.from(claim.signature), Buffer.from(mac(key, claim.expires, claim.sid, secret)));
}
