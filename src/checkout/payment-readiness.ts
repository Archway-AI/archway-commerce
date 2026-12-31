// One shared rule for whether a shop can take a checkout payment now, used by checkout (core.ts, start.ts)
// and GET /payments (shop/payments-admin.ts). Market limits (US/CA) and cart-specific requirements depend on
// the buyer or cart and are intentionally outside shop-level usability.
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { selectRoute } from "../payments/accounts.ts";
import type { PaymentProviderId, Route } from "../payments/port.ts";
import type { CheckoutDeps } from "./config.ts";
import { eligibleRoutingAccountIds, type CheckoutCandidate, type CheckoutRule } from "./routing.ts";

export type CheckoutPaymentDeps = Pick<
  CheckoutDeps,
  | "stripe"
  | "checkoutUi"
  | "stripePublishableKey"
  | "adyen"
  | "adyenPrimary"
  | "paypal"
  | "paypalPrimary"
  | "hostedCard"
  | "hostedCardPrimary"
  | "braintreePrimary"
  | "braintreeLive"
  | "registry"
  | "paymentsShop"
>;

/** Primary provider checkout attempts for this shop's CheckoutDeps. */
export function checkoutPrimaryProvider(
  deps: Pick<CheckoutDeps, "paypalPrimary" | "adyenPrimary" | "hostedCardPrimary" | "braintreePrimary">,
): PaymentProviderId {
  if (deps.paypalPrimary) return "paypal";
  if (deps.adyenPrimary) return "adyen";
  if (deps.hostedCardPrimary) return deps.hostedCardPrimary;
  if (deps.braintreePrimary) return "braintree";
  return "stripe";
}

/** Whether Stripe has its server client and (in embedded Elements mode) a valid publishable key. */
export function isStripeCheckoutReady(
  deps: Pick<CheckoutDeps, "stripe" | "checkoutUi" | "stripePublishableKey">,
): boolean {
  return Boolean(deps.stripe && (deps.checkoutUi !== "elements" || deps.stripePublishableKey));
}

/**
 * Exact pre-checkout configuration check run by checkout/core.ts and reused by GET /payments.
 * Pass the already-resolved `adyen` config when calling from core.ts to avoid resolving twice.
 */
export function isCheckoutPaymentConfigured(
  deps: CheckoutPaymentDeps,
  adyen = deps.adyen?.(deps.paymentsShop ?? ""),
): boolean {
  if (deps.paypalPrimary) return Boolean(deps.paypal && deps.registry);
  if (deps.adyenPrimary) return Boolean(adyen);
  if (deps.hostedCardPrimary) return Boolean(deps.hostedCard?.provider === deps.hostedCardPrimary && deps.registry);
  if (deps.braintreePrimary) return deps.braintreeLive !== undefined;
  return isStripeCheckoutReady(deps);
}

/** Configured live/test mode per payment provider for smart routing (shared by checkout/core.ts and GET /payments). */
export function checkoutProviderModes(
  deps: CheckoutPaymentDeps & Pick<CheckoutDeps, "stripeLivemode">,
  adyen = deps.adyen?.(deps.paymentsShop ?? ""),
): Partial<Record<PaymentProviderId, boolean>> {
  const stripeReady = isStripeCheckoutReady(deps);
  const { hostedCard } = deps;
  return {
    paypal: deps.registry ? deps.paypal?.live : undefined,
    stripe: stripeReady ? deps.stripeLivemode ?? false : undefined,
    braintree: deps.registry ? deps.braintreeLive : undefined,
    adyen: adyen?.live,
    ...(hostedCard && deps.registry && { [hostedCard.provider]: hostedCard.live }),
  };
}

/**
 * Payment route candidates for a shop (expects outer `base.cm__shops s` alias).
 * Shared between checkoutPolicy in checkout/start.ts and GET /payments in shop/payments-admin.ts.
 */
