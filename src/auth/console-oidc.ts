import { createPublicKey, verify, type JsonWebKeyInput, type KeyObject } from "node:crypto";
type JsonWebKey = JsonWebKeyInput["key"];

export const CLOCK_SKEW_SECONDS = 30;
const JWKS_TIMEOUT_MS = 5_000;
const JWKS_FAILURE_COOLDOWN_MS = 5_000;
const JWKS_TTL_MS = 10 * 60_000;
/** An unknown kid refetches the key set at most this often, so a stream of forged kids cannot hammer Console. */
const JWKS_REFETCH_MS = 30_000;
export const CONSOLE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const ROLE = /^[a-z0-9_:-]{1,64}$/;
const ADMIN_ROLES = new Set(["owner", "admin"]);

export type StoreBinding = { orgId: string; storeId: string };
/** `bindings` null: the caller decides whether the token's store is bound (the engine's exchange reads its database bindings first, db/0849). */
export type ConsoleOidcConfig = { issuer: string; audience: string; jwksUrl: string; bindings: readonly StoreBinding[] | null };

export type ConsoleIdentity = {
  subject: string; orgId: string; orgRole: "owner" | "admin"; storeId: string; storeRole: string; email: string | null; name: string | null;
};
export const commerceRole = (identity: ConsoleIdentity) => identity.orgRole === "owner" ? "owner" : "staff";

export type ConsoleAuthResult = { ok: true; expiresAt: number; identity: ConsoleIdentity } | { ok: false; status: 401 | 403 | 503; error: string; reason?: "store_required" };

export class ConsoleOidcConfigError extends Error {
  constructor(message: string) {
    super(`Console OIDC is enabled but misconfigured: ${message}`);
    this.name = "ConsoleOidcConfigError";
  }
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** An https URL with nothing but an origin and path (no query, fragment, credentials or double slash); http only on loopback outside production. */
export function canonicalUrl(name: string, raw: string, env: NodeJS.ProcessEnv): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new ConsoleOidcConfigError(`${name} is not a URL`); }
  const loopbackHttp = url.protocol === "http:" && LOOPBACK.has(url.hostname) && env.NODE_ENV !== "production";
  if (url.protocol !== "https:" && !loopbackHttp) throw new ConsoleOidcConfigError(`${name} must be https`);
  if (url.username || url.password || url.search || url.hash || raw.includes("?") || raw.includes("#") || url.pathname.includes("//")) {
    throw new ConsoleOidcConfigError(`${name} must not carry credentials, a query, a fragment or a double slash`);
  }
  return url;
}

export function consoleVerifierSettings(
  settings: { issuer: string | undefined; audience: string | undefined; jwksUrl: string | undefined },
  env: NodeJS.ProcessEnv,
) {
  const issuerRaw = settings.issuer ?? "";
  const issuer = canonicalUrl("CONSOLE_OIDC_ISSUER", issuerRaw, env);
  if (issuer.origin !== issuerRaw) throw new ConsoleOidcConfigError("CONSOLE_OIDC_ISSUER must be Console's origin exactly, with no path or trailing slash");
  const audience = settings.audience ?? "";
  if (!/^\S{1,512}$/.test(audience)) throw new ConsoleOidcConfigError("CONSOLE_OIDC_AUDIENCE must be this app's registered resource");
  const jwks = canonicalUrl("CONSOLE_OIDC_JWKS_URL", settings.jwksUrl || `${issuerRaw}/.well-known/jwks.json`, env);
  if (jwks.origin !== issuer.origin) throw new ConsoleOidcConfigError("CONSOLE_OIDC_JWKS_URL must be on the issuer's origin");
  return { issuer: issuerRaw, audience, jwksUrl: jwks.href };
}

export type KeySource = (kid: string) => Promise<KeyObject | null>;

