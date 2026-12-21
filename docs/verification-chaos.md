# pnpm verify chaos: fault injection with Toxiproxy

`pnpm verify chaos` runs the real engine (`node src/server.ts`) and puts real network faults between it and its dependencies. Today's tests
prove the happy path and some forced errors. This suite covers what outages look like: a TCP reset in the middle of a Stripe call, a Postgres
connection that drops in a transaction, a database that arrives cold, a webhook receiver that never answers.

It runs nightly and as a pre-release gate. It does not run per PR, and it is not part of `pnpm verify release`.

## Run it

```sh
DATABASE_URL=postgres://postgres:dev@127.0.0.1:5432/commerce_t_anything pnpm verify chaos
DATABASE_URL=... pnpm verify chaos --scenario pg-cold-start      # one scenario (its database setup runs first)
pnpm verify chaos --dry-run                                      # the plan; nothing runs
```

- `DATABASE_URL` names a **loopback** Postgres server. The CLI makes its own `commerce_t_verify_chaos_<runid>` database there and drops it at
  the end, also on failure and on Ctrl-C (`scripts/verify/db-lifecycle.ts`). The scenario runner refuses any database that is not
  `commerce_t_` on a loopback host.
- Toxiproxy: Shopify/toxiproxy **v2.13.0**, MIT licence, the `toxiproxy-server-linux-amd64` release asset. `scripts/verify/chaos/fetch-toxiproxy.sh`
  downloads it into the git-ignored `.cache/toxiproxy/2.13.0/` and checks its sha256 (the digest GitHub's release metadata gives for that asset).
  The CLI runs that script before every chaos run, so a cached binary is hashed again each time and one that does not match is removed, never
  run. Only linux-amd64 is pinned: on any other host the suite is incomplete. curl may use https only, also on redirects. No npm
  package is added: the harness drives Toxiproxy's HTTP API with `fetch` (`scripts/verify/chaos/toxiproxy.ts`).
- Needs: Postgres, `psql`, `openssl`, Linux amd64, and network access to github.com once, for the download. It needs no Stripe key and no other network.
- Time: about 5-8 minutes.

## How the stack is wired

Each scenario runs in its own process (`scripts/verify/chaos/run.ts <id>`), which starts:

1. A Toxiproxy server on `127.0.0.1:<ephemeral>`. Every proxy listens on, and forwards to, a loopback address only (`chaos/guard.ts`).
2. The **Stripe stand-in** (`chaos/stripe-standin.ts`): an HTTPS server on 127.0.0.1 with a throwaway certificate for `api.stripe.com`. It answers
   the PaymentIntent and refund endpoints. It keeps Stripe's idempotency rule (a key it has seen gets the first answer again and makes nothing
   new), and it records every request, so a scenario can count effective operations per key.
3. The **engine**, with its `DATABASE_URL` pointed at the Postgres proxy. It is preloaded with `chaos/stripe-redirect.ts`, which sends every TLS
   connection to `*.stripe.com` to the Stripe proxy, trusts only the stand-in's certificate for it, and always verifies it. The Stripe SDK is the real stripe-node
   23.2.0, unchanged. Why a preload: the engine builds its client with no host override (`src/shop/payments.ts:53` calls
   `stripePort(secretKey)`, `src/checkout/stripe.ts:205`), and stripe-node uses its own `https.Agent`, which ignores `HTTPS_PROXY` and
   `NODE_USE_ENV_PROXY`. The preload refuses to load without a loopback target, so nothing addressed to Stripe can leave the host.
4. Shops are seeded straight into the database (not through the proxy), with fresh org ids. Each shop gets its own made-up `sk_test_` key and
   webhook signing key, sealed under a throwaway `ARCHWAY_SECRETS_KEY`.

The engine runs from the scenario's output folder, so a repository `.env` (which `src/server.ts` loads for unset variables) cannot reach it.
`run.ts` refuses a live Stripe key in its environment or a `.env`, as the CLI does, also when it is run on its own.

