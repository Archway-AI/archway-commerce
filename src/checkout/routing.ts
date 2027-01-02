import { logger } from "../ops/log.ts";
import type { RouteCandidate } from "../payments/accounts.ts";
import type { Failure, Route } from "../payments/port.ts";
import { PaymentCircuitBreaker, type PaymentOutcome } from "../payments/routing-health.ts";
import { evaluateRoutingTargets } from "../payments/smart-routing.ts";
import { CheckoutRefused } from "./refusal.ts";

export const routingHealth = new PaymentCircuitBreaker({ windowMs: 30_000, minSamples: 5, minFailures: 5 });

export type CheckoutCandidate = RouteCandidate & {
  stripeAccount?: string | null; provider: Route["paymentProvider"]; connected: boolean; retired: boolean; accepting: boolean; active: boolean;
};
export type CheckoutRule = {
  id: string; priority: number; currency: string | null; country: string | null;
  min: string | null; max: string | null; primary: string; refuse: boolean; fallbacks: string[];
};

/** Whether a route candidate is active, unretired, and accepting payments. */
export function isRouteCandidateActive(r: Pick<CheckoutCandidate, "active" | "retired" | "accepting">): boolean {
  return r.active && !r.retired && r.accepting;
}

/**
 * Pure routing-target eligibility shared by checkoutRoute and GET /payments (never mutates routingHealth).
 * `active`: merchant accounts that are active, unretired, and accepting.
 * `eligible`: active accounts in `live` mode whose provider is configured in that mode (and for Stripe, the unique connected account).
 */
export function eligibleRoutingAccountIds(
  routes: readonly CheckoutCandidate[],
  modes: Partial<Record<Route["paymentProvider"], boolean>>,
  live: boolean,
  ineligibleAccountIds?: ReadonlySet<string>,
): { active: Set<string>; eligible: Set<string> } {
  const activeRoutes = routes.filter(isRouteCandidateActive);
  const active = new Set(activeRoutes.map((r) => r.merchantAccountId));
  const connected = activeRoutes.filter((r) => r.provider === "stripe" && r.live === live && r.connected);
  const eligible = new Set(
    activeRoutes
      .filter((r) =>
        !ineligibleAccountIds?.has(r.merchantAccountId) &&
        r.live === live &&
        modes[r.provider] === live &&
        (r.provider !== "stripe" || (connected.length === 1 && connected[0] === r)),
      )
      .map((r) => r.merchantAccountId),
  );
  return { active, eligible };
}

export function checkoutRoute(orgId: string, routes: CheckoutCandidate[], rules: CheckoutRule[],
  modes: Partial<Record<Route["paymentProvider"], boolean>>, live: boolean,
  checkoutId: string, context: { currency: string; country?: string | null; amountMinor: bigint },
  ineligibleAccountIds?: ReadonlySet<string>) {
  const now = Date.now();
  const { active, eligible } = eligibleRoutingAccountIds(routes, modes, live, ineligibleAccountIds);
  const { result, inactive } = evaluateRoutingTargets({
    orgId, live, context,
    rules: rules.map(r => ({
      id: r.id, orgId, priority: r.priority, active: true, retiredAt: null,
      match: { currency: r.currency, country: r.country, minAmountMinor: r.min === null ? null : BigInt(r.min),
        maxAmountMinor: r.max === null ? null : BigInt(r.max) },
      primaryAccountId: r.primary, onInactiveTarget: r.refuse ? "fail_closed" : "skip",
    })),
    fallbacks: rules.filter(r => active.has(r.primary)).flatMap(r =>
      r.fallbacks.map((accountId, i) => ({ ruleId: r.id, position: i + 1, accountId }))),
    accounts: routes.map(r => ({
      id: r.merchantAccountId, provider: r.provider, live: r.live, active: r.active, retired: r.retired,
      retiredAt: null, accepting: r.accepting,
      supportedCurrencies: !eligible.has(r.merchantAccountId)
        ? [] : r.currency ? [r.currency] : undefined,
    })),
    openCircuits: new Set(routes.filter(r => !routingHealth.peekEligible(orgId, r.merchantAccountId, now)).map(r => r.merchantAccountId)),
  });
  for (const skip of inactive) logger.warn("payments.routing.inactive_target", { orgId, ...skip });
  if (!result) return;
  if (!result.ok) throw new CheckoutRefused("unavailable", "This payment method is unavailable for this checkout.");
  const { accountId, merchantAccountId, provider } = routes.find(r => r.merchantAccountId === result.selectedAccountId)!;
  routingHealth.isEligible(orgId, merchantAccountId, now, checkoutId);
  return Object.freeze({ orgId, paymentProvider: provider, accountId, merchantAccountId, live });
}

export async function observeSession<T>(route: Route | undefined, checkoutId: string, create: () => Promise<T>,
  failure?: (response: T) => Failure | undefined) {
  if (!route) return create();
  const { orgId, merchantAccountId } = route;
  routingHealth.isEligible(orgId, merchantAccountId, Date.now(), checkoutId);
  let outcome: PaymentOutcome = "unknown";
  try {
    const result = await create();
    const error = failure?.(result);
    outcome = !error ? "success" : error.kind === "decline" ? "buyer_decline"
      : (error.kind === "provider" ? error.unknown : error.outcome === "unknown") ? "unknown" : "provider_failure";
    return result;
  } catch (error) {
    if (error instanceof Error && error.name === "StripeCardError") outcome = "buyer_decline";
    throw error;
  } finally {
    if (outcome !== "buyer_decline") routingHealth.recordOutcome(orgId, merchantAccountId, outcome, Date.now(), checkoutId);
  }
}
