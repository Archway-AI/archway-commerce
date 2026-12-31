// Failed staff-key sign-ins per client, the engine's own bound for its order pages (src/orders/rate-limit.ts: 5 in 10 minutes). It lives in one
// process, so each serverless instance counts for itself: it slows online guessing and does not replace a strong key.

export const SIGN_IN_FAILURES_PER_CLIENT = 5;
export const SIGN_IN_WINDOW_MS = 10 * 60 * 1000;
const MAX_CLIENTS = 1000;

export function trustedProxyHops(env: Record<string, string | undefined> = process.env): number {
  const raw = env.TRUST_PROXY_HOPS?.trim();
  if (!raw || !/^[1-9]\d*$/.test(raw)) return 1;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed <= 16 ? parsed : 1;
}

/**
 * The caller's address when a proxy that overwrites x-real-ip / x-forwarded-for sits in front (Vercel; TRUST_PROXY=true elsewhere), else undefined:
 * those headers are the caller's own words without one, and counting by them would let a stranger lock someone else out.
 * When X-Real-IP is absent, selects right-to-left using TRUST_PROXY_HOPS (default 1) so attacker-controlled leftmost X-Forwarded-For values cannot spoof it.
 */
export function signInClient(request: Request, env: Record<string, string | undefined> = process.env): string | undefined {
  const set = env.TRUST_PROXY?.trim().toLowerCase();
  const trusted = set === "true" || set === "1" ? true : set === "false" || set === "0" ? false : Boolean(env.VERCEL);
  if (!trusted) return undefined;
  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  const forwarded = request.headers.get("x-forwarded-for");
  if (!forwarded) return undefined;
  const parts = forwarded.split(",").map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return undefined;
  const hops = trustedProxyHops(env);
  return parts[Math.max(0, parts.length - hops)];
}

export class SignInLimiter {
  readonly #failures = new Map<string, number[]>();

  /** Seconds until `client` may try again: 0 when it may try now. */
  retryAfterSeconds(client: string): number {
    const recent = this.#recent(client);
    const oldest = recent[0];
    if (recent.length < SIGN_IN_FAILURES_PER_CLIENT || oldest === undefined) return 0;
    return Math.max(1, Math.ceil((oldest + SIGN_IN_WINDOW_MS - Date.now()) / 1000));
  }

  fail(client: string): void {
    const recent = [...this.#recent(client), Date.now()];
    this.#failures.delete(client); // re-inserted as the newest, so the oldest client is the first one dropped
    this.#failures.set(client, recent);
    while (this.#failures.size > MAX_CLIENTS) this.#failures.delete(this.#failures.keys().next().value!);
  }

  clear(client: string): void {
    this.#failures.delete(client);
  }

  #recent(client: string): number[] {
    const since = Date.now() - SIGN_IN_WINDOW_MS;
    return (this.#failures.get(client) ?? []).filter((t) => t > since);
  }
}

export const signInFailures = new SignInLimiter();
