// Small HTTP helpers for the customer-account routes.
import type { Context } from "hono";
import { readBoundedText } from "../http/body.ts";

/** Whether the browser reached this server over https: the request's own scheme, or the proxy's forwarded one. */
export const secure = (c: Context) => new URL(c.req.url).protocol === "https:" || c.req.header("x-forwarded-proto")?.split(",")[0].trim() === "https";

/** The origin the browser used to reach this server: the proxy's forwarded host and scheme when there is one. */
export function siteOrigin(c: Context): string {
  const host = c.req.header("x-forwarded-host")?.split(",")[0].trim() || c.req.header("host") || new URL(c.req.url).host;
  return `${secure(c) ? "https" : "http"}://${host}`;
}

/**
 * Whether a form POST came from this site. A browser that sends Sec-Fetch-Site is believed; one that does not is judged by its
 * Origin, else its Referer. The same rule as the orders page sign-in.
 */
export function fromThisSite(c: Context): boolean {
  const fetchSite = c.req.header("sec-fetch-site");
  if (fetchSite) return fetchSite === "same-origin";
  const claimed = c.req.header("origin") ?? (() => {
    try { return new URL(c.req.header("referer") ?? "").origin; } catch { return undefined; }
  })();
  return claimed !== undefined && claimed === siteOrigin(c);
}

/**
 * Whether the deployment sits behind a proxy that sets x-real-ip / x-forwarded-for itself and drops the caller's own (Vercel does). On by
 * default when VERCEL is set, off elsewhere, where any caller could write those headers; TRUST_PROXY=true|false overrides either way.
 */
export function trustedProxy(env: NodeJS.ProcessEnv = process.env): boolean {
  const set = env.TRUST_PROXY?.trim().toLowerCase();
  if (set === "true" || set === "1") return true;
  if (set === "false" || set === "0") return false;
  return Boolean(env.VERCEL);
}

/**
 * The caller's address, or undefined (then nothing is counted per address: a shared key would let strangers lock each other out). Behind a trusted
 * proxy it is the address the proxy reports; anywhere else it is the socket's own address and the forwarded headers are not believed.
 */
export function clientOf(c: Context, trust: boolean = trustedProxy()): string | undefined {
  if (trust) {
    const reported = c.req.header("x-real-ip")?.trim() || c.req.header("x-forwarded-for")?.split(",")[0].trim();
    return reported || undefined; // the socket is then the proxy itself, shared by every caller: never a key
  }
  const socket = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress;
  return socket || undefined;
}

/** Headers for a page that holds a form or a person's data: never cached, never framed, no third-party content but the images of `imgHosts`. */
export function pageHeaders(c: Context, formAction = "'self'", imgHosts: string[] = []) {
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "same-origin");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("X-Frame-Options", "DENY");
  c.header("Content-Security-Policy", `default-src 'none'; style-src 'self' 'unsafe-inline'; img-src ${["'self'", "data:", ...imgHosts].join(" ")}; form-action ${formAction}; base-uri 'none'; frame-ancestors 'none'`);
}

/** The body of an OAuth or sign-in form post as a plain string map. Anything that is not a form is an empty one. */
export async function formBody(c: Context): Promise<Record<string, string>> {
  const type = c.req.header("content-type") ?? "";
  if (!type.includes("application/x-www-form-urlencoded")) return {};
  const text = await readBoundedText(c.req.raw, 16_384);
  return text === null ? {} : parseFormFields(text);
}

export function parseFormFields(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(text)) if (!(key in out)) out[key] = value;
  return out;
}

/** Shopify's OAuth clients use Basic authentication or send the id and secret in the form. */
export function oauthCredential(authorization: string | null | undefined, form: { client_id?: string; client_secret?: string }) {
  const basic = /^Basic ([A-Za-z0-9+/=]+)$/.exec(authorization ?? "");
  if (basic) {
    const decoded = Buffer.from(basic[1], "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    if (colon > 0) {
      try {
        return { clientId: decodeURIComponent(decoded.slice(0, colon)), secret: decodeURIComponent(decoded.slice(colon + 1)) };
      } catch { return { clientId: "", secret: undefined }; }
    }
  }
  return { clientId: form.client_id ?? "", secret: form.client_secret };
}
