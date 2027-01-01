// The org a piece of work runs for, and how the database learns it. Tenant tables carry a forced row-level security policy that shows a
// role without BYPASSRLS only the rows of `app.org_id` (db/activation/tenant_rls.sql). While an org is bound, every statement sent through a
// pool made by createDb binds it:
//   * a statement on its own (pool.query, a bare `db.select(...)`) runs as `begin; set_config('app.org_id', org, true)`, the statement, commit;
//   * a transaction (`withTx`, `db.transaction`) binds it with its BEGIN, in the same round trip.
// `set_config(..., true)` lasts for that transaction only, so a pooled (PgBouncer) connection never carries an org into the next request, and no
// connection is held between statements: work that calls Stripe, SMTP or a webhook between two statements holds nothing while it waits.
// On a role that bypasses row-level security (today's owner role) a bare statement binds nothing: the policies do not apply to it, and
// binding would only add round trips. withTx's BEGIN still carries its org and timeouts there, in the same single round trip. Whether the
// login bypasses is asked once per database login (`enforced` below) and remembered.
//
// Two ways to bind: `withOrg(orgId, run)` for a function or job that is given its org, and `bindOrg(orgId)` for a route that learns its org
// part way through a request (from a credential), inside the request cell `orgScope()` opens. A request binds one org: binding another throws.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import pg from "pg";
import { logger, setOrgId } from "../ops/log.ts";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
type Cell = { orgId?: string; read?: ReadScope };
const scope = new AsyncLocalStorage<Cell>();

const valid = (orgId: string) => {
  if (!UUID.test(orgId)) throw new Error("Invalid org ID");
  return orgId.toLowerCase();
};

/**
 * Runs `run` for one org: every statement it sends through a pool made by createDb binds `app.org_id` to `orgId`, unless the login bypasses
 * row-level security (today's owner role), where nothing is bound. What `run` returns is awaited
 * inside the scope, so a query builder it returns unawaited (drizzle's are lazy) still runs bound. Inside a read scope of the same org
 * (readOnlyScope) its statements stay in that scope.
 */
export function withOrg<T>(orgId: string, run: () => T | PromiseLike<T>): Promise<T> {
  const id = valid(orgId);
  const read = scope.getStore()?.read;
  return scope.run({ orgId: id, read: read?.orgId === id ? read : undefined }, async () => await run());
}

/** Opens a cell for the request, which `bindOrg` fills. The org bound around the request (a shop's dispatch, `withOrg`) and its read scope carry in. */
export const orgScope = (): MiddlewareHandler => (_c, next) => {
  const outer = scope.getStore();
  return scope.run({ orgId: outer?.orgId, read: outer?.read }, next);
};

/** `run` bound to `orgId` (withOrg) when there is one; otherwise as it is. A job pinned to one shop (`onlyOrgId`) runs with this. */
export function boundTo<T>(orgId: string | undefined, run: () => T | PromiseLike<T>): Promise<T> {
  return orgId ? withOrg(orgId, run) : Promise.resolve(run());
}

/** Binds the request to `orgId` from here on, for its statements and its log lines (setOrgId). Throws outside `orgScope` or for a second org. */
export function bindOrg(orgId: string): void {
  const cell = scope.getStore();
  if (!cell) throw new Error("bindOrg outside a request scope");
  const id = valid(orgId);
  if (cell.orgId !== undefined && cell.orgId !== id) throw new Error("This request is bound to another org");
  cell.orgId = id;
  setOrgId(orgId);
}

/** The org the current work runs for, if any. */
export const orgInScope = (): string | undefined => scope.getStore()?.orgId;

const bind = (orgId: string) => `select set_config('app.org_id', '${orgId}', true)`;
// A plain BEGIN as drizzle's transaction sends it. A text with a semicolon is ours (it binds the org itself).
const BEGIN = /^\s*(?:begin|start\s+transaction)\b[^;]*$/i;
// A comment in a BEGIN would swallow a bind appended to it: such a BEGIN gets its bind as a statement of its own, after it.
const COMMENT = /--|\/\*/;
const textOf = (config: unknown): string | undefined =>
  typeof config === "string" ? config : typeof (config as { text?: unknown })?.text === "string" ? (config as { text: string }).text : undefined;

