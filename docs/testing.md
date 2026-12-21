# Testing

`pnpm test` runs every `*.test.ts` file under `src/` and `scripts/` by default. CI runs the same command with a shard for each test job.

```sh
export DATABASE_URL=postgres://postgres:dev@127.0.0.1:5432/commerce_dev   # a server the tests may create databases in
pnpm test                                    # the whole suite
pnpm test src/orders/orders.test.ts          # one file (any files or globs)
pnpm test --test-name-pattern refund src/orders/*.test.ts   # --flag value and --flag=value both work for test flags
pnpm test --shard 2/8                        # run the files assigned to CI test-shard-2
TEST_CONCURRENCY=3 pnpm test                 # how many files run at once
```

The suite never touches the database in `DATABASE_URL` itself. It makes its own databases beside it, named `<database>_<tag>_<pid>`, and drops them.
The login needs `CREATEDB`. The server's default `max_connections` of 100 is enough: six files at once peaked at 39 connections.

## What `pnpm test` does

`scripts/test.ts` starts `node --test` with three additions.

- **Concurrency.** Three test files at a time by default. `TEST_CONCURRENCY` or Node's `--test-concurrency` flag overrides the default.
- **A compile cache** in `node_modules/.cache/node-compile`, shared by the file processes. Set `NODE_COMPILE_CACHE` to use another directory.
- **Cleanup of stale templates** (next section).

## What it measured

Whole suite, 1,947 tests, Postgres 18 on the same machine, a 12-core laptop shared with other sessions (so the wall times are noisy; CPU seconds, the node processes plus Postgres, are steadier).

| Run | Wall | CPU (node + Postgres) |
|---|---|---|
| Before: bare `node --test --test-concurrency=3` | 150 to 223 s | 466 s |
| After: `pnpm test`, 6 files at once | 74 to 85 s | 393 s |
| After: 4 files at once | 104 s | 247 s (node only; Postgres not measured) |

Other values of `TEST_CONCURRENCY` on the same laptop: 8 files 82 s, 12 files 105 s. The workbenches have not been measured.

## Template databases

`testDatabase(tag)` in `src/checkout/test-support.ts` does not load `db/*.sql` into each new database. It copies a template, `CREATE DATABASE ... TEMPLATE`, which takes a fraction of a second. `testDatabase(tag, { seeded: true })` copies a template that also holds the mock shop catalogue from `scripts/seed-mockshop.ts`, and replaces a seed run in each test file.

`scripts/lib/test-templates.ts` builds a template the first time any process needs it. The name contains a checkout hash and a content hash, for example `commerce_dev_tpl_a1b2c3d4e5_seeded_97d3233a2f`. Both template kinds hash the SQL migrations. A seeded template also hashes its seed inputs, including the recommendation fixtures, database schema and client, and any snapshot file. Processes in one checkout build a template once under an advisory lock. The template appears under its final name when it is complete.

- `pnpm test` drops templates with older hashes from its checkout. It also drops abandoned `_building` databases after it acquires the build's advisory lock.
- `TEST_DB_UTF8=1` builds the templates as UTF8 with ICU `en-US` (`template0`), so the tests run on the encoding production uses even where the server's `template1` is `SQL_ASCII`. The setting is part of the template's hash.
- Without `MOCKSHOP_SNAPSHOT`, the seeded template reads the live catalogue from mock.shop, once a day (the date is in its hash). Set `MOCKSHOP_SNAPSHOT` to a saved snapshot file to build it offline.
- `scripts/lib/migrate.test.ts` and `src/db/schema.test.ts` load the SQL files themselves on purpose. They test the files.

## The seed analyses its tables

`scripts/seed-mockshop.ts` ends with `ANALYZE`. A new database has no planner statistics until autovacuum reaches it, a minute or more after the load. Until then the planner guesses row counts, and a variant-option filter over the seeded catalogue ran for 1.4 to 7 seconds per request instead of milliseconds. One test (`src/catalog/facets.test.ts`) made 187 such requests and took 118 seconds of a 155-second suite. Any test or script that loads a large amount of data into a new database and then queries it should analyse first.

## Timing a run

`node --test --test-reporter=./scripts/lib/test-timing-reporter.mjs` prints the slowest test files using Node's per-file summaries, including suite setup. Set `TEST_TIMING_OUT=<file>` to write the full list as JSON. Each CI shard runs this reporter alongside the normal test output and saves repository-relative test paths and durations for seven days.

## Known flakes and skips

