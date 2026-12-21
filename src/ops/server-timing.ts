import { isLivePaymentsAllowed } from "../payments/port.ts";
import type { Context } from "hono";
import { isLiveStripeKey, paymentsFor } from "../shop/payments.ts";
import { stripeSettingsFromEnv } from "../shop/settings.ts";

const ALLOWED_SERVER_TIMING_ENVS = new Set(["loadtest", "staging", "test"]);

export function serverTimingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.ARCHWAY_SERVER_TIMING !== "1" || isLivePaymentsAllowed("stripe", env)) return false;
  // Staging runs a production Node build. Only an explicitly named test deployment can opt in.
  const archwayEnv = env.ARCHWAY_ENV?.trim().toLowerCase();
  if (!archwayEnv || !ALLOWED_SERVER_TIMING_ENVS.has(archwayEnv)) return false;
  const vercel = env.VERCEL_ENV?.trim().toLowerCase();
  return vercel !== "production" && vercel !== "preview" && !isLiveStripeKey(stripeSettingsFromEnv(env).secretKey?.trim());
}

export function shopServerTimingEnabled(orgId: string): boolean {
  return serverTimingEnabled() && !paymentsFor(orgId).livemode;
}

export type ServerTimingMetric = "checkout-blocks" | "order-commit";

export function formatServerTiming(metric: ServerTimingMetric, durMs: number): string {
  if (!Number.isFinite(durMs) || durMs < 0) throw new RangeError("Invalid Server-Timing duration");
  return `${metric};dur=${durMs.toFixed(2)}`;
}

export function appendServerTiming(c: Context, metric: ServerTimingMetric, durMs: number): void {
  if (serverTimingEnabled() && Number.isFinite(durMs) && durMs >= 0) {
    c.header("Server-Timing", formatServerTiming(metric, durMs), { append: true });
  }
}
