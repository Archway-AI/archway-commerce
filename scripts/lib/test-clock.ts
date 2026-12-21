// Moves a test process into the future, for scripts/test-dates.ts. Load it with --import (the runner puts it in NODE_OPTIONS, so node children load it too).
// TEST_CLOCK_OFFSET_MS=<ms> is how far ahead the clock runs. One offset per run, so every process and the database read the same shifted time.
//
// What it shifts:
// - JavaScript: `new Date()`, `Date()` and `Date.now()`. Dates built from a value (`new Date(ms)`, `new Date("2027-01-06")`) are not moved.
// - Postgres: now(), clock_timestamp(), statement_timestamp() and transaction_timestamp(), through functions of the same name in a schema `testclock`
//   that PGOPTIONS puts before pg_catalog on the search_path. The schema is installed in every database a test process makes with a bare
//   `create database "<name>"` (the template build in scripts/lib/test-templates.ts and tests that make their own), before the migrations run,
//   so column defaults, views and function bodies written as now() call the shifted one. A copy of such a template carries it.
// What it cannot shift: Postgres current_date, current_timestamp, localtimestamp and 'now' literals (SQL keywords, not functions), a database made
// some other way (psql, another template), timers and performance.now() (they measure intervals, which do not move), and non-node child processes.
// It also refuses any fetch to mock.shop, so a test that would read the live catalogue (the seeded template, scripts/seed-mockshop.ts) fails here
// instead of reaching the network, and appends TEST_CLOCK_FILE to the file TEST_CLOCK_MOCKSHOP_LOG names, so the runner can set that file aside.
import { appendFileSync } from "node:fs";
import pg from "pg";

const offsetMs = Number(process.env.TEST_CLOCK_OFFSET_MS ?? "0");
if (!Number.isSafeInteger(offsetMs)) throw new Error(`TEST_CLOCK_OFFSET_MS must be a whole number of milliseconds, got "${process.env.TEST_CLOCK_OFFSET_MS}"`);

const RealDate = Date;
const realNow = RealDate.now;
const now = () => realNow() + offsetMs;
globalThis.Date = new Proxy(RealDate, {
  construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [now()], newTarget),
  apply: () => new RealDate(now()).toString(),
  get: (target, key, receiver) => (key === "now" ? now : Reflect.get(target, key, receiver)),
});

export const INSTALL_SQL = `
create schema testclock;
grant usage on schema testclock to public;
create function testclock.shift() returns interval language sql stable
  as $$ select coalesce(nullif(current_setting('testclock.offset_ms', true), ''), '0')::bigint * interval '1 millisecond' $$;
create function testclock.now() returns timestamptz language sql stable as $$ select pg_catalog.now() + testclock.shift() $$;
create function testclock.transaction_timestamp() returns timestamptz language sql stable as $$ select pg_catalog.transaction_timestamp() + testclock.shift() $$;
create function testclock.statement_timestamp() returns timestamptz language sql stable as $$ select pg_catalog.statement_timestamp() + testclock.shift() $$;
create function testclock.clock_timestamp() returns timestamptz language sql volatile as $$ select pg_catalog.clock_timestamp() + testclock.shift() $$;
`;

const CREATE_BARE = /^\s*create\s+database\s+"((?:[^"]|"")+)"\s*;?\s*$/i;
const query = pg.Client.prototype.query;
pg.Client.prototype.query = function (this: pg.Client, ...args: any[]) {
  const made = typeof args[0] === "string" && args.length === 1 ? CREATE_BARE.exec(args[0]) : null;
  const result = (query as any).apply(this, args);
  if (!made) return result;
  const p = (this as any).connectionParameters;
  return result.then(async (r: unknown) => {
    const client = new pg.Client({ user: p.user, password: p.password, host: p.host, port: p.port, database: made[1].replaceAll('""', '"') });
    await client.connect();
    try { await client.query(INSTALL_SQL); } finally { await client.end(); }
    return r;
  });
} as typeof query;

const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "mock.shop" || url.hostname.endsWith(".mock.shop")) {
    if (process.env.TEST_CLOCK_MOCKSHOP_LOG) appendFileSync(process.env.TEST_CLOCK_MOCKSHOP_LOG, `${process.env.TEST_CLOCK_FILE}\n`);
    return Promise.reject(new Error(`test-clock: no live mock.shop (${url.href})`));
  }
  return realFetch(input, init);
};