export const paymentRoutesSql = (orgId: SQL) => sql`
  coalesce((select json_agg(json_build_object(
    'stripeAccount', case when p.auth_mode = 'connect_standard' then p.merchant_ref end,
    'retired', p.retired_at is not null, 'accepting', p.accepting and (p.auth_mode <> 'oauth_partner' or p.charges_enabled is true), 'active', m.active,
    'provider', p.payment_provider, 'accountId', p.id, 'merchantAccountId', m.id, 'live', p.live,
    'currency', m.currency, 'region', m.region, 'isDefault', m.is_default,
    'primary', s.default_payment_account_id, 'primaryProvider', s.default_payment_provider,
    'wallet', s.wallet_payment_account_id, 'walletProvider', s.wallet_payment_provider,
    'connected', m.external_ref = p.merchant_ref and p.merchant_ref not like 'pending:%'
      and (case when p.auth_mode = 'connect_standard' then p.charges_enabled is true and s.stripe_account_id = p.merchant_ref
        else s.stripe_account_id is null or s.stripe_account_id = p.merchant_ref end)))
    from base.cm__payment_accounts p join base.cm__payment_merchant_accounts m
      on m.org_id = p.org_id and m.provider_account_id = p.id
    where p.org_id = ${orgId}), '[]')`;

/**
 * Shared WHERE predicate for active checkout routing rules (expects alias `r` on `base.cm__payment_routing_rules`).
 * Cart-specific predicates (such as `r.product_tag`) belong only to checkoutPolicy.
 */
export const activeCheckoutRuleWhereSql = (orgId: SQL) => sql`
  r.org_id = ${orgId} and r.retired_at is null and (r.channel is null or r.channel = 'checkout')
  and r.billing_country is null and r.payment_method_family is null and r.risk_tag is null`;

/** Active checkout routing rule targets and fallbacks for one shop (used by GET /payments). */
export const paymentRulesSql = (orgId: SQL) => sql`
  coalesce((select json_agg(json_build_object(
    'primary', r.merchant_account_id,
    'fallbacks', array(select f.merchant_account_id from base.cm__payment_routing_fallbacks f
      where f.org_id = r.org_id and f.rule_id = r.id order by f.position)))
    from base.cm__payment_routing_rules r
    where ${activeCheckoutRuleWhereSql(orgId)}), '[]')`;

/** Exact primary-provider gate checked by checkout/start.ts before selecting a non-smart payment route. */
export function isPrimaryProviderAllowed(
  provider: PaymentProviderId,
  primaryProvider: string | null,
  hostedCard: boolean,
): boolean {
  if (provider === "adyen") return primaryProvider === "adyen";
  if (provider === "stripe") return !primaryProvider || primaryProvider === "stripe";
  return !((hostedCard || primaryProvider) && primaryProvider !== provider);
}

/** Selects the default active checkout route for a provider, mode and currency (checkout/start.ts paymentRoute). */
export function selectCandidateRoute(
  routes: readonly CheckoutCandidate[],
  orgId: string,
  provider: PaymentProviderId,
  live: boolean,
  currency: string,
): Route | undefined {
  const candidates = routes.filter((r) => r.provider === provider && r.live === live && !r.retired && r.accepting && r.active);
  try {
    const selected = selectRoute(candidates, orgId, provider, currency);
    if (provider === "stripe") {
      const connected = candidates.filter((r) => r.connected);
      if (connected.length !== 1 || connected[0].merchantAccountId !== selected.merchantAccountId) return undefined;
    }
    return selected;
  } catch {
    return undefined;
  }
}

/** Verifies that a selected Stripe route is connected and matches the configured Stripe account (checkout/start.ts). */
export function stripeRouteBindingValid(
  routes: readonly CheckoutCandidate[],
  route: Route,
  stripeAccount?: string,
): boolean {
  const binding = routes.find((r) => r.merchantAccountId === route.merchantAccountId);
  return Boolean(binding?.connected && (binding.stripeAccount ?? undefined) === stripeAccount);
}

export type CheckoutRuleTarget = Pick<CheckoutRule, "primary" | "fallbacks">;

/**
 * Whether at least one active checkout rule has a target (or fallback, when its primary is active)
 * that checkoutRoute could follow in this mode, without mutating routingHealth.
 */
