// One shared rule for whether a shop can take a checkout payment now, used by checkout (core.ts, start.ts)
// and GET /payments (shop/payments-admin.ts). Buyer destination and cart-specific requirements depend on
// the buyer or cart; store-level country and Braintree 3DS eligibility are enforced here so Admin matches checkout.
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { selectRoute } from "../payments/accounts.ts";
import { BRAINTREE_SDK_3DS_LINKAGE_PROVEN } from "../payments/braintree-sdk.ts";
import type { PaymentProviderId, Route } from "../payments/port.ts";
import { evaluateBraintreeCardPolicy, isBraintreeUnproven3dsCountry, isolatedOrigin } from "./braintree-3ds.ts";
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

type BraintreeGatewayLike = {
  route: Route;
  threeDSecureLinkageProven?: boolean;
  verifyChallenge?: unknown;
};

function findRegisteredBraintreeGateway(
  orgId: string,
  deps: Pick<CheckoutDeps, "registry">,
  candidate: Pick<CheckoutCandidate, "accountId" | "merchantAccountId" | "live">,
): BraintreeGatewayLike | undefined {
  if (!deps.registry) return undefined;
  try {
    const gateway = deps.registry(orgId).get(candidate.merchantAccountId) as BraintreeGatewayLike | undefined;
    if (
      gateway &&
      gateway.route.paymentProvider === "braintree" &&
      gateway.route.orgId === orgId &&
      gateway.route.accountId === candidate.accountId &&
      gateway.route.merchantAccountId === candidate.merchantAccountId &&
      gateway.route.live === candidate.live
    ) {
      return gateway;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function braintreeRoute3dsState(
  orgId: string,
  deps: Pick<CheckoutDeps, "registry">,
  candidate: Pick<CheckoutCandidate, "accountId" | "merchantAccountId" | "live">,
): { proven: boolean; canVerifyChallenge: boolean } {
  if (BRAINTREE_SDK_3DS_LINKAGE_PROVEN) return { proven: true, canVerifyChallenge: true };
  const gateway = findRegisteredBraintreeGateway(orgId, deps, candidate);
  if (!gateway || gateway.threeDSecureLinkageProven !== true) {
    return { proven: false, canVerifyChallenge: false };
  }
  return { proven: true, canVerifyChallenge: Boolean(gateway.verifyChallenge) };
}

function followableRuleTargets(
  routes: readonly CheckoutCandidate[],
  rules: readonly CheckoutRuleTarget[],
  modes: Partial<Record<PaymentProviderId, boolean>>,
  live: boolean,
  stripeAccount?: string,
  stripeLiveAllowed?: () => boolean,
  ineligibleAccountIds?: ReadonlySet<string>,
): CheckoutCandidate[] {
  if (rules.length === 0) return [];
  const { active, eligible } = eligibleRoutingAccountIds(routes, modes, live, ineligibleAccountIds);
  const byId = new Map(routes.map((r) => [r.merchantAccountId, r]));
  const usableTarget = (merchantAccountId: string): CheckoutCandidate | undefined => {
    if (!eligible.has(merchantAccountId)) return undefined;
    const route = byId.get(merchantAccountId);
    if (!route) return undefined;
    if (route.provider === "stripe") {
      if (live && !(stripeLiveAllowed?.() ?? false)) return undefined;
      return (route.stripeAccount ?? undefined) === stripeAccount ? route : undefined;
    }
    return route;
  };
  const matched: CheckoutCandidate[] = [];
  for (const rule of rules) {
    const targets = active.has(rule.primary) ? [rule.primary, ...rule.fallbacks] : [rule.primary];
    const first = targets.map(usableTarget).find((r): r is CheckoutCandidate => r !== undefined);
    if (first) matched.push(first);
  }
  return matched;
}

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
  ineligibleAccountIds?: ReadonlySet<string>,
): boolean {
  return (
    followableRuleTargets(routes, rules, modes, live, stripeAccount, stripeLiveAllowed, ineligibleAccountIds).length > 0
  );
}

export type CheckoutReadinessInput = {
  orgId: string;
  deps: CheckoutPaymentDeps &
    Pick<
      CheckoutDeps,
      | "stripeLivemode"
      | "stripeAccount"
      | "stripeLiveAllowed"
      | "braintreeThreeDSecure"
      | "challengeOrigin"
      | "threeDSecureSecret"
    > &
    Partial<Pick<CheckoutDeps, "checkoutOrigin" | "tag">>;
  currency: string;
  shopCountry?: string | null;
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
  braintreeGeoBlocked: boolean;
  braintreeCardsBlocked: boolean;
  braintreeRouteUsable: boolean;
  braintree3dsLinkageProven: boolean;
  followableFallbackProviders: readonly PaymentProviderId[];
};

/**
 * Evaluates shop-level checkout payment readiness using the exact same configuration, live-gate,
 * default-route, tax-mode, Braintree geographic/3DS, and routing-rule eligibility rules as
 * checkout/core.ts, checkout/start.ts, checkout/braintree-3ds.ts, and checkout/routing.ts.
 */
export function checkoutPaymentReadiness(input: CheckoutReadinessInput): CheckoutReadinessResult {
  const { orgId, deps, currency, shopCountry, hasAccounts, primaryProvider, routes, rules = [], taxMode } = input;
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
  const normalizedShopCountry = shopCountry?.trim().toUpperCase() || null;
  const shopUsOrCa = isBraintreeUnproven3dsCountry(normalizedShopCountry);
  const braintreePolicy = deps.braintreeThreeDSecure ?? "off";

  let defaultRouteOk = true;
  let selectedBraintreeRoute: Route | undefined;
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
      const selected = selectCandidateRoute(routes, orgId, provider, live, currency);
      if (provider === "braintree") selectedBraintreeRoute = selected;
      defaultRouteOk = Boolean(selected);
    }
  }

  const defaultBraintree3ds = selectedBraintreeRoute
    ? braintreeRoute3dsState(orgId, deps, selectedBraintreeRoute)
    : { proven: BRAINTREE_SDK_3DS_LINKAGE_PROVEN, canVerifyChallenge: BRAINTREE_SDK_3DS_LINKAGE_PROVEN };
  const defaultBraintreeGeoEligible = shopUsOrCa || (braintreePolicy !== "off" && defaultBraintree3ds.proven);

  const rawModes = checkoutProviderModes(deps, adyen);
  const modes: Partial<Record<PaymentProviderId, boolean>> = taxActive
    ? { stripe: rawModes.stripe }
    : { ...rawModes };
  let ineligibleBraintreeIds: Set<string> | undefined;
  if (!shopUsOrCa && modes.braintree !== undefined) {
    if (braintreePolicy === "off") {
      delete modes.braintree;
    } else {
      let anyProvenBraintree = false;
      for (const candidate of routes) {
        if (
          candidate.provider !== "braintree" ||
          candidate.live !== live ||
          candidate.retired ||
          !candidate.accepting ||
          !candidate.active
        ) {
          continue;
        }
        if (braintreeRoute3dsState(orgId, deps, candidate).proven) {
          anyProvenBraintree = true;
        } else {
          (ineligibleBraintreeIds ??= new Set()).add(candidate.merchantAccountId);
        }
      }
      if (!anyProvenBraintree) delete modes.braintree;
    }
  }

  const ruleTargets = followableRuleTargets(
    routes,
    rules,
    modes,
    live,
    deps.stripeAccount,
    deps.stripeLiveAllowed,
    ineligibleBraintreeIds,
  );
  const followableRule = ruleTargets.length > 0;
  const followableBraintreeTargets = ruleTargets.filter((r) => r.provider === "braintree");
  const followableFallbackProviders = [...new Set(ruleTargets.map((r) => r.provider).filter((p) => p !== provider))];

  const taxBlocked = taxActive && provider !== "stripe" && !followableRule;
  const braintreeGeoBlocked = provider === "braintree" && !defaultBraintreeGeoEligible && !followableRule;
  const routeOk = defaultRouteOk || followableRule;
  const usable = configured && !liveBlocked && !taxBlocked && !braintreeGeoBlocked && routeOk;

  const eligibleBraintreeCandidates: Pick<CheckoutCandidate, "accountId" | "merchantAccountId" | "live">[] = [];
  if (provider === "braintree" && configured && !liveBlocked && !taxActive) {
    if (selectedBraintreeRoute && defaultBraintreeGeoEligible) {
      eligibleBraintreeCandidates.push(selectedBraintreeRoute);
    }
    for (const target of followableBraintreeTargets) {
      eligibleBraintreeCandidates.push(target);
    }
  }
  const braintreeRouteUsable = eligibleBraintreeCandidates.length > 0;
  const braintree3dsLinkageProven =
    provider === "braintree"
      ? eligibleBraintreeCandidates.length > 0
        ? eligibleBraintreeCandidates.some((c) => braintreeRoute3dsState(orgId, deps, c).proven)
        : defaultBraintree3ds.proven
      : false;

  let braintreeCardsBlocked = false;
  if (provider === "braintree") {
    const canCandidateAcceptCards = (
      state: { proven: boolean; canVerifyChallenge: boolean },
      candidateLive: boolean,
    ) => {
      const candidateChallengeOrigin =
        state.proven &&
        state.canVerifyChallenge &&
        deps.threeDSecureSecret &&
        deps.checkoutOrigin &&
        deps.tag
          ? isolatedOrigin(
              { challengeOrigin: deps.challengeOrigin, checkoutOrigin: deps.checkoutOrigin, tag: deps.tag },
              candidateLive,
            )
          : undefined;
      return !evaluateBraintreeCardPolicy({
        policy: braintreePolicy,
        geography: {
          shopCountry: normalizedShopCountry,
          shippingCountry: normalizedShopCountry,
          currency,
        },
        threeDSecureLinkageProven: state.proven,
        challengeOrigin: candidateChallengeOrigin,
      }).blocked;
    };
    if (braintreeGeoBlocked) {
      braintreeCardsBlocked = true;
    } else if (braintreeRouteUsable) {
      braintreeCardsBlocked = !eligibleBraintreeCandidates.some((candidate) =>
        canCandidateAcceptCards(braintreeRoute3dsState(orgId, deps, candidate), candidate.live),
      );
    } else {
      braintreeCardsBlocked = !canCandidateAcceptCards(defaultBraintree3ds, live);
    }
  }

  return {
    usable,
    provider,
    configured,
    liveBlocked,
    routeOk,
    taxBlocked,
    braintreeGeoBlocked,
    braintreeCardsBlocked,
    braintreeRouteUsable,
    braintree3dsLinkageProven,
    followableFallbackProviders,
  };
}