type Callback = (err: Error | null, result?: pg.QueryResult) => void;
type Send = (text: string) => Promise<pg.QueryResult>;
type Loose = (...args: unknown[]) => unknown;

const ROLE_POSTURE = "select not (rolsuper or rolbypassrls) as enforced from pg_catalog.pg_roles where rolname = current_user";
const GLOBAL_RLS_EXCEPTIONS = [
  "cm__shops",
  "cm__schema_migrations",
  "cm__reconcile_schedule",
  "cm__shop_cron_schedule",
] as const;
const REQUIRED_TENANT_TABLES = [
  "cm__orders",
  "cm__shop_secrets",
  "cm__shop_keys",
  "cm__console_bindings",
  "cm__platform_apps",
] as const;

export async function assertTenantRlsPosture(pool: pg.Pool, env: NodeJS.ProcessEnv): Promise<void> {
  const { requiresTenantRlsPosture } = await import("../ops/env-check.ts");
  if (!requiresTenantRlsPosture(env)) return;
  const role = await pool.query(ROLE_POSTURE);
  if (role.rows[0]?.enforced !== true) throw new Error("Tenant RLS requires a NOSUPERUSER NOBYPASSRLS database role");
  const tables = await pool.query<{ relname: string; enforced: boolean }>(`
    select c.relname::text as relname, (c.relrowsecurity and c.relforcerowsecurity) as enforced
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'base'
      and c.relkind in ('r', 'p')
      and (
        (
          starts_with(c.relname, 'cm__')
          and c.relname <> all($1::text[])
          and exists (
            select 1
            from pg_catalog.pg_attribute a
            where a.attrelid = c.oid
              and a.attname = 'org_id'
              and a.atttypid = 'pg_catalog.uuid'::regtype
              and a.attnum > 0
              and not a.attisdropped
          )
        )
        or c.relname = 'cm__platform_apps'
      )
    order by c.relname`, [GLOBAL_RLS_EXCEPTIONS]);
  const enforced = new Set(tables.rows.filter(row => row.enforced).map(row => row.relname));
  const missing = [...new Set([
    ...tables.rows.filter(row => !row.enforced).map(row => row.relname),
    ...REQUIRED_TENANT_TABLES.filter(name => !enforced.has(name)),
  ])].sort();
  if (missing.length) throw new Error(`Tenant RLS must be enabled and forced on ${missing.join(", ")}`);
}

// Per database login (user, host, port, database): whether row-level security applies to it, so whether statements must bind the org.
const logins = new Map<string, Promise<boolean>>();
const loginOf = (client: pg.Client) => {
  const p = (client as unknown as { connectionParameters: { user?: string; host?: string; port?: number; database?: string } }).connectionParameters;
  return `${p.user}@${p.host}:${p.port}/${p.database}`;
};
/** Whether the policies apply to this client's login (no SUPERUSER, no BYPASSRLS). Asked once per login; when the question fails, binding is assumed. */
function enforced(client: pg.Client, send: Send): Promise<boolean> {
  const login = loginOf(client);
  let known = logins.get(login);
  if (!known) {
    known = send(ROLE_POSTURE)
      .then(async (r) => {
        const applies = r.rows[0]?.enforced !== false;
        if (applies) return true;
        // The startup check depends on shop settings, which themselves use this pool.
        const { isLiveForStartup } = await import("../ops/env-check.ts");
        if (isLiveForStartup(process.env)) {
          logger.error("rls.bypassing_role", new Error("The current database role bypasses tenant row-level security"));
        }
        return false;
      }, () => {
        logins.delete(login);
        return true;
      });
    logins.set(login, known);
  }
  return known;
}

function timeoutBindings(settings: Readonly<Record<string, number>>) {
  return Object.entries(settings).map(([name, ms], i) => {
    if (!/^[a-z_]+$/.test(name) || !Number.isInteger(ms) || ms <= 0 || ms > 2_147_483_647) throw new Error(`Invalid transaction setting ${name}`);
    return `, set_config('${name}', '${ms}', true) as timeout_${i}`;
  }).join("");
}

/** Bind the same tenant and local timeouts as withTx in a simple query's implicit transaction. */
export function orgSettingsSql(orgId: string, settings: Readonly<Record<string, number>>): string {
  return bind(valid(orgId)) + timeoutBindings(settings);
}