Nothing is hidden. `src/governance/contract.test.ts` "two callers..." is flaky on a loaded machine and still runs. On Linux `src/pricing/engine.test.ts` "the committed engine.wasm is what the crate builds to" builds the crate from cold into a temporary directory (6 s on a laptop) and fails where the committed file was built on another platform. Lanes may pass `--test-skip-pattern="committed engine.wasm"` until that is fixed.

## CI

The `scope` job compares each pull request merge with its first parent. When every path matches `BACKEND_EXEMPT_RULES`, only Admin needs verification. These rules cover Admin source outside the settings routes, `csp.ts` and `refund-form.ts`, plus unit tests and screenshots. Build inputs always run every check. Any other path runs the backend, pressure and all eight test shards.

Admin and Rust have separate allowlists in `.github/scripts/ci-scope.ts`. For example, changes limited to Markdown under `docs/` or the browser scripts and styles under `src/checkout/assets/` run the backend without Admin or Rust. Changes to production TypeScript still run Rust because its reconciler exercises the real app. Changes to the Admin app, settings and refund contracts, email delivery, database migrations or reset scripts still run Admin. Unknown paths, empty or unreadable diffs and non-PR events require all jobs.

`.github/scripts/ci-scope.test.ts` guards the rules. It scans `src`, `scripts`, `conformance`, `packages`, `load` and `.github/scripts` for `docs/` and `apps/admin` paths, follows the imports of any admin file they name, and fails when a path lands under an exempt rule. If a test starts to read an exempt admin file, narrow the rule with an `except` entry. A few files keep `apps/admin` in a variable, so the scan cannot see what they read. They are listed in `REVIEWED_READERS` with a sha256. An edit to one of them fails the guard until someone reads the file again and updates its entry.

On a first, non-forced push to `m1/v1`, `dedupe` skips verification only if a successful same-repository pull request run of the exact commit passed scope, Admin, backend checks, Rust, pressure, every shard and gate. The `same-tree` step also has to prove the tested merge tree equals the landing tree. Any skipped check disqualifies the run.

`admin`, `backend-checks`, `pressure`, `rust-wasm` and the eight shards use the runner labels in `ARCHWAYAI_CI_POOL`. Forks and repositories without that variable use `ubuntu-latest`. Admin checks run concurrently. TypeScript reads a clean copy of the source so the Next.js build can generate types independently.

`backend-checks` runs guardrails, type checks, the operator package, workflow tests and conformance concurrently. A single migration and tenant RLS activation builds an empty PostgreSQL template. Three independent copies supply the two-shop API, events and cart suites. Each has its own seed and server port. The API suite finishes with the money and stock invariants. Any worker failure fails the job.

`rust-wasm` needs a C linker on the runner. It runs `cargo test --locked` in parallel in `crates/pricing`, `crates/function-host` and `crates/reconciler`. It caches only the two release archives for cargo-deny and cargo-audit, keyed by platform and the installer file containing both version and SHA-256 pins. The two cache paths are relative to the workspace so a different runner can reuse them. CI reserves an empty, untracked directory before restoring the cache and rejects symlinks. A miss downloads the archives in parallel. The installer checks both digests before extracting either tool, including on cache hits. A missing or corrupt cached archive fails the job. Both checks still run on every crate. It also rebuilds both Wasm modules for byte comparison and runs the reconciler end to end. The shards skip only those rebuild and reconciler checks. Local test runs still include them.

`node scripts/test.ts --history-shards 8` uses the same plan as the test runner to select the shards that need full Git history. Update the reader list when adding a test that reads older commits. Two commits of depth suffice for comparing the merge with its parents and checking migration order.

Each shard sets `NODE_COMPILE_CACHE_PORTABLE=1` and uses a dedicated workspace-relative directory. Pushes and same-repository pull requests reuse cached modules only for the same OS, CPU architecture, Node patch version, lockfile hash and shard. CI rejects tracked or occupied cache paths before restore and checks for symlinks and executables before and after testing.

The runner discovers test files on every invocation and assigns the heaviest files first, breaking ties by path and shard number. Node starts files in path order. When the suite exceeds one wave of eight files per shard, the planner balances average load and projected finish for the first wave. It then favors the earliest projected finish, breaking ties by total load. It then revisits files in reverse path order for up to eight passes. A move must improve the two shards’ combined slot finish times, comparing the latest first and breaking ties with the next latest. This helps long files late in the alphabet start early. `scripts/lib/test-weights.json` records rounded seconds for files taking at least 15 seconds. Shorter and new files use an estimate based on byte size. Every file gets an allowance for starting a Node process. A stale weight cannot add a deleted file or exclude a new one. Each CI shard runs eight files at once. Each database job gets a disposable PostgreSQL 18 service on tmpfs with durability disabled. These settings apply only to the job's test data.

