// The process's one Postgres pool and its Drizzle handle, set up the way base-layer's packages/db/src/pg.ts does it.
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { PgTransactionConfig } from "drizzle-orm/pg-core";
import { logger } from "../ops/log.ts";
import { orgInScope, readOnlyScope, TenantPool, withTransactionSetup } from "./org-scope.ts";

/** No relational schema: drizzle would otherwise rebuild its 166-table map on every `transaction()` (the relational `db.query` API is unused). */
export type Db = NodePgDatabase;
/** The handle a transaction callback receives. It runs the same queries as `Db`. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
/** Either handle, for code that runs alone or inside a transaction. */
export type Queryable = Db | Tx;

/**
 * The pool binds the org in scope (org-scope.ts: withOrg, bindOrg) on every statement it runs, on a login that row-level security applies
 * to. On a login that bypasses it (today's owner role) it binds nothing.
 * `connectionTimeoutMillis` is the pool's own wait (client-side, nothing is sent to the server): a request that cannot get a connection
 * fails after it instead of waiting until the platform kills the function. The server-side timeouts are set per transaction, in `withTx`.
 */
export function createDb(connectionString: string, max = 10, opts: { connectionTimeoutMillis?: number } = {}) {
  const pool = new TenantPool({ connectionString, max, connectionTimeoutMillis: opts.connectionTimeoutMillis ?? 10_000 });
  // An idle client can fail (server restart, network drop). pg re-emits that on the pool and throws when nobody listens.
  pool.on("error", (err) => logger.error("postgres.idle_client_error", err));
  // The same for a client that is checked out: the server ends a session that idles in a transaction too long, and a client with no
  // 'error' listener turns that into an uncaught exception that stops the process. The caller's next query fails instead.
  pool.on("connect", (client) => client.on("error", (err) => logger.error("postgres.client_error", err)));
  return { pool, db: drizzle(pool) satisfies Db };
}

const envMs = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
};

/**
 * Runs `run` in one transaction: COMMIT when it returns, ROLLBACK when it throws.
 *
 * Every transaction gets a statement timeout (one stuck statement must not hold the shop's row lock for ever), a shorter lock timeout (a
 * wait for a row lock fails fast and the request can be retried) and an idle-in-transaction timeout (a transaction left open by a crashed or stalled caller). They are set with `set_config(..., true)`, which
 * lasts for this transaction only, not as pool or connection settings: a pooled (PgBouncer) endpoint refuses them as startup parameters
 * and would drop a session-level SET. Statements outside a transaction are not covered; none of them take a lock beyond their own statement.
 */
/** How long a transaction waits for a lock before it gives up (set by `withTx`; `DATABASE_LOCK_TIMEOUT_MS`). */
export const lockTimeoutMs = () => envMs("DATABASE_LOCK_TIMEOUT_MS", 5_000);

export type TransactionOptions = PgTransactionConfig & { orgId?: string };

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** `orgId` binds the transaction to that org; without it, the org in scope (org-scope.ts), if any. */
export async function withTx<T>(db: Db, run: (tx: Tx) => Promise<T>, options?: TransactionOptions): Promise<T> {
  const { orgId: given, ...config } = options ?? {};
  const orgId = given ?? orgInScope();
  if (orgId !== undefined && !UUID.test(orgId)) throw new Error("Invalid transaction org ID");
  const settings = transactionTimeouts();
  const transaction = db.transaction.bind(db);
  const transact = (applied: () => boolean) => transaction(async (tx) => {
    // TenantClient includes these in the BEGIN, on every login. Keep the parameterized fallback
    // for unbound work, a BEGIN with a comment, and database handles without TenantPool.
    if (!applied()) {
      await tx.execute(sql`select set_config('app.org_id', ${orgId ?? ""}, true),
        set_config('statement_timeout', ${String(settings.statement_timeout)}, true),
        set_config('lock_timeout', ${String(settings.lock_timeout)}, true),
        set_config('idle_in_transaction_session_timeout', ${String(settings.idle_in_transaction_session_timeout)}, true)`);
    }
    return run(tx);
  }, options && config);
  return orgId ? withTransactionSetup(orgId, settings, transact) : transact(() => false);
}

/**
 * Runs `run` for `orgId` with its bare statements batched into read-only transactions (org-scope.ts readOnlyScope): on a login that row-level
 * security applies to, statements issued together share one `BEGIN READ ONLY` that binds the org, with the timeouts `withTx` sets, instead of a
 * begin, a bind and a commit each. Only reads join it: a write is sent alone, as outside the scope. No transaction stays open between bursts.
 */
export function withReadOnlyOrgTx<T>(db: Db, orgId: string, run: () => T | PromiseLike<T>): Promise<T> {
  return readOnlyScope((db as Db & { $client?: unknown }).$client, orgId, transactionTimeouts(), run);
}

export function transactionTimeouts() {
  return {
    statement_timeout: envMs("DATABASE_STATEMENT_TIMEOUT_MS", 15_000),
    lock_timeout: lockTimeoutMs(),
    idle_in_transaction_session_timeout: envMs("DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS", 30_000),
  };
}