// Scope the settings to the one BEGIN sent by withTx. Plain db.transaction calls
// (including those in its callback) keep the usual ambient-org binding.
const setup = new AsyncLocalStorage<{ orgId: string; timeouts: string; applied: boolean }>();
export function withTransactionSetup<T>(orgId: string, settings: Readonly<Record<string, number>>, run: (applied: () => boolean) => Promise<T>) {
  const pending = { orgId: valid(orgId), timeouts: timeoutBindings(settings), applied: false };
  return setup.run(pending, () => run(() => {
    const applied = pending.applied;
    pending.applied = true;
    return applied;
  }));
}

/** A connection that binds the org in scope with a transaction's BEGIN (one round trip). */
export class TenantClient extends pg.Client {
  // Typed `never` so it stands for every overload of pg's `query`; callers keep pg's types.
  override query(...args: unknown[]): never {
    const pending = setup.getStore();
    const start = pending && !pending.applied ? pending : undefined;
    const orgId = start?.orgId ?? orgInScope();
    const text = textOf(args[0]);
    if (!orgId || text === undefined || !BEGIN.test(text)) return (super.query as Loose)(...args) as never;
    const cb = typeof args[args.length - 1] === "function" ? (args.pop() as Callback) : undefined;
    const send = (super.query as (...a: unknown[]) => Promise<pg.QueryResult>).bind(this);
    const result = (async () => {
      const binds = await enforced(this, send);
      // A bypassing login needs no bind for the ambient org. withTx's BEGIN still carries its org and timeouts, so they are not a second round trip.
      if (!binds && !start) return send(...args);
      if (COMMENT.test(text)) {
        const begun = await send(...args);
        if (binds) await send(bind(orgId));
        return begun;
      }
      // The BEGIN and the bind go in one round trip (two statements in one simple query); the answer is the BEGIN's.
      const answers = await send(`${text}; ${bind(orgId)}${start?.timeouts ?? ""}`) as unknown as pg.QueryResult[] | pg.QueryResult;
      if (Array.isArray(answers) && answers.length === 2 && answers[1].rows[0]?.set_config === orgId) {
        if (start) start.applied = true;
        return answers[0];
      }
      // Whatever began, no statement may run in it unbound.
      await send("rollback").catch(() => {});
      throw new Error("the transaction's BEGIN did not bind the org: it was rolled back");
    })();
    if (!cb) return result as never;
    result.then((r) => cb(null, r), (e: Error) => cb(e));
    return undefined as never;
  }
}

/** The pool createDb makes: connections are TenantClients, and a statement sent on its own binds the org in scope (see the file comment). */
class OrgBoundPool extends pg.Pool {
  /** The pool's login bypasses row-level security (learnt by a read scope): there is nothing to bind, so nothing to batch. */
  #bypasses = false;

  constructor(config: pg.PoolConfig) {
    super({ ...config, Client: TenantClient });
  }

  // Typed `never` so it stands for every overload of pg's `query`; callers keep pg's types.
  override query(...args: unknown[]): never {
    const orgId = orgInScope();
    if (!orgId || typeof args[0] === "function" || textOf(args[0]) === undefined) return (super.query as Loose)(...args) as never;
    const cb = typeof args[args.length - 1] === "function" ? (args.pop() as Callback) : undefined;
    const read = scope.getStore()?.read;
    const batch = read?.pool === this && read.orgId === orgId && !read.ended && !this.#bypasses && reads(textOf(args[0])!);
    if (!batch) this.#settle();
    const result = batch ? this.#inRead(read, args) : this.#bound(orgId, args);
    if (!cb) return result as never;
    result.then((r) => cb(null, r), (e: Error) => cb(e));
    return undefined as never;
  }

  // A transaction (withTx, db.transaction) taken in a read scope: the scope's idle read-only transaction ends first (#settle).
  override connect(...args: unknown[]): never {
    this.#settle();
    return (super.connect as Loose)(...args) as never;
  }

  /** The scope has ended: its read-only transaction, idle, commits now rather than at the end of the turn. */
  endIdleRead(read: ReadScope): void {
    if (read.tx && read.tx.inflight === 0) this.#closeRead(read, read.tx);
  }

