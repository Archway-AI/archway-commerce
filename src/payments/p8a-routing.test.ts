import assert from "node:assert/strict";
import { test } from "node:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { UserError } from "../admin/input.ts";
import { routingExecutors } from "./routing-admin.ts";
import { canCascadeMitAttempt, type MitCascadeInput } from "./cascade-policy.ts";
import { PaymentCircuitBreaker, RoutingRuleCache } from "./routing-health.ts";
import {
  evaluateRoutingRules, validateRoutingRule, type RoutingAccountState, type RoutingRule,
} from "./smart-routing.ts";

const rule: RoutingRule = {
  id: "r", orgId: "shop", priority: 1, active: true, retiredAt: null,
  match: {}, primaryAccountId: "a", onInactiveTarget: "skip",
};
const primary: RoutingAccountState = { id: "a", provider: "stripe", live: true, active: true, retiredAt: null };
const second: RoutingAccountState = { ...primary, id: "b", provider: "adyen" };
const third = { ...primary, id: "c" };
const fallbacks = [
  { ruleId: "r", position: 2, accountId: "c" },
  { ruleId: "r", position: 1, accountId: "b" },
];
const context = {
  currency: "usd", country: "Ca", amountMinor: 9007199254740993n, paymentMethod: "card",
  marketId: "north", isSubscription: false,
};
const input = {
  orgId: "shop", live: true, rules: [rule], fallbacks, accounts: [primary, second, third],
  context, openCircuits: new Set<string>(),
  selectRoute: () => ({
    orgId: "shop", paymentProvider: "stripe" as const, live: true, accountId: "vault", merchantAccountId: "default",
  }),
};

function choose(overrides: Partial<Parameters<typeof evaluateRoutingRules>[0]>) {
  const result = evaluateRoutingRules({ ...input, ...overrides });
  assert.ok(result.ok);
  return result;
}

test("first active shop rule wins by priority then ID, without resolving the default", () => {
  const rules = [
    { ...rule, priority: 0, orgId: "other" }, { ...rule, priority: 0, active: false, id: "off" },
    { ...rule, priority: 0, retiredAt: new Date(0), id: "old" }, { ...rule, id: "a", priority: 2 },
    rule, { ...rule, id: "b", primaryAccountId: "c" },
  ];
  const result = choose({ rules, selectRoute: () => assert.fail("unexpected default") });
  assert.equal(result.matchedRuleId, "b");
  assert.equal(result.selectedAccountId, "c");
  assert.equal(result.usedFallback, false);
});

test("all predicates are conjunctive, bounds inclusive and exact above Number.MAX_SAFE_INTEGER", () => {
  const match = {
    currency: "UsD", country: "cA", paymentMethod: "card", marketId: "north", subscription: false,
    minAmountMinor: context.amountMinor, maxAmountMinor: context.amountMinor,
  };
  const rules = [{ ...rule, match }];
  assert.equal(choose({ rules }).matchedRuleId, "r");
  for (const change of [
    { currency: "CAD" }, { country: "US" }, { country: undefined }, { paymentMethod: undefined },
    { paymentMethod: "Card" }, { marketId: "south" }, { isSubscription: true }, { isSubscription: undefined },
    { amountMinor: 9007199254740992n }, { amountMinor: 9007199254740994n },
  ]) {
    const result = choose({ rules, context: { ...context, ...change } });
    assert.equal(result.matchedRuleId, null);
    assert.equal(result.selectedAccountId, "default");
    assert.equal(result.usedFallback, false);
  }
  assert.equal(choose({ rules: [{ ...rule, match: {
    currency: null, country: null, paymentMethod: null, marketId: null, subscription: null,
    minAmountMinor: null, maxAmountMinor: null,
  } }] }).matchedRuleId, "r");
  assert.throws(() => choose({ rules: [], selectRoute: () => { throw new Error("ambiguous"); } }), /ambiguous/);
});

