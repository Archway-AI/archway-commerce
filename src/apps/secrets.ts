// The secrets an app holds. Access tokens are random and only their sha256 is stored. The client secret is not stored at all: it is derived from
// the server's webhook key, the shop, the app and the app's `secretVersion`, so rotating it is one counter and a restart of nothing. Both
// OAuth's redirect HMAC and a webhook's signature are made with the client secret, which is why it cannot be a hash.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { PLATFORM_ORG } from "../shop/platform-org.ts";

// Archway's own prefixes, next to the engine's cmk_ keys. Shopify's (shpat_, shpua_, shpss_) are registered with GitHub secret scanning as Shopify
// secrets: a leaked Archway token would be reported to Shopify and look like a Shopify credential. Apps must treat tokens as opaque.
export const TOKEN_PREFIX = { offline: "cmat_", online: "cmua_" } as const;
export type TokenKind = keyof typeof TOKEN_PREFIX;

export const hashToken = (token: string): string => createHash("sha256").update(token, "utf8").digest("hex");
export const looksLikeAppToken = (value: string): boolean => /^cm(?:at|ua)_[0-9a-f]{32}$/.test(value);
export const newToken = (kind: TokenKind): string => TOKEN_PREFIX[kind] + randomBytes(16).toString("hex");
/** Shopify's apiKey: 32 hex characters. */
export const newClientId = (): string => randomBytes(16).toString("hex");
export const newRefreshToken = (): string => "cmrt_" + randomBytes(32).toString("hex");
export const newAuthCode = (): string => randomBytes(16).toString("hex");

export const clientSecretOf = (key: string, orgId: string, appId: string, version: number): string =>
  `cmss_${createHmac("sha256", key).update(`app-client-secret:${orgId}:${appId}:${version}`).digest("hex").slice(0, 32)}`;

/** A platform app's one client secret (GR-19, db/0846): the same derivation over the platform's org, so no shop's derivation can produce it. */
export const platformClientSecretOf = (key: string, platformAppId: string, version: number): string => clientSecretOf(key, PLATFORM_ORG, platformAppId, version);

/** What signs an app's OAuth redirects, session tokens and webhooks: the platform app's secret for a shop's row that installs one, else the row's own. */
export type SecretSource = { orgId: string; id: string; secretVersion: number; platform?: { id: string; secretVersion: number } | null };
/**
 * `key` is the key the shop's own apps derive from (it may be the shop's stored signing key); `platformKey` is the server's, from its environment.
 * A platform app derives only from `platformKey`, so every shop signs for it with the same secret and no shop's own key can produce it. Undefined
 * when the key that applies is not configured.
 */
export function appClientSecretOf(keys: { key?: string; platformKey?: string }, app: SecretSource): string | undefined {
  if (app.platform) return keys.platformKey ? platformClientSecretOf(keys.platformKey, app.platform.id, app.platform.secretVersion) : undefined;
  return keys.key ? clientSecretOf(keys.key, app.orgId, app.id, app.secretVersion) : undefined;
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Shopify's query signature (shopify.dev, "Authorization code grant"): every parameter but `hmac`, sorted by name, written `name=value` and
 * joined with `&`, signed with the client secret, as lower case hex. Values are percent-encoded the way the official library encodes them.
 */
export function signQuery(secret: string, params: Record<string, string>): string {
  const query = new URLSearchParams();
  for (const name of Object.keys(params).filter((n) => n !== "hmac").sort((a, b) => a.localeCompare(b))) query.append(name, params[name]);
  return createHmac("sha256", secret).update(query.toString().replace(/\+/g, "%20")).digest("hex");
}