The engine, stand-in and Toxiproxy are children of the scenario process, in the process group the verify CLI kills on Ctrl-C or on a step's
timeout. The scenario process also stops them itself on SIGINT and SIGTERM and when its budget runs out.

## Scenarios and invariants

Each scenario has its own budget. It prints `CHAOS <id>: PASS|FAIL|CANNOT RUN` with its measured numbers, and it writes
`<out>/chaos/<id>/result.json`, `engine.log`, `toxiproxy.log` and the invariants output.

### A. Stripe mid-flight (drives `POST /api/acp/checkout_sessions/:id/complete` and `POST /admin/v1/orgs/:org/orders/:id/refunds`)

The ACP complete route is the engine's only synchronous checkout that confirms a PaymentIntent server-side (key `agentpay_<attemptId>`,
`src/checkout/core.ts:412`). The storefront checkout uses a Stripe Checkout Session and writes the order from a webhook; it has no capture call.

| id | fault |
| --- | --- |
| `stripe-reset-before-confirm` | `reset_peer` at once on the Stripe connection during the confirm |
| `stripe-reset-after-confirm` | 500 ms latency plus `reset_peer` at 200 ms after a warm-up call. Meant to lose the answer after Stripe acted; on this host the request does not land (see Limits) |
| `stripe-timeout-confirm` | `timeout` toxic: Stripe accepts the connection and never answers |
| `stripe-latency-confirm` | 4 s latency on Stripe's answers |
| `stripe-bandwidth-cut` | `limit_data` 300 bytes on the Stripe connection's answers after a warm-up call (on this host it cuts the TLS handshake) |
| `stripe-refund-reset` | the same latency plus reset on `POST /v1/refunds`, then the same refund request again with its `Idempotency-Key` |

Invariants after each:

- The customer gets an answer within 35 s (`CHAOS_ANSWER_MS`). That is the engine's own Stripe budget (10 s a try, one retry,
  `src/checkout/stripe.ts:133-137`) plus the database. A reset or a timeout is not an answer.
- After the fault is lifted, the agent's retry completes the checkout (or, for refunds, the retried request settles).
- No double charge: at most one **succeeded** PaymentIntent per checkout at the stand-in, whatever the attempt or key. (A second charge under a
  second attempt is also caught by "orders match what Stripe took".) Refunds: the retried refund request succeeds, and the stand-in holds exactly
  one refund for it (none lost, none doubled).
- Every PaymentIntent and refund POST carries an idempotency key.
- The order, sale and refund rows match what the stand-in made.
- `scripts/check-invariants.ts` reports 0 violations.

### B. Postgres (the Postgres proxy sits between the engine and the scenario database)

| id | fault |
| --- | --- |
| `pg-cut-2k`, `pg-cut-8k`, `pg-cut-32k` | `limit_data` upstream: each connection is closed after N bytes sent, during a checkout's completion (the "N" sweep) |
| `pg-reset-peer` | `reset_peer` (TCP RST) on every connection 300 ms into the completion |
| `pg-cold-start` | proxy disabled for 3 s (refused connections, open ones cut), then enabled with 1.5 s latency: Neon's scale-to-zero as the engine sees it |
| `pg-slow-pool` | 150 ms latency on every packet, five checkouts at once |

Invariants:

