import { paypalCapabilities } from "./paypal-adapter.ts";
import type { PaymentProviderId, Route } from "./port.ts";

export type RoutingRule = {
  id: string;
  orgId: string;
  priority: number;
  active: boolean;
  retiredAt: Date | string | null;
  match: {
    currency?: string | null;
    country?: string | null;
    paymentMethod?: string | null;
    minAmountMinor?: bigint | null;
    maxAmountMinor?: bigint | null;
    marketId?: string | null;
    subscription?: boolean | null;
  };
  primaryAccountId: string;
  onInactiveTarget: "skip" | "fail_closed";
};

export type RoutingFallback = { ruleId: string; position: number; accountId: string };

export type RoutingAccountState = {
  id: string;
  provider: PaymentProviderId;
  active: boolean;
  accepting?: boolean;
  retired?: boolean;
  retiredAt: Date | string | null;
  live: boolean;
  supportedCurrencies?: readonly string[];
  supportedMethods?: readonly string[];
};

export type RoutingContext = {
  currency: string;
  country?: string | null;
  paymentMethod?: string | null;
  amountMinor: bigint;
  marketId?: string | null;
  isSubscription?: boolean | null;
};

export type RoutingDecision = {
  selectedAccountId: string;
  provider: PaymentProviderId;
  matchedRuleId: string | null;
  usedFallback: boolean;
  skippedTargets: {
    accountId: string;
    reason: "retired" | "not_accepting" | "mid_inactive" | "circuit_open" | "unsupported";
  }[];
};

export type RoutingInput = {
  orgId: string;
  live: boolean;
  rules: readonly RoutingRule[];
  fallbacks: readonly RoutingFallback[];
  accounts: readonly RoutingAccountState[];
  context: RoutingContext;
  openCircuits: ReadonlySet<string>;
  selectRoute: () => Route;
};

export type RoutingResult =
  | ({ ok: true } & RoutingDecision)
  | { ok: false; code: "inactive_target"; ruleId: string; accountId: string };

function isActive(rule: RoutingRule) {
  return rule.active && rule.retiredAt === null;
}

export function validateRoutingRule(
  rule: RoutingRule, fallbacks: readonly RoutingFallback[], existingRules: readonly RoutingRule[] = [],
): void {
  if (!Number.isSafeInteger(rule.priority) || rule.priority < 0) throw new Error("Invalid routing priority");
  const { minAmountMinor: min, maxAmountMinor: max } = rule.match;
  if ((min != null && min < 0n) || (max != null && max < 0n) || (min != null && max != null && min > max)) {
    throw new Error("Invalid routing amount range");
  }
  const others = existingRules.filter(r => r.orgId === rule.orgId && r.id !== rule.id && isActive(r));
  if (isActive(rule) && others.length >= 50) throw new Error("At most 50 active routing rules per organization");

  const positions = new Set<number>();
  const targets = new Set([rule.primaryAccountId]);
  for (const { ruleId, position, accountId } of fallbacks) {
    if (ruleId !== rule.id) throw new Error("Fallback belongs to another routing rule");
    if (position !== 1 && position !== 2) throw new Error("Invalid fallback position");
    if (positions.has(position)) throw new Error("Duplicate fallback position");
    if (targets.has(accountId)) throw new Error("Duplicate routing target");
    positions.add(position);
    targets.add(accountId);
  }
}

function matches(match: RoutingRule["match"], context: RoutingContext) {
  return (match.currency == null || match.currency.toUpperCase() === context.currency.toUpperCase()) &&
    (match.country == null || match.country.toUpperCase() === context.country?.toUpperCase()) &&
    (match.paymentMethod == null || match.paymentMethod === context.paymentMethod) &&
    (match.minAmountMinor == null || match.minAmountMinor <= context.amountMinor) &&
    (match.maxAmountMinor == null || match.maxAmountMinor >= context.amountMinor) &&
    (match.marketId == null || match.marketId === context.marketId) &&
    (match.subscription == null || match.subscription === context.isSubscription);
}

