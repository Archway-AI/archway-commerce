import { canonicalUrl, ConsoleOidcConfigError, consoleOidcSettings } from "./console-oidc.ts";
import { CONSOLE_TOKEN_COOKIE, CONSOLE_TX_COOKIE, sessionCookieOptions, type SessionData } from "./session.ts";

const path = "/api/auth/console";
export const transactionCookie = { ...sessionCookieOptions(600), name: CONSOLE_TX_COOKIE, path };
/** Sent to the route behind the shared menu and to nothing else, so the token does not travel with every request. */
export const consoleTokenCookie = { ...sessionCookieOptions(), name: CONSOLE_TOKEN_COOKIE, path: "/api/console" };
export const loginHeaders = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

export function consoleSwitcherUrl(env = process.env): string | undefined {
  const raw = env.CONSOLE_SWITCHER_URL;
  if (env.CONSOLE_OIDC_ENABLED !== "true" || !raw) return undefined;
  const url = canonicalUrl("CONSOLE_SWITCHER_URL", raw, env);
  if (raw !== url.href && raw !== url.origin) throw new ConsoleOidcConfigError("CONSOLE_SWITCHER_URL must be canonical");
  return raw;
}

/** Console's address from the server's configured Console settings, or undefined when Console is off or unset. */
export function consoleUrl(env = process.env): string | undefined {
  if (env.CONSOLE_OIDC_ENABLED !== "true") return undefined;
  try {
    const oidc = consoleOidcSettings(env);
    if (oidc.enabled) return oidc.config.issuer;
  } catch {
    // Incomplete or invalid OIDC settings leave no Console link on the page.
  }
  try {
    const switcher = consoleSwitcherUrl(env);
    if (switcher) return new URL(switcher).origin;
  } catch {
    // Ignore invalid switcher URL here; startup validation reports it.
  }
  return undefined;
}

export function consoleLoginSettings(env = process.env) {
  const settings = consoleOidcSettings(env);
  if (!settings.enabled) return null;
  const { CONSOLE_OIDC_CLIENT_ID: clientId, CONSOLE_OIDC_CLIENT_SECRET: clientSecret, CONSOLE_OIDC_REDIRECT_URI: redirectUri } = env;
  if (!clientId && !clientSecret && !redirectUri) return null;
  if (!clientId?.trim() || !redirectUri) {
    throw new ConsoleOidcConfigError("Browser login needs a client ID and redirect URI");
  }
  if (!env.ADMIN_SESSION_SECRET?.trim()) throw new ConsoleOidcConfigError("Browser login needs ADMIN_SESSION_SECRET");
  const callback = canonicalUrl("CONSOLE_OIDC_REDIRECT_URI", redirectUri, env);
  if (redirectUri !== callback.origin + path + "/callback") {
    throw new ConsoleOidcConfigError("CONSOLE_OIDC_REDIRECT_URI must be the public Admin callback URL");
  }
  // Console registers Archway's own apps without a secret (PKCE only). An older client can still have one.
  return { config: settings.config, clientId, clientSecret: clientSecret?.trim() ? clientSecret : null, redirectUri };
}

export function returnPath(raw: string, redirectUri: string): string | null {
  if (!raw.startsWith("/") || raw.startsWith("//") || /[\\\p{Cc}]/u.test(raw)) return null;
  const url = new URL(raw, redirectUri);
  if (url.origin !== new URL(redirectUri).origin || /^\/(?:\/|%2f|%5c)/i.test(url.pathname)) return null;
  const path = url.pathname + url.search + url.hash;
  return path.length <= 1500 ? path : null;
}

const STORE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The store Console names in an address that opens Commerce. */
export function namedStore(params: URLSearchParams): string | null {
  const all = params.getAll("store_id");
  const id = all.length === 1 ? all[0] : null;
  return id && STORE_ID.test(id) ? id.toLowerCase() : null;
}

/**
 * Where a page address that names a store goes: to the sign-in for that store, or to the same page
 * without the store when the session is already for it. A store left in the address would sign in
 * again after "Sign out", and take the session back from a store opened since in another tab.
 */
