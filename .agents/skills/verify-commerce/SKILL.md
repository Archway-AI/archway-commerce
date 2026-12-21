---
name: verify-commerce
description: "Run an Archway Commerce verification suite or test a flow over HTTP against an isolated PostgreSQL database."
---

# Verify Archway Commerce

## Run a suite

```sh
export DATABASE_URL=postgres://postgres:dev@127.0.0.1:5432/commerce_t_local
pnpm verify --list
pnpm verify <suite> --dry-run
pnpm verify <suite>
```

Choose `fast`, `money`, `contract`, `db`, `ui`, `stripe-sandbox`, or `release`. The suites use only the loopback server from `DATABASE_URL`. Use `--keep-db` to keep databases or `--only "<step>"` to rerun one step.

Exit code 0 means the suite passed. Find `VERDICT.json`, `REPORT.md`, and `logs/` in `~/verify-out/<runid>/` or set `--out <dir>`.

## Test a flow no suite covers

1. Create a private database on a loopback server. Set `DATABASE_URL` to that database and `EVIDENCE_DIR` to a directory outside the repository. Apply `db/[0-9][0-9][0-9][0-9]_*.sql` in order with `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f <file>`.
2. Seed the database offline with `node .agents/skills/verify-commerce/scripts/seed-minimal.ts > "$EVIDENCE_DIR/seed.json"`.
3. Start `node src/server.ts` with its own `PORT`, `ARCHWAY_PUBLIC_URL`, `ARCHWAY_STOREFRONT_URL`, `ARCHWAY_CUSTOMER_SECRET` of at least 40 characters, and `CRON_SECRET`. Use fake Stripe, never live keys or a real mail provider. Save the process ID. Set `VERIFY_URL` to the server URL. Wait for `server.listening` in the log and a successful `/health` response.
4. Run `.agents/skills/verify-commerce/scripts/doctor.sh "$VERIFY_URL" <storefrontToken>`.
5. Follow the [feature guide](features/README.md). Use HTTP routes and avoid direct store setters. Save the response and the database rows the request wrote.
6. Stop only the process you started. Keep `EVIDENCE_DIR`.
