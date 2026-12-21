// TEST_APP_ROLE=restricted: every test database made by testDatabase() (src/checkout/test-support.ts) runs app code as a NOSUPERUSER
// NOBYPASSRLS login, the role production will use, while the test's own setup and assertions stay on the admin role.
//
// Load it before the tests: `TEST_APP_ROLE=restricted node --import ./src/db/test-app-role.ts --test <files>`, or run the whole suite with
// `node scripts/test-restricted-role.ts`. It hooks module resolution so that test-support.ts gets `createDb` from here; no test file changes.
//
// One `db` and one `pool` go to the test. Each property read on them looks at the call stack and hands back the admin or the restricted
// handle: a read made from a test file or a test-support file is setup or an assertion, a read made from other code under src/ is app code.
// src/db/client.ts is looked through, so `withTx(db, ...)` belongs to whoever called withTx. The decision is made synchronously, when the
// query builder is created, so async hops inside drizzle or pg never lose it.
import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { appRoleGrant } from "./app-role-grant.ts";
import { createDb as createAdminDb } from "./client.ts";
import { TenantPool } from "./org-scope.ts";

export * from "./client.ts";

export type Route = "admin" | "app";

const SRC = fileURLToPath(new URL("../", import.meta.url));
const SELF = fileURLToPath(import.meta.url);
const CLIENT = fileURLToPath(new URL("./client.ts", import.meta.url));
const TEST_SUPPORT = /(?:\.test\.ts|test-support\.ts|-support\.ts|\/checkout\/agent-harness\.ts|\/checkout\/pressure\.ts|\/money\/pbt-engine\.ts|\/governance\/fake-base\.ts)$/;

const framePath = (line: string): string | null => {
  const m = /\(?((?:file:\/\/)?\/[^():]+):\d+:\d+\)?$/.exec(line.trim());
  if (!m) return null;
  return m[1].startsWith("file://") ? fileURLToPath(m[1]) : m[1];
};

/** Which role a call from `stack` runs as: the first frame outside this file, src/db/client.ts and dependencies decides. */
export function routeOf(stack: string): Route {
  for (const line of stack.split("\n").slice(1)) {
    const path = framePath(line);
    if (!path || path === SELF || path === CLIENT || path.includes("/node_modules/")) continue;
    if (TEST_SUPPORT.test(path) || !path.startsWith(SRC)) return "admin";
    return "app";
  }
  return "admin";
}

const here = (): Route => {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 60;
  try {
    return routeOf(new Error().stack ?? "");
  } finally {
    Error.stackTraceLimit = limit;
  }
};

/** The pool createDb makes (TenantPool) that waits for its login role to exist before it hands out a connection. */
class GatedPool extends TenantPool {
  ready: Promise<void> = Promise.resolve();
  override async connect(...args: []) {
    await this.ready;
    return super.connect(...args);
  }
  // Typed `never` so it stands for every overload of pg's `query`; callers keep pg's types.
  override query(...args: unknown[]): never {
    if (typeof args[args.length - 1] === "function") throw new Error("test-app-role: callback-style pool.query is not routed");
    return this.ready.then(() => (super.query as (...a: unknown[]) => unknown)(...args)) as never;
  }
}

/** The role every app-code query uses, created on the test database through the admin pool. Dropped when the pool ends. */
function restrictedRole(admin: pg.Pool, url: string, max: number) {
  const role = `commerce_test_app_${randomBytes(6).toString("hex")}`;
  const password = randomBytes(24).toString("hex");
  const at = new URL(url);
  at.username = role;
  at.password = password;
  const pool = new GatedPool({ connectionString: at.href, max, connectionTimeoutMillis: 10_000 });
  pool.on("error", () => {});
  pool.on("connect", (client) => client.on("error", () => {}));
  let created = false;
  pool.ready = (async () => {
    try {
      await admin.query(`create role ${role} login nosuperuser nobypassrls password '${password}'`);
    } catch (error) {
      // The server's message would carry the statement and its password.
      throw new Error(`test-app-role: could not create the restricted login (SQLSTATE ${(error as pg.DatabaseError).code})`);
    }
    created = true;
    // One lock with rls-test-support's grantAppRole: two GRANTs on every table of one database at once fail with "tuple concurrently updated".
    await admin.query(`select pg_advisory_xact_lock(7330733);
      grant usage on schema base to ${role};
      grant select, insert, update, delete on all tables in schema base to ${role};
      grant usage, select on all sequences in schema base to ${role};
      ${appRoleGrant(role)}`);
  })();
  pool.ready.catch(() => {});
  const end = async () => {
    await pool.end().catch(() => {});
    await pool.ready.catch(() => {});
    if (created) await admin.query(`drop owned by ${role}; drop role ${role}`).catch(() => {});
  };
  return { pool, end };
}

/** Same signature as client.ts createDb. The returned handles route every use to the admin or the restricted role (see the file comment). */
export function createDb(connectionString: string, max = 10, opts: { connectionTimeoutMillis?: number } = {}) {
  const admin = createAdminDb(connectionString, max, opts);
  const app = restrictedRole(admin.pool, connectionString, max);
  const appDb = drizzle(app.pool);
  const pick = <T extends object>(adminSide: T, appSide: T) => (here() === "admin" ? adminSide : appSide);
  const bindFrom = (source: object, prop: string | symbol) => {
    const value = Reflect.get(source, prop, source);
    return typeof value === "function" ? value.bind(source) : value;
  };

  const db = new Proxy(admin.db, {
    get(target, prop) {
      if (typeof prop === "symbol") return Reflect.get(target, prop, target);
      return bindFrom(pick(target, appDb as typeof target), prop);
    },
  });

  let ended: Promise<void> | undefined;
  const pool = new Proxy(admin.pool, {
    get(target, prop) {
      if (prop === "end") {
        return () => (ended ??= (async () => {
          await app.end();
          await target.end();
        })());
      }
      if (prop === "query" || prop === "connect") {
        if (here() === "app") return bindFrom(app.pool, prop);
        // A test's own statement waits for the restricted login's GRANT: DDL beside it (activation, rollback) fails with XX000 or 40P01.
        const run = bindFrom(target, prop) as (...a: unknown[]) => unknown;
        return (...args: unknown[]) => app.pool.ready.catch(() => {}).then(() => run(...args));
      }
      return bindFrom(target, prop);
    },
  });
  return { pool, db };
}

const mode = process.env.TEST_APP_ROLE;
if (mode !== undefined && mode !== "" && mode !== "restricted") throw new Error(`TEST_APP_ROLE must be "restricted" or unset, got "${mode}"`);
if (mode === "restricted") {
  const TEST_DB_HELPER = new URL("../checkout/test-support.ts", import.meta.url).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === TEST_DB_HELPER && specifier === "../db/client.ts") return nextResolve("./test-app-role.ts", { ...context, parentURL: import.meta.url });
      return nextResolve(specifier, context);
    },
  });
}
