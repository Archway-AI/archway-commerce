import type { Context } from "hono";
import { clientOf } from "../customer/http.ts";
import type { Limiter, LimiterFactory } from "../orders/rate-limit.ts";

/** Scope quotas with resolved identifiers only. Omit the scope for IP-wide failures. */
export async function clientRetryAfter(c: Context, limiter: Limiter, scope?: string): Promise<number> {
  const client = clientOf(c);
  if (!client) return 0;
  return limiter.consume(scope ? `${scope}:${client}` : client);
}

export function throttled(c: Context, seconds: number) {
  return c.json({ error: "too_many_requests" }, 429, { "Retry-After": String(seconds), "Cache-Control": "no-store" });
}

/** Both dispatch failures and failed client authentication consume the same deployment window. */
export function tokenFailureLimiter(limiter: LimiterFactory, kind: "app" | "customer") {
  return limiter({ name: `${kind}-oauth-token`, max: 60, windowMs: 60_000 });
}

export function authenticatedTokenLimiter(limiter: LimiterFactory, kind: "app" | "customer") {
  return limiter({ name: `${kind}-oauth-authenticated`, max: 600, windowMs: 60_000 });
}