- The request answers within 40 s (fail fast: the pool waits 10 s for a connection, `src/db/client.ts:21`, and a statement 15 s), or 90 s for the slow pool.
- After recovery, a retry gives exactly one order for the one checkout and one charge.
- No partly committed order: every order has its sale row, and `check-invariants` reports 0.
- No connection leak: 3 s after the scenario, no backend of the database is `idle in transaction`, and there are at most 10 (the pool's size).

### C. Webhook isolation (`webhook-tarpit-isolation`)

Shops A and B each subscribe to `orders/create`. A's receiver sits behind a Toxiproxy proxy with a `timeout` toxic: it accepts the connection and
never answers. B's receiver is healthy. Each phase makes 3 orders per shop, then calls the delivery job (`POST /internal/webhooks/deliver`).
The baseline phase runs without the tarpit.

Invariants:

- B receives all its deliveries in both phases. With the tarpit, B's latency (from the delivery run's start to B's last delivery) is at most
  **3 × the baseline, with a 1 s floor** (`max(3 × baseline, baseline + 1000 ms)`). That is the documented factor.
- A's undelivered rows are kept, and their next try is at least 30 s away (backoff, `RETRY_DELAYS_MS` in `src/events/webhooks.ts`).
- No hot loop: an immediate second delivery run does not try A again.
- No cross-shop data: every delivery at B carries B's shop domain and none of A's org or order ids.

### The fault witness

A scenario whose checks all hold has proved nothing if its fault never reached the engine. So each scenario also reports a **witness**:
the first answer failed or was pending (resets, cuts, timeouts, refusals), or it took at least the injected latency (`stripe-latency-confirm`,
`pg-cold-start`, `pg-slow-pool`), or A's deliveries stayed undelivered (`webhook-tarpit-isolation`). Without the witness the scenario is
**incomplete** (exit 3), not PASS.

## Reading the verdict

The CLI writes `VERDICT.json` and `REPORT.md` with the same verdict model as every suite (`scripts/verify/verdict.ts`):

- **pass**: every scenario ran and every invariant held.
- **fail**: at least one invariant failed, or the engine broke while the fault was in place (an unexpected error after the fault was injected). That is a **finding about the product**. The step's log names the check, its measured detail, and
  the engine log. Report it with the file, line, input, observed and expected. Do not loosen the check to make it pass.
- **incomplete** (exit 1): a scenario could not run. Toxiproxy could not be fetched or started, the engine did not start, or a setup step failed
  before the fault, or the fault was not witnessed (`run.ts` exits 3, and the CLI reports the step skipped). A scenario with no checks fails.
  An incomplete run is never a pass.

What a failure means, by check:

| check | what failed in the product |
| --- | --- |
| answer within N s | a request hangs on a dead dependency longer than its own timeout budget |
| retry completes | the system cannot recover the checkout once the dependency is back |
| no double charge or refund | a retry reached Stripe under a new key: money moved twice |
| rows match Stripe | the database and the provider disagree: money taken without an order, or an order without money |
| invariants 0 | a money invariant of `scripts/check-invariants.sql` broke |
| no connection leak | a connection stays in a transaction or the pool grows past its size after a fault |
| B within factor | one shop's broken receiver slows every other shop's deliveries |
| backoff, no hot loop | a broken receiver is retried too soon |
| cross-shop | a delivery carried another shop's data |

## The two findings these scenarios show (measured, December 2026)

- `stripe-timeout-confirm` (F1). When Stripe accepts a **new** connection and its TLS handshake then stalls, a stripe-node try lasts about **2x**
  its timeout: the request bytes queued behind the stalled handshake re-arm Node's socket idle timer once (a plain `node:https` request with
  `req.setTimeout(3000)` fired after 6.0 s against a TCP tarpit; stripe-node with its own `host` option behaves the same). A stall **after** a
  completed handshake fires at 1x (the reviewer measured 3,011 ms for a 3,000 ms timeout). Measured here: two tries of 20 s each in Toxiproxy's
  log, and an answer after 40.7 s when the scenario waits 90 s. "About 41 s for the engine's 10 s and one retry" is inferred by scaling that
  measurement; the comment at `src/checkout/stripe.ts:129-131` promises a failed call "under about 25 s". **Fixed by SUBRENEW1:** the client's
  keep-alive agent destroys a new connection that is not connected and secured within `STRIPE_CONNECT_TIMEOUT_MS` = 3 s, which stripe-node reports
  as a connection error and retries as before. The request timeout (10 s), the retry count and idempotency keys are unchanged. Measured against a
  local TCP listener that never answers (`src/checkout/stripe-connect.test.ts`): one try of the production client failed after 20,034 ms before
  the fix and after about 3,003 ms with it.