test("pre-session failover follows position across providers and keeps the first eligible MID if all open", () => {
  const selected = choose({ openCircuits: new Set(["a"]) });
  assert.equal(selected.provider, "adyen");
  assert.equal(selected.selectedAccountId, "b");
  assert.equal(selected.usedFallback, true);
  assert.deepEqual(selected.skippedTargets, [{ accountId: "a", reason: "circuit_open" }]);
  const openCircuits = new Set(["a", "b", "c"]);
  const all = choose({ openCircuits });
  assert.equal(all.selectedAccountId, "a");
  assert.equal(all.usedFallback, false);
  const retired = choose({ openCircuits, accounts: [{ ...primary, retiredAt: new Date(0) }, second, third] });
  assert.equal(retired.selectedAccountId, "b");
  assert.equal(retired.usedFallback, true);
  assert.deepEqual(retired.skippedTargets, [
    { accountId: "a", reason: "retired" }, { accountId: "c", reason: "circuit_open" },
  ]);
});

test("inactive policy applies at each position, including missing and retired targets", () => {
  const rules: RoutingRule[] = [{ ...rule, onInactiveTarget: "fail_closed" }];
  const refusal = { ok: false, code: "inactive_target", ruleId: "r", accountId: "a" };
  for (const [accounts, reason] of [
    [[second], "mid_inactive"],
    [[{ ...primary, active: false }, second], "mid_inactive"],
    [[{ ...primary, accepting: false }, second], "not_accepting"],
    [[{ ...primary, retired: true }, second], "retired"],
    [[{ ...primary, retiredAt: new Date(0) }, second], "retired"],
  ] as const) {
    assert.deepEqual(evaluateRoutingRules({ ...input, accounts, rules }), refusal);
    const selected = choose({ accounts });
    assert.equal(selected.selectedAccountId, "b");
    assert.deepEqual(selected.skippedTargets, [{ accountId: "a", reason }]);
  }
  const next = { ...rule, id: "z", primaryAccountId: "c" };
  assert.equal(choose({ rules: [rule, next], fallbacks: [], accounts: [third] }).matchedRuleId, "z");
  assert.equal(choose({ accounts: [] }).selectedAccountId, "default");
});

test("fail_closed preserves an open active primary when a fallback is retired", () => {
  const selected = choose({
    rules: [{ ...rule, onInactiveTarget: "fail_closed" }],
    accounts: [primary, { ...second, retired: true }, third],
    openCircuits: new Set(["a"]),
  });
  assert.equal(selected.selectedAccountId, "a");
  assert.equal(selected.usedFallback, false);
  assert.deepEqual(selected.skippedTargets, [{ accountId: "b", reason: "retired" }]);
});

test("unsupported methods, currencies and mode mismatches stay ineligible even with open circuits", () => {
  const accounts = [
    { ...primary, supportedMethods: ["wallet"] }, { ...second, supportedCurrencies: ["CAD"] }, { ...third, live: false },
  ];
  const result = choose({ accounts, openCircuits: new Set(["a", "b", "c"]) });
  assert.equal(result.selectedAccountId, "default");
  assert.deepEqual(result.skippedTargets, ["a", "b", "c"].map(accountId => ({ accountId, reason: "unsupported" })));
  assert.equal(choose({ accounts: [{ ...primary, supportedCurrencies: ["uSd"], supportedMethods: ["card"] }] }).selectedAccountId, "a");
});

test("routing rule creation maps only the active rule cap to a conflict", async () => {
  const create = routingExecutors["cm.payments.create_routing_rule"];
  assert.ok(create);
  const db = drizzle.mock();
  const orgId = "00000000-0000-4000-8000-000000000001";
  const body = {
    priority: 1, name: "Cards", paymentProvider: "stripe",
    providerAccountId: "00000000-0000-4000-8000-000000000002",
    merchantAccountId: "00000000-0000-4000-8000-000000000003",
  };
  const insert = (error: Error) => {
    db.transaction = async () => { throw error; };
    return create({
      db, orgId, requestId: "request",
      requester: { kind: "person", id: "owner", display: "Owner", role: "owner", orgId },
    }, { body });
  };
  const violation = (message: string) => new Error("Failed query", {
    cause: Object.assign(new Error(message), { code: "23514" }),
  });
  const unrelated = violation("Fallback must differ from primary MID");
  await assert.rejects(insert(unrelated), error => error === unrelated);
  await assert.rejects(insert(violation("At most 50 active routing rules per shop")),
    error => error instanceof UserError && error.status === 409 && /at most 50 active routing rules/.test(error.message));
});

