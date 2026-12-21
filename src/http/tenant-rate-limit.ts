import type { MiddlewareHandler } from "hono";
import { orgInScope } from "../db/org-scope.ts";

const MINUTE_MS = 60_000;
type Bucket = { credit: number; updated: number };

function count(name: string, raw: string): number {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < 1 || !Number.isSafeInteger(value * MINUTE_MS)) {
    throw new Error(`${name} must be a positive whole number within the supported range`);
  }
  return value;
}

/**
 * All clients of a resolved shop share one bucket per process. Use per-IP limits at the edge
 * or WAF on public storefronts so one client cannot exhaust the shop's budget.
 * A request costs 60,000 units so each millisecond adds exactly RPM units.
 * X-RateLimit-Reset gives the next available request time in Unix epoch seconds.
 */
export function tenantRateLimit(env: NodeJS.ProcessEnv, maxOrgs = 10_000): MiddlewareHandler | undefined {
  const raw = env.ARCHWAY_TENANT_RATE_LIMIT_RPM?.trim();
  if (!raw) return;
  const rpm = count("ARCHWAY_TENANT_RATE_LIMIT_RPM", raw);
  const burst = env.ARCHWAY_TENANT_RATE_LIMIT_BURST?.trim();
  const capacity = (burst ? count("ARCHWAY_TENANT_RATE_LIMIT_BURST", burst) : rpm) * MINUTE_MS;
  const buckets = new Map<string, Bucket>();

  return async (c, next) => {
    const orgId = orgInScope();
    // Scheduled work and payment notifications must keep running when shoppers exhaust their budget.
    if (!orgId || c.req.path.startsWith("/internal/") || c.req.path.startsWith("/webhooks/")) return next();

    const previous = buckets.get(orgId);
    const now = Math.max(Date.now(), previous?.updated ?? 0);
    const credit = previous ? Math.min(capacity, previous.credit + (now - previous.updated) * rpm) : capacity;
    // Touching a key moves it to the back. An idle bucket can be forgotten once even an empty one would be full.
    buckets.delete(orgId);
    for (const [key, bucket] of buckets) {
      if (buckets.size < maxOrgs && (now - bucket.updated) * rpm < capacity) break;
      buckets.delete(key);
    }
    const allowed = credit >= MINUTE_MS;
    buckets.set(orgId, { credit: allowed ? credit - MINUTE_MS : credit, updated: now });
    if (allowed) return next();

    const waitMs = (MINUTE_MS - credit) / rpm;
    c.header("Retry-After", String(Math.ceil(waitMs / 1000)));
    c.header("X-RateLimit-Limit", String(rpm));
    c.header("X-RateLimit-Remaining", "0");
    c.header("X-RateLimit-Reset", String(Math.ceil((now + waitMs) / 1000)));
    c.header("Cache-Control", "no-store");
    return c.json({ error: "Too Many Requests" }, 429);
  };
}
