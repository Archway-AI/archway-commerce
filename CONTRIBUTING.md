# Contribute to Archway Commerce

## Set up and run tests

Use the Node.js version in [`.nvmrc`](.nvmrc) and pnpm. Install the locked dependencies from the repository root.

```sh
pnpm install --frozen-lockfile
```

Set `DATABASE_URL` to a local PostgreSQL test server. Use a login with permission to create databases. The test runner creates and drops test databases beside the database named in the URL. Tests that seed the demo catalog use `mock.shop` unless you provide a saved `MOCKSHOP_SNAPSHOT`.

```sh
pnpm test
pnpm test src/orders/orders.test.ts
pnpm test --shard 2/4
pnpm typecheck
```

Use `TEST_CONCURRENCY` to limit how many files run in parallel. See the [test runner guide](docs/testing.md) for filters, offline seed data, and database setup.

## Change money code

Keep amounts in integer minor units and do arithmetic on them with the helpers in `src/money/`. `node scripts/check-money-arithmetic.ts` rejects new arithmetic outside that module; when your change removes a finding, run it with `--update` to lower the baseline.

## Change the database

Treat migrations in `db/` as append-only: the runner checksums the whole file, comments included, and rejects a change to an applied one. Update `src/db/schema.ts` when columns change and make the new migration safe to replay.

Run `node scripts/check-migration-order.ts <base-ref>` with your target branch or commit as `<base-ref>`. Follow the [migration guide](docs/migrations.md#check-a-migration-before-review) for schema and replay checks.

## Run the admin app

Start the engine and seed the demo shop with the [quickstart](README.md#quickstart-5-minutes). In a second terminal at the repository root, use the same engine port as in the quickstart.

```sh
cd apps
cd admin
pnpm install --frozen-lockfile
COMMERCE_ENGINE_URL=http://127.0.0.1:4318 ADMIN_COOKIE_INSECURE=1 ADMIN_SESSION_SECRET=$(openssl rand -hex 32) pnpm dev --hostname 127.0.0.1
```

Open `http://127.0.0.1:3713/sign-in`. Enter the demo Admin token from the root `.env` in **Staff key**. Choose **Using a shared admin token? Specify Org ID** and enter `ARCHWAY_ADMIN_TOKEN_ORG` from the same file. This token is for read-only use. Use a shop-scoped person key for write flows. `ADMIN_COOKIE_INSECURE=1` is for local HTTP. An HTTPS deployment uses secure cookies and its own `ADMIN_SESSION_SECRET`.

From the same directory, run `pnpm run typecheck`, `pnpm run lint`, and `pnpm test` for changes to the admin app.

## Check files intended for redistribution

Run these checks from the repository root to scan for local paths and other release issues, test the scanner and verify the fixture inventory.

```sh
node scripts/oss-hygiene.ts
node --test scripts/oss-hygiene.test.ts
node scripts/conformance-provenance.ts --check
```

Before each public release, commit your changes and run the clean-room gate. It exports a commit to a temporary repository with a single commit, then checks that export for OSS hygiene, schema prose, files that belong in the private oracle, fixture provenance and secrets. It needs `python3` and the full Git history. It prints a JSON summary and exits 0 only when no check fails.

```sh
pnpm check:cleanroom --require-gitleaks
pnpm check:cleanroom --require-gitleaks --ref <commit>
```

The gate checks `HEAD` unless you pass `--ref`, and it ignores uncommitted changes. For a release, install [gitleaks](https://github.com/gitleaks/gitleaks) 8.30.1 and pass `--require-gitleaks`. Without the flag, a machine that has no gitleaks reports the secret scan as `skipped`. CI scans every pull request for secrets with the same version.

Review [data provenance](docs/data-provenance.md#before-redistributing-these-files) for files with unknown licenses. Admin screenshots stay under `apps/admin`. `run-e2e.sh` and `run-e2e-loop1.sh` write to `apps/admin/test-results/shots` by default, and `E2E_SHOTS_DIR` overrides it. The other `run-e2e-*.sh` scripts default to `apps/admin/shots`, and a spec that writes to a folder of its own names it in the spec. The tools that record Shopify events are in the private `archway-commerce-oracle` repository.

## Submit a change

Sign off each commit with `git commit -s`. The sign-off records your agreement to the [Developer Certificate of Origin](https://developercertificate.org/).

Describe the behavior that changes, why it changes, and how you checked it. Include a regression test for a behavior fix when the current tests miss the bug. For changes to an API or migration, update the relevant docs and include the compatibility checks you ran. Include screenshots for visible changes to the admin app. Keep credentials and customer data out of commits and review notes.