`pressure` runs all six scenarios against its own service. The required `gate` job rejects malformed scope flags, unexpected skips and failures in Admin, backend checks, pressure, Rust or any shard. When backend jobs run, `gate` also uses the shard IDs reported by those jobs to verify that the shards cover every default test file exactly once. Run the same coverage check locally without a database:

```sh
node scripts/test.ts --check-shards 1/8 2/8 3/8 4/8 5/8 6/8 7/8 8/8
```

To update the weights, check out the revision that produced a successful full CI run. Download its eight `timings-test-shard-*` artifacts to a fresh directory, one subdirectory per artifact. Use the same attempt for all eight. From the repository root, run the following command with the extracted reports. Review the generated diff and rerun the coverage check above.

```sh
node scripts/refresh-test-weights.ts /path/to/timings/*/test-shard-*.json
```

The refresh rejects missing, duplicate or unexpected paths and invalid durations before writing the table. Use the Actions job intervals to evaluate actual wall time separately from these per-file estimates.

## Test databases for the admin e2e runs

The admin end-to-end runs (`apps/admin/scripts/run-e2e-setx.sh`, `run-e2e-set2.sh` and the engine scripts they start) drop and rebuild the database they are given. One rule decides which database that may be. It lives in `apps/admin/scripts/e2e-database-guard.mjs`, and every engine script and runner calls it. You never edit a guard to start a new lane or a review.

**Name your database `commerce_t_<lane-or-reviewer>_<purpose>`.** For example `commerce_t_setd3_e2e` or `commerce_t_vsetd3_review`. Use only lowercase letters, digits and underscores after `commerce_t_`.

The rule, in full:

- The host is on this machine: `127.0.0.1`, `localhost` or `::1`. The check reads the host a URL parser reads, and libpq reads a URL differently in three ways, so a URL with any of them is refused: a comma in the part before the database name (a list of hosts), more than one `@` there, and a percent sign in a query key (`?h%6Fst=` is `?host=`). A URL that sets `host`, `hostaddr`, `dbname` or `service` in its query is refused. This is a check on the URL, not a proof of where `psql` connects: pass a plain `postgres://user:password@127.0.0.1:port/name`.
- The name matches `^commerce_t_[a-z0-9_]+$`, or it is one of the older lane names (`commerce_setx*`, `commerce_set2*`, `commerce_snav*`, `commerce_setd*`, `commerce_setd1*`, `commerce_setd2*`, `commerce_vsetd*`). The older names stay so that runs already started keep working. A new lane does not use them.
- `commerce`, `postgres`, `template0`, `template1` and every other name are refused.
- Nothing after the name may hold a `/` or a `#` (so `?application_name=/commerce`, `#/commerce` and `?sslrootcert=/x/commerce` are refused), and the name is not percent-encoded. A reader that cuts the URL as text takes such a `/` for the start of the name.

The guard and `scripts/db-reset.sh` must agree on the name that is dropped. On success the guard prints the name it validated, the runners keep it (`E2E_DB_NAME`) and call `sh scripts/db-reset.sh "$E2E_DB_NAME"`. The reset reads the URL as `scheme://authority/name?query`, with no "text after the last slash", and refuses when the name it would drop is not the one it was given. Callers that pass no name (`pnpm db:reset`, the pilot store build) keep working, with the same parsing and the same refusals.

The guard prints the reason and the rule, never the URL, because the URL holds the password. To check a URL by hand:

```sh
DATABASE_URL=postgres://postgres:dev@127.0.0.1:54418/commerce_t_setd3_e2e node apps/admin/scripts/e2e-database-guard.mjs   # prints the name, or the reason and exit 1
```

The unit test is `apps/admin/tests/unit/e2e-database-guard.test.ts`.

## Running a settings spec on the production build

`apps/admin/scripts/run-e2e-setx.sh` runs `next dev` by default. A page refreshes sooner under `next start`, and a check that holds only on `next dev` has not proved the page. Set `E2E_NEXT_MODE=start` to build (`next build`) and run `next start` instead, `E2E_SKIP_BUILD=1` to reuse the build in `.next`, and `E2E_PW_ARGS` for Playwright options:

```sh
SETX_E2E_DATABASE_URL=postgres://postgres:dev@127.0.0.1:54418/commerce_t_<lane>_e2e E2E_NEXT_MODE=start E2E_SPEC="setd3-engine-version.spec.ts" E2E_PW_ARGS="--repeat-each=3" sh apps/admin/scripts/run-e2e-setx.sh
```

A spec that depends on the window between "Saved" and the page's refresh holds the refresh back itself (`holdRefresh` in `apps/admin/tests/e2e/helpers.ts`), so the window is open on any build.
