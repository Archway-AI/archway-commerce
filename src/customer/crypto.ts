// The small cryptographic pieces of customer accounts: hashes of secrets, signed links, and the ID token signing key.
//
// Everything here derives from one server secret (ARCHWAY_CUSTOMER_SECRET), so every server instance agrees without sharing state:
//   * signed envelopes: the sign-in form's hidden state, and the status link of an order (HMAC-SHA256, constant-time compare);
//   * the ES256 key that signs ID tokens, derived from the secret with HKDF so that all instances publish the same JWKS.
import { createECDH, createHash, createHmac, createPrivateKey, createPublicKey, hkdfSync, randomBytes, sign, timingSafeEqual, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";

export const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
export const b64url = (value: Buffer | string): string => Buffer.from(value).toString("base64url");

/** A random URL-safe token. The prefix says what it is in a log or a support ticket (it carries no secret). */
export const randomToken = (prefix: string, bytes = 32): string => `${prefix}_${randomBytes(bytes).toString("base64url")}`;

export function safeEqual(a: string, b: string): boolean {
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right);
}

export const mac = (secret: string, label: string, data: string): string =>
  createHmac("sha256", secret).update(`${label}\n${data}`, "utf8").digest("base64url");

// ---- signed envelopes -----------------------------------------------------------------------------

/** `<base64url JSON>.<mac>`. The payload is readable by the holder and cannot be changed or reused after `ttlMs`. */
export function seal(secret: string, label: string, payload: Record<string, unknown>, ttlMs: number, now = Date.now()): string {
  const body = b64url(JSON.stringify({ ...payload, exp: now + ttlMs }));
  return `${body}.${mac(secret, label, body)}`;
}

export function unseal(secret: string, label: string, value: unknown, now = Date.now()): Record<string, unknown> | null {
  if (typeof value !== "string" || value.length > 8192) return null;
  const dot = value.lastIndexOf(".");
  if (dot < 1) return null;
  const body = value.slice(0, dot);
  if (!safeEqual(value.slice(dot + 1), mac(secret, label, body))) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Record<string, unknown>;
    return typeof parsed.exp === "number" && parsed.exp > now ? parsed : null;
  } catch {
    return null;
  }
}

/** How long an order-status link works. A customer who signs in is always given a fresh one, so an old email only loses its shortcut. */
export const STATUS_LINK_TTL_MS = 90 * 24 * 3600 * 1000;

type StatusOrder = { orgId: string; legacyId: bigint | string; statusLinkEpoch: number };
const statusMac = (secret: string, o: StatusOrder, exp: number) => mac(secret, "order-status", `${o.orgId}:${o.legacyId}:${o.statusLinkEpoch}:${exp}`);

/** The link in an email or a signed-in customer's `statusPageUrl`: it names one order, one expiry and the order's link epoch. */
export function orderStatusLink(publicUrl: string, secret: string, order: StatusOrder, now: Date = new Date()): string {
  const exp = Math.floor((now.getTime() + STATUS_LINK_TTL_MS) / 1000);
  return `${publicUrl}/orders/status/${order.orgId}/${order.legacyId}?sig=${statusMac(secret, order, exp)}&exp=${exp}`;
}

/** Whether a link's signature is this order's current one and its window has not closed. A link with no expiry (made before the window) is not. */
export function orderStatusLinkValid(secret: string, order: StatusOrder, sig: string, exp: string, now: Date): boolean {
  if (!/^\d{1,12}$/.test(exp) || Number(exp) * 1000 <= now.getTime() || Number(exp) * 1000 > now.getTime() + STATUS_LINK_TTL_MS) return false;
  return safeEqual(sig, statusMac(secret, order, Number(exp)));
}

/** The `?key=` Shopify puts on an order id. It is not a credential (the bearer token is); it only makes ids look like Shopify's. */
export const orderIdKey = (secret: string, orgId: string, legacyId: bigint | string): string =>
  createHash("sha256").update(`order-key:${secret}:${orgId}:${legacyId}`).digest("hex").slice(0, 32);

// ---- ID token signing -------------------------------------------------------------------------------

export type SigningKey = { privateKey: KeyObject; kid: string; jwk: { kty: "EC"; crv: "P-256"; x: string; y: string; use: "sig"; alg: "ES256"; kid: string } };

// The order of the P-256 group: a derived scalar is reduced into 1 .. n-1.
const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

export function signingKey(secret: string): SigningKey {
  const seed = Buffer.from(hkdfSync("sha256", secret, "archway-customer-account", "id-token-es256-v1", 32));
  const scalar = (BigInt(`0x${seed.toString("hex")}`) % (P256_ORDER - 1n)) + 1n;
  const d = Buffer.from(scalar.toString(16).padStart(64, "0"), "hex");
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(d);
  const point = ecdh.getPublicKey(); // 0x04 || X || Y
  const x = b64url(point.subarray(1, 33));
  const y = b64url(point.subarray(33, 65));
  const kid = createHash("sha256").update(`${x}.${y}`).digest("base64url").slice(0, 16);
  const privateKey = createPrivateKey({ key: { kty: "EC", crv: "P-256", x, y, d: b64url(d) }, format: "jwk" });
  return { privateKey, kid, jwk: { kty: "EC", crv: "P-256", x, y, use: "sig", alg: "ES256", kid } };
}

export function signJwt(key: SigningKey, claims: Record<string, unknown>): string {
  const head = b64url(JSON.stringify({ alg: "ES256", typ: "JWT", kid: key.kid }));
  const body = b64url(JSON.stringify(claims));
  const signature = sign("sha256", Buffer.from(`${head}.${body}`), { key: key.privateKey, dsaEncoding: "ieee-p1363" });
  return `${head}.${body}.${b64url(signature)}`;
}

/** The claims of an ID token this server signed, or null when the signature is wrong or (unless `ignoreExpiry`) the token has expired. */
export function verifyJwt(key: SigningKey, token: unknown, now = Date.now(), ignoreExpiry = false): Record<string, unknown> | null {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const publicKey = createPublicKey({ key: key.jwk, format: "jwk" });
    const ok = verify("sha256", Buffer.from(`${parts[0]}.${parts[1]}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(parts[2], "base64url"));
    if (!ok) return null;
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
    return ignoreExpiry || (typeof claims.exp === "number" && claims.exp * 1000 > now) ? claims : null;
  } catch {
    return null;
  }
}
