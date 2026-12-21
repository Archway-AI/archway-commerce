import { canonicalUrl, ConsoleOidcConfigError, consoleOidcSettings } from "./console-oidc.ts";
import { CONSOLE_TX_COOKIE, sessionCookieOptions } from "./session.ts";

const path = "/api/auth/console";
export const transactionCookie = { ...sessionCookieOptions(600), name: CONSOLE_TX_COOKIE, path };
export const loginHeaders = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

export function consoleSwitcherUrl(env = process.env): string | undefined {
  const raw = env.CONSOLE_SWITCHER_URL;
  if (env.CONSOLE_OIDC_ENABLED !== "true" || !raw) return undefined;
  const url = canonicalUrl("CONSOLE_SWITCHER_URL", raw, env);
  if (raw !== url.href && raw !== url.origin) throw new ConsoleOidcConfigError("CONSOLE_SWITCHER_URL must be canonical");
  return raw;
}

export function consoleLoginSettings(env = process.env) {
  const settings = consoleOidcSettings(env);
  if (!settings.enabled) return null;
  const { CONSOLE_OIDC_CLIENT_ID: clientId, CONSOLE_OIDC_CLIENT_SECRET: clientSecret, CONSOLE_OIDC_REDIRECT_URI: redirectUri } = env;
  if (!clientId && !clientSecret && !redirectUri) return null;
  if (!clientId?.trim() || !clientSecret?.trim() || !redirectUri) {
    throw new ConsoleOidcConfigError("Browser login needs a client ID, client secret and redirect URI");
  }
  if (!env.ADMIN_SESSION_SECRET?.trim()) throw new ConsoleOidcConfigError("Browser login needs ADMIN_SESSION_SECRET");
  const callback = canonicalUrl("CONSOLE_OIDC_REDIRECT_URI", redirectUri, env);
  if (redirectUri !== callback.origin + path + "/callback") {
    throw new ConsoleOidcConfigError("CONSOLE_OIDC_REDIRECT_URI must be the public Admin callback URL");
  }
  return { config: settings.config, clientId, clientSecret, redirectUri };
}

export function returnPath(raw: string, redirectUri: string): string | null {
  if (!raw.startsWith("/") || raw.startsWith("//") || /[\\\p{Cc}]/u.test(raw)) return null;
  const url = new URL(raw, redirectUri);
  if (url.origin !== new URL(redirectUri).origin || /^\/(?:\/|%2f|%5c)/i.test(url.pathname)) return null;
  const path = url.pathname + url.search + url.hash;
  return path.length <= 1500 ? path : null;
}
