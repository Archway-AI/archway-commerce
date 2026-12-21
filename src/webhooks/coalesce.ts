// One background drain at a time per deliverer, database and scope (SCALE-OUTBOX-CLAIM1). Every write that queues an outbox row asks its
// deliverer to send it; under load dozens of those asks land at once, and each used to run its own claim query against the same few rows.
// Now the first ask starts a drain and any ask that arrives while it runs only marks it dirty and shares its promise. The drain claims a
// batch, and claims another while the last one was full or an ask came in during it, up to MAX_INLINE_BATCHES; the cron route stays the
// backstop for anything left.
//
// A scope is the database handle (a WeakMap key, so a test's throwaway database never meets another's), the deliverer's concrete config object
// (shared by requests using one shop settings snapshot) and the org the work is bound to (onlyOrgId, or the org of the request that asked).
// A follow-up batch runs the latest ask's function in that ask's async context (AsyncLocalStorage.snapshot).
import { AsyncLocalStorage } from "node:async_hooks";
import { orgInScope } from "../db/org-scope.ts";
import { requestDepsIdentity } from "../shop/request-deps.ts";

/** Batches one drain claims at most: 20 of 25 rows is 500 rows per ask, and the cron route takes the rest. */
export const MAX_INLINE_BATCHES = 20;

/** One batch: resolves true when it claimed a full batch, so more may be waiting. */
export type Batch = () => Promise<boolean>;

type Drain = { dirty: boolean; batch: Batch; done: Promise<void> };

const drains = new WeakMap<object, Map<string, Drain>>();
const ids = new WeakMap<object, number>();
let nextId = 0;
const idOf = (o: object) => {
  let id = ids.get(o);
  if (id === undefined) ids.set(o, (id = ++nextId));
  return id;
};

/**
 * Runs `batch` for (db, config, org) unless a drain is already running there, in which case that drain runs one more batch with the latest
 * `batch`. The promise settles when the drain ends and never rejects: a batch that throws goes to `onError` and ends the drain.
 */
export function drainCoalesced(db: object, config: object, orgId: string | undefined, batch: Batch, onError: (error: unknown) => void): Promise<void> {
  const key = `${idOf(requestDepsIdentity(config))}:${orgId ?? orgInScope() ?? "*"}`;
  let byKey = drains.get(db);
  if (!byKey) drains.set(db, (byKey = new Map()));
  const inContext = AsyncLocalStorage.snapshot();
  const bound: Batch = () => inContext(batch);
  const running = byKey.get(key);
  if (running) {
    running.dirty = true;
    running.batch = bound;
    return running.done;
  }
  const drain: Drain = { dirty: false, batch: bound, done: Promise.resolve() };
  const scope = byKey;
  scope.set(key, drain);
  drain.done = (async () => {
    try {
      for (let n = 0; n < MAX_INLINE_BATCHES; n++) {
        // Cleared before the batch, so an ask that arrives during it is seen after it.
        drain.dirty = false;
        let full: boolean;
        try {
          full = await drain.batch();
        } catch (error) {
          onError(error);
          return;
        }
        if (!full && !drain.dirty) return;
      }
    } finally {
      scope.delete(key);
    }
  })();
  return drain.done;
}
