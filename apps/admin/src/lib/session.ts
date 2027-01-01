import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

export const SESSION_COOKIE_NAME = "archway_admin_session";
// 12 hours. Moves together with MAX_SIGN_OUT_AHEAD_MS in src/admin/admin-sessions.ts (the engine), which accepts this plus 5 minutes.
export const SESSION_TTL_SECONDS = 12 * 60 * 60;

export type Role = "owner" | "staff" | "agent";

export type Principal = {
  via?: "console";
  /** The store Console signed this person in for. Absent after a sign-in with a staff key. */
  consoleStoreId?: string | undefined;
  id: string;
  name: string;
  kind: "person" | "agent";
  role: Role;
  orgId: string;
  orgName: string;
  organizationName?: string;
  currency: string;
  timezone?: string | undefined;
  onBehalfOf?: string | undefined;
  sharedToken?: boolean | undefined;
  /** The key's scopes from GET /me (for example "finance"); absent while the engine does not report them. */
  scopes?: string[] | undefined;
};

/** `sid`: this session's own random id, sent to the engine with every call. Signing out records it there, which ends this session and every copy of its cookie, and nothing else. */
export type SessionData = {
  key: string;
  principal: Principal;
  exp: number;
  sid: string;
};

const SID = /^[A-Za-z0-9_-]{16,100}$/;

const DEV_FALLBACK_SECRET = "archway-commerce-admin-local-dev-session-key-v1";
export const MIN_PRODUCTION_SESSION_SECRET_LENGTH = 32;

function secretKey(secret?: string): Buffer {
  const isProd = process.env.NODE_ENV === "production";
  const raw = secret ?? process.env.ADMIN_SESSION_SECRET ?? (isProd ? "" : DEV_FALLBACK_SECRET);
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("ADMIN_SESSION_SECRET must be set in production");
  }
  if (isProd && trimmed.length < MIN_PRODUCTION_SESSION_SECRET_LENGTH) {
    throw new Error(`ADMIN_SESSION_SECRET must be at least ${MIN_PRODUCTION_SESSION_SECRET_LENGTH} characters in production`);
  }
  return createHash("sha256").update(raw, "utf8").digest();
}

/** When a session made now ends (milliseconds): after SESSION_TTL_SECONDS, or when its key expires if that is sooner. */
export function sessionEnd(nowMs: number, keyExpiresAt?: string | null): number {
  const full = nowMs + SESSION_TTL_SECONDS * 1000;
  const key = keyExpiresAt ? Date.parse(keyExpiresAt) : Number.NaN;
  return Number.isFinite(key) ? Math.min(full, key) : full;
}

/** Encrypts the session payload (including the staff key) with AES-256-GCM so the browser can never read or tamper with it. */
export function sealSession(data: Omit<SessionData, "exp" | "sid">, nowMs = Date.now(), secret?: string, exp = sessionEnd(nowMs)): string {
  const payload: SessionData = { ...data, exp, sid: randomBytes(16).toString("base64url") };
  return seal(payload, secret);
}

function seal(payload: object, secret?: string, purpose?: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", secretKey(secret), iv);
  if (purpose) cipher.setAAD(Buffer.from(purpose));
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64url")}.${tag.toString("base64url")}.${encrypted.toString("base64url")}`;
}

function open(token: string | undefined, secret?: string, purpose?: string) {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [ivB64, tagB64, dataB64] = parts;
  if (!ivB64 || !tagB64 || !dataB64) return null;
  try {
    // Buffer's decoder skips padding, stray characters and the unused bits of a last character, so one cookie has many spellings. Only the one
    // spelling sealSession writes is accepted: a copy altered without the secret is not a different session.
    const [iv, tag, encrypted] = [ivB64, tagB64, dataB64].map((part) => Buffer.from(part, "base64url")) as [Buffer, Buffer, Buffer];
    if (iv.toString("base64url") !== ivB64 || tag.toString("base64url") !== tagB64 || encrypted.toString("base64url") !== dataB64) return null;
    if (iv.length !== 12 || tag.length !== 16) return null;
    const decipher = createDecipheriv("aes-256-gcm", secretKey(secret), iv);
    if (purpose) decipher.setAAD(Buffer.from(purpose));
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
    return { payload: JSON.parse(decrypted) as unknown, iv, tag, encrypted };
  } catch {
    return null;
  }
}

