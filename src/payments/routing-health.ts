import type { RoutingRule } from "./smart-routing.ts";

export type PaymentOutcome = "success" | "buyer_decline" | "provider_failure" | "unknown";

type Samples = { calls: number; failures: number };
type Circuit =
  | ({ state: "closed"; buckets: Map<number, Samples> } & Samples)
  | { state: "open"; probeAt: number }
  | { state: "half_open"; probeId?: string; probeUntil: number };

function canProbe(circuit: Exclude<Circuit, { state: "closed" }>, now: number): boolean {
  return now >= (circuit.state === "open" ? circuit.probeAt : circuit.probeUntil);
}

type CircuitOptions = {
  windowMs: number;
  minSamples: number;
  minFailures: number;
  errorRateThreshold: number;
  cooldownMs: number;
  maxKeys: number;
};

function positiveInteger(value: number) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError("Expected a positive integer");
  return value;
}

function storeBounded<T>(entries: Map<string, T>, key: string, value: T, capacity: number) {
  entries.delete(key);
  entries.set(key, value);
  if (entries.size > capacity) entries.delete(entries.keys().next().value!);
}

export class PaymentCircuitBreaker {
  private readonly circuits = new Map<string, Circuit>();
  private readonly options: CircuitOptions;

  constructor({ windowMs = 60_000, minSamples = 10, minFailures = 1, errorRateThreshold = 0.5,
    cooldownMs = 30_000, maxKeys = 4096 }: Partial<CircuitOptions> = {}) {
    for (const value of [windowMs, minSamples, minFailures, cooldownMs, maxKeys]) positiveInteger(value);
    if (!(errorRateThreshold > 0 && errorRateThreshold <= 1)) throw new RangeError("Invalid error rate");
    this.options = { windowMs, minSamples, minFailures, errorRateThreshold, cooldownMs, maxKeys };
  }

  peekEligible(orgId: string, accountId: string, now: number): boolean {
    const circuit = this.circuits.get(JSON.stringify([orgId, accountId]));
    return !circuit || circuit.state === "closed" || canProbe(circuit, now);
  }

  isEligible(orgId: string, accountId: string, now: number, probeId?: string): boolean {
    const key = JSON.stringify([orgId, accountId]);
    const circuit = this.circuits.get(key);
    if (!circuit || circuit.state === "closed") return true;
    if (!canProbe(circuit, now)) return false;
    const probeUntil = now + this.options.cooldownMs;
    storeBounded(this.circuits, key, { state: "half_open", probeId, probeUntil }, this.options.maxKeys);
    return true;
  }

  recordOutcome(orgId: string, accountId: string, outcome: PaymentOutcome, now: number, probeId?: string): void {
    const key = JSON.stringify([orgId, accountId]);
    const current = this.circuits.get(key);
    if (current?.state === "open") return;
    const { windowMs, minSamples, minFailures, errorRateThreshold, cooldownMs, maxKeys } = this.options;
    const failed = outcome === "provider_failure" || outcome === "unknown";
    if (current?.state === "half_open") {
      if (current.probeId !== probeId) return;
      if (failed) storeBounded(this.circuits, key, { state: "open", probeAt: now + cooldownMs }, maxKeys);
      else this.circuits.delete(key);
      return;
    }
    if (outcome === "buyer_decline") return;

    const circuit: Circuit = current ?? { state: "closed", buckets: new Map(), calls: 0, failures: 0 };
    const bucketMs = windowMs < 1000 ? 1 : 1000;
    const time = Math.floor(now / bucketMs);
    const cutoff = (now - windowMs) / bucketMs;
    for (const [at, bucket] of circuit.buckets) {
      if (at > cutoff) break;
      circuit.calls -= bucket.calls;
      circuit.failures -= bucket.failures;
      circuit.buckets.delete(at);
    }
    const bucket = circuit.buckets.get(time) ?? { calls: 0, failures: 0 };
    bucket.calls++;
    circuit.calls++;
    if (failed) {
      bucket.failures++;
      circuit.failures++;
    }
    circuit.buckets.set(time, bucket);
    const trip = circuit.calls >= minSamples && circuit.failures >= minFailures && circuit.failures / circuit.calls >= errorRateThreshold;
    storeBounded(this.circuits, key, trip ? { state: "open", probeAt: now + cooldownMs } : circuit, maxKeys);
  }
}

export class RoutingRuleCache {
  private readonly entries = new Map<string, { rules: readonly RoutingRule[]; expires: number }>();
  private epoch = 0;
  private readonly ttlMs: number;
  private readonly maxOrgs: number;

  constructor({ ttlMs = 15_000, maxOrgs = 512 } = {}) {
    if (ttlMs > 15_000) throw new RangeError("Routing cache TTL exceeds 15 seconds");
    this.ttlMs = positiveInteger(ttlMs);
    this.maxOrgs = positiveInteger(maxOrgs);
  }

  get generation(): number {
    return this.epoch;
  }

  get(orgId: string, now: number): readonly RoutingRule[] | undefined {
    const entry = this.entries.get(orgId);
    if (!entry) return undefined;
    if (now < entry.expires) return entry.rules;
    this.entries.delete(orgId);
    return undefined;
  }

  set(orgId: string, rules: readonly RoutingRule[], now: number, generation = this.epoch): void {
    if (generation !== this.epoch) return;
    if (rules.some(rule => rule.orgId !== orgId)) throw new Error("Routing rule belongs to another org");
    storeBounded(this.entries, orgId, { rules, expires: now + this.ttlMs }, this.maxOrgs);
  }

  invalidate(orgId: string): void {
    this.epoch++;
    this.entries.delete(orgId);
  }
}
