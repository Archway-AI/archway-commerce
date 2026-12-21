// An order metafield's value is often the buyer's own words (a thank-you survey answer an app writes with metafieldsSet). A governed request keeps its params and its
// result in the ledger, which staff, agents and Base read, so the value goes into neither. The request stores the metafield's structure (owner, namespace, key, type),
// the value's length and a keyed digest of it (src/shop/secrets.ts keyedDigest: not reversible by guessing, and it binds a retry with the same Idempotency-Key to the same
// value). The value itself travels beside the request, in this async context, to the executor that runs in the same call. A request that waits for a person has no value
// when it is approved later, and fails without writing: the app sends the call again.
import { AsyncLocalStorage } from "node:async_hooks";
import { keyedDigest } from "../shop/secrets.ts";

const carried = new AsyncLocalStorage<{ orgId: string; values: ReadonlyMap<string, string> }>();
const PURPOSE = "order-metafield-value";

/** What a governed request stores in place of an order metafield's value. */
export const orderValueStub = (orgId: string, value: string) => ({ valueLength: value.length, valueDigest: keyedDigest(orgId, PURPOSE, value) });

/** Runs `run` with the order metafield values it may write: each found by the digest its request stores. */
export function withOrderMetafieldValues<T>(orgId: string, values: readonly string[], run: () => Promise<T>): Promise<T> {
  return carried.run({ orgId, values: new Map(values.map((v) => [orderValueStub(orgId, v).valueDigest, v])) }, run);
}

/** The value a stored digest stands for, when the call that asked for it is the one running it; undefined otherwise. */
export function carriedOrderValue(orgId: string, digest: unknown): string | undefined {
  const store = carried.getStore();
  return store && store.orgId === orgId && typeof digest === "string" ? store.values.get(digest) : undefined;
}
