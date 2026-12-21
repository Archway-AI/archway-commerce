/** Next's development runtime needs eval for debugging. Production scripts must carry the request nonce or be loaded by a trusted script. */
export function buildEnforcedCsp({ nonce, dev }: { nonce: string; dev: boolean }): string {
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "img-src 'self' data: https:",
    // Uploaded product videos, from this origin or the shop's https media storage.
    "media-src 'self' https:",
    "style-src 'self' 'unsafe-inline'",
    // Next reads the first directive starting with script-src to find the nonce.
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    "script-src-attr 'none'",
  ].join("; ");
}

/** `https://host[:port]` origins in a comma-separated list; anything else (a path, a login, another scheme) is left out. */
export function parseMediaOrigins(list: string | undefined): string[] {
  const out: string[] = [];
  for (const part of (list ?? "").split(",")) {
    const raw = part.trim();
    if (!raw) continue;
    try {
      const url = new URL(raw);
      if ((url.protocol === "https:" || url.protocol === "http:") && url.origin === raw.replace(/\/+$/, "") && !url.username && !url.password) out.push(url.origin);
    } catch {
      /* not an address */
    }
  }
  return [...new Set(out)];
}

/**
 * The printable packing slip page. It carries a template a person wrote and a customer's name, address and phone, so it loads nothing but the shop's own images
 * (this origin, inline `data:`, and the origins ARCHWAY_MEDIA_ORIGINS names, the same list the engine reads) and inline styles: no script, no object, no frame,
 * no form, no base, no other host. Keep it in step with pageCsp in the engine (src/fulfillment/packing-slip.ts).
 */
export function buildPackingSlipCsp(mediaOrigins: readonly string[] = parseMediaOrigins(process.env.ARCHWAY_MEDIA_ORIGINS)): string {
  return [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    `img-src ${["'self'", "data:", ...mediaOrigins].join(" ")}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}