export function namedStoreRedirect(address: URL, session: SessionData | null): string | null {
  const storeId = namedStore(address.searchParams);
  if (!storeId) return null;
  let login: ReturnType<typeof consoleLoginSettings> = null;
  try {
    login = consoleLoginSettings();
  } catch {
    // Startup validation reports invalid Console settings. The staff-key sign-in still works.
  }
  if (!login) return null;
  const page = new URL(address);
  page.searchParams.delete("org_id");
  page.searchParams.delete("store_id");
  const returnTo = page.pathname === "/sign-in" ? "/" : (returnPath(page.pathname + page.search, login.redirectUri) ?? "/");
  if (session?.principal.consoleStoreId?.toLowerCase() === storeId) return new URL(returnTo, login.redirectUri).href;
  const start = new URL(path + "/start", login.redirectUri);
  start.search = new URLSearchParams({ store_id: storeId, returnTo }).toString();
  return start.href;
}

export type ConsoleSignInQuery = {
  readonly session?: string | undefined;
  readonly signout?: string | undefined;
  readonly signed_out?: string | undefined;
  readonly console?: string | undefined;
  readonly error?: string | undefined;
  readonly returnTo?: string | undefined;
};

/**
 * Returns the local Console OIDC start path for silent passthrough when Console sign-in is enabled
 * and the visitor did not just sign out or hit an auth error. Returns null to pause on `/sign-in`
 * so explicit logout and auth errors never loop.
 */
export function consoleAutoStartPath(
  query: ConsoleSignInQuery,
  login: ReturnType<typeof consoleLoginSettings>,
): string | null {
  if (!login) return null;
  if (query.signed_out || query.signout || query.error || query.console || query.session) {
    return null;
  }
  const safeReturn = query.returnTo ? returnPath(query.returnTo, login.redirectUri) : null;
  if (safeReturn && safeReturn !== "/") {
    return `${path}/start?returnTo=${encodeURIComponent(safeReturn)}`;
  }
  return `${path}/start`;
}

export type ConsoleSignInError =
  | "store_refused"
  | "store_required"
  | "cancelled"
  | "expired"
  | "role_required"
  | "store_unbound"
  | "rate_limited"
  | "unavailable"
  | "failed";

export interface ConsoleSignInNotice {
  readonly code: ConsoleSignInError;
  readonly tone: "warn" | "err";
  readonly title: string;
  readonly body: string;
  readonly action?: { readonly label: string; readonly href: string };
}

export function consoleStoresUrl(issuer: string): string {
  return `${issuer}/stores?app=commerce-admin`;
}

export function consoleSignInErrorPath(code: ConsoleSignInError): string {
  return `/sign-in?console=${code}`;
}

export function consoleSignInError(code: string | undefined, issuer: string): ConsoleSignInNotice | null {
  switch (code) {
    case "store_refused":
      return {
        code,
        tone: "err",
        title: "Console did not open this store",
        body: "Commerce must be on for the store, and you must be an owner or admin.",
        action: { label: "Choose another store in Console", href: consoleStoresUrl(issuer) },
      };
    case "store_required":
      return {
        code,
        tone: "warn",
        title: "Choose a store to continue",
        body: "Your Console organization has more than one store, or no store is selected for this session. Select a store in Console to open Commerce Admin.",
        action: { label: "Select a store in Console", href: consoleStoresUrl(issuer) },
      };
    case "cancelled":
      return {
        code,
        tone: "warn",
        title: "Console sign-in was cancelled",
        body: "Start Console sign-in again whenever you are ready, or use a store staff key below.",
      };
    case "expired":
      return {
        code,
        tone: "warn",
        title: "This link expired. Ask the store owner for a new one.",
        body: "Console links expire after 10 minutes or one use.",
      };
    case "role_required":
      return {
        code,
        tone: "err",
        title: "You do not have access to Commerce",
        action: { label: "Console home", href: issuer },
        body: "Commerce Admin requires an owner or admin role in your Console organization.",
      };
    case "store_unbound":
      return {
        code,
        tone: "err",
        title: "This store is not connected to Commerce Admin",
        body: "The store selected in Console is not bound to this Commerce deployment or is disabled. Choose another store in Console.",
        action: { label: "Manage stores in Console", href: consoleStoresUrl(issuer) },
      };
    case "rate_limited":
      return {
        code,
        tone: "warn",
        title: "Too many sign-in attempts",
        body: "Wait a moment and try signing in with Console again.",
      };
    case "unavailable":
      return {
        code,
        tone: "warn",
        title: "Console sign-in is temporarily unavailable",
        body: "We could not confirm your session with Console right now. Try again in a moment or sign in with a staff key.",
      };
    case "failed":
      return {
        code,
        tone: "err",
        title: "Console sign-in could not be completed",
        body: "Your Console sign-in response could not be verified. Start a fresh sign-in and try again.",
      };
    default:
      return null;
  }
}