test("rule validation enforces the per-org active limit and a distinct two-position fallback list", () => {
  const existing = Array.from({ length: 50 }, (_, priority) => ({ ...rule, id: String(priority), priority }));
  const candidate = { ...rule, priority: 50 };
  validateRoutingRule(candidate, fallbacks, existing.slice(1));
  validateRoutingRule({ ...candidate, active: false }, fallbacks, existing);
  validateRoutingRule({ ...candidate, orgId: "another" }, fallbacks, existing);
  assert.throws(() => validateRoutingRule(candidate, fallbacks, existing));
  for (const priority of [-1, 0.5, Infinity]) assert.throws(() => validateRoutingRule({ ...rule, priority }, []));
  assert.throws(() => validateRoutingRule({ ...rule, match: { minAmountMinor: 3n, maxAmountMinor: 2n } }, []));
  for (const change of [{ position: 1 }, { position: 3 }, { accountId: "a" }, { accountId: "b" }]) {
    assert.throws(() => validateRoutingRule(rule, [{ ...fallbacks[0], ...change }, fallbacks[1]]));
  }
});

test("2,000 seeded permutations agree with the first eligible chain and never depend on row order", () => {
  let seed = 0x8a0;
  function random(n: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 4294967296 * n);
  }
  for (let i = 0; i < 2_000; i++) {
    const currency = random(2) ? "USD" : "CAD";
    const accounts = input.accounts.map(account => ({ ...account, active: random(3) !== 0 }));
    const openCircuits = new Set(accounts.filter(() => random(2)).map(a => a.id));
    const rules = accounts.map(({ id }) => ({
      ...rule, id, primaryAccountId: id, priority: random(3), active: random(4) !== 0,
      match: { currency: random(2) ? "usd" : null, minAmountMinor: BigInt(random(4)) },
    }));
    const facts = { ...context, currency, amountMinor: BigInt(random(5)) };
    const rows = rules.flatMap(r => accounts.filter(a => a.id !== r.id).map((a, index) =>
      ({ ruleId: r.id, accountId: a.id, position: index + 1 })));
    const scenario = { rules, accounts, context: facts, fallbacks: rows, openCircuits };
    const result = choose(scenario);
    assert.deepEqual(choose({
      ...scenario, rules: rules.toReversed(), accounts: accounts.toReversed(), fallbacks: rows.toReversed(),
    }), result);
    const matching = rules.filter(r => r.active && (!r.match.currency || currency === "USD") &&
      facts.amountMinor >= r.match.minAmountMinor);
    const best = matching.find(r => r.priority === Math.min(...matching.map(m => m.priority)));
    const eligible = accounts.filter(a => a.active);
    const healthy = eligible.filter(a => !openCircuits.has(a.id));
    const pool = healthy.length ? healthy : eligible;
    const selected = best && (pool.find(a => a.id === best.id) ?? pool[0]);
    assert.equal(result.selectedAccountId, selected?.id ?? "default");
    assert.equal(result.matchedRuleId, selected ? best?.id : null);
    assert.equal(result.usedFallback, !!selected && selected.id !== best?.id);
  }
});