/** Only RSA signing keys of at least 2048 bits that say RS256 (or say nothing) are usable. */
function rsaKey(jwk: JsonWebKey & { kid?: unknown; use?: unknown; alg?: unknown }): KeyObject | null {
  if (jwk.kty !== "RSA" || (jwk.use !== undefined && jwk.use !== "sig") || (jwk.alg !== undefined && jwk.alg !== "RS256")) return null;
  try {
    const key = createPublicKey({ key: jwk, format: "jwk" });
    return (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048 ? key : null;
  } catch {
    return null;
  }
}

/**
 * Console's key set, cached for ten minutes. A kid not in the cache refetches it (Console rotated its key), at most every 30 seconds. A fetch that
 * fails or times out throws: the caller answers 503 and never trusts the token another way.
 */
export function jwksKeySource(jwksUrl: string, fetcher: typeof fetch = fetch, now: () => number = Date.now): KeySource {
  let keys = new Map<string, KeyObject>();
  let fetchedAt = Number.NEGATIVE_INFINITY;
  let retryAt = Number.NEGATIVE_INFINITY;
  let inFlight: Promise<void> | undefined;
  const refresh = async () => {
    const res = await fetcher(jwksUrl, { signal: AbortSignal.timeout(JWKS_TIMEOUT_MS), headers: { accept: "application/json" }, redirect: "error" });
    if (!res.ok) throw new Error(`Console JWKS answered ${res.status}`);
    const body = (await res.json()) as { keys?: unknown };
    const next = new Map<string, KeyObject>();
    for (const jwk of Array.isArray(body.keys) ? body.keys : []) {
      const kid = (jwk as { kid?: unknown }).kid;
      const key = typeof kid === "string" && kid ? rsaKey(jwk as JsonWebKey) : null;
      if (key && typeof kid === "string") next.set(kid, key);
    }
    keys = next;
    fetchedAt = now();
  };
  return async (kid) => {
    const time = now();
    const age = time - fetchedAt;
    if (age > JWKS_TTL_MS || (!keys.has(kid) && age > JWKS_REFETCH_MS)) {
      if (time < retryAt) throw new Error("Console JWKS temporarily unavailable");
      inFlight ??= refresh().catch(error => {
        retryAt = now() + JWKS_FAILURE_COOLDOWN_MS;
        throw error;
      }).finally(() => { inFlight = undefined; });
      await inFlight;
    }
    return keys.get(kid) ?? null;
  };
}

const B64URL = /^[A-Za-z0-9_-]*$/;
/** One spelling per value: Buffer's decoder forgives padding and stray characters, which a signed token must not. */
function b64url(part: string): Buffer | null {
  if (!B64URL.test(part)) return null;
  const bytes = Buffer.from(part, "base64url");
  return bytes.toString("base64url") === part ? bytes : null;
}
function json(part: string): Record<string, unknown> | null {
  const bytes = b64url(part);
  if (!bytes) return null;
  try {
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const unauthorized = (error: string): ConsoleAuthResult => ({ ok: false, status: 401, error });
const forbidden = (error: string): ConsoleAuthResult => ({ ok: false, status: 403, error });

/** The audience must name this app's resource, and the only other value Console may add is its own userinfo endpoint (it does when openid is asked for). */
function audienceMatches(aud: unknown, config: ConsoleOidcConfig): boolean {
  const list = typeof aud === "string" ? [aud] : Array.isArray(aud) && aud.every((a) => typeof a === "string") ? (aud as string[]) : [];
  const userinfo = `${config.issuer}/api/auth/oauth2/userinfo`;
  return list.filter((a) => a === config.audience).length === 1 && list.every((a) => a === config.audience || a === userinfo);
}

const numericDate = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** Verifies a Console access token and binds it to a configured store. */
export async function verifyConsoleAccessToken(token: string, config: ConsoleOidcConfig, keys: KeySource, nowMs = Date.now()): Promise<ConsoleAuthResult> {
  const parts = token.split(".");
  if (parts.length !== 3) return unauthorized("Console token is malformed.");
  const [h, p, s] = parts as [string, string, string];
  const header = json(h);
  const payload = json(p);
  const signature = b64url(s);
  if (!header || !payload || !signature) return unauthorized("Console token is malformed.");
  if (header.alg !== "RS256") return unauthorized("Console token must be signed with RS256.");
  if (header.crit !== undefined) return unauthorized("Console token carries critical header parameters this app does not understand.");
  if (typeof header.kid !== "string" || !header.kid) return unauthorized("Console token names no signing key.");

  let key: KeyObject | null;
  try {
    key = await keys(header.kid);
  } catch {
    return { ok: false, status: 503, error: "Could not reach Console to check this sign-in. Try again in a moment." };
  }
  if (!key) return unauthorized("Console token is signed with an unknown key.");
  if (!verify("RSA-SHA256", Buffer.from(`${h}.${p}`, "ascii"), key, signature)) return unauthorized("Console token signature is invalid.");

  // Console v1 does not require at+jwt. Reject ID-token claims even on a generic JWT with the right audience.
  if (header.typ !== undefined && (typeof header.typ !== "string" || !/^(?:application\/)?(?:at\+)?jwt$/i.test(header.typ))) {
    return unauthorized("Expected a Console access token.");
  }
  if ((payload.token_use !== undefined && payload.token_use !== "access") || "nonce" in payload || "at_hash" in payload || "c_hash" in payload) return unauthorized("Expected a Console access token.");
  if (payload.iss !== config.issuer) return unauthorized("Console token was issued by another issuer.");
  if (!audienceMatches(payload.aud, config)) return unauthorized("Console token is for another resource.");
  const now = nowMs / 1000;
  const exp = numericDate(payload.exp);
  if (exp === null || now > exp + CLOCK_SKEW_SECONDS) return unauthorized("Console token has expired.");
  const nbf = payload.nbf === undefined ? null : numericDate(payload.nbf);
  if (payload.nbf !== undefined && (nbf === null || nbf > now + CLOCK_SKEW_SECONDS)) return unauthorized("Console token is not valid yet.");
  const iat = payload.iat === undefined ? null : numericDate(payload.iat);
  if (payload.iat !== undefined && (iat === null || iat > now + CLOCK_SKEW_SECONDS)) return unauthorized("Console token was issued in the future.");
  if (typeof payload.sub !== "string" || !payload.sub) return unauthorized("Console token names no user.");
  if (typeof payload.org_id !== "string" || !CONSOLE_ID.test(payload.org_id)) return unauthorized("Console token names no organization.");
  if (typeof payload.org_role !== "string" || !ROLE.test(payload.org_role)) return unauthorized("Console token names no organization role.");

  if (payload.actor_kind !== "person") return forbidden("Only a person signed in to Console may open Commerce Admin.");
  if (!ADMIN_ROLES.has(payload.org_role)) return forbidden("Commerce Admin needs an owner or admin of the Console organization.");
  // Console names a store only when the org has exactly one installed Commerce store. Without one this token reaches no store at all.
  if (payload.store_id === undefined) return { ok: false, status: 403, reason: "store_required", error: "Select or bind a store in Console: this organization has no single installed Commerce store." };
  if (typeof payload.store_id !== "string" || !CONSOLE_ID.test(payload.store_id) || typeof payload.store_role !== "string" || !ROLE.test(payload.store_role)) {
    return forbidden("Console token names its store incorrectly.");
  }
  const { org_id: orgId, store_id: storeId } = payload;
  if (config.bindings && !config.bindings.some((b) => b.orgId === orgId && b.storeId === storeId)) return forbidden("This Console store is not bound to this Commerce deployment.");

  return {
    ok: true,
    expiresAt: exp,
    identity: {
      subject: payload.sub, orgId, orgRole: payload.org_role as "owner" | "admin", storeId, storeRole: payload.store_role,
      email: typeof payload.email === "string" ? payload.email : null, name: typeof payload.name === "string" ? payload.name : null,
    },
  };
}

/** The bearer token of a request's Authorization header, and nothing else: no cookie, query parameter or X-* header is a Console credential. */
export function bearerToken(req: Request): string | null {
  const m = /^Bearer ([A-Za-z0-9_.-]+)$/.exec(req.headers.get("authorization") ?? "");
  return m?.[1] ?? null;
}

/** Authenticates a request by its Console bearer token alone. */
export async function authenticateConsoleRequest(req: Request, config: ConsoleOidcConfig, keys: KeySource, nowMs = Date.now()): Promise<ConsoleAuthResult> {
  const token = bearerToken(req);
  if (!token) return unauthorized("Sign in with Console.");
  return verifyConsoleAccessToken(token, config, keys, nowMs);
}
