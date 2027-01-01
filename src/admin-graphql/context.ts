// Per-request execution context for the Admin GraphQL API.
import type { Context as HonoContext } from "hono";
import type { BulkSigning } from "../bulk-operations/store.ts";
import { memoBatcher } from "../catalog/loaders.ts";
import type { CustomerDeps } from "../customer/config.ts";
import type { Db } from "../db/client.ts";
import type { Credential } from "../governance/auth.ts";
import { mayReadPersonalData } from "../governance/pii.ts";
import type { GovRuntime } from "../governance/run.ts";

export type GovernanceExtensionEntry = {
  action: string;
  requestId: string;
  status: string;
  code: string;
  level: number;
  reason: string;
  approvals?: string;
};

export type AdminGraphqlCtx = {
  db: Db;
  orgId: string;
  credential: Credential;
  canReadPii: boolean;
  orderStatus?: Pick<CustomerDeps, "secret" | "publicUrl" | "now">;
  /** Signs bulk operation result links and staged upload links (the digital download deps). */
  bulkSigning?: BulkSigning;
  runtime: GovRuntime;
  hono: HonoContext;
  /** Memoized per-request lookups so nested resolvers avoid repeated SQL round-trips. */
  memo: Map<string, Promise<unknown>>;
  /** Governance request metadata collected during mutations for response headers and `extensions.governance`. */
  governanceEvents: GovernanceExtensionEntry[];
  /** Set only on the current idempotent mutation, never shared across aliases. */
  directiveKey?: string;
};

export function createAdminGraphqlCtx(
  db: Db, orgId: string, credential: Credential, runtime: GovRuntime, hono: HonoContext, orderStatus?: AdminGraphqlCtx["orderStatus"], bulkSigning?: BulkSigning,
): AdminGraphqlCtx {
  return {
    db,
    orgId,
    credential,
    canReadPii: mayReadPersonalData(credential),
    orderStatus,
    bulkSigning,
    runtime,
    hono,
    memo: new Map(),
    governanceEvents: [],
  };
}

export function once<T>(ctx: AdminGraphqlCtx, key: string, load: () => Promise<T>): Promise<T> {
  let pending = ctx.memo.get(key) as Promise<T> | undefined;
  if (!pending) {
    // Wrap through an async IIFE so Drizzle query builders (thenables that re-execute on every `.then()`)
    // resolve into one cached native Promise instead of firing once per caller.
    pending = (async () => await load())();
    ctx.memo.set(key, pending);
  }
  return pending;
}

/**
 * Request-scoped batched loader: collects keys requested during the same event-loop turn into one `load(keys)` call,
 * and memoizes each key's promise in `ctx.memo` (so `ctx.memo.clear()` after mutations invalidates cached results).
 */
export function batched<V>(
  ctx: AdminGraphqlCtx,
  name: string,
  key: string,
  load: (keys: string[]) => Promise<Map<string, V>>,
): Promise<V | undefined> {
  return once(ctx, `${name}:${key}`, () => memoBatcher(ctx.memo, name, load)(key));
}