test("buyer declines never feed the breaker and a single half-open probe determines recovery", () => {
  const breaker = new PaymentCircuitBreaker();
  for (let i = 0; i < 100; i++) breaker.recordOutcome("shop", "a", "buyer_decline", i);
  assert.ok(breaker.isEligible("shop", "a", 100));
  for (let i = 0; i < 9; i++) breaker.recordOutcome("shop", "a", i < 5 ? "provider_failure" : "success", 101);
  assert.ok(breaker.isEligible("shop", "a", 101));
  breaker.recordOutcome("shop", "a", "success", 102);
  assert.ok(!breaker.isEligible("shop", "a", 30_101));
  assert.ok(breaker.isEligible("other", "a", 103));
  assert.ok(breaker.isEligible("shop", "b", 103));
  assert.ok(breaker.peekEligible("shop", "a", 30_102));
  assert.ok(breaker.isEligible("shop", "a", 30_102));
  assert.ok(!breaker.isEligible("shop", "a", 30_102));
  breaker.recordOutcome("shop", "a", "unknown", 30_103);
  assert.ok(!breaker.isEligible("shop", "a", 60_102));
  assert.ok(breaker.isEligible("shop", "a", 60_103));
  breaker.recordOutcome("shop", "a", "success", 60_104);
  assert.ok(breaker.isEligible("shop", "a", 60_104));
  assert.ok(breaker.isEligible("shop", "a", 60_105));
});

test("a lost half-open probe expires and its late failure cannot settle the replacement", () => {
  const breaker = new PaymentCircuitBreaker({ minSamples: 1, cooldownMs: 10 });
  breaker.recordOutcome("shop", "a", "provider_failure", 0);
  assert.ok(breaker.isEligible("shop", "a", 11, "p1"));
  assert.ok(!breaker.peekEligible("shop", "a", 20));
  assert.ok(!breaker.isEligible("shop", "a", 20, "early"));
  assert.ok(breaker.peekEligible("shop", "a", 21));
  assert.ok(breaker.isEligible("shop", "a", 21, "p2"));
  breaker.recordOutcome("shop", "a", "provider_failure", 22, "p1");
  assert.ok(!breaker.peekEligible("shop", "a", 22));
  breaker.recordOutcome("shop", "a", "success", 23, "p2");
  assert.ok(breaker.isEligible("shop", "a", 23));
  assert.ok(breaker.isEligible("shop", "a", 23));
});

test("late outcomes cannot settle a different request's half-open probe", () => {
  const breaker = new PaymentCircuitBreaker({ minSamples: 1 });
  breaker.recordOutcome("shop", "a", "unknown", 0);
  assert.ok(breaker.isEligible("shop", "a", 30_000, "probe"));
  breaker.recordOutcome("shop", "a", "success", 30_001, "earlier");
  assert.ok(!breaker.isEligible("shop", "a", 30_002, "concurrent"));
  breaker.recordOutcome("shop", "a", "provider_failure", 30_003, "probe");
  assert.ok(!breaker.isEligible("shop", "a", 30_004));
});

test("default window expires the entire first second at sixty seconds", () => {
  const breaker = new PaymentCircuitBreaker();
  for (let i = 0; i < 9; i++) breaker.recordOutcome("shop", "a", "provider_failure", 1 + i * 100);
  breaker.recordOutcome("shop", "a", "provider_failure", 60_000);
  assert.ok(breaker.isEligible("shop", "a", 60_000));
});

test("failure window drops expired calls, counts unknowns and respects configured thresholds", () => {
  const breaker = new PaymentCircuitBreaker({ minSamples: 3, windowMs: 10, errorRateThreshold: 0.75, cooldownMs: 5 });
  breaker.recordOutcome("shop", "a", "success", 0);
  breaker.recordOutcome("shop", "a", "unknown", 1);
  breaker.recordOutcome("shop", "a", "provider_failure", 9);
  assert.ok(breaker.isEligible("shop", "a", 9));
  breaker.recordOutcome("shop", "a", "unknown", 11);
  assert.ok(breaker.isEligible("shop", "a", 11));
  breaker.recordOutcome("shop", "a", "provider_failure", 12);
  assert.ok(!breaker.isEligible("shop", "a", 16));
  assert.ok(breaker.isEligible("shop", "a", 17));
  breaker.recordOutcome("shop", "a", "buyer_decline", 18);
  assert.ok(breaker.isEligible("shop", "a", 18));
});

test("bounded circuit storage evicts the oldest idle key", () => {
  const breaker = new PaymentCircuitBreaker({ maxKeys: 2, minSamples: 1 });
  for (const id of ["a", "b", "c"]) breaker.recordOutcome("shop", id, "provider_failure", 0);
  assert.ok(breaker.isEligible("shop", "a", 1));
  assert.ok(!breaker.isEligible("shop", "b", 1));
  assert.ok(!breaker.isEligible("shop", "c", 1));
});