  /**
   * The scope's read-only transaction, if no statement of it is running, ends now: a write or a transaction of the work comes next, and a read
   * after it must start a transaction of its own, so it sees that write with a fresh `now()`.
   */
  #settle(): void {
    const read = scope.getStore()?.read;
    if (read?.pool === this && read.tx && read.tx.inflight === 0) this.#closeRead(read, read.tx);
  }

  // As pg-pool's own query: an 'error' the client emits while checked out fails the statement at once and the pool discards the client.
  async #bound(orgId: string, args: unknown[]): Promise<pg.QueryResult> {
    const client = await super.connect();
    let broken: Error | undefined;
    let fail!: (error: Error) => void;
    const failed = new Promise<never>((_, reject) => (fail = reject));
    failed.catch(() => {});
    const onError = (error: Error) => {
      broken ??= error;
      fail(error);
    };
    client.on("error", onError);
    const send = (...a: unknown[]) => Promise.race([(client.query as (...q: unknown[]) => Promise<pg.QueryResult>)(...a), failed]);
    let bound = false;
    try {
      if (!(await enforced(client, (text) => send(text)))) return await send(...args);
      bound = true;
      await send(`begin; ${bind(orgId)}`);
      const result = await send(...args);
      await send("commit");
      return result;
    } catch (error) {
      // Disconnecting mid-transaction forces PgBouncer to discard the server connection too.
      if (!bound) broken ??= error as Error;
      else if (!broken) {
        try {
          await send("rollback");
        } catch (rollbackError) {
          broken ??= rollbackError as Error;
        }
      }
      throw error;
    } finally {
      client.removeListener("error", onError);
      client.release(broken);
    }
  }

  // A statement of a read scope: on the scope's open read-only transaction, which the first statement of a burst opens.
  async #inRead(read: ReadScope, args: unknown[]): Promise<pg.QueryResult> {
    for (;;) {
      if (!read.tx || read.tx.failed) read.tx = this.#openRead(read);
      const outcome = await this.#onTx(read, read.tx, args);
      if (outcome === "alone") return this.#bound(read.orgId, args);
      // Statements queued behind a failed query need a fresh transaction.
      if (outcome !== "again") return outcome.result;
    }
  }

  async #onTx(read: ReadScope, tx: ReadTx, args: unknown[]): Promise<{ result: pg.QueryResult } | "again" | "alone"> {
    // Sibling GraphQL resolvers can submit reads together. Reserve a turn before
    // awaiting the connection so pg receives one query at a time, in arrival order.
    const previous = tx.tail;
    const turn = Promise.withResolvers<void>();
    tx.tail = turn.promise;
    tx.inflight++;
    try {
      const client = await tx.client;
      if (!client) return "alone";
      await previous;
      if (tx.failed) return "again";
      return { result: await (client.query as (...q: unknown[]) => Promise<pg.QueryResult>)(...args) };
    } catch (error) {
      const code = (error as { code?: string }).code;
      // The server refused the statement and aborted the transaction; the connection itself is healthy, so closing rolls back and reuses it.
      tx.failed = true;
      if (code === IN_FAILED_TRANSACTION) return "again";
      // A SELECT that writes without saying so (nextval, setval, a function that writes) was refused by the read-only transaction before it did
      // anything: it is sent again alone, as it would have been outside the scope. A row-locking SELECT never gets here (see `reads`).
      if (code === READ_ONLY_TRANSACTION) {
        sentAlone(textOf(args[0]) ?? "");
        return "alone";
      }
      throw error;
    } finally {
      turn.resolve();
      if (--tx.inflight === 0) this.#idle(read, tx);
    }
  }

  // The last queued statement of a burst is done. The transaction stays open until the end of this turn of the event loop, so a read the same
  // work sends straight after (the next `await` of a chain of reads) joins it. Anything that takes longer finds it committed and the connection
  // back in the pool: an HTTP call, SMTP, a timer or another connection's answer all arrive in a later turn. A write or a transaction of the
  // scope ends it at once (#settle), and so does a failure, the end of the scope, or a transaction older than MAX_READ_TX_MS.
  #idle(read: ReadScope, tx: ReadTx): void {
    if (tx.failed || read.ended || performance.now() - tx.opened >= MAX_READ_TX_MS) return this.#closeRead(read, tx);
    setImmediate(() => {
      if (tx.inflight === 0) this.#closeRead(read, tx);
    });
  }

  #openRead(read: ReadScope): ReadTx {
    const tx: ReadTx = {
      tail: Promise.resolve(), inflight: 0, failed: false, broken: false, closed: false, opened: performance.now(), client: Promise.resolve(null),
      onError: () => {
        tx.failed = true;
        tx.broken = true;
      },
    };
    tx.client = (async () => {
      const client = await super.connect();
      const send = (text: string) => (client.query as (t: string) => Promise<pg.QueryResult>)(text);
      try {
        if (!(await enforced(client, send))) {
          this.#bypasses = true;
          client.release();
          return null;
        }
        client.on("error", tx.onError);
        await send(read.begin);
        return client;
      } catch (error) {
        client.removeListener("error", tx.onError);
        client.release(error as Error);
        throw error;
      }
    })();
    tx.client.catch(() => {});
    return tx;
  }

  // The last queued statement of a transaction is done: commit it and give the connection back, so nothing is held between bursts. End even a
  // failed burst with a rollback before releasing the client, so PgBouncer can reuse its backend; only a connection that emitted 'error' is
  // discarded, as #bound discards one.
  #closeRead(read: ReadScope, tx: ReadTx): void {
    if (read.tx === tx) read.tx = undefined;
    if (tx.closed) return;
    tx.closed = true;
    tx.client.then(async (client) => {
      if (!client) return;
      client.removeListener("error", tx.onError);
      if (tx.broken) return client.release(true);
      try {
        await client.query(tx.failed ? "rollback" : "commit");
        client.release();
      } catch (error) {
        client.release(error as Error);
      }
    }, () => {});
  }
}

