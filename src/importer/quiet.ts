// A historical import writes history, not news. Every live side effect of a write (webhooks, app and module events, customer and staff emails,
// server-side conversion events, the order timeline's events) starts as a row the write queues in cm__outbox in its own transaction, so an import
// that asked for no live events writes through `quietTx`. Prepared outbox writes bypass `tx.insert` and must check `isQuietTx` directly.
import type { Tx } from "../db/client.ts";
import { outbox } from "../db/schema.ts";

const quietTransactions = new WeakSet<object>();

export function isQuietTx(tx: object): boolean {
  return quietTransactions.has(tx);
}

type Skipped = { values: () => Skipped; onConflictDoNothing: () => Skipped; onConflictDoUpdate: () => Skipped; returning: () => Skipped; then: (resolve: (rows: never[]) => unknown) => unknown };
const skipped: Skipped = {
  values: () => skipped, onConflictDoNothing: () => skipped, onConflictDoUpdate: () => skipped, returning: () => skipped, then: (resolve) => resolve([]),
};

/** `tx`, except that an insert into cm__outbox writes nothing (and returns no rows). */
export function quietTx(tx: Tx): Tx {
  const proxy = new Proxy(tx, {
    get(target, prop) {
      if (prop === "insert") return (table: unknown) => (table === outbox ? skipped : target.insert(table as never));
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  quietTransactions.add(proxy);
  return proxy;
}

/** The transaction an import writes through: quiet unless the request asked for live events (`liveEvents: true`, per request, never shop-wide). */
export const importTx = (tx: Tx, liveEvents: boolean | undefined): Tx => (liveEvents === true ? tx : quietTx(tx));
