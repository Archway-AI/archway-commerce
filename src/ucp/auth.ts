// Who is calling a UCP request: a platform that signed it (RFC 9421, against the keys the shop registered), and/or a buyer's Authorization bearer token.
// Signing is optional: a request with no Signature header is an anonymous platform and may use every tool that needs no identity (catalog, cart, ask,
// locations). A request that carries a Signature must verify, whatever tool it calls: a bad signature is an error, never a quiet downgrade to anonymous.
// Tools that need an identity (get_order) refuse an anonymous caller themselves, with a challenge that says what to present.
import type { Context } from "hono";
import type { Db } from "../db/client.ts";
import { findPlatform } from "./platforms.ts";
import type { Platform } from "./platforms.ts";
import { verifyUcpRequest } from "./signature.ts";

/** `signedAt` is the signature's `created` (seconds), when it carried one. A tool that reads private data asks for it to be recent. */
export type Caller = { platform: Platform | null; bearer: string | null; signedAt?: number | null };
export type AuthFailure = { status: number; code: string; message: string };

const STATUS: Record<string, number> = { signature_missing: 401, signature_invalid: 401, key_not_found: 401, digest_mismatch: 400, algorithm_unsupported: 400 };

/**
 * The host the caller signed as `@authority`: the host of the request URL, the same value that picks the shop (`resolveDeploymentShop` in routes.ts). One
 * value serves both, so a signature made for one shop's host cannot be replayed against another's by sending a different `X-Forwarded-Host`.
 */
export function authorityOf(c: Context): string {
  return new URL(c.req.url).host.toLowerCase();
}

/** A signed request's `created` must be at most this many seconds old, and at most this many seconds in the future (clock skew). */
export const MAX_SIGNATURE_AGE_SECONDS = 300;
export const SKEW_SECONDS = 60;
/** Whether `created` (seconds) is inside the window around `nowSeconds`. */
export const isFresh = (created: unknown, nowSeconds: number): boolean =>
  typeof created === "number" && created <= nowSeconds + SKEW_SECONDS && nowSeconds - created <= MAX_SIGNATURE_AGE_SECONDS;

/** The `profile` member of a UCP-Agent header (an RFC 8941 dictionary), or null. */
export function profileOfHeader(value: string | undefined): string | null {
  const m = value ? /(?:^|[,;]\s*)profile="([^"\\]*)"/.exec(value) : null;
  return m ? m[1] : null;
}

const httpsUrl = (value: string): boolean => { try { return new URL(value).protocol === "https:"; } catch { return false; } };

/**
 * A request's caller. `message` is the parsed JSON-RPC body and `body` its raw bytes (the digest is over those, not over a re-serialisation).
 * The platform is looked up in this shop's registry only, so a key registered at another shop proves nothing here.
 */
export async function authenticate(db: Db, orgId: string, c: Context, message: Record<string, any>, body: Uint8Array): Promise<{ ok: true; caller: Caller } | { ok: false; failure: AuthFailure }> {
  const auth = c.req.header("authorization") ?? "";
  const bearer = /^Bearer\s+(\S+)$/i.exec(auth)?.[1] ?? null;
  const signed = c.req.header("signature") !== undefined || c.req.header("signature-input") !== undefined;
  if (!signed) return { ok: true, caller: { platform: null, bearer, signedAt: null } };

  const fromHeader = profileOfHeader(c.req.header("ucp-agent"));
  const fromMeta = message?.params?.arguments?.meta?.["ucp-agent"]?.profile;
  if (c.req.header("ucp-agent") !== undefined && !fromHeader) return { ok: false, failure: { status: 400, code: "invalid_profile_url", message: "UCP-Agent must carry profile=\"https://…\"" } };
  if (fromHeader && typeof fromMeta === "string" && fromHeader !== fromMeta) return { ok: false, failure: { status: 400, code: "invalid_profile_url", message: "UCP-Agent and meta['ucp-agent'].profile name different profiles" } };
  const profile = fromHeader ?? (typeof fromMeta === "string" ? fromMeta : null);
  if (!profile || !httpsUrl(profile)) return { ok: false, failure: { status: 400, code: "invalid_profile_url", message: "a signed request must name its platform's https profile in UCP-Agent or meta['ucp-agent'].profile" } };

  const platform = await findPlatform(db, orgId, profile);
  if (!platform) return { ok: false, failure: { status: 403, code: "profile_not_trusted", message: "this profile is not one of this shop's approved platforms" } };

  const url = new URL(c.req.url);
  const verified = verifyUcpRequest({
    method: c.req.method.toUpperCase(), authority: authorityOf(c), path: url.pathname || "/", query: url.search || undefined,
    header: (name) => c.req.header(name), body,
  }, platform.keys);
  if (!verified.ok) return { ok: false, failure: { status: STATUS[verified.code] ?? 401, code: verified.code, message: verified.message } };
  const created = verified.params.created;
  // Every signed request must be fresh, not only the ones that read orders: a captured signed create_cart could otherwise be replayed for ever. Freshness is
  // judged here, not in the RFC 9421 check, which stays pure so the RFC's own test vectors (old `created` values) still verify.
  if (!isFresh(created, Math.floor(Date.now() / 1000))) {
    return { ok: false, failure: { status: 401, code: "signature_stale", message: `a signed request needs the signature's created parameter, within ${MAX_SIGNATURE_AGE_SECONDS / 60} minutes of now` } };
  }
  return { ok: true, caller: { platform, bearer, signedAt: typeof created === "number" ? created : null } };
}