/** One read-only transaction of a read scope, on one connection. */
type ReadTx = {
  /** The connection, once BEGIN READ ONLY and the bind are done; null when the login bypasses row-level security (statements then go alone). */
  client: Promise<pg.PoolClient | null>;
  tail: Promise<void>;
  inflight: number;
  /** A statement failed or the connection did: the transaction is aborted, and statements that come later open a new one. */
  failed: boolean;
  /** The connection emitted 'error': it is discarded, not rolled back. A failed statement on a healthy connection is rolled back and reused. */
  broken: boolean;
  /** Its commit (or discard) is under way: no statement joins it any more. */
  closed: boolean;
  /** performance.now() when it was opened (MAX_READ_TX_MS). */
  opened: number;
  onError: () => void;
};

/**
 * A read-only stretch of work for one org (readOnlyScope). While statements of it are queued or running on its pool, they share one
 * `BEGIN READ ONLY` transaction on one connection that binds the org once, instead of a begin, a bind and a commit each.
 */
type ReadScope = {
  pool: OrgBoundPool;
  orgId: string;
  /** `begin read only isolation level read committed; select set_config(...)`: the org and the transaction's timeouts, all transaction-local. */
  begin: string;
  /** The readOnlyScope calls running on it; when the last one returns it has ended. */
  users: number;
  ended: boolean;
  /** The transaction statements join now, while it has statements queued. */
  tx?: ReadTx;
};

const IN_FAILED_TRANSACTION = "25P02";
const READ_ONLY_TRANSACTION = "25006";
/**
 * A read-only transaction that has been open this long commits at the next pause between statements instead of waiting for the end of the turn:
 * a long chain of reads does not hold one transaction (and the table locks its reads take) for the whole chain.
 */
export const MAX_READ_TX_MS = 250;
const loggedAlone = new Set<string>();
/**
 * The shape of a statement with its literals taken out: every quoted string (standard, E'', dollar-quoted, and an unterminated tail) and every
 * number becomes `?`, so a statement logged by its fingerprint never carries the values a caller wrote into its text (an email, a token).
 */
