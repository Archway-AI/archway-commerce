// Failed staff-key sign-ins per client, the engine's own bound for its order pages (src/orders/rate-limit.ts: 5 in 10 minutes). It lives in one
// process, so each serverless instance counts for itself: it slows online guessing and does not replace a strong key.

export const SIGN_IN_FAILURES_PER_CLIENT = 5;
export const SIGN_IN_WINDOW_MS = 10 * 60 * 1000;
// Without a trusted address, all staff share one budget per process.
const DIRECT_FAILURES = 30;
const MAX_CLIENTS = 1000;

export function trustedProxyHops(env: Record<string, string | undefined> = process.env): number {
  const raw = env.TRUST_PROXY_HOPS?.trim();
  if (!raw || !/^[1-9]\d*$/.test(raw)) return 1;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed <= 16 ? parsed : 1;
}

function forwardedClient(forwarded: string | null, env: Record<string, string | undefined>): string | undefined {
  if (!forwarded) return undefined;
  const parts = forwarded.split(",").map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return undefined;
  const hops = trustedProxyHops(env);
  return parts[Math.max(0, parts.length - hops)];
}

/**
 * The caller's address when a proxy sits in front (TRUST_PROXY=true/1 or Vercel Edge), else undefined.
 * Explicit TRUST_PROXY selects right-to-left from X-Forwarded-For using TRUST_PROXY_HOPS first so
 * attacker-supplied X-Real-IP headers cannot spoof the client, falling back to X-Real-IP only when
 * X-Forwarded-For is absent. Vercel mode prefers Vercel's authoritative X-Real-IP first.
 */
export function signInClient(request: Request, env: Record<string, string | undefined> = process.env): string | undefined {
  const set = env.TRUST_PROXY?.trim().toLowerCase();
  const explicitProxy = set === "true" || set === "1";
  const vercel = !explicitProxy && set !== "false" && set !== "0" && Boolean(env.VERCEL);
  if (!explicitProxy && !vercel) return undefined;
  const realIp = request.headers.get("x-real-ip")?.trim() || undefined;
  const rawForwarded = request.headers.get("x-forwarded-for");
  const forwarded = forwardedClient(rawForwarded, env);
  if (explicitProxy) {
    if (rawForwarded !== null) return forwarded;
    return realIp;
  }
  return realIp ?? forwarded;
}

function failureLimit(client: string | undefined) {
  return client === undefined ? DIRECT_FAILURES : SIGN_IN_FAILURES_PER_CLIENT;
}

export class SignInLimiter {
  readonly #failures = new Map<string | undefined, number[]>();

  /** Seconds until `client` may try again: 0 when it may try now. */
  retryAfterSeconds(client: string | undefined): number {
    const recent = this.#recent(client);
    const oldest = recent[0];
    if (recent.length < failureLimit(client) || oldest === undefined) return 0;
    return Math.max(1, Math.ceil((oldest + SIGN_IN_WINDOW_MS - Date.now()) / 1000));
  }

  fail(client: string | undefined): void {
    const recent = [...this.#recent(client), Date.now()];
    // Concurrent requests can finish after the budget is exhausted.
    if (recent.length > failureLimit(client)) return;
    this.#failures.delete(client); // re-inserted as the newest, so the oldest client is the first one dropped
    this.#failures.set(client, recent);
    while (this.#failures.size > MAX_CLIENTS) this.#failures.delete(this.#failures.keys().next().value!);
  }

  clear(client: string): void {
    this.#failures.delete(client);
  }

  #recent(client: string | undefined): number[] {
    const since = Date.now() - SIGN_IN_WINDOW_MS;
    return (this.#failures.get(client) ?? []).filter((t) => t > since);
  }
}

export const signInFailures = new SignInLimiter();
