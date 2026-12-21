// Proxy-aware public origin helpers for HTTP handlers behind TLS-terminating proxies
// (Cloudflare Tunnel, DigitalOcean App Platform, Vercel, ALB) or storefront proxies.
//
// Never read `new URL(req.url).origin` directly for browser Origin checks or client-facing URLs:
// behind TLS termination Node/Hono sees `http://<host>` while browsers send `https://<host>`.
// For shop checkout links, prefer `checkoutOrigin(urls)` in `src/checkout/origin.ts`.

function forwardedProto(req: Request): string | undefined {
  const raw = req.headers.get("x-forwarded-proto");
  if (!raw) return undefined;
  return raw.split(",")[0]?.trim().toLowerCase() || undefined;
}

/**
 * Effective public origin for a request. Upgrades `http:` to `https:` when a TLS-terminating
 * proxy sets `X-Forwarded-Proto: https`. Never downgrades `https:` to `http:` and never trusts
 * `X-Forwarded-Host` from untrusted callers.
 */
export function requestPublicOrigin(req: Request): string {
  const url = new URL(req.url);
  if (url.protocol === "http:" && forwardedProto(req) === "https") {
    url.protocol = "https:";
  }
  return url.origin;
}

/**
 * Validates a browser `Origin` header for CSRF-protected JSON POST endpoints.
 * Rejects missing, `"null"`, malformed, cross-site and downgraded origins while permitting:
 * - the direct request origin (`req.url`),
 * - `https://<req.host>` when TLS was terminated upstream (`req.url` is `http:`), and
 * - any canonical shop origin explicitly passed in `extraAllowedOrigins` (for storefront proxies).
 */
export function isAllowedBrowserOrigin(req: Request, extraAllowedOrigins: readonly (string | undefined)[] = []): boolean {
  const rawOrigin = req.headers.get("origin");
  if (!rawOrigin || rawOrigin === "null") return false;
  const parsed = URL.parse(rawOrigin);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.origin !== rawOrigin) {
    return false;
  }

  const reqUrl = new URL(req.url);
  if (parsed.protocol === "http:" && (reqUrl.protocol === "https:" || forwardedProto(req) === "https")) return false;
  const allowed = new Set<string>([reqUrl.origin]);
  if (reqUrl.protocol === "http:") {
    // An HTTP upstream can include :443. Let URL drop that default port on the HTTPS origin.
    reqUrl.protocol = "https:";
    allowed.add(reqUrl.origin);
  }
  for (const candidate of extraAllowedOrigins) {
    if (!candidate) continue;
    const extra = URL.parse(candidate);
    if (extra && (extra.protocol === "http:" || extra.protocol === "https:")) {
      allowed.add(extra.origin);
    }
  }
  return allowed.has(parsed.origin);
}