/** Decrypts and validates a sealed session cookie. Returns null on tampering, bad format, or expiry. */
export function unsealSession(token: string | undefined, nowMs = Date.now(), secret?: string): SessionData | null {
  const cookie = open(token, secret);
  if (!cookie?.payload) return null;
  const { iv, tag, encrypted } = cookie;
  const parsed = cookie.payload as Partial<SessionData>;
  if (
    typeof parsed.key !== "string" ||
    !parsed.key ||
    typeof parsed.exp !== "number" ||
    parsed.exp <= nowMs ||
    !parsed.principal ||
    typeof parsed.principal.id !== "string" ||
    typeof parsed.principal.orgId !== "string"
  ) {
    return null;
  }
  // A cookie sealed before session ids has none: it gets one derived from the cookie's bytes, so it works until it expires and a sign-out
  // still ends it and every copy of it.
  if (parsed.sid === undefined) return { ...(parsed as SessionData), sid: `legacy-${createHash("sha256").update(Buffer.concat([iv, tag, encrypted])).digest("base64url")}` };
  if (typeof parsed.sid !== "string" || !SID.test(parsed.sid)) return null;
  return parsed as SessionData;
}

export const CONSOLE_TX_COOKIE = "archway_admin_oidc_tx";
type ConsoleTransaction = { state: string; verifier: string; returnTo: string; exp: number; storeId?: string | undefined };

export function sealConsoleTransaction(tx: ConsoleTransaction): string {
  return seal(tx, undefined, CONSOLE_TX_COOKIE);
}

export function unsealConsoleTransaction(token: string | undefined): ConsoleTransaction | null {
  const tx = open(token, undefined, CONSOLE_TX_COOKIE)?.payload as ConsoleTransaction | undefined;
  if (!tx || typeof tx.exp !== "number" || tx.exp <= Date.now() ||
      typeof tx.state !== "string" || typeof tx.verifier !== "string" || typeof tx.returnTo !== "string") return null;
  return tx;
}

export const CONSOLE_TOKEN_COOKIE = "archway_admin_console";

/** The person's Console access token, kept for the shared menu only. It names its session, so it is worth nothing beside another one. */
export function sealConsoleToken(token: string, session: SessionData): string {
  return seal({ token, sid: session.sid, exp: session.exp }, undefined, CONSOLE_TOKEN_COOKIE);
}

export function unsealConsoleToken(cookie: string | undefined, session: SessionData): string | null {
  const kept = open(cookie, undefined, CONSOLE_TOKEN_COOKIE)?.payload as { token?: unknown; sid?: unknown; exp?: unknown } | undefined;
  if (typeof kept?.token !== "string" || kept.sid !== session.sid || typeof kept.exp !== "number" || kept.exp <= Date.now()) return null;
  return kept.token;
}

// run-e2e-setx.sh runs a production build on loopback. Match literal hosts before URL normalizes numeric aliases.
function isLoopbackAdminUrl(url: string) {
  return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/?$/i.test(url) && URL.canParse(url);
}

export function assertCookieSecurity() {
  if (process.env.ADMIN_COOKIE_INSECURE !== "1") return;
  if (process.env.VERCEL_ENV === "production" ||
      (process.env.NODE_ENV === "production" && !isLoopbackAdminUrl(process.env.ADMIN_BASE_URL ?? ""))) {
    throw new Error("ADMIN_COOKIE_INSECURE=1 is forbidden in production outside local loopback builds.");
  }
}

export function sessionCookieOptions(maxAge = SESSION_TTL_SECONDS) {
  assertCookieSecurity();
  return {
    name: SESSION_COOKIE_NAME,
    httpOnly: true,
    secure: process.env.ADMIN_COOKIE_INSECURE !== "1",
    sameSite: "lax" as const,
    path: "/",
    maxAge,
  };
}