test("cache TTL is absolute, same-process writes can invalidate, and orgs are bounded and isolated", () => {
  const cache = new RoutingRuleCache({ maxOrgs: 2 });
  cache.set("shop", [rule], 20);
  assert.deepEqual(cache.get("shop", 15_019), [rule]);
  assert.equal(cache.get("shop", 15_020), undefined);
  assert.throws(() => cache.set("other", [rule], 16_000));
  cache.set("shop", [rule], 16_000);
  cache.set("other", [], 16_001);
  cache.set("third", [], 16_002);
  assert.equal(cache.get("shop", 16_003), undefined);
  const pendingRead = cache.generation;
  cache.invalidate("third");
  cache.set("third", [], 16_003, pendingRead);
  assert.equal(cache.get("third", 16_003), undefined);
  assert.deepEqual(cache.get("other", 16_003), []);
});

const source = { provider: "adyen", providerAccountId: "vault", merchantAccountId: "a" } as const;
const target = {
  ...source, merchantAccountId: "b", active: true, accepting: true, retiredAt: null,
  supportsVaultMit: true, supportsCurrency: true,
};
const attempt: MitCascadeInput = {
  source, target, outcome: "decline", final: false, declineCode: "processor_unavailable",
  priorAttemptsConfirmedNonCharging: true, vA3CardNetworkComplianceConfirmed: true,
  mitEligible: true, consentCoversTarget: true, cascadeAttempts: 1, maxCascadeAttempts: 2,
};

test("only explicitly gated non-charging soft declines may move to another same-vault MID", () => {
  const unsafe: Partial<MitCascadeInput>[] = [
    { outcome: "unknown" }, { outcome: "success" }, { outcome: "unsent" }, { final: true },
    { vA3CardNetworkComplianceConfirmed: undefined }, { vA3CardNetworkComplianceConfirmed: false },
    { priorAttemptsConfirmedNonCharging: false }, { mitEligible: false }, { consentCoversTarget: false },
    { cascadeAttempts: 2 }, { cascadeAttempts: -1 }, { cascadeAttempts: 0.5 }, { maxCascadeAttempts: Infinity },
    { retryAfter: "never" }, { retryAfter: "later" }, { visaCategory: 1 },
    ...["03", "21", "24", "30"].map(mastercardMac => ({ mastercardMac })),
    { target: { ...target, provider: "stripe" } }, { target: { ...target, providerAccountId: "other" } },
    { target: { ...target, merchantAccountId: "a" } }, { target: { ...target, retiredAt: new Date(0) } },
    { target: { ...target, active: false } }, { target: { ...target, accepting: false } },
    { target: { ...target, supportsVaultMit: false } }, { target: { ...target, supportsCurrency: false } },
  ];
  for (const declineCode of ["processor_unavailable", "try_again_later", "issuer_unavailable"]) {
    assert.ok(canCascadeMitAttempt({ ...attempt, declineCode }));
    for (const change of unsafe) assert.equal(canCascadeMitAttempt({ ...attempt, declineCode, ...change }), false);
  }
  for (const declineCode of [
    "do_not_honor_permanent", "stolen_card", "lost_card", "fraud_suspected", "invalid_account",
    "authentication", "expired", "funds", "other", "",
  ]) assert.equal(canCascadeMitAttempt({ ...attempt, declineCode, retryAfter: "soon" }), false);
});

test("Direct PayPal supports card and wallet sales but skips unsupported currencies and recurring payments", () => {
  const accounts = [{ ...primary, provider: "paypal" as const }, second];
  for (const paymentMethod of ["card", "paypal", "venmo", "paylater", "pay_in_4"]) {
    assert.equal(choose({ accounts, context: { ...context, paymentMethod } }).provider, "paypal");
  }
  for (const patch of [{ currency: "KRW" }, { paymentMethod: "sepa" }, { isSubscription: true }]) {
    assert.equal(choose({ accounts, context: { ...context, ...patch } }).provider, "adyen");
  }
});
