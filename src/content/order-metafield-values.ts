// Order and customer metafield values can hold the buyer's own words or personal details. A governed request keeps its params and its
// result in the ledger, which staff, agents and Base read, so the value goes into neither. The request stores the metafield's structure (owner, namespace, key, type),
// the value's length and a keyed digest of it (src/shop/secrets.ts keyedDigest: not reversible by guessing, and it binds a retry with the same Idempotency-Key to the same
// value). The value itself travels beside the request, in this async context, to the executor that runs in the same call. A request that waits for a person has no value
// when it is approved later, and fails without writing: the caller sends the call again.
import { AsyncLocalStorage } from "node:async_hooks";
import { keyedDigest } from "../shop/secrets.ts";

const carried = new AsyncLocalStorage<{ orgId: string; values: Map<string, string> }>();
const PURPOSE = "order-metafield-value";

/** What a governed request stores in place of a private order or customer metafield's value. */
export const orderValueStub = (orgId: string, value: string) => ({ valueLength: value.length, valueDigest: keyedDigest(orgId, PURPOSE, value) });

/** Runs `run` with the private metafield values it may write: each found by the digest its request stores. */
export function withOrderMetafieldValues<T>(orgId: string, values: readonly string[], run: () => Promise<T>): Promise<T> {
  return carried.run({ orgId, values: new Map(values.map((v) => [orderValueStub(orgId, v).valueDigest, v])) }, run);
}

/** Runs `run` inside a mutable scope where route planners can attach sensitive metafield values before the executor runs. */
export function withMetafieldValueScope<T>(orgId: string, run: () => Promise<T>): Promise<T> {
  return carried.run({ orgId, values: new Map() }, run);
}

/** Attaches a sensitive metafield value to the active scope created by withMetafieldValueScope. */
export function carryMetafieldValue(orgId: string, value: string): void {
  const store = carried.getStore();
  if (store && store.orgId === orgId) {
    store.values.set(orderValueStub(orgId, value).valueDigest, value);
  }
}

/** The value a stored digest stands for, when the call that asked for it is the one running it; undefined otherwise. */
export function carriedOrderValue(orgId: string, digest: unknown): string | undefined {
  const store = carried.getStore();
  return store && store.orgId === orgId && typeof digest === "string" ? store.values.get(digest) : undefined;
}