- `webhook-tarpit-isolation` (F2), **fixed in PR #94**. The cron route `POST /internal/webhooks/deliver` ran one delivery run per shop, **in
  turn**: `runShopSchedule` awaited each shop before starting the next, in the order `attempted_at nulls first, shop.org_id`. A shop's run waits
  for all its deliveries (`Promise.all` in `deliverWebhooks`), and a delivery to a receiver that never answers waits up to `REQUEST_TIMEOUT_MS` =
  5 s (`src/events/webhooks.ts`). So each shop with a dead receiver ahead of another cost that shop up to 5 s, and with about 10 such shops the
  cron budget `SHOP_CRON_BUDGET_MS` = 50 s ran out before the later shops. The fix: `runShopSchedule` now runs up to `concurrency` shops at once,
  still in the schedule's order (`src/ops/shop-schedule.ts`), and the server's cron loop uses `SHOPS_IN_FLIGHT` = 2 (`src/server.ts`; the production pool is 3, see the comment there), except
  `/internal/serverevents/dispatch`, which takes one process-wide lock per run and stays one shop at a time. A dead receiver now holds one of the
  two slots, not the run. Measured with this scenario: B's last delivery with A tarpitted took 5,199 ms before the fix (FAIL, limit 1,330 ms)
  and 203 ms after (PASS, limit 1,362 ms). The delivery run as a whole still answers after about 5.2 s, because it waits for A. Two or more shops
  with dead receivers at once would still fill every slot; that is not measured. The 5,199 ms and 203 ms figures were measured with 4 slots on the Linux workbench; with the shipped 2 slots three runs gave B's last delivery after 97, 167 and 151 ms (limit about 1.2 s). The workbench test pool is 10, not production's 3, so pool contention at 3 is not measured. The scenario stays as the regression guard.

## Limits: what needs real Stripe or real Neon to be conclusive

- **Answer lost after Stripe acted is not reproduced reliably.** Whether the faulted request reaches the stand-in depends on whether stripe-node
  reuses a warm keep-alive connection or opens a new one, whose TLS handshake the toxic then cuts. In the first full run it never landed; in the
  second, `stripe-reset-after-confirm` and `stripe-bandwidth-cut` each landed once and the retry got an idempotent replay (one order, one charge).
  Making it certain needs a toxic that starts after the handshake or a stand-in that drops its own answer.

- The Stripe stand-in implements only the endpoints these flows call, with Stripe's documented idempotency behaviour. Real Stripe's answers
  (error shapes, `idempotency_key_in_use` during an in-flight request, rate limits) need the `stripe-sandbox` suite to be fully conclusive.
- Cold start simulates Neon with a refused window and latency on a local Postgres. Neon's proxy behaviour (its own connection errors, TLS,
  the pooler) needs a real Neon branch.

## Nightly job (a suggestion; not added to .github/workflows)

```yaml
name: chaos (nightly)
on:
  schedule: [{ cron: "30 3 * * *" }]
  workflow_dispatch: {}
jobs:
  chaos:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    services:
      postgres:
        image: postgres:18
        env: { POSTGRES_PASSWORD: dev }
        ports: ["127.0.0.1:5432:5432"]
        options: --health-cmd pg_isready --health-interval 5s --health-retries 20
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with: { node-version: 26, cache: pnpm }
      - run: sudo apt-get install -y postgresql-client openssl
      - run: pnpm install --frozen-lockfile
      - uses: actions/cache@v4
        with: { path: .cache/toxiproxy, key: toxiproxy-2.13.0 }
      - run: pnpm verify chaos --out chaos-out
        env: { DATABASE_URL: "postgres://postgres:dev@127.0.0.1:5432/commerce_t_ci" }
      - if: always()
        uses: actions/upload-artifact@v4
        with: { name: chaos-verdict, path: chaos-out }
```