const paypalMethods = new Set(["card", "paypal", "venmo", "paylater", "pay_in_4"]);

function supports(account: RoutingAccountState, context: RoutingContext) {
  if (account.provider === "paypal" && (context.isSubscription ||
    !paypalCapabilities.supportedCurrencies.includes(context.currency.toUpperCase()) ||
    (context.paymentMethod != null && !paypalMethods.has(context.paymentMethod)))) return false;
  return (!account.supportedCurrencies || account.supportedCurrencies.some(c => c.toUpperCase() === context.currency.toUpperCase())) &&
    (!account.supportedMethods || context.paymentMethod == null || account.supportedMethods.includes(context.paymentMethod));
}

export function evaluateRoutingRules(input: RoutingInput): RoutingResult {
  const { result, skippedTargets } = evaluateRoutingTargets(input);
  if (result) return result;
  const route = input.selectRoute();
  if (route.orgId !== input.orgId || route.live !== input.live) throw new Error("Default payment route outside routing scope");
  return {
    ok: true, selectedAccountId: route.merchantAccountId, provider: route.paymentProvider,
    matchedRuleId: null, usedFallback: false, skippedTargets,
  };
}

export function evaluateRoutingTargets(input: Omit<RoutingInput, "selectRoute">) {
  const inactive: {
    ruleId: string; merchantAccountId: string; reason: "retired" | "not_accepting" | "mid_inactive"; action: "skip_to_next" | "refuse";
  }[] = [];
  const { orgId, live, context, openCircuits } = input;
  const rules = input.rules.filter(r => r.orgId === orgId && isActive(r) && matches(r.match, context))
    .sort((a, b) => a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const accounts = new Map(input.accounts.map(account => [account.id, account]));
  const fallbacks = Map.groupBy(input.fallbacks, f => f.ruleId);
  const skippedTargets: RoutingDecision["skippedTargets"] = [];

  for (const rule of rules) {
    const ordered = (fallbacks.get(rule.id) ?? []).sort((a, b) => a.position - b.position);
    const chain = [rule.primaryAccountId, ...ordered.map(f => f.accountId)];
    let firstOpen: { account: RoutingAccountState; skipIndex: number } | undefined;
    const choose = (account: RoutingAccountState): RoutingResult => ({
      ok: true, selectedAccountId: account.id, provider: account.provider, matchedRuleId: rule.id,
      usedFallback: account.id !== rule.primaryAccountId, skippedTargets,
    });

    for (const accountId of chain) {
      const account = accounts.get(accountId);
      const retired = account && (account.retired === true || account.retiredAt !== null);
      const notAccepting = account?.accepting === false;
      if (!account?.active || retired || notAccepting) {
        const reason = retired ? "retired" : notAccepting ? "not_accepting" : "mid_inactive";
        skippedTargets.push({ accountId, reason });
        inactive.push({ ruleId: rule.id, merchantAccountId: accountId, reason, action: rule.onInactiveTarget === "fail_closed" ? "refuse" : "skip_to_next" });
        if (rule.onInactiveTarget === "fail_closed") {
          if (firstOpen) break;
          return { result: { ok: false, code: "inactive_target", ruleId: rule.id, accountId } as const, inactive, skippedTargets };
        }
      } else if (account.live !== live || !supports(account, context)) {
        skippedTargets.push({ accountId, reason: "unsupported" });
      } else if (openCircuits.has(accountId)) {
        firstOpen ??= { account, skipIndex: skippedTargets.length };
        skippedTargets.push({ accountId, reason: "circuit_open" });
      } else {
        return { result: choose(account), inactive, skippedTargets };
      }
    }
    if (firstOpen) {
      skippedTargets.splice(firstOpen.skipIndex, 1);
      return { result: choose(firstOpen.account), inactive, skippedTargets };
    }
  }

  return { result: null, inactive, skippedTargets };
}