export function hasFollowableCheckoutRule(
  routes: readonly CheckoutCandidate[],
  rules: readonly CheckoutRuleTarget[],
  modes: Partial<Record<PaymentProviderId, boolean>>,
  live: boolean,
  stripeAccount?: string,
  stripeLiveAllowed?: () => boolean,
): boolean {
  if (rules.length === 0) return false;
  const { active, eligible } = eligibleRoutingAccountIds(routes, modes, live);
  const byId = new Map(routes.map((r) => [r.merchantAccountId, r]));
  const canUse = (merchantAccountId: string) => {
    if (!eligible.has(merchantAccountId)) return false;
    const route = byId.get(merchantAccountId);
    if (!route) return false;
    if (route.provider === "stripe") {
      if (live && !(stripeLiveAllowed?.() ?? false)) return false;
      return (route.stripeAccount ?? undefined) === stripeAccount;
    }
    return true;
  };
  return rules.some((rule) => {
    const targets = active.has(rule.primary) ? [rule.primary, ...rule.fallbacks] : [rule.primary];
    return targets.some(canUse);
  });
}

export type CheckoutReadinessInput = {
  orgId: string;
  deps: CheckoutPaymentDeps & Pick<CheckoutDeps, "stripeLivemode" | "stripeAccount" | "stripeLiveAllowed">;
  currency: string;
  hasAccounts: boolean;
  primaryProvider: string | null;
  routes: readonly CheckoutCandidate[];
  rules?: readonly CheckoutRuleTarget[];
  taxMode?: "none" | "stripe_tax" | (string & {}) | null;
};

export type CheckoutReadinessResult = {
  usable: boolean;
  provider: PaymentProviderId;
  configured: boolean;
  liveBlocked: boolean;
  routeOk: boolean;
  taxBlocked: boolean;
};

/**
 * Evaluates shop-level checkout payment readiness using the exact same configuration, live-gate,
 * default-route, tax-mode, and routing-rule eligibility rules as checkout/core.ts, checkout/start.ts, and checkout/routing.ts.
 */
export function checkoutPaymentReadiness(input: CheckoutReadinessInput): CheckoutReadinessResult {
  const { orgId, deps, currency, hasAccounts, primaryProvider, routes, rules = [], taxMode } = input;
  const provider = checkoutPrimaryProvider(deps);
  const adyen = deps.adyen?.(deps.paymentsShop ?? "");
  const configured = isCheckoutPaymentConfigured(deps, adyen);
  const live =
    provider === "paypal"
      ? Boolean(deps.paypal?.live)
      : provider === "adyen"
        ? Boolean(adyen?.live)
        : provider === "nmi" || provider === "authorizenet"
          ? Boolean(deps.hostedCard?.live)
          : provider === "braintree"
            ? Boolean(deps.braintreeLive)
            : Boolean(deps.stripeLivemode);
  const liveBlocked = provider === "stripe" && live && !(deps.stripeLiveAllowed?.() ?? false);
  const taxActive = Boolean(taxMode && taxMode !== "none");

  let defaultRouteOk = true;
  if (provider === "stripe") {
    if (hasAccounts) {
      if (!isPrimaryProviderAllowed("stripe", primaryProvider, false)) {
        defaultRouteOk = false;
      } else {
        const selected = selectCandidateRoute(routes, orgId, "stripe", live, currency);
        defaultRouteOk = Boolean(selected && stripeRouteBindingValid(routes, selected, deps.stripeAccount));
      }
    }
  } else {
    const hostedCard = provider === "nmi" || provider === "authorizenet";
    if (!isPrimaryProviderAllowed(provider, primaryProvider, hostedCard)) {
      defaultRouteOk = false;
    } else {
      defaultRouteOk = Boolean(selectCandidateRoute(routes, orgId, provider, live, currency));
    }
  }

  const modes = checkoutProviderModes(deps, adyen);
  const followableRule = hasFollowableCheckoutRule(
    routes,
    rules,
    taxActive ? { stripe: modes.stripe } : modes,
    live,
    deps.stripeAccount,
    deps.stripeLiveAllowed,
  );
  const taxBlocked = taxActive && provider !== "stripe" && !followableRule;
  const routeOk = defaultRouteOk || followableRule;

  return {
    usable: configured && !liveBlocked && !taxBlocked && routeOk,
    provider,
    configured,
    liveBlocked,
    routeOk,
    taxBlocked,
  };
}