export function sqlFingerprint(text: string): string {
  return text
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)?\$[\s\S]*?\$\1\$|\b[Ee]'(?:[^'\\]|\\[\s\S]|'')*'|(?:\b[BbXxNn]|\b[Uu]&)?'(?:[^']|'')*'/g, "?")
    .replace(/'[\s\S]*$/, "?")
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)?\$[\s\S]*$/, "?")
    .replace(/(?<![\w$])\d+(?:\.\d+)?(?:e[-+]?\d+)?\b/gi, "?")
    .replace(/\s+/g, " ")
    .trim();
}
/** Says once per statement shape (at most 100) that a SELECT of a read scope writes, so it can be moved out of the scope; literals never reach the log. */
function sentAlone(text: string) {
  const fingerprint = sqlFingerprint(text);
  const hash = createHash("sha256").update(fingerprint).digest("hex").slice(0, 12);
  if (loggedAlone.has(hash) || loggedAlone.size >= 100) return;
  loggedAlone.add(hash);
  logger.warn("db.read_scope.write_sent_alone", { statement: fingerprint.slice(0, 120), hash });
}
/**
 * The statements a read scope batches: a SELECT, and a WITH that names no insert, update, delete or merge (the catalog's list queries), that takes
 * no row lock. Any other is sent alone, as it is outside a scope, so a write on a read path (a cart read records its discount function runs) works
 * as before, and a row-locking SELECT (the order status poll's `FOR UPDATE`, a claim's `FOR KEY SHARE SKIP LOCKED`) goes straight to its own
 * transaction instead of being refused by the read-only one first. The test errs one way only: a read it takes for a write just goes alone, and
 * a write it takes for a read (nextval, a function that writes) is refused by the read-only transaction before it does anything and is then sent
 * alone (READ_ONLY_TRANSACTION).
 */
const ROW_LOCK = /\bfor\s+(?:no\s+key\s+update|update|key\s+share|share)\b/i;
const reads = (text: string) =>
  !ROW_LOCK.test(text) && (/^\s*select\b/i.test(text) || (/^\s*with\b/i.test(text) && !/\b(?:insert|update|delete|merge)\b/i.test(text)));

/**
 * Runs `run` for `orgId` (as withOrg does) with its bare statements on `pool` batched into read-only transactions: statements that are queued
 * together, or sent one after another with nothing but computation between them, share one `BEGIN READ ONLY` that binds the org
 * transaction-locally. The transaction commits at the end of the event-loop turn in which its last statement answered (#idle), so it never
 * stays open while `run` waits on anything else (an HTTP call, a timer, another connection), and at once when the scope writes or opens a
 * transaction. Only reads join it (see `reads`): any other statement is sent alone, as outside the scope (a row-locking SELECT among them), and
 * so is a SELECT that writes without saying so, after the read-only transaction refused it.
 * A statement that fails fails alone: the statements queued behind it run again in a new read-only transaction, so each answers as it would have
 * on its own. On a login that bypasses row-level security nothing changes. Transactions (`withTx`) are not affected: they take their own
 * connection as always.
 */
export function readOnlyScope<T>(pool: unknown, orgId: string, settings: Readonly<Record<string, number>>, run: () => T | PromiseLike<T>): Promise<T> {
  const id = valid(orgId);
  const cell = scope.getStore();
  if (cell?.orgId !== undefined && cell.orgId !== id) throw new Error("This request is bound to another org");
  if (!(pool instanceof OrgBoundPool)) return withOrg(id, run);
  // Already inside a live read scope of this pool and org (a route's scope inside the request's, a job the request started): its statements join
  // that one, which lasts until the last scope using it has ended, so work that outlives the request keeps it.
  if (cell?.read?.pool === pool && cell.read.orgId === id && !cell.read.ended) return within(cell.read, run);
  const timeouts = timeoutBindings(settings);
  // READ COMMITTED whatever the server's default: each statement of a transaction that spans a chain of reads sees what committed before it.
  const read: ReadScope = { pool, orgId: id, begin: `begin read only isolation level read committed; ${bind(id)}${timeouts}`, users: 0, ended: false };
  return scope.run({ orgId: id, read }, () => within(read, run));
}

async function within<T>(read: ReadScope, run: () => T | PromiseLike<T>): Promise<T> {
  read.users++;
  try {
    return await run();
  } finally {
    if (--read.users === 0) {
      read.ended = true;
      read.pool.endIdleRead(read);
    }
  }
}

/** OrgBoundPool, typed as the pg.Pool it is: its `query` keeps pg's overloads for callers. */
export const TenantPool: typeof pg.Pool = OrgBoundPool;
