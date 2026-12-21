# FakeStripe for local Commerce load tests

Use only synthetic data on an isolated network. The simulator is unauthenticated.
It stores resources and idempotency replies in memory for the life of the process.
Restart it between independent runs. It has its own Cargo workspace and lockfile.

## Run the simulator

From this directory, run `cargo run --locked --release`. The first stdout line
is the HTTP origin. Check `GET /health` before starting traffic.

| Simulator variable | Default or use |
| --- | --- |
| `FAKE_STRIPE_ADDR` | `127.0.0.1:4242`. Port 0 selects an ephemeral port. |
| `FAKE_STRIPE_WEBHOOK_URL` | Optional HTTP(S) Commerce endpoint ending in `/webhooks/stripe/<orgId>`. Use one isolated test shop per webhook target. |
| `FAKE_STRIPE_WEBHOOK_SECRET` | Required with the webhook URL. Match Commerce's `STRIPE_WEBHOOK_SECRET`. |
| `FAKE_STRIPE_LATENCY_P50_MS`, `FAKE_STRIPE_LATENCY_P95_MS` | 40 and 120 ms. Set both to zero for deterministic tests. |
| `FAKE_STRIPE_TIMEOUT_MS` | 12000 ms. The timeout card commits before delaying its response. |

## Connect Commerce

On the isolated Commerce process set `ARCHWAY_ENV=loadtest`,
`ARCHWAY_LOADTEST_FAKE_STRIPE=1` and
`ARCHWAY_FAKE_STRIPE_URL` to the exact simulator origin without a trailing slash.
Set `STRIPE_SECRET_KEY` and `STRIPE_PUBLISHABLE_KEY` to synthetic strings with
prefixes `sk_fakestripe_` and `pk_fakestripe_` respectively and at least 16
letters, digits, underscores or hyphens after each prefix. Leave stored shop
keys empty or use the same fake pair. Conflicting keys fail at shop dispatch.

Enabling FakeStripe requires the exact value `loadtest` for `ARCHWAY_ENV`.
Vercel production and preview deployments always refuse the simulator.
Production Node builds still run the standard deployment checks.
The browser talks only to Commerce for simulated payment operations.

| Test input | Result |
| --- | --- |
| `4242424242424242` | Paid checkout |
| `4000000000000002` | Decline, then allow a different card |
| `4000000000009995` | Delayed response after payment |
| Email starting with `fakestripe-dup-webhook@` | Same signed completion event delivered twice, 50 ms apart |

The simulator models the Commerce StripePort calls. It uses fixed 30-day
months and 365-day years and has no recurring billing scheduler. List responses
return all matching rows in a single page. Webhook delivery logs failures
without automatic retries. Finance and tax administration clients point at
the simulator too, where unsupported operations return 404.

## Advance a subscription

Send `POST /v1/fakestripe/subscriptions/:id/bill-due` directly to the simulator.
Omit the body to use wall time or send JSON such as `{"now":1800000000}` with
Unix seconds. Use the subscription's `current_period_end` to exercise the next
cycle immediately. Reuse the same `Idempotency-Key` to replay a response.

Each successful call advances one period and returns the cycle invoice.
An active subscription emits `invoice.paid` and `customer.subscription.updated`.
With `pause_collection.behavior=void`, the invoice is void, no payment occurs
and only `customer.subscription.updated` fires. Missing, canceled and
not-yet-due subscriptions reject the request.

## Verify

Run `cargo test`, `cargo clippy --all-targets -- -D warnings` and
`cargo build --locked` here. From the repository root with the workspace
dependencies installed, run `node --test load/fake-stripe.test.ts` with
`DATABASE_URL` pointing to a local disposable PostgreSQL instance allowed
to create test databases. The test starts its own simulator, Commerce server
and isolated Chromium browser. Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` if
using a local Chromium executable outside Playwright's default installation.
