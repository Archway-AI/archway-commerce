# Archway Commerce runbook

How to bring the whole stack up on a clean machine, run every check, and deploy a preview.
Part 1 takes a new engineer from nothing to a storefront whose cart reaches the Archway checkout page. It is written to take under 15 minutes, not counting the download of dependencies and the Postgres image.

The stack has two repositories and one database.

| Piece | Repository | Local default |
| --- | --- | --- |
| API (Shopify-shaped Storefront GraphQL, cart, checkout page, Stripe webhooks, admin API and orders page) | `Archway-AI/archway-commerce` (this one) | port 4318 |
| Storefront (the vercel/shop template, pointed at the API) | `Archway-AI/archway-shop` | port 3000 |
| Database | Postgres 17 in Docker | port 54417 |

Milestone 1 lives on the branch `m1/v1` in both repositories. After it merges, drop `-b m1/v1` from the clone commands.

What was proven: on 5 December 2026 sections 0 and 1, and in section 4 the unit tests, conformance, cart flow, pressure, invariants and the storefront e2e suite (without the paid step), plus the reconcile, orders sign-in and bypass-header commands, were run from fresh clones of both repositories, on the commands as written here. Not run: `pnpm typecheck`, `CHECKOUT_UI=hosted`, reconcile with `--env preview`, `vercel deploy` and `vercel alias set`, `vercel env add`, `vercel env pull`, the Neon migration script, the Cloudinary upload, a real SMTP or Resend send, the storefront webhook round trip, and paying with the test card. Those commands were written from the code and the CLIs' help, and `vercel link` was checked in an empty directory.

Rules that apply everywhere:

- Secrets are used by name only. Never print a value, never paste one into a command line, never commit one. Load them into a command's environment from your secret store (for example `doppler run -p <secret-project> -c <env> --`) or a private `.env` file.
- Local runs, the preview and CI use a Stripe sandbox account (`<stripe-sandbox-account-id>`) and `sk_test_` keys. The server and every script refuse a live key (`sk_live_`, `rk_live_`) unless `ARCHWAY_ALLOW_LIVE_STRIPE=1`, which only the owner sets, only on the production Vercel project and the `prd` secret config, never in dev, preview or CI (`docs/launch/live-money-checklist.md` 1.5). A deployment is live when `VERCEL_ENV` or `NODE_ENV` says production or its key is a live one; a live deployment ignores the dev-only switches, refuses to start without `ARCHWAY_SECRETS_KEY` or `CRON_SECRET` or with an address or customer secret that is set but wrong, and logs at error level what a shop may store instead (6, Start-up check, where a Vercel preview is never live unless its Stripe key is). If a key does not start with `sk_test_` and you were not told it is the live one, stop.
- A person, or the nightly CI job, enters card details on the checkout page. Scripts and agents stop before paying and expire the session instead.
- Preview deploys and the preview aliases are routine; do them as the sections below say. A production deploy, a production environment variable, the live-key flag, and a merge to `main` of a client-owned repository need the owner's go-ahead. The first live-money steps are in `docs/launch/live-money-checklist.md`.

## 0. Prerequisites

Install these once. The "tested with" column is what this runbook was last proven with (5 December 2026).

| Tool | Tested with | Notes |
| --- | --- | --- |
| Node | 26.8.2 (26.14.0 was also installed) | Both repositories pin `26` in `.nvmrc`; any 26.x works. Use nvm (`nvm install 26`) or fnm. |
| pnpm | 12.23.0 | Root `package.json` pins it in `packageManager`. The Node 26 build from nvm has no Corepack (its `bin` holds only `node`, `npm` and `npx`), so install pnpm directly: `npm install -g pnpm@12.23.0`. |
| Docker | 29.10.1 | Docker Desktop or OrbStack. The daemon must be running. |
| Secret manager CLI (optional) | e.g. Doppler 3.77.1 | Supply environment variables from your secret store (project `<secret-project>`, config `dev`) or a private `.env` file. |
| Stripe CLI | 1.56.0 | Used for the webhook listener and to expire sessions. No `stripe login` is needed: the runbook passes the sandbox key from the environment. |
| Vercel CLI | 64.5.0 | Only for deploys (Part 4). `vercel login` once, team `<vercel-team>`. |
| GitHub CLI | 2.106.1 | `gh auth login`; both repositories are private. |
| curl, git | any recent | |

Check them:

```sh
node --version && pnpm --version && docker info --format 'docker {{.ServerVersion}}' && stripe --version && gh auth status 2>&1 | head -3
# If using Doppler, verify your project/config exposes STRIPE_SECRET_KEY (prints 1, never a value):
doppler secrets --project <secret-project> --config dev --only-names | grep -c STRIPE_SECRET_KEY
```

The last line must print `1`. It prints a count, never a value.

## 1. From a clean machine to the checkout page

Run the blocks in order, in one terminal. A new terminal needs step 1.1 again.
Every long-running process is started with `nohup`, with its log and process id under `$WORK/run`, so one terminal is enough and 1.9 stops everything.

### 1.1 Settings

The server reads shop behavior and Stripe credentials from Postgres. Use the shell URL variables below for the helper commands. Provision the shop's settings, credentials and verified host before using checkout. The multi-shop guide maps the earlier preview variables and explains the cutover. [Shop provisioning and migration](multi-shop.md)

Change a port or a name only if something else on your machine already uses it. Check first with `lsof -nP -iTCP:<port> -sTCP:LISTEN`.

```sh
source ~/.nvm/nvm.sh >/dev/null 2>&1; nvm use 26 >/dev/null   # Node 26 in this terminal (with fnm: fnm use 26)
export WORK="$HOME/archway-commerce-work"      # any empty directory
export API_PORT=4318 SHOP_PORT=3000 PG_PORT=54417
export PG_CONTAINER=archway-commerce-pg
export ORG_ID=00000000-0000-4000-8000-000000000001   # the seeded demo shop
export DATABASE_URL="postgres://postgres:dev@127.0.0.1:$PG_PORT/commerce"
export ARCHWAY_PUBLIC_URL="http://127.0.0.1:$API_PORT"          # where shoppers reach the API; the checkout link is built from it
export ARCHWAY_STOREFRONT_URL="http://127.0.0.1:$SHOP_PORT"     # where the checkout page sends shoppers back to
export WEBHOOK_URL="$ARCHWAY_PUBLIC_URL/webhooks/stripe/$ORG_ID"
mkdir -p "$WORK/run" && cd "$WORK"
```

Always set `ARCHWAY_PUBLIC_URL`. Without it the cart's checkout link points at port 4318, which may be somebody else's server.

### 1.2 Clone both repositories

```sh
gh repo clone Archway-AI/archway-commerce commerce -- --branch m1/v1 --quiet
gh repo clone Archway-AI/archway-shop shop -- --branch m1/v1 --quiet
```

### 1.3 Install dependencies

This is the slow, download-bound step (a minute or two on a cold cache).

```sh
(cd commerce && pnpm install --frozen-lockfile) && (cd shop && pnpm install --frozen-lockfile)
```

### 1.4 Postgres

A container of its own, so nothing else's data is touched. If `docker run` says the name is already in use, stop here. That container is not yours, and step 1.5 would drop the database `commerce` inside it. Pick another `PG_CONTAINER` and `PG_PORT` in 1.1.

```sh
docker run -d --name "$PG_CONTAINER" -e POSTGRES_PASSWORD=dev -p "127.0.0.1:$PG_PORT:5432" postgres:18 >/dev/null
until docker exec "$PG_CONTAINER" pg_isready -q -h 127.0.0.1 -U postgres; do sleep 1; done
```

The check uses TCP (`-h 127.0.0.1`) on purpose. During first start the image runs a temporary server that answers on a socket only, and a plain `pg_isready` passes too early.

### 1.5 Create the database and seed it

`db:reset` drops and recreates the database named in `DATABASE_URL`, then loads `db/*.sql`. `PG_CONTAINER` tells it which container to use. The seed reads the public mock.shop catalog by default. Set `MOCKSHOP_SNAPSHOT` to the path of a saved `Snapshot` JSON file to seed offline. Use the same snapshot for the test suite and the conformance server. The seed reads the committed Cloudinary image map and can run twice on the same database.

```sh
cd "$WORK/commerce"
pnpm db:reset
pnpm seed
```

The seed creates one org (`$ORG_ID`, "Archway Demo"), the catalog, stock of 25 per available variant, a flat shipping rate, discount codes such as `WELCOME10`, and the storefront token `prototype-not-a-secret`.

### 1.6 Start the API

Your secret store (or private `.env`) supplies the Stripe keys, the webhook secret, the admin token and the cron secret. The settings from 1.1 reach the server because they are exported. The `dev` secret config holds none of them, so nothing is overridden. For the names the secret store does hold (`STRIPE_*`, `ARCHWAY_ADMIN_TOKEN`, `CRON_SECRET`, `SHOPIFY_WEBHOOK_SECRET`), `doppler run` wins over a value you set yourself; pass `--preserve-env=NAME` to keep your own for a run.

```sh
cd "$WORK/commerce"
nohup doppler run -p <secret-project> -c dev -- env PORT="$API_PORT" node src/server.ts > "$WORK/run/api.log" 2>&1 &
echo $! > "$WORK/run/api.pid"
until curl -fsS "$ARCHWAY_PUBLIC_URL/health" >/dev/null 2>&1; do sleep 1; done
curl -s "$ARCHWAY_PUBLIC_URL/api/2026-10/graphql.json" -H 'content-type: application/json' \
  -H 'X-Shopify-Storefront-Access-Token: prototype-not-a-secret' -d '{"query":"{ shop { name } }"}'
```

The last command prints `{"data":{"shop":{"name":"Mock.shop"}}}`. Server logs are one JSON object per line in `$WORK/run/api.log`.

### 1.7 Forward Stripe webhooks

Stripe cannot reach your laptop, so the Stripe CLI listens to the sandbox and posts each event to your server. The key goes in as `STRIPE_API_KEY` (not `--api-key`, which would show in `ps`). Doppler's `STRIPE_WEBHOOK_SECRET` is the signing secret this listener uses, so the server verifies events without further setup.

```sh
cd "$WORK"
nohup doppler run -p <secret-project> -c dev -- sh -c 'case "$STRIPE_SECRET_KEY" in sk_test_*) ;; *) echo "not a sandbox key" >&2; exit 1;; esac
  STRIPE_API_KEY="$STRIPE_SECRET_KEY" exec stripe listen --forward-to "$WEBHOOK_URL" \
  --events checkout.session.completed,checkout.session.expired,checkout.session.async_payment_succeeded,checkout.session.async_payment_failed,payment_intent.payment_failed,payment_intent.succeeded,payment_intent.canceled,charge.succeeded,charge.refunded,refund.updated,refund.failed,charge.refund.updated' \
  > "$WORK/run/stripe-listen.log" 2>&1 &
echo $! > "$WORK/run/stripe-listen.pid"
until grep -q "Ready" "$WORK/run/stripe-listen.log"; do sleep 1; done; echo "stripe listener ready"
```

Do not print `stripe-listen.log`: its first lines contain the signing secret.

### 1.8 Start the storefront

The storefront needs three settings. The "Shopify store domain" is the API's address. Hydrogen builds `<domain>/api/2026-10/graphql.json` from it, so no request goes to Shopify. `.env.local` is never committed.

```sh
cd "$WORK/shop"
cat > .env.local <<EOF
NEXT_PUBLIC_SHOPIFY_STORE_DOMAIN="$ARCHWAY_PUBLIC_URL"
NEXT_PUBLIC_SHOPIFY_STOREFRONT_ACCESS_TOKEN="prototype-not-a-secret"
NEXT_PUBLIC_SHOPIFY_SHOP_ID="1"
EOF
nohup pnpm exec next dev -p "$SHOP_PORT" -H 127.0.0.1 > "$WORK/run/shop.log" 2>&1 &
echo $! > "$WORK/run/shop.pid"
until curl -fs -o /dev/null "$ARCHWAY_STOREFRONT_URL/"; do sleep 1; done; echo "storefront up"
```

The first request compiles the home page, which takes several seconds. Next rewrites the tracked file `AGENTS.md` when it starts. Run `git checkout AGENTS.md` before you commit anything in this clone.

### 1.9 Shop, reach the checkout page, then stop before paying

Open `http://127.0.0.1:3000` (your `$SHOP_PORT`). Open "Men's T-shirt", choose Olive and Medium, and press Add to Cart. The cart drawer opens by itself. Press Go to Checkout. The browser leaves the storefront and lands on `$ARCHWAY_PUBLIC_URL/checkout/<token>?key=<key>`: the Archway checkout page, with Stripe's payment fields inside it.

A person can now pay with the Stripe test card `4242 4242 4242 4242`, any future expiry and any CVC. That produces an order, visible on the orders page (section 3). Scripts and agents never type a card number. They end the session instead. The checkout holds stock until its Stripe session ends plus 5 minutes (a session lasts 31 minutes), and the listener from 1.7 delivers the `expired` event at once, which releases the hold. This expires every open session in your local database:

```sh
cd "$WORK"
export SQL="select stripe_session_id from base.cm__checkouts where status = 'open' and stripe_session_id is not null order by created_at"
doppler run -p <secret-project> -c dev -- sh -c '
  docker exec "$PG_CONTAINER" psql -U postgres -d commerce -At -c "$SQL" | while read -r sid; do
    echo "expiring $sid"
    STRIPE_API_KEY="$STRIPE_SECRET_KEY" stripe checkout sessions expire "$sid" | grep -E "^  \"(id|status)\""
  done'
```

It prints the session id and `"status": "expired"`. The server log then shows a `webhook.stripe` line for `checkout.session.expired` with outcome `processed`.

To stop everything you started:

```sh
for p in shop stripe-listen api; do kill "$(cat "$WORK/run/$p.pid")" 2>/dev/null; done
docker rm -f -v "$PG_CONTAINER"
```

If a port stays busy after a kill, find the process with `lsof -nP -iTCP:<port> -sTCP:LISTEN` and stop that one. Next's dev server starts child processes.

## 2. Checkout UI modes

`CHECKOUT_UI` selects what the checkout link opens.

| Value | What shoppers see | Needs |
| --- | --- | --- |
| `elements` (default) | The Archway checkout page at `$ARCHWAY_PUBLIC_URL/checkout/<token>?key=...`. Stripe's payment fields sit inside it. | `STRIPE_PUBLISHABLE_KEY` (in your `dev` secret config) |
| `hosted` | A redirect (HTTP 303) to Stripe's own hosted checkout page. | `STRIPE_SECRET_KEY` |

On the `hosted` page, a shipping phone set to Optional in Settings > Checkout collects no phone: Stripe cannot collect an optional phone, and that page has no field of Archway's to take one (Required makes Stripe collect it).

In `elements` mode the page's only script is `checkout.js` (it imports `analytics.js`, `order-status.js` and `fields.js`, which the server serves from the same folder). **Contact and Delivery are fields of the page itself.** The server draws the email, the country list and the address fields for the chosen country in Shopify's field set and order (`src/checkout/address-format.ts`: United States, Canada, United Kingdom, Australia, the euro-area layout with the postal code before the city, and a generic layout for every other country; one `<template>` per layout the country list can reach), then the phone. They are there before any script runs. `checkout.js` hands the values to the Checkout Session (`updateEmail`, `updateShippingAddress`, `updatePhoneNumber`) when they are valid, and checks each field when the shopper leaves it. Stripe draws only the express buttons and the payment form. **The phone follows Settings > Checkout.** Required: the Session collects one (`phone_number_collection`) and Stripe refuses to confirm a payment without it (checked in a browser run: "A phone number is required to confirm this Checkout Session"). Optional: the Checkout Sessions API has no optional setting, so the Session collects none and `checkout.js` posts the phone to `/checkouts/cn/<token>`, which keeps it on the checkout for the order. Don't include: no phone field. Contact also asks "Email me with news and offers". The box starts unchecked unless the shop preselects the delivery country (`src/checkout/consent.ts`). The page saves the choice as the shopper changes it (`POST /checkouts/cn/<token>` with `{ sessionId, acceptsMarketing }`; the session id must belong to that cart) as a hidden attribute, `_accepts_marketing`, on the open checkout and on its cart, so a page that is opened again keeps it. An explicit choice always wins. For an untouched box, the final delivery country must have been preselected on that checkout page and still be preselected when the order is made. A checked box records a subscription with source `checkout`. An unchecked box leaves existing subscriptions alone. The hidden attribute stays off the order. What the shopper typed is also kept in the tab (`sessionStorage`, under the checkout's token, removed when the payment is made), because Try again reloads the page when the payment form never mounted; a value the cart already holds is not replaced. The country list is the Session's allowed countries (`CHECKOUT_SHIPPING_COUNTRIES`, or the shop's own country). The payment form is created with `wallets.link: "never"`, so it does not ask for the email and a mobile number a second time; Link stays in the express row.

**The payment form's watchdog.** The script starts a 20-second deadline for the Stripe.js download, attaches its load and error listeners, and only then inserts Stripe.js from `https://js.stripe.com/endive/stripe.js` (Stripe's host; it is never bundled or self-hosted). The page policy allows no inline script. While it loads, the page shows "Loading secure payment form…" and Pay now stays disabled. A download that fails, stalls past 20 seconds, or finishes without defining `Stripe` is tried once more with a fresh script tag (the failed tag is removed first). If the first script finishes late, after the retry began, whichever defines `window.Stripe` first is used, and Stripe starts once. **From the first start, the payment form has 10 seconds to report `ready`.** If it does not, because Stripe.js is blocked or stalled or the frame never mounts, the shopper reads "The secure payment form is taking too long to load. Check your connection, then try again. Your details on this page are kept." with a Try again button, and the page records one `checkout_error` analytics event (`reason`: `payment script did not load in 10 s`, `payment form did not mount in 10 s`, or `payment script did not load`; it is subject to the same analytics consent as every other event). The wait is not abandoned: a form that turns up late clears the message and the button by itself. If both downloads fail (so after at most 40 seconds, or at once when the request is refused), the shopper sees "The secure payment form could not be loaded. Check your connection and try again." Try again repeats the load in place when the load had failed, and reloads the page when a download or a start is still in flight, because a second start would mount Stripe's elements twice. If Stripe.js loaded but starting fails (`initCheckoutElementsSdk`, a mount, or `loadActions`), the shopper sees Stripe's own message instead, and the page records a `checkout_error` whose `reason` is that message, with keys and email addresses taken out. The fields, and what the shopper typed, are on the page through all of this. Pay checks the page's own fields first and says what is missing, in the field; it then asks Stripe, which marks an incomplete payment form in its own frame.

**Address autocomplete (opt-in).** `checkout.addressAutocomplete` (Settings > Payment provider credentials, or `CHECKOUT_ADDRESS_AUTOCOMPLETE=true`) is off by default. On, a page that collects a delivery address gets one more slot above its own Delivery fields, `#address-element`, where `checkout.js` mounts Stripe's shipping Address Element (`createShippingAddressElement`) for its address search. A complete address from it fills the page's own fields; those fields stay, are checked as typed ones are, and are what goes to the Session through `updateShippingAddress`. An element that cannot be made or mounted leaves the fields as the whole form. Only then does the page policy allow `https://maps.googleapis.com` (script-src and connect-src), which the element's autocomplete loads; with the setting off the policy does not name it. Not proven offline: that Stripe's autocomplete shows suggestions on this page, and that the Session accepts `updateShippingAddress` while the element is mounted. Check both in a browser with a test-mode key before turning it on for a shop.

**Vercel toolbar on previews.** Vercel injects its Live feedback script (`https://vercel.live/_next-live/feedback/feedback.js`) into preview deployments. The checkout page policy does not list `vercel.live`, so the browser blocks it and logs a Content-Security-Policy violation in the console. That is expected and harmless to the checkout, and the policy is deliberately not widened for it. `vercel.json` has no option for the toolbar (checked against Vercel's documentation), so to silence it, turn it off in the Vercel dashboard: project `archway-commerce-api`, Settings, General, Vercel Toolbar, set Pre-Production Deployments to Off (or set it for the whole team under Team Settings). This is not done from the repository.

Set it for one run by adding `CHECKOUT_UI=hosted` to the `env` in step 1.6: `... -- env PORT="$API_PORT" CHECKOUT_UI=hosted node src/server.ts`. Without a Stripe key the checkout and webhook routes answer 503 and the Storefront API still works. `CHECKOUT_SHIPPING_COUNTRIES` (a comma list such as `CA,US`) limits where the checkout ships; it defaults to the shop's own country.

## 3. Email, the allowlist, the admin token and the orders page

### Email

An order confirmation and a refund notice are queued when the Stripe webhook is processed and sent right after. `EMAIL_PROVIDER` chooses the transport.

| `EMAIL_PROVIDER` | Behaviour | Also needs |
| --- | --- | --- |
| `log` (default) | Sends nothing. Writes the subject and a masked recipient (`s***@e***.com`) to the server log. | nothing |
| `smtp` | Sends through an SMTP server. | `EMAIL_FROM`, `SMTP_HOST`; optional `SMTP_PORT`, `SMTP_SECURITY` (`starttls` default, `tls`, or `none` for a local sink only), `SMTP_USER`, `SMTP_PASSWORD` |
| `resend` | Sends through Resend. | `EMAIL_FROM` on a domain verified with Resend, `RESEND_API_KEY` |

Nothing is sent without `EMAIL_FROM`, except by `log`. A bad setting never stops the API. It is kept as a message and raised when a send is tried. Create a sending-only Resend key dedicated to Commerce; do not reuse a key from another service.

**The allowlist.** Outside production (`VERCEL_ENV` is not `production`, and `NODE_ENV` is not `production` when it is not on Vercel) mail goes only to addresses named in `EMAIL_ALLOWED_RECIPIENTS`: a comma list of addresses and `*@domain` patterns, for example `*@example.com,qa@example.com`. Any other recipient is logged and skipped. Empty means nobody. Production sends to anyone. A test order can therefore never email a real customer by accident.

To try real sending locally, add to the `env` in step 1.6: `EMAIL_PROVIDER=smtp EMAIL_FROM='Mock Shop <orders@example.com>' EMAIL_ALLOWED_RECIPIENTS='*@example.com' SMTP_HOST=127.0.0.1 SMTP_PORT=1025 SMTP_SECURITY=none` and run any local SMTP sink on that port (not run for this runbook).

### Orders, fulfilment and draft orders (migration 0010)

All under `/admin/v1/orgs/:orgId`, every write a governed action (`cm.<area>.<verb>`; shipping, tags and drafts act at once at level 2, order edits, cancels, draft deletes and completing a draft wait for a person at level 1):

- `POST /orders/:n/fulfillments` (`cm.fulfillment.create`), `PATCH /fulfillments/:id` (`.update`), `POST /fulfillments/:id/cancel` (`.cancel`); `GET /orders/:n/fulfillments` and `/fulfillment-orders`. `provider: "stub"` ships through the fulfilment port; a refusal leaves a `failure` fulfilment, the stock where it was, and a 502.
- `PATCH /orders/:n` tags, note and, before the order has shipped in full, its shipping address (`cm.order.update`; the tax and shipping it was charged stay as they were, and a move to another region says so on the timeline); `POST /orders/:n/edits` (`cm.order.edit`): add, set_quantity, remove; the price difference is recorded and no money moves, so a refund or an invoice is a person's next step (`cm.payment.refund`).
- `POST /orders/:n/cancel` (`cm.order.cancel`) with `reason` and `restock`; refused while a fulfilment is active. It refunds nothing. `cancelSubscription: true` (default `false`) also ends the subscription contract the order created or renewed: the Stripe subscription is cancelled first (idempotent on the request id), then the order and the contract change in one transaction, and `subscription_contracts/update` and `subscription_contracts/cancel` are queued. The answer then carries `subscriptionContract` (null when the order has none or it had already ended). If the order cannot be cancelled (already cancelled, already shipped) the subscription is left alone. The Customer Account API has no order-cancel mutation, so there is nothing to add there; a customer ends a subscription with `subscriptionContractCancel`, which now queues `subscription_contracts/cancel` as well.
- `/draft-orders` create, update, delete, and `POST /draft-orders/:id/complete` (`cm.draft_order.complete`, moves money): makes the order and a Stripe Checkout link (24 h). The order is paid when `checkout.session.completed` arrives for that session.
- Outbox topics: `fulfillments/create|update`, `orders/edited|cancelled|fulfilled|partially_fulfilled|updated|paid`, `draft_orders/create|update|delete`. They are not storefront topics; subscribers read them from the outbox. `orders/paid` is queued once, in the transaction that makes an order paid (checkout, a delayed payment that succeeded, a draft order's link, a renewal's invoice, an order with nothing to pay); the server-side events dispatcher reads it, not `orders/create`, for purchases.
- Shipping emails go out when a fulfilment is made or its tracking changed with `notifyCustomer: true`.

### Admin token and the orders page

`ARCHWAY_ADMIN_TOKEN` lives in your `dev` secret config. It is one shared secret for scripts and CI, bound to ONE shop: set `ARCHWAY_ADMIN_TOKEN_ORG` to that shop's id, or the token authenticates nothing (a 401 on every path). It reads. It writes only when `ARCHWAY_ADMIN_TOKEN_WRITES=1` (startup fails if that is set without the shop), and then as staff, so a level 1 action waits for a person. It never approves, rejects or executes an approval, and it does not sign in to the orders page. People and agents use the keys from `scripts/gov-keys.ts`.

The orders page: open `$ARCHWAY_PUBLIC_URL/admin/orders`, paste an owner's or staff member's key (not the shared token, not an agent's key) into the sign-in form; the page shows that key's own shop and ends the session when the key is revoked, and the page lists orders (50 per page, filter by payment status and date). Press an order number for its lines, payments, refunds and any "needs attention" reason. The page only reads. Five wrong tokens in ten minutes from one address pause sign-in for that address (the answer is 429 with `Retry-After`). Failures from other addresses never refuse a correct token. Copy the token without showing it:

```sh
doppler run -p <secret-project> -c dev -- sh -c 'printf %s "$ARCHWAY_ADMIN_TOKEN" | pbcopy'
```

The same data as JSON, with the token as a bearer header:

```sh
doppler run -p <secret-project> -c dev -- sh -c 'curl -s -H "Authorization: Bearer $ARCHWAY_ADMIN_TOKEN" "$ARCHWAY_PUBLIC_URL/admin/v1/orgs/$ORG_ID/orders?limit=5"'
```

The catalog write API (create and update products, collections, pages, variants and stock) is under `/admin/v1/orgs/:orgId/...` with the same bearer token. Updates carry the `expectedVersion` the caller read, and a stale one answers 409. The routes are in `src/admin/routes.ts`. A committed write queues a Shopify-shaped webhook that tells the storefront to refresh its caches. It needs `ARCHWAY_STOREFRONT_WEBHOOK_URL` (the storefront's `/api/webhooks/shopify`) and `SHOPIFY_WEBHOOK_SECRET` (the same value on both sides). Without them the rows wait. Locally the first is `http://127.0.0.1:$SHOP_PORT/api/webhooks/shopify` (add it to the `env` in 1.6), and the secret is `SHOPIFY_WEBHOOK_SECRET` in both places. Write it into the storefront's `.env.local` without showing it: `doppler run -p <secret-project> -c dev -- sh -c 'printf "SHOPIFY_WEBHOOK_SECRET=%s\n" "$SHOPIFY_WEBHOOK_SECRET" >> .env.local'` from `$WORK/shop`. This path was not exercised when the runbook was proven.

The admin list reads take `?first=N&after=<nextCursor>`, Shopify's names (`limit` and `cursor` work too), at most 100 a page (250 for gift cards), in id order (newest first for gift cards and returns), answered with `pageInfo: { hasNextPage, nextCursor }`. Each filters by the org first and walks the table's primary key. The reads are `GET /products`, `/products/:id`, `/inventory`, `/customers`, `/customers/:id`, `/articles`, `/articles/:id`, `/gift-cards`, `/returns` and `/keys`. A gift card shows the last four characters of its code, never the code. `GET /gift-cards?status=` takes `active`, `disabled` or `expired`: `active` leaves out an enabled card whose `expires_at` is at or before now, the rule redemption uses, and `expired` lists only those. `/keys` is for owners and shows each key's kind, role, status and scopes, never the key (the database keeps only its hash), so a key has no prefix of its own beyond `cmk_`. `GET /products/:id/activity` lists the governance ledger's latest receipt for each request about that product or its variants, newest first, at most 100, for a person's key only (an agent key gets 403).

The storefront refreshes cached content after a signed delivery. The `X-Shopify-Topic` header keeps the existing names `pages/create`, `pages/update` and `articles/update`. Other page, article, blog and menu topics use `archway/` as a prefix. Metaobject events use `metaobjects/*`. Policy changes use `shop/update`. These deliveries carry only the resource ID, or `{}` for policies. The storefront expires the affected cache tags by topic, including reads of the old URL after a rename or deletion.

### Governance modes

Every write that changes the shop through the admin API asks one port first (`src/governance/port.ts`): the catalog writes, ending a hold, recovering a checkout and refunding an order. The cart, the checkout and the webhooks do not. The same checks run in both modes. Only the one who decides changes.

| `ARCHWAY_GOVERNANCE` | Who decides | Notes |
| --- | --- | --- |
| `standalone` (default) | Commerce, with the rules in `src/governance/policy.ts`. An org may replace the rule of any action in `base.cm__gov_policy` (one jsonb row). | `ARCHWAY_ADMIN_TOKEN` reads (and with `ARCHWAY_ADMIN_TOKEN_WRITES=1` writes as staff) in the one shop named by `ARCHWAY_ADMIN_TOKEN_ORG`; it never approves. |
| `base` | Base. Commerce asks over HTTP (`src/governance/base.ts`), runs what moves no money and tells Base how it ended. | Needs `BASE_API_URL` and `BASE_AGENT_KEY` (Commerce's own Base agent key: Base refuses a service-account key). The server refuses to start without them. The shared admin token is refused for every governed action, approval and execution (403 `shared_token_refused`); it still reads. A money action is handed to Base and answers 409 `executed_by_base` (Base runs refunds, not Commerce). If Base cannot answer, the write is refused with 503 `decider_unavailable`; there is no fallback to the standalone rules. |

The mode is read once, at start, and logged (`governance.mode`). Base has not shipped its side yet: `src/governance/fake-base.ts` is the stand-in the tests run against, and its wire shapes are Commerce's reading of the plan.

**Reporting outcomes to Base.** Commerce serializes reports for each request. A final outcome replaces an earlier unknown in the delivery queue. The outcome scheduler takes due rows across the deployment, including platform requests and requests for disabled shops. If a client times out, Base can still receive its packet after a later report. Base must preserve its first final outcome and return HTTP 409 with code `already_settled` to subsequent reports. The fake implements this contract. If Base returns HTTP 400, Commerce keeps the outcome for an hourly retry and records the error in `base.cm__gov_outcome_outbox.last_error`.

**Who is calling.** A key from `scripts/gov-keys.ts`, or the shared token. A key is a person (owner or staff) or an agent that acts for one named person. Only its sha256 is stored. It belongs to one org, may expire, and can be revoked (revoking a person revokes the agents that act for them).

```sh
doppler run -p <secret-project> -c dev -- node scripts/gov-keys.ts create --org $ORG_ID --kind person --role owner --display "Store Owner"
doppler run -p <secret-project> -c dev -- node scripts/gov-keys.ts create --org $ORG_ID --kind agent --on-behalf-of <person key id> --display "Pricing bot" --expires-in-days 30
doppler run -p <secret-project> -c dev -- node scripts/gov-keys.ts list --org $ORG_ID
```

The new key is printed once. Send it as `Authorization: Bearer cmk_...`.

**Levels and defaults.** L0 observe (refused), L1 propose (a person approves), L2 act and notify (runs; a `governance.notify` log line), L3 act silently. The owner acting directly on an L1 action is allowed and the receipt says "self-approved by owner".

| Action | Default level | Moves money |
| --- | --- | --- |
| `cm.product.create`, `.update`; `cm.variant.create`, `.update`; `cm.inventory.set`; `cm.collection.create`, `.update`; `cm.page.create`, `.update`; `cm.checkout.recover` | L2 | no |
| `cm.menu.create`, `.update`; `cm.redirect.create`, `.update`, `.delete`; `cm.metafield_definition.create`, `.update`; `cm.metafield.set`, `.delete`; `cm.metaobject_definition.create`, `.update`; `cm.metaobject.create`, `.update`, `.upsert`; `cm.file.create`; `cm.brand.set`; `cm.collection.set_rules`; `cm.filter.configure` (the filter settings and their defaults) | L2 | no |
| `cm.digital_asset.attach`, `.delete`; `cm.digital_grant.revoke`, `.reissue` (docs/digital-downloads.md) | L2 | no |
| `cm.discount.create`, `.update`, `.delete`; `cm.shipping_zone.create`, `.update`, `.delete`; `cm.shipping_rate.create`, `.update`, `.delete`; `cm.tax.set_mode` | L1 | no |
| `cm.scheduled_price.create`, `.update`, `.delete` | L2 up to a 10 percent cut from the variant's price to the sale price, L1 above it | no |
| `cm.price.set` (a variant update that changes the price) | L2 up to a 10 percent change, L1 above it (a rise from zero is always above) | no |
| `cm.product.delete`, `cm.collection.delete`; `cm.order.release_hold`; `cm.menu.delete`; `cm.metafield_definition.delete`; `cm.metaobject_definition.delete`; `cm.metaobject.delete`; `cm.file.delete`; `cm.collection.resync` | L1 | no |
| `cm.payment.refund` | L2 under 50 major units (50 for 0-decimal currencies such as JPY, 5000 for 2-decimal currencies such as USD/CAD, 50000 for 3-decimal currencies such as KWD/BHD), L1 from 50 major units | yes |
| `cm.approval.release_refund_reservation` | L1, owner only | no |
| `cm.pixel.create`, `.update`, `.connect`, `.disconnect`, `.delete` (custom pixels, [custom-pixels.md](custom-pixels.md)) | L1, owner only at any level: staff and apps are refused, an agent's request always waits for an owner, and only an owner approves it | no |
| `cm.order.clear_line_tax_review` | L1, a person only | no |

A policy row looks like `{"cm.price.set": {"level": 2, "over": {"above": 25, "level": 1}}, "cm.product.delete": {"level": 0}, "cm.collection.delete": {"level": 1, "twoPeople": true}}`. `twoPeople` bars the person an agent acts for from approving its request (and the owner's own request is then not self-approved). A row that does not parse (an unknown action, a level that is not 0 to 3) stops every governed write with 403 `policy_invalid` until it is fixed.

**Approvals.** A write that needs a person answers 202 `{status: "pending_approval", requestId}` and runs nothing. `GET /admin/v1/orgs/:orgId/approvals?status=pending` lists them (`all` or any status also works), `POST .../approvals/:id/approve` or `/reject` with `{"note": "..."}` decides, and an approved action that Commerce runs runs at once, once. The approver must be a person (owner or staff) of the org who is not the requester. Commerce expires its own pending requests after 7 days. Requests held by Base stay pending until Base decides. `POST .../approvals/:id/execute` runs a request that was approved in Base's own screen. A request stores the version and the parameters it was asked with, so one approved later can fail with a version conflict: it is then `failed`, with the error in its outcome.

Base-linked approvals still show Commerce's legacy `expiresAt` timestamp. The timestamp has no effect on a Base decision. Migration `0513` restores Base requests that the former expiry rule marked `expired`. The old expiry receipts remain in the audit log. When upgrading, stop instances that use the former expiry rule before applying `0513` so they cannot expire the restored requests again.

**Leaving Base.** When Base still holds a request, Commerce blocks ordinary standalone writes for that shop with HTTP 409 `pending_in_base`. It checks the hold again when it claims a local approval for execution. Other shops can continue. A failed hold check returns HTTP 503 `guard_unavailable`.

In standalone mode, an owner can close a held request with `POST /approvals/{id}/close` and a `reason`. This recovery action uses level 1 even under a level-0 close policy. Any second-person approval requirement still applies. The `closed` receipt identifies the owner and reason. Commerce closes any pending outcome delivery for that request. Standalone reads preserve overdue Base requests for reconciliation.

Closing a Base refund releases the shop hold and keeps the amount reserved on the order and any linked return. Commerce counts each pending or successful Stripe refund against the order reservation when its `governance_request_id` identifies the Base or Commerce request and the Stripe event agrees with the ledger on the order, currency, and amount. A request split across Stripe refunds is covered as their amounts add up. A failed attempt leaves its share reserved for a later retry. Missing or ambiguous payment evidence leaves the unpaid amount reserved. The request still counts once against the linked return.

If Stripe paid the closed request without a tag, the owner can match the settled refund using `POST /admin/v1/orgs/:orgId/approvals/:requestId/release-refund-reservation` with `reason` and `stripeRefundIds`. This is the level 1 action `cm.approval.release_refund_reservation`. Supply the settled Stripe refund IDs for this Base request, including each untagged leg when the payment was split. Commerce verifies each payment on the order and records the match and its reason. A payment can cover one Base reservation. A later payment failure restores that payment's share of the reservation. This recovery action has no Shopify equivalent.

**Receipts.** `base.cm__gov_receipts` is append-only (UPDATE, DELETE and TRUNCATE are refused). It has one row per step: denied, requested, approved, rejected, executed, failed, expired, outcome_unknown, closed, with who asked, who approved, the digest of the parameters and, for a failure, the error. A response to a governed write carries `x-governance-request: <request id>`, also when the action failed.

**Repeating a write.** Send an `Idempotency-Key` header and a repeated call is the same request: it runs once and answers the same again. The same key with other parameters is a 409. Without the header every call stands alone. For a refund send the header: a double click without it asks Stripe for two refunds (Stripe still refuses to refund more than the charge holds).

**Refunds.** `POST /admin/v1/orgs/:orgId/orders/:idOrNumber/refunds {"amountMinor": 1200, "reason": "why"}` (standalone mode, with `STRIPE_SECRET_KEY` set) creates a Stripe refund of part or all of what is left on a paid order. The request row is committed first, and its id is Stripe's idempotency key, so a retry after a crash returns the first refund. Stripe keeps a key for at least 24 hours, which is far longer than a retry takes. The route writes no money: the `charge.refunded` and `refund.updated` events reach the webhook, which records the refund and sends the notice, as for a refund made in the Stripe dashboard. Without a Stripe key the refund action does not exist and the route answers 503.

The refund route accepts an optional Shopify Order GID in `orderId` and `transactions[].orderId`. Each must identify the order in the URL. For line items and locations, use their Commerce UUID or wrap it in the corresponding Shopify GID. Commerce stores UUIDs for these resources. An unknown numeric LineItem or Location GID returns 404. A fixed `amountMinor` with `refundLineItems` identifies the purchased units that received the credit.

Itemized refunds use the shipping tax recorded at checkout. For older orders with line taxes, shipping carries the remainder of the recorded order tax. When an older order contains only aggregate tax, a shipping-only refund includes zero tax. Merchandise refunds allocate the aggregate tax across the original net merchandise value. A prior amount-only refund can reduce the payable amount below the calculated line subtotal. The preview exposes the difference in `balanceAdjustmentMinor`. Submit the same line and shipping inputs to request that amount.


**Not governed.** `scripts/recover-checkout.ts`, `scripts/replay-stripe-events.ts` and the other operator scripts talk to the database directly, as the person who has its login. The cart, the checkout, the webhooks, the cron routes and the orders page (which reads) stay outside the port.

## 4. Tests

All commands below run in `$WORK/commerce` with Node 26 and the settings from 1.1. The Postgres container must be running.

| Check | Command | What it proves |
| --- | --- | --- |
| Unit and integration | `pnpm test` | 16 test files, including the drift test (the SQL against `src/db/schema.ts`), checkout, webhooks, admin, orders, email. |
| Types | `pnpm typecheck` | |
| Conformance | `pnpm conformance` | Replays every recorded non-cart Storefront request against a running, seeded API and compares each answer with Shopify's. |
| Events conformance | `pnpm conformance:events` | Replays 111 real Shopify answers (from the dev store) against an engine loaded with the same catalogue. Fails on any difference not listed, with a reason, in `conformance/events/allowances.ts`. |
| Cart flow | see below | Replays the recorded cart mutations in order on a database of its own. |
| Pressure | `pnpm pressure` | Money and stock under races, double clicks and replays. |
| Invariants | `pnpm invariants` | Read-only check of the money and stock rules on a database. |
| End to end | storefront `pnpm e2e` | A guest journey in a real browser. |

### Unit and integration

`pnpm test` creates and drops databases named `<database>_<tag>_<pid>` next to the one in `DATABASE_URL`, so it needs the `postgres` login of your container, nothing seeded. It never touches the database `commerce` itself.
It copies each database from a template and runs half as many files at once as the machine has CPUs; `TEST_CONCURRENCY` changes that. See [testing.md](testing.md).

```sh
cd "$WORK/commerce" && pnpm test
```

The output is long and noisy. Look at the summary at the end: `pass 204`, `fail 0` (204 tests at the time of writing).

### Conformance

Needs the seeded API from 1.6. The script defaults to port 4318, so always pass the URL.

```sh
cd "$WORK/commerce" && CONFORMANCE_URL="$ARCHWAY_PUBLIC_URL" pnpm conformance
```

It ends with `96 passed, 0 failed` (the count grows as fixtures are added) and exits 0. The "shape-only" lines above it are fixtures where mock.shop is known to differ from Shopify's documented behaviour, so only the shape is compared.

### Events conformance

Part of the pass bar. It needs its own database and engine, loaded with the dev store's catalogue by `scripts/shopify-events/seed-engine.ts`. The seed is for a freshly reset database and makes an owner's key for its org in the database, so it needs no admin token (the shared token works in one configured shop only).

```sh
cd "$WORK/commerce"
export EVENTS_PORT=$((API_PORT + 2)) EVENTS_DATABASE_URL="postgres://postgres:dev@127.0.0.1:$PG_PORT/commerce_events"
DATABASE_URL="$EVENTS_DATABASE_URL" pnpm db:reset
DATABASE_URL="$EVENTS_DATABASE_URL" PORT=$EVENTS_PORT ARCHWAY_PUBLIC_URL="http://127.0.0.1:$EVENTS_PORT" node src/server.ts > "$WORK/run/events.log" 2>&1 &
EVENTS_PID=$!
until curl -sf "http://127.0.0.1:$EVENTS_PORT/health" > /dev/null; do sleep 1; done
DATABASE_URL="$EVENTS_DATABASE_URL" ENGINE_URL="http://127.0.0.1:$EVENTS_PORT" node scripts/shopify-events/seed-engine.ts > /dev/null
CONFORMANCE_URL="http://127.0.0.1:$EVENTS_PORT" pnpm conformance:events; echo "events exit $?"
kill $EVENTS_PID
```

The last lines read `N of 111 fixtures match exactly, M more differ only as allowances.ts says ..., 0 differ without one`, and the exit code is 0. `ALLOW` lines are fixtures whose remaining differences are all listed in `conformance/events/allowances.ts`, each with a reason (a dev-store setting, or something Shopify does not publish, such as search ranking). Exit 1 means a difference that is not listed, or a listed one that no longer happens (`STALE`: delete it). Never add an entry to make a run pass without a reason that says why the engine should keep the difference. `conformance/events/DIFF.md` explains each kind.

### Cart flow

The cart test server insists on a database named `commerce_cart` (or `commerce_<lane>_cart`, for a lane worktree), so it gets its own, on its own port. It serves only the cart resolvers.

```sh
cd "$WORK/commerce"
export CART_PORT=$((API_PORT + 1)) CART_DATABASE_URL="postgres://postgres:dev@127.0.0.1:$PG_PORT/commerce_cart"
DATABASE_URL="$CART_DATABASE_URL" pnpm db:reset && DATABASE_URL="$CART_DATABASE_URL" pnpm seed
DATABASE_URL="$CART_DATABASE_URL" PORT=$CART_PORT node conformance/cart/server.ts > "$WORK/run/cart.log" 2>&1 &
CART_PID=$!
until curl -s -o /dev/null "http://127.0.0.1:$CART_PORT/"; do sleep 1; done
PORT=$CART_PORT node conformance/cart/flow.ts; echo "cart flow exit $?"
kill $CART_PID
```

Each line says `matched`, or lists differences. A difference is allowed only when it is a currency change or a discount configuration change. The run fails (exit 1) on any `unexpected` difference.

### Pressure and invariants

`pnpm pressure` builds throwaway databases next to the one in `DATABASE_URL` and an app on `PRESSURE_PORT` (default 4610, so set it). `--runs 3` repeats the whole set.

```sh
cd "$WORK/commerce" && PRESSURE_PORT=$((API_PORT + 2)) pnpm pressure --runs 1
pnpm invariants      # against $DATABASE_URL; prints "all invariants hold"
```

### End to end (storefront)

The suite has 39 tests: unit tests of the bypass-credential handling and the thank-you wording, and a guest journey that opens the home page, a collection, search, a product and variant, the cart, the discount code `WELCOME10` and checkout, then checks the order summary on the Archway checkout page and that every standard storefront event fired. The last three tests (paying with the test card, a second purchase in the same browser, and a thank-you page that says the card was charged) run only when `E2E_STRIPE_PAY=1`. A person or the nightly CI job (`.github/workflows/e2e.yml` in the storefront) sets that. Do not set it from an agent.

```sh
cd "$WORK/shop"
pnpm exec playwright install chromium     # once
E2E_BASE_URL="$ARCHWAY_STOREFRONT_URL" pnpm e2e
```

Without `E2E_STRIPE_PAY=1` it reports `36 passed` and `3 skipped`; with it, `39 passed`.

`E2E_API_URL` is the https origin of the Archway API that serves the checkout page (for a preview, `https://<api-preview-host>`). The suite needs it whenever a bypass secret is set: the API's bypass secret goes to that origin only, in one request, and a run that holds a secret without it stops before it opens a browser. In CI it is the GitHub secret `E2E_API_URL`; locally, export it next to `E2E_BASE_URL`. A run without bypass secrets (a local storefront) does not need it.

Each run opens one Stripe sandbox session and leaves it open. Expire it as in 1.9. Against a protected preview, add `VERCEL_AUTOMATION_BYPASS_SECRET` and `VERCEL_AUTOMATION_BYPASS_SECRET_API` (see section 6). Every run, paid or not, holds two units of the Men's T-shirt (Olive, Medium) for 30 minutes per checkout it opens, and a paid run buys two. The preview runs no cron, so holds end only when their Stripe session expires. The seed has 25 units, so a few runs close together exhaust it: the cart then quietly cuts the quantity to what is left (Shopify's `MERCHANDISE_NOT_ENOUGH_STOCK` warning, which vercel/shop does not show) and the "changes the quantity" step fails. That happened on 6 Dec; the preview variant was restocked to 10,000 with `PUT /admin/v1/orgs/<org>/variants/<id>/stock` (`{"onHand":10000,"reason":"received"}`, `?expectedVersion=<version>`).

### Browser checks by an agent

Use `agent-browser` with a session of your own on every command, and close it at the end:

```sh
S=$(agent-browser session id --scope worktree --prefix myname)
agent-browser --session "$S" open "$ARCHWAY_STOREFRONT_URL/"
agent-browser --session "$S" snapshot -i
agent-browser --session "$S" close
```

## 5. Reconcile

`scripts/reconcile-stripe.ts` compares Stripe Checkout sessions and charges with the order tables and prints every difference. It exits 1 when anything differs. It needs `DATABASE_URL` and `STRIPE_SECRET_KEY`.

```sh
cd "$WORK/commerce"
doppler run -p <secret-project> -c dev -- node scripts/reconcile-stripe.ts --org "$ORG_ID" --since 2026-12-05
```

The sandbox is shared by every deployment, so each Checkout Session and payment carries two tags in its Stripe metadata: `archway_env` (`local`, `preview`, `production`, or the value of `ARCHWAY_ENV`) and `archway_host` (the host of that server's `ARCHWAY_PUBLIC_URL`). Reconcile compares only objects tagged for its own environment, and says how many it left out. The environment defaults to `local`, so for a preview database pass it:

| Flag | Meaning |
| --- | --- |
| `--since <date>` | Required. An ISO date or unix seconds. |
| `--until <date>` | Optional end; defaults to now. |
| `--env <name>` | Compare another environment's objects, for example `--env preview`. |
| `--host <host>` | Narrow to one server's host. |
| `--all-envs` | Compare everything, tagged or not. Cannot be combined with `--env` or `--host`. |

A preview run reads the preview database, so give it that connection string from Vercel (see section 6, Neon) and `--env preview`.

### Scheduled reconcile (the Payments check)

The engine runs the comparison by itself. `/internal/cron/reconcile-stripe` is in `vercel.json` (hourly, at 17 minutes past; a shop compared in the last 20 hours is skipped, so most calls cost one query, and a check that did not finish is carried on) and in `.github/scripts/preview-cron.sh`. Only an owner can also run it from the admin (Orders, Payments check, "Run check now"; the governed action `cm.reconcile.run`, `POST /admin/v1/orgs/:orgId/payments-check/run`; staff and agent keys are refused with `owner_only`). Nothing else is scheduled by the engine. Each shop is compared with its own Stripe account (the key in its own settings; the account a process was started with serves only the shop it is for). A shop with none is not compared: its latest run row is `failed` with the note "no Stripe account set up", the cron answers `noStripe`, and it is not an alert. One call has one 50 second budget for all shops and starts with the shop checked least recently, so one shop with many orders cannot keep the others waiting.

What a run compares, for each shop this deployment serves, over the last 48 hours:

- Stripe's complete sessions and its succeeded charges, tagged for this deployment's environment and host: a payment no order owns is a finding.
- Stripe's refunds and disputes created in the window, whatever the age of the payment: each is mapped to its order (by payment intent, an order edit's payment intent, or charge) and the order is compared. That is how a refund or dispute made in the Stripe Dashboard today on last month's order, or one whose webhook was lost, is seen. A refund that names no payment intent and whose charge belongs to an order edit's payment is not mapped from the list (the order is compared when it changes or holds a finding).
- Each order placed or changed in the window, each order the refunds and disputes above point at, and each order that still has an open finding. Only orders Stripe can hold a payment for: a Checkout session or invoice, or a succeeded Stripe sale (an order edit's payment; such an order has no session to find, so a missing session is not a difference for it). Before a difference is kept the order is read from Commerce once more: a webhook that booked the refund while Stripe was being read leaves no finding. Stripe is read for that order only, through the Stripe port: its session, its charges, each charge's refunds, its disputes, its invoice and its Stripe Tax transactions. It compares the captured amount, every refund (its amount and its status), the refunded total, disputes, and the tax: the order's tax against Stripe Tax, and each refund's tax reversal and correction. The amount of a reversal is compared only for a flat refund (no order lines, and no gift card refund on the order); until the tax lane (#39) joins, any other refund's reversal is checked for existing, not for its amount.
- Stripe lists no tax transactions, so a reversal made at Stripe that Commerce has no id for cannot be found from here.

Each difference is a finding in `cm__reconcile_findings`: its kind, the order, the Stripe object id, Commerce's figure and Stripe's figure, first seen, last seen. The first run that sees it opens it, each later run that still sees it moves `last_seen_at`, and the first later run that read the order and found the two sides equal sets `resolved_at`. Rows are never deleted; the same difference coming back is a new row. An order with an open finding carries a "Payments check: N differences with Stripe" segment in its review flag (`attention_reason`), removed when the last one resolves. A payment Stripe has already paid back in full is not a finding, because no order is owed for money the shopper has again. A finding for a payment no order owns is resolved when a later run lists that session and finds an order, or when an order now holds that session or charge id, or its payment intent (its own, or an order edit's payment booked in `cm__payment_transactions`); a finding whose session has left the 48 hour window and has no order stays open.

A run is a row in `cm__reconcile_runs` with a cursor. It reads Stripe with a pause between orders, waits out a rate-limit answer (1, 2 and 4 seconds) and reads at most 500 objects from one list. A call reads four orders at a time and stops at its time budget (50 seconds), leaving the run `running`; the next call (the route again, or the owner's button) carries on from the cursor. An order costs four Stripe reads or more, one after the other, so one call reads roughly 50 to 200 orders (an estimate, not measured: no live Stripe call was made). The production cron calls every hour, so a shop with more changed orders than one call reads finishes over the next calls. A run is carried on by every call until it is complete; it is closed as `failed` only when it is older than 72 hours or its cursor did not move over three calls in a row (a call that dies in the same place), and the next call then starts a new run over the new window. The preview scheduler calls every 30 minutes and carries a run on. A second call while one is working does nothing (a 5 minute lease). A run that could not read some order from Stripe is `failed`, never clean, and leaves that order's findings as they were.

The route's body is `{shops, skipped, differences, failed, unfinished}`. `differences` is the shop's open findings now, also for a skipped shop (a shop whose last finished run is under 20 hours old, and that has no run in progress, is skipped). Three things alert on it:

- every difference a run sees is logged at error level as `ops.reconcile.difference` (kind and reference only, no customer data), and a shop that could not be compared as `ops.reconcile.failed`;
- the preview scheduler exits 1 while `differences` or `failed` is above 0;
- `GET /internal/ops/health` carries `counts.reconcileDifferences` (open findings of the shops that have had a finished check; alert above 0) and `lastReconcileAt` (alert when older than 36 hours). Only finished runs count.

A finding no check can resolve (a payment Stripe holds that no order will own, once it is older than the window) is closed by an owner: `POST /admin/v1/orgs/:orgId/payments-check/findings/:id/dismiss` with `{"reason": "..."}` (1 to 500 characters), the governed action `cm.reconcile.dismiss` (level 2, owner only; staff and agent keys are refused with `owner_only`). The finding keeps who dismissed it, when and why, it stops counting at once in the list, in `counts.reconcileDifferences` and in the cron's `differences`, and the order's flag goes. A difference seen again by a later check is a new finding.

To see what differs, open Orders, Payments check. The script above still compares one window and prints it. The route needs `STRIPE_SECRET_KEY` like the script, and a live key is refused the same way.

## Scheduled publishing and the sitemap

A product, collection, page, blog or article with a future `publishDate` stays out of storefront reads until the database clock reaches that time. The `/internal/cron/publish-scheduled` job runs every minute and checks for scheduled items that went live in the last 48 hours. An article qualifies when its parent blog is also public. The storefront receives `products/create`, `collections/update`, `pages/update`, `archway/blogs/update` or `articles/update`. Product and collection deliveries carry the handle for per-item cache tags. Legacy `pages/create`, `pages/update` and `articles/update` deliveries carry the ID and the current handle if the item is public when the sender checks it. An article's blog must also be public. The sender uses an ID-only body for other editorial deliveries. The job records each item and publication time in `cm__publish_announcements` in the same transaction as the outbox event. Immediate publication already queues an event during the write.

The XML sitemap is served by the engine in Shopify's layout: `GET /sitemap.xml` (the index) and `/sitemap_products_N.xml`, `/sitemap_collections_N.xml`, `/sitemap_pages_N.xml`, `/sitemap_blogs_N.xml` (blogs and their articles). Every address in it is on `STOREFRONT_ORIGIN`, so the storefront must proxy those paths to the API and name `/sitemap.xml` in its `robots.txt`. A file holds at most 50,000 URLs (Google's limit; the protocol also caps a file at 50 MB uncompressed and an index at 50,000 sitemaps). Left out compared with Shopify: the `?from=&to=` id range in the index and image entries. The shop is the deployment's shop (`ARCHWAY_SHOP_ORG_ID`, else the only shop).

## Recovery

Three tools for when a payment and the order tables disagree. Each is safe to repeat. Against a hosted database, pass that connection string as `DATABASE_URL` and use the sandbox key; a live Stripe key is refused unless `ARCHWAY_ALLOW_LIVE_STRIPE=1`.

**Alert counts.** `GET /internal/ops/health` uses `Authorization: Bearer $CRON_SECRET` and reads counts across all orgs. The route makes one database query and leaves the data unchanged.

| Count | Meaning | Poller alert |
| --- | --- | --- |
| `heldOrders` | Orders with an unresolved hold. | Report only |
| `ordersWithAttention` | Orders with an attention note. | Above `--baseline`. The default is 0. |
| `staleProviderEvents` | Provider events still unprocessed after 10 minutes. | Above 0 |
| `openCheckoutsPastExpiry` | Open checkouts more than 10 minutes past expiry. | Above 0 |
| `outboxRowsOutOfAttempts` | Undelivered rows with at least 12 attempts. | Above 0 |
| `undeliveredOutboxRows` | All undelivered rows, including exhausted rows. | Report only |
| `oldestUndeliveredOutboxAgeSeconds` | Age in seconds of the oldest undelivered row with attempts left, measured by Postgres. The value is `null` when none remain. | Above the response threshold of 600 seconds |
| `cancelledOrdersWithRefundOwed` | Cancelled orders with a captured balance still to refund. | Above 0 |
| `reconcileDifferences` | Open Payments check findings for shops with a finished run. | Above 0 |
| `paymentDeclinesLastHour` | Recorded payment failures attempted in the past hour. | Above `--decline-threshold` when set |
| `paymentDeclinesLast24h` | Recorded payment failures attempted in the past 24 hours. | Report only |

The poller also alerts if `lastReconcileAt` is `null` or more than 36 hours old. Both decline thresholds in the response are `null`. Set the hourly limit in the poller when you know the expected volume.

**Health poller.** Run `node scripts/health-poll.ts --baseline 0` with Node 26. Set `HEALTH_URL` to the full URL ending in `/internal/ops/health` and supply `CRON_SECRET` in the environment. For a protected Vercel preview, supply `VERCEL_AUTOMATION_BYPASS_SECRET_API` as well. To alert on hourly declines, add `--decline-threshold` with a nonnegative integer.

The script exits 0 when healthy, 1 with one line per breached rule, and 2 for a failed request, a non-2xx response, or invalid input or response data. It prints statuses and rule results without printing secrets or the response body.

The **Preview health poll** workflow runs every five minutes and on manual dispatch against `vars.PREVIEW_API_URL`. Set the repository secret `PREVIEW_CRON_SECRET` to the preview API's cron bearer. The workflow uses the preview bypass secret when available. Set repository variables `PREVIEW_HEALTH_ATTENTION_BASELINE` and `PREVIEW_HEALTH_DECLINE_THRESHOLD` to configure the alert limits. A failed run means a rule was breached or the poll failed. See the launch checklist for production monitoring and paging. [Monitoring and alerting](launch/live-money-checklist.md#7-monitoring-and-alerting-b4)

**A kept event.** The webhook keeps an event it could not process (`cm__provider_events`, `processed_at` empty, the reason in `last_error`). List them, then replay them oldest first through the webhook's own code:

```sh
doppler run -p <secret-project> -c dev -- node scripts/replay-stripe-events.ts --dry-run
doppler run -p <secret-project> -c dev -- node scripts/replay-stripe-events.ts [--org "$ORG_ID"] [--limit 100]
```

An event that fails again stays kept, with the new reason on its line, and the run goes on. Exit code 1 means at least one failed. `--event <evt_id>` (repeatable) runs exactly those events and ignores `--limit`, the cooldown and the attempt limit. Without it, an event that failed a replay less than `--cooldown-minutes` ago (default 15) or has failed `--max-attempts` replays (default 5) is printed as skipped, so events that keep failing cannot hold back the ones behind them.

**Paid, but no order.** The sweep reports a session Stripe shows as paid but with no order as `paid` (the cron route) or `PAID WITHOUT AN ORDER` (the script), by session id, and keeps its hold. Make the order from Stripe's own record of the session. Nothing is made unless Stripe says the session is complete and paid and names that checkout.

```sh
doppler run -p <secret-project> -c dev -- node scripts/recover-checkout.ts --org "$ORG_ID" cs_test_...
curl -s -X POST -H "Authorization: Bearer $ARCHWAY_ADMIN_TOKEN" "$ARCHWAY_PUBLIC_URL/admin/v1/orgs/$ORG_ID/checkouts/cs_test_.../recover"
```

Either takes the checkout id or the session id. The outcome is `created` (route answers 201), `already_ordered` (200: the order exists and is settled), or `settled` (a pending order whose payment Stripe shows as paid, now settled). A refusal is 409 with the reason (session not complete, not paid, or naming another checkout). A webhook that arrives later finds the order and changes nothing.

## 6. Deploy previews

There are two Vercel projects in team `<vercel-team>`. Previews only: there is no production deployment, and a production deploy needs the owner's go-ahead.

| | API | Storefront |
| --- | --- | --- |
| Vercel project | `<api-project>` | `<storefront-project>` |
| Preview alias | `<api-preview-host>` | `<storefront-preview-host>` |
| Repository | `archway-commerce` | `archway-shop` |
| Runtime | one Vercel Function on Node 26 (`src/server.ts` exports `fetch`) | Next.js |

A fresh clone has no `.vercel` folder (it is git-ignored), so link each clone once. `vercel link` also adds a `VERCEL_OIDC_TOKEN` line to `.env.local`. It keeps your other lines. Do not copy that file anywhere.

```sh
cd "$WORK/commerce" && vercel link --yes --project <api-project> --team <vercel-team>
cd "$WORK/shop"     && vercel link --yes --project <storefront-project> --team <vercel-team>
```

### Rolling out gift card code reissue

Apply migration `0627_gift_card_application_keys.sql` before sending cart or checkout traffic to the new API. Wait for its entry in `base.cm__schema_migrations`. The migration installs a trigger, fills existing cards in batches of 500, and builds the index concurrently. An open transaction reading gift cards can delay a metadata change. If the two-second lock timeout expires, let the blocking transaction finish and rerun the migration. Completed batches keep their keys.

Both builds honor a never-reissued card on the same cart. Once either build reissues a card, the new build rejects its previous application. The previous build still prices by card ID and can honor a revoked application. It also misses a replacement code applied on the new build, and the new build asks for re-entry if the previous build applied the replacement. Route carts and checkouts for reissued cards to the new build, or drain the previous build before offering reissue. Revocation holds for all carts once the previous build has stopped serving them. A checkout that already reserved funds can still settle or release its hold.

### Deploy

Deploy the API first, then the storefront, then point each alias at its new deployment. Each `vercel deploy` prints the deployment URL; use that URL in the alias command.

```sh
cd "$WORK/commerce" && vercel deploy                       # preview; prints https://<api-deployment-host>
vercel alias set <that url> <api-preview-host>

cd "$WORK/shop" && vercel deploy --force                   # --force: see below
vercel alias set <that url> <storefront-preview-host>
```

**Storefront deploys must use `vercel deploy --force`.** A restored build cache once served a stale layout. `--force` skips the cache, so the build runs from the source you uploaded. Do not add `--with-cache`.

Vercel Cron runs on production deployments only, so a preview runs no cron. The preview still delivers storefront webhooks and email, because an admin write and a Stripe event send them right after they commit. The cron routes (`/internal/cron/sweep-checkouts` every 5 minutes, `/internal/outbox/deliver` and `/internal/email/deliver` every minute, from `vercel.json`) only retry what the inline send left behind. On a preview, the scheduled workflow in section 9 calls every cron route every 30 minutes. You can also run `node scripts/sweep-checkouts.ts` yourself or rely on the Stripe `expired` webhook.

The sweep ends the Stripe sessions of checkouts that a payment marked for closure first, then releases the holds of checkouts whose session is over. It releases a hold only when Stripe says the session is `expired` or the expire call succeeds. It answers `{"released", "closed", "paid", "unresolved"}`: `released` and `closed` are counts, `paid` lists sessions that are paid but have no order (the webhook has not settled them), and `unresolved` counts checkouts whose Stripe state could not be established (their holds stay). Every row the run looks at and leaves open is left alone for 8 minutes afterwards: a row Stripe could not answer for, a release that could not finish, and a session that is complete but has no order yet (so with the 5-minute cron a `paid` entry shows up on every second run, about every 10 minutes, and `node scripts/sweep-checkouts.ts` exits 0 inside that window). That is what keeps a few slow rows from starving the rest. The cron route is bounded to about 8 seconds, and each step in it, whether a Stripe call, a release, or the note that leaves a row alone, takes no more than 2.5 seconds or the time the run has left; a wait for a row lock that another request holds is cut off after 0.5 seconds. The last quarter second of the run is kept for those notes. The script allows 50 seconds and 10 seconds. Any `paid` or `unresolved` entry deserves a look: `node scripts/sweep-checkouts.ts` prints the ids and exits 1.

### Upgrading a database that ran round-one code

Skip this on the preview: it never had round-one sessions in flight (the review accepted that, N4). It matters for any database that served round-one code to real shoppers before it gets the round-two code. Round one could mark a sibling checkout expired in the database before Stripe ended its session. If the upgrade lands in that gap, the round-two sweep does not look at a checkout that is already `expired` and unmarked, so its Stripe session stays payable until Stripe's own expiry, 31 minutes after it was created.

Drain those sessions before you upgrade. Stop sending shoppers to checkout (or wait 31 minutes after the last round-one checkout was created), then list the sessions that are expired in the database but may still be open at Stripe, and expire each one that Stripe reports `open`:

```sh
psql "$DATABASE_URL_UNPOOLED" -At -c "select stripe_session_id from base.cm__checkouts where status = 'expired' and stripe_session_id is not null and expires_at - interval '5 minutes' > now()"
# for each id: stripe checkout sessions retrieve <id> --api-key "$STRIPE_SECRET_KEY"   (status "open" -> stripe checkout sessions expire <id> ...)
```

An empty list, or a list where Stripe reports every session `expired` or `complete`, means the upgrade is safe. A `complete` one is a payment: check that it has an order.

### Deployment Protection and the bypass secrets

Both previews sit behind Vercel Deployment Protection. Each project has a "Protection Bypass for Automation" secret. Store them in your `dev` secret config as `VERCEL_AUTOMATION_BYPASS_SECRET_API` and `VERCEL_AUTOMATION_BYPASS_SECRET_SHOP`. A request gets through with the header `x-vercel-protection-bypass: <secret>` for that project's host. Send a secret only to its own host. For a browser, send the bypass header together with `x-vercel-set-bypass-cookie: true` on the first request: that sets a cookie (`_vercel_jwt`) for the rest of the session. In agent-browser: `agent-browser --session "$S" open <url> --headers '{"x-vercel-protection-bypass":"<secret>","x-vercel-set-bypass-cookie":"true"}'`. A saved browser state that holds the cookie is a credential. Do not paste a secret into a shared transcript.

```sh
doppler run -p <secret-project> -c dev -- sh -c 'curl -s -o /dev/null -w "%{http_code}\n" -H "x-vercel-protection-bypass: $VERCEL_AUTOMATION_BYPASS_SECRET_API" https://<api-preview-host>/health'
```

It prints `200`.

The registered Stripe webhook for the preview has the API's bypass secret in its URL query. Never print `stripe webhook_endpoints list` in full: it shows that URL. If you need it, print only the status and the part of the URL before the `?`.

### Start-up check

At start (`createShopApp` in `src/server.ts`, which `node src/server.ts` and the Vercel function both call), the engine checks its own environment (`src/ops/env-check.ts`). The check depends on what kind of deployment this is (`src/ops/deployment.ts`):

- **Live** (`isLiveForStartup` in `src/ops/env-check.ts`): the Stripe key is a live key, whatever `VERCEL_ENV` says; or `VERCEL_ENV=production`; or `VERCEL_ENV` is unset and `NODE_ENV=production` (a host that is not Vercel, such as a container). The engine refuses to start while anything in the first table below is wrong. The error names every problem at once, by name, never by value: `This live deployment will not start: CRON_SECRET is not set; ARCHWAY_PUBLIC_URL names this machine (a loopback host a shopper cannot reach). Set each one in the production environment (docs/RUNBOOK.md, start-up).` On Vercel the first request answers 500 and logs that line, and each later request tries again.
- **Preview** (any other deployment: `VERCEL_ENV=preview` whatever `NODE_ENV` or `ARCHWAY_ENV` says, or an `ARCHWAY_ENV` other than `local`, `test` or `development`, or `NODE_ENV=production` on `VERCEL_ENV=development`): it is never refused. It starts and logs the problems of the first table once at error level (`config.env_incomplete`). Vercel builds a preview with `NODE_ENV=production`, so this check does not use `isLiveDeployment`, which calls that live. A preview with a live Stripe key is live.
- **A developer's or test machine** (no `VERCEL_ENV`, or `VERCEL_ENV=development` as `vercel dev` sets it, with `ARCHWAY_ENV` unset or `local`, `test` or `development`, no `NODE_ENV=production` and no live key): nothing is checked and nothing is logged.

Only two names stop a live deployment when they are missing, because no shop can store them:

| Name | A live deployment refuses when |
| --- | --- |
| `ARCHWAY_SECRETS_KEY` | not set (the key or keyring every shop's stored secrets are encrypted with, `docs/multi-shop.md`) |
| `CRON_SECRET` | not set (the scheduler signs every shop's jobs with it) |
| `ARCHWAY_PUBLIC_URL`, `ARCHWAY_STOREFRONT_URL`, `STOREFRONT_ORIGIN` | set, but not an `http(s)` URL, or a loopback host |

A shop may keep its addresses, email provider, customer signing secret and Stripe signing secret in its own settings (`docs/multi-shop.md`), which this check cannot see. So a missing one does not stop a live deployment. When any name below is absent on a deployment (live or preview), start-up logs one line at error level (`config.env_recommended_missing`), by name only, saying what stands in for each:

| Name | Needed unless |
| --- | --- |
| `ARCHWAY_CUSTOMER_SECRET` | every shop stores `customer.secret`; also logged when set but shorter than 32 characters after trimming (it signs customer sessions and order status links; the app switches customer accounts off) |
| `ARCHWAY_PUBLIC_URL`, `ARCHWAY_STOREFRONT_URL`, `STOREFRONT_ORIGIN` | every shop stores `urls.publicUrl`, `urls.storefrontUrl`, `urls.storefrontOrigin` |
| `EMAIL_PROVIDER` (not set, or a value that selects no sending transport: anything but `resend` or `smtp`, compared without case or surrounding spaces, so `log` and `LOG` count as absent) | every shop stores `email.provider` |
| `STRIPE_WEBHOOK_SECRET` | every shop stores `stripe.webhookSecret` |
| `ARCHWAY_ADMIN_TOKEN` | scripts and CI use shop owner keys |

A blank value counts as not set. A loopback host is `localhost` and any `*.localhost` (with or without a trailing dot), `127.x.x.x` in any spelling, `0.0.0.0`, `[::1]`, `[::]`, and the IPv4-mapped forms such as `[::ffff:127.0.0.1]` and `[::ffff:7f00:1]`. The same rule refuses a loopback checkout link on any deployment.

`ARCHWAY_WEBHOOKS_ALLOW_HTTP` and `ARCHWAY_DEV_ASSUME_CONSENT` do not stop a live deployment: it ignores them. If either is set there, start-up logs `config.dev_switch_on_live` at error level. Remove it.

### Environment variables, by name

Set a variable with `vercel env add NAME preview`, giving the value on standard input, never as an argument. List names with `vercel env ls`. Its table also prints values for plain (non-secret) variables, so do not paste its output anywhere shared.

API project (`archway-commerce-api`), environment Preview:

| Name | Purpose |
| --- | --- |
| `DATABASE_URL` | Neon pooled connection string; the app reads it |
| `DATABASE_URL_UNPOOLED` | Neon direct connection string; `scripts/db-migrate-remote.ts` reads it first |
| `ARCHWAY_PUBLIC_URL` | `https://<api-preview-host>`, used to build checkout and thank-you links and the environment tag's host |
| `ARCHWAY_STOREFRONT_URL` | the storefront alias, for the checkout page's links back |
| `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY` | Stripe sandbox keys |
| `STRIPE_WEBHOOK_SECRET` | signing secret of the preview's own Stripe webhook endpoint, not the CLI listener's (the two differ; Doppler `dev` keeps the endpoint's as `STRIPE_WEBHOOK_SECRET_PREVIEW`) |
| `ARCHWAY_ADMIN_TOKEN` | the shared admin token: reads one shop's admin API (see `ARCHWAY_ADMIN_TOKEN_ORG`, `ARCHWAY_ADMIN_TOKEN_WRITES`) |
| `CRON_SECRET` | bearer token for the `/internal/...` routes |
| `ARCHWAY_STOREFRONT_WEBHOOK_URL` | the storefront's `/api/webhooks/shopify` |
| `SHOPIFY_WEBHOOK_SECRET` | signs those deliveries; same value on the storefront |
| `ARCHWAY_STOREFRONT_PROTECTION_BYPASS` | the storefront project's bypass secret, sent with each delivery |
| `ARCHWAY_DEV_ASSUME_CONSENT` | `1` on the preview (for testing without a consent banner until consent itself is under test). The checkout tracker, the pixel and the collector then treat analytics and marketing consent as granted when no consent signal exists; a real signal, a denial included, still decides. Never set it in Production: a production or live-Stripe-key deployment ignores it and logs `consent.assume_refused` at start-up |

The Neon integration also adds `POSTGRES_*`, `PG*`, `NEON_*` and `AWS_*` names. The app does not read them. Optional names: `EMAIL_PROVIDER`, `EMAIL_FROM`, `EMAIL_ALLOWED_RECIPIENTS`, `RESEND_API_KEY`, `SMTP_*`, `CHECKOUT_UI`, `CHECKOUT_SHIPPING_COUNTRIES`, `ARCHWAY_ENV`, `DATABASE_POOL_MAX` (default 3).

Storefront project (`archway-shop`), environment Preview: `NEXT_PUBLIC_SHOPIFY_STORE_DOMAIN` (the API alias, with `https://`), `NEXT_PUBLIC_SHOPIFY_STOREFRONT_ACCESS_TOKEN`, `NEXT_PUBLIC_SHOPIFY_SHOP_ID`, `SHOPIFY_WEBHOOK_SECRET`, and `ARCHWAY_API_PROTECTION_BYPASS` (the API project's bypass secret, so the storefront can call a protected API).

The preview's Stripe webhook endpoint (the sandbox dashboard, Developers, Webhooks) posts to `https://<api-preview-host>/webhooks/stripe/00000000-0000-4000-8000-000000000001` for the nine events in 1.7: the six checkout and charge events, and `refund.updated`, `refund.failed` and `charge.refund.updated` (a refund's own status changes). A listener or an endpoint without the last three never sees a pending refund settle or fail.

### Neon migrations

`scripts/db-migrate-remote.ts` applies `db/*.sql` to a hosted Postgres. Each numbered file runs once, in order, in one transaction with its row in `base.cm__schema_migrations`. The runner refuses checksum mismatches except for the exact hashes pinned for reviewed historical replay fixes. It keeps the recorded ledger hash for those fixes. It never drops anything, and it seeds nothing unless you pass `--seed`. It refuses to run unless the database name and the Neon endpoint in the connection string match the two flags you pass, so it cannot hit the wrong database. It also refuses a pooled host (one with `-pooler` in its name) because the advisory lock lives in one server session. Use the direct string, `DATABASE_URL_UNPOOLED`. The rules, the ledger and `--adopt-existing` for a database built before the ledger are in [`docs/migrations.md`](migrations.md). For a change to an existing hosted database, write a new numbered `db/NNNN_*.sql` file that is safe to run again, test it with `pnpm db:reset`, and run this script.

Get the connection string out of Vercel into a file Git ignores, read only its non-secret parts, run, and delete the file:

```sh
cd "$WORK/commerce"
vercel env pull .env.preview.local --environment=preview --yes
node --env-file=.env.preview.local -e '
  const u = new URL(process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL);
  console.log("--expect-db", decodeURIComponent(u.pathname.slice(1)), "--expect-host", u.hostname.split(".")[0].replace(/-pooler$/, ""))'
node --env-file=.env.preview.local scripts/db-migrate-remote.ts --expect-db <db name printed above> --expect-host <endpoint printed above> --dry-run
node --env-file=.env.preview.local scripts/db-migrate-remote.ts --expect-db <db name printed above> --expect-host <endpoint printed above> [--adopt-existing] [--seed]
rm .env.preview.local
```

After a run, the ledger lists every file in `db/`: at the time of this note that is `0000_scratch_core.sql` to `0005_sweep_retry.sql`, six rows, and the preview database is expected to be at `0005` (a file added later, such as `0006`, moves that line; the dry run names what is pending). Check it with the direct connection: `psql "$DATABASE_URL_UNPOOLED" -c "select name, applied_at from base.cm__schema_migrations order by name"`, and compare the names with `ls db/`. The pilot gate needs the ledger through `0005` before a paid test.

The first run with `--dry-run` prints what it would adopt and apply, and changes nothing. The second prints `target ok`, then one `applied <file>` line per file (`adopted` for the two files of a database that was built before the ledger), then the seed output if you passed `--seed`. There is no `--no-seed` flag: the script does not seed by default, and an unknown flag is an error. Run it with the direct connection only. Never point it at a database you did not create for this app.

#### Tenant row-level security (not yet active)

Local resets and test templates apply `db/activation/tenant_rls.sql` after the core and loyalty migrations. The file forces row-level security on eligible tenant tables. Hosted databases get the policies when a future numbered migration runs the same SQL after the loyalty migrations.

For a disposable database, set `DATABASE_URL_UNPOOLED` to its direct connection after migrations. Run the activation file in a quiet window. It takes locks with `NOWAIT` and rolls back the whole transaction on failure. This loop reruns the same file on SQLSTATE `55P03`. The file is safe to repeat.

```sh
for attempt in 1 2 3 4 5; do
  if output=$(psql -X "$DATABASE_URL_UNPOOLED" -v ON_ERROR_STOP=1 -v VERBOSITY=verbose \
      -f db/activation/tenant_rls.sql 2>&1); then
    printf '%s\n' "$output"
    break
  else
    status=$?
  fi
  printf '%s\n' "$output" >&2
  if [ "$attempt" -eq 5 ] || ! printf '%s\n' "$output" | grep -q '55P03:'; then
    exit "$status"
  fi
  sleep 5
done
```

After `tenant_rls.sql` succeeds, use the migration role to finish activation in this order.

1. Grant EXECUTE on all fifteen lookups in `0749_rls_lookups.sql`, `0801_catalog_versions.sql`, `0840_preorg_checkout_handle_lookup.sql`, and `0844_shop_myshopify_domain.sql` to **every login the app and its jobs use**. Include all old logins still serving traffic, even those with `BYPASSRLS`, and all new logins. Set `APP_LOGIN` to each login name in turn, in any order. Run `psql -X "$DATABASE_URL_UNPOOLED" -v ON_ERROR_STOP=1 -v app_role="$APP_LOGIN" -f db/activation/grant_app_role.sql` for each one. This file only adds grants. You can repeat it. If any grant fails, stop and correct it before continuing.
2. Check the list of logins. **Run the revoke once, last**, after every grant succeeds. Run `psql -X "$DATABASE_URL_UNPOOLED" -v ON_ERROR_STOP=1 -f db/activation/revoke_public_lookups.sql`. Until this step, PUBLIC retains EXECUTE. The notice lists logins with USAGE on `base` that lack EXECUTE on any lookup after the revoke. It does not pause the commit. If a serving login appears, repeat step 1 for it immediately. A missed login with no inherited grant gets SQLSTATE 42501 on credential lookups.
3. Run `ALTER ROLE <app login> NOBYPASSRLS` or point the app at a new login that has it.
4. Redeploy or restart every instance. The app caches each login's bypass status in `src/db/org-scope.ts`. An instance started before step 3 can send statements with no shop bound and see no tenant rows.

To roll back, run `psql -X "$DATABASE_URL_UNPOOLED" -v ON_ERROR_STOP=1 -f db/activation/rollback_tenant_rls.sql`. It drops the tenant policies, disables row-level security, and restores EXECUTE on fourteen lookups (all but `cm_preorg_console_binding` and `cm_preorg_domain_owner`) to PUBLIC in one transaction. It keeps the grants from step 1. It also releases `cm__reconcile_schedule` and `cm__shop_cron_schedule` if an earlier version of `tenant_rls.sql` put a policy on them. Otherwise it takes no lock on those two tables. If a lock fails, use the same retry loop with the rollback file.

#### Deploy migrations `0480` through `0500` in ledger order

Before you apply the `0480` through `0500` migrations, deploy and apply all pending lower-numbered migrations in the `0290` through `0450` range. Check the remote migrator's dry run and the hosted ledger. The migrator refuses a pending file numbered below the highest applied file. Apply the `0480` through `0500` migrations in order and then deploy the API code that uses them.

Migration `0482_webhook_parity.sql` changes the signing secret for the shop's own webhook subscriptions. Prepare the receiver updates before the deploy. At cutover, an owner retrieves the shop's signing secret from **Settings > Notifications > Webhooks** and shares it through the receiver's secret store. Switch each receiver to that secret when the new API begins delivering. App-owned deliveries use the app's client secret.

### Smoke test of a preview

After a deploy, with the bypass header from the earlier example: `GET /health` on the API answers `{"ok":true}`; the Storefront GraphQL query from 1.6 returns the shop name; the storefront home page lists products; a cart reaches `/checkout/...` on the API host. Then run reconcile with `--env preview`, and run the end-to-end suite with `E2E_BASE_URL=https://<storefront-preview-host>` and the two bypass variables.

## 7. Demo catalogue images

The seeds store one URL for each demo image and never fetch or upload one. `scripts/lib/cloudinary-map.ts` picks the URL. With no setup it is a placeholder under `https://media.archway.example/demo/`, which does not load in a browser.

To store hosted images instead, give the seeds an image mapping, a JSON file from each source URL to its hosted asset. They read the file named by `CLOUDINARY_MAP_PATH`. If that is unset, they read the mapping under `mockshop/` in the private oracle checkout named by `ARCHWAY_ORACLE_DIR`. When a mapping is in use, `scripts/seed-mockshop.ts` stops with an error on an image it does not list, so a stale mapping is noticed. The pilot store and events seeds pick images by product or kind and still use a placeholder where the mapping has none.

## 7a. Doors for apps and agents (sprint A11)

Migration `db/0017_doors.sql` adds `cm__webhook_subscriptions` and `cm__webhook_deliveries`; run it before the code that reads them is deployed.

The deployment dispatcher runs the webhook cron handler once per active shop. It sets `onlyOrgId`, which scopes fan-out and claims to that shop. The delivery worker no longer calls `resolveDeploymentShop` to guess a shop. A direct worker call with no `onlyOrgId` fans out and claims across shops and is for callers that intend to process all shops.

| What | Where | Notes |
| --- | --- | --- |
| Event catalogue | `GET /admin/v1/orgs/:orgId/events/catalogue` | every outbox topic with its payload's JSON Schema; `src/events/catalogue.ts`, held to the code by `src/events/events.test.ts` |
| Webhook subscriptions | `POST/GET/DELETE /admin/v1/orgs/:orgId/webhooks` | Shopify's `webhookSubscriptionCreate` arguments; governed as `cm.webhook.subscribe` (level 1) and `cm.webhook.unsubscribe` (level 2). Needs `ARCHWAY_WEBHOOK_KEY`. The owner can read the shop signing secret in **Settings > Notifications > Webhooks** |
| Deliveries | cron `/internal/webhooks/deliver` (every minute) and right after an admin write | `X-Shopify-Hmac-Sha256` is base64 HMAC-SHA256 of the body with the shop signing secret or the app's client secret; Shopify's retry schedule: the first try and 8 retries over 4 hours (1, 5, 15, 35, 65, 110, 170 and 240 minutes after the first failure; a try gets 5 seconds to answer); when the last try fails and nothing has got through since the schedule began (`failing_since`, `db/0025_webhook_failing_since.sql`), the subscription is deleted, as Shopify's is after repeated failure; a delivery that ran out of tries shows as `failed`; a 410 ends the subscription at once; the storefront revalidation outbox keeps its own, separate backoff (`src/webhooks/outbox.ts`); no redirect is followed; an address must be https and not name a private host (`ARCHWAY_WEBHOOKS_ALLOW_HTTP=1` for a local receiver). A new subscription gets events queued after it, never history |
| Action and operator manifests | `GET .../manifest/actions`, `GET .../manifest/operator` | every governed action with params schema, default level, `moves_money` and route; the operator manifest cuts it to tools an agent may call |
| Product feed | `GET /feeds/{google,meta}/products.{csv,json}?token=<storefront access token>` | one row per variant of an active, non-gift-card product |
| Hydrogen routes | `GET /cart/<variant_id>:<qty>[,…]`, `GET /checkout`, `GET /.well-known/apple-developer-merchantid-domain-association`, `POST /.well-known/shopify/fec/produce` | Hydrogen 2026.10 forwards these to the API host. They carry no token, so the shop is `ARCHWAY_SHOP_ORG_ID` or the only shop in the database. The Apple file is `APPLE_PAY_DOMAIN_ASSOCIATION` and 404s until A12 sets it |

**The legacy Online Store AJAX cart API is not served** (by design): `/cart.js`, `/cart/add.js`, `/cart/update.js`, `/cart/change.js` and `/cart/clear.js` answer 404 and stay that way. The Storefront API cart covers cart features; do not add these paths.

**`fec/produce` is mapped from documentation, not from the sender.** Hydrogen 2026.10 does not ship the script that posts to it (it loads from Shopify's CDN at run time), so `src/hydrogen/fec.ts` reads the Monorail batch envelope and the customer-tracking field names, refuses events it cannot name and says why in the response's `rejected` list. Before relying on the traffic numbers, capture one real request from a 2026.10 storefront and check the field names in `FIELD_ALIASES`.

## 8. Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `EADDRINUSE` or "address already in use" | The port is taken. Find the owner with `lsof -nP -iTCP:<port> -sTCP:LISTEN`. Stop it only if you started it. Otherwise change the port in 1.1 (for Postgres also the container name). Never kill a server you did not start. |
| The cart's checkout link opens the wrong server, or a "connection refused" page | `ARCHWAY_PUBLIC_URL` was not set when the API started. It defaults to port 4318. Set it (1.1) and restart the API. |
| `pnpm: command not found`, or Corepack errors | Node 26 has no Corepack. Install pnpm directly (section 0). |
| `Cannot find module` or a syntax error on `.ts` files | Wrong Node. Run `nvm use` in the repository, and check `node --version` prints 26. If it prints another version after `nvm use` says it switched, another `node` comes first on your `PATH` (a shim in `~/.local/bin`, for example). Find it with `which -a node`. |
| `Cannot connect to the Docker daemon` | Start Docker Desktop or OrbStack. |
| `pnpm db:reset` fails with "No such container" | `PG_CONTAINER` does not name your running container. |
| `pnpm seed` hangs or fails on the network | The seed reads mock.shop over HTTPS. Check your connection and retry; the seed is safe to run again. |
| A cart answers `out_of_stock` for an item that should have stock | Another open checkout holds it. A hold lasts until its Stripe session ends plus 5 minutes (a session lasts 31 minutes, so 36 minutes in all). Expire the session (1.9) with the listener running, or run `node scripts/sweep-checkouts.ts` with `DATABASE_URL` set, which releases holds whose session has ended. Reseeding also resets stock. |
| The e2e suite or a manual test left sessions open | Each opens a sandbox Checkout Session that holds stock. Expire them as in 1.9, or sweep. |
| Webhook answers `400 invalid signature` | The listener's signing secret differs from the server's `STRIPE_WEBHOOK_SECRET`. Compare without printing: `doppler run -p <secret-project> -c dev -- sh -c 'a=$(STRIPE_API_KEY=$STRIPE_SECRET_KEY stripe listen --print-secret); case "$a" in "$STRIPE_WEBHOOK_SECRET") echo same;; *) echo different;; esac'`. If different, update `STRIPE_WEBHOOK_SECRET` in your `dev` secret config. |
| Webhook answers 200 with `"receipt":"ignored"` and the log says `event of environment ...` or `host ...` | Working as designed. The Stripe sandbox is shared, so your listener also receives events made by other people's servers and by the preview. Every Checkout Session carries `archway_env` and `archway_host`, and a server ignores events that name another one. If your own events are ignored, check `ARCHWAY_PUBLIC_URL` did not change between creating the session and receiving the event. |
| Reconcile shows many sessions "of another environment" | The same sharing. Use `--env` and `--host` to choose whose objects to compare. |
| Webhook answers 503 "webhooks are not configured" | `STRIPE_WEBHOOK_SECRET` is not set. Start the API under `doppler run`. |
| Checkout page says "Checkout is not configured" (503) | No Stripe key, or `elements` mode without `STRIPE_PUBLISHABLE_KEY`. Start the API under `doppler run`. |
| The orders page refuses a key | It takes an active owner or staff key, not the shared token and not an agent's key. |
| A storefront deploy shows an old layout | A restored build cache. Redeploy with `vercel deploy --force`. |
| A preview answers with Vercel's sign-in page | Deployment Protection. Send the bypass header for that project (section 6). |
| `db-migrate-remote` says "Refusing to run" | The flags do not match the connection string. Re-run the `node -e` line in section 6 and copy its output. |
| Add to Cart does nothing, or the cart drawer never opens, after you reset or reseed the database | The browser still holds the id of a cart the new database does not have. Clear the site's cookies for the storefront host (in agent-browser: `agent-browser --session "$S" cookies clear`). |
| `nvm` says it is not compatible with `NPM_CONFIG_PREFIX` | That variable is set in your shell. Run `unset NPM_CONFIG_PREFIX`, then `nvm use 26`. |
| `git status` in the storefront shows `AGENTS.md` changed | Next rewrites it on start. `git checkout AGENTS.md`. |
| `doppler` asks you to log in or to pick a project | Run `doppler login`. Always pass `-p <secret-project> -c dev`. |

### Known limit: a shop with more than one market needs an enabled primary market

A shop that sells in more than one market needs one enabled primary market. Without it, a checkout has no market. Then the countries Stripe offers for delivery are not limited to that market, and the order is not held when it ships to another market's country. The Admin UI does not set a primary market today. Create it with the market seed (`scripts/seed-markets.ts`) or through the Admin API with `primary: true`. This limit is not fixed yet.

## 9. CI and the preview scheduler

Both repositories have a workflow named `ci` (`.github/workflows/ci.yml`) that runs on every pull request and on pushes to `m1/v1` and `main`. Its job is `gate`. On a first attempt of a push to `m1/v1` a small `dedupe` job runs first and skips `gate` only when a pull_request run of the same commit passed its `gate` job and ran its `same-tree` step, which runs only when the tree that run tested (the merge of the head into its base) equals the tree of the head commit that lands; it checks every such run, and a failed lookup runs the gate. A re-run of a push run (attempt 2 or later) always runs the gate, which is how to force it on a landed commit. A skipped job reports success, so a required `gate` check is still met. Mark `gate` as a required check in branch protection to make a red run block a merge. Neither workflow uses a secret, and neither reaches Stripe, Vercel or Shopify.

| Repository | What `gate` runs |
| --- | --- |
| Backend (this one) | Node 26 and pnpm (pinned in `packageManager`), a Postgres 18 service container, then: typecheck with `tsconfig.ci.json` (it only extends `tsconfig.json`, which leaves out `packages/mcp` and `scripts/bench/lighthouse.ts` because their dependencies live in their own package.json files; `packages/mcp` shares the root workspace lockfile and CI checks it in its own step, while `scripts/bench` stays outside the workspace), `pnpm test`, the scheduler script test, the schema and seed loaded with `psql`, the API started on the runner, `pnpm conformance`, the cart flow on a `commerce_cart` database, `pnpm pressure --runs 1`, and `pnpm invariants`. |
| Storefront | `pnpm check` (oxlint, oxfmt, `tsc`) and the Playwright specs that need no deployment: `e2e/bypass.spec.ts` and `e2e/thanks.spec.ts`. The guest journey is not run, because it needs the API, which is in a private repository that the storefront's workflow token cannot read. `e2e.yml` runs it every night against the deployed preview, with the payment step. |

To run the same checks by hand, use section 4.

### The preview scheduler

`.github/workflows/preview-cron.yml` runs every 30 minutes (each run bills at least one Actions minute; every 5 minutes would be about 4,000 to 9,000 minutes a month), and on demand with **Run workflow**. It runs `.github/scripts/preview-cron.sh`, which calls every route in the table below on the preview API with `Authorization: Bearer $CRON_SECRET` and `x-vercel-protection-bypass: $VERCEL_AUTOMATION_BYPASS_SECRET_API`. Vercel Cron does not run on preview deployments, and the API has no production deployment, so nothing else calls these routes. Scheduled runs need the repository variable `PREVIEW_CRON_ENABLED=true`; without it only a manual run calls the routes. The separate health poll (`health-poll.yml`) runs only when `PREVIEW_API_URL` is also set as a repository variable, in addition to the secret of the same name below.

| Queue | Route | Production (`vercel.json`) | Preview (`preview-cron.sh`) |
| --- | --- | --- | --- |
| Hold sweeper (checkout stock holds, Stripe sessions) | `/internal/cron/sweep-checkouts` | every 5 minutes | every 30 minutes |
| Stripe Tax catch-up (gift card sales, refund reversals) | `/internal/cron/sweep-tax` | every 15 minutes | every 30 minutes |
| Stripe reconcile (see section 5) | `/internal/cron/reconcile-stripe` | hourly, at :17 | every 30 minutes; compares each shop at most once in 20 hours (a check still running is carried on by each call) |
| Scheduled publishing (storefront revalidation when an item goes live) | `/internal/cron/publish-scheduled` | every minute | every 30 minutes |
| Scheduled store backups (one snapshot per due daily or weekly schedule; expired snapshots pruned) | `/internal/cron/store-backups` | hourly, at :43 | every 30 minutes; the schedule row is the claim, so extra calls make nothing |
| Outbox delivery (storefront revalidation webhooks) | `/internal/outbox/deliver` | every minute | every 30 minutes |
| Email delivery and its retries | `/internal/email/deliver` | every minute | every 30 minutes |
| Webhook delivery to apps (retries, removal) | `/internal/webhooks/deliver` | every minute | every 30 minutes; a 503 (no `ARCHWAY_WEBHOOK_KEY`) is a warning |
| Server events dispatcher (paid, refund, fulfilment to ad platforms) | `/internal/serverevents/dispatch` | every minute | every 30 minutes |
| Abandoned-checkout reminders (queues rows; the email route sends them) | `/internal/abandoned/queue` | every 15 minutes | every 30 minutes |

`src/ops/cron-coverage.test.ts` checks that every queue route the server registers is in both `vercel.json` and `preview-cron.sh`. It lists `/internal/ops/health` as a monitor. The separate **Preview health poll** workflow calls it. The server-events route answers `configured: 0` until a platform is configured. See `src/serverevents/adapters.ts`.

**Server-side events: dry-run, going live, and one owner per destination.** The dispatcher sends nothing over the network unless the deployment sets `SERVER_EVENTS_LIVE=1`. `SERVER_EVENTS_DRY_RUN=1` turns that off again. In dry-run, a configured platform's delivery is recorded as `sent` but no request leaves the process, so turning on live later does not resend those events. A live request goes only to the platform's own host (`www.google-analytics.com`, `graph.facebook.com`, `business-api.tiktok.com`, `api.segment.io`) over https, with no redirects and a 10 second limit (`src/serverevents/port.ts`). A shop that already reports purchases to a platform from its own server pipeline (for example an Inngest job that sends to Segment or Meta) must leave that platform's credentials unset here until it moves over. Otherwise the platform hears of each purchase twice, under different event ids, and cannot drop the copy. The checkout's own browser events reach `cm__events` through `POST /checkouts/collect`. With marketing consent and no Global Privacy Control, the order's purchase event keeps the click cookies (`_fbp`, `_fbc`, `gclid`), the user agent and the address for the platforms, but only when the order has a customer. A customer's erasure deletes that event. Text the shopper typed (checkout attributes, line properties) is never sent to the collector.

**Default consent mode (`privacy.defaultConsentMode`).** `opt_in`, the default, tracks nothing until the shopper says yes. `opt_out` tracks, marketing included, until the shopper says no. In an `opt_out` shop the server cannot tell the default from a shopper's own yes, so a shopper who was never asked has the address and user agent stored for the ad platforms. There is no region signal yet. Do not use `opt_out` for EU or UK traffic until a region signal exists.

The run fails when a call is not 2xx, when the sweep lists a paid checkout that has no order (`paid` is not empty), when it could not settle a checkout (`unresolved` is more than 0), when the tax sweep's `failed` is above 0, when the reconcile reports `differences` or `failed` above 0, when scheduled publishing reports `failed` above 0, or when `/internal/outbox/deliver`, `/internal/email/deliver`, `/internal/serverevents/dispatch` or `/internal/webhooks/deliver` answers with `failed` above 0 (those routes answer 200 even then). A failed run is the alert. The log shows only each route, its HTTP status and counts (`paid=1`, never the session ids, because anyone who has a session id can open that order's thank-you page), and never a response body. To see which checkout is paid without an order, run `scripts/sweep-checkouts.ts` or section 5 against the database. A paid checkout with no order needs a person: check the Stripe session and the order tables, as in section 5.

It needs three GitHub secrets in `Archway-AI/archway-commerce`: `PREVIEW_API_URL` (an https origin, with no path), `CRON_SECRET` and `VERCEL_AUTOMATION_BYPASS_SECRET_API`. The last two must equal the values on the Vercel project `archway-commerce-api`. `PREVIEW_API_URL` must be only a scheme, host and optional port: the script refuses a path, query, fragment or user in it, so the secrets go to that host and nowhere else. It does not follow redirects. It gives curl both headers in a mode 600 temporary file that it deletes on exit, so no secret is in a process argument, and it prints no secret. A secret with a quote, a backslash or a line break is refused. No new GitHub secret is needed.

The health route (`/internal/ops/health`, bearer `CRON_SECRET`) also counts `cancelledOrdersWithRefundOwed`: cancelled orders whose captured amount is more than the refunds that went through. Alert when it is above 0. An order's attention note is never cleared, so it cannot show a new failed refund on an order that already had one; this count can. To find the orders: `select number, captured_minor, refunded_minor from base.cm__orders where status = 'cancelled' and captured_minor > refunded_minor`.

### Live mode

This service runs in Stripe test mode. The server, `scripts/sweep-checkouts.ts`, `scripts/reconcile-stripe.ts`, `scripts/recover-checkout.ts` and `scripts/replay-stripe-events.ts` all refuse an `sk_live_` or `rk_live_` key unless `ARCHWAY_ALLOW_LIVE_STRIPE=1`. The Stripe webhook also checks each signed event's `livemode` against the key's mode and answers 400 on a mismatch (a missing `livemode` counts as a mismatch). It logs `webhook.stripe.livemode_mismatch` at warn level and stores nothing, so a live endpoint wired to this database cannot put live events into it. Stripe retries a refused event for a few days; fix the endpoint and the retries stop.

GitHub starts a scheduled workflow only from the default branch, so it runs after this file reaches `main`, and it may start a few minutes late or skip a run when GitHub is busy. Before it is on `main`, run it by hand with the same names: `doppler run -p <secret-project> -c dev -- sh -c 'PREVIEW_API_URL=https://<api-preview-host> .github/scripts/preview-cron.sh'` (your secret config must hold the two secrets).

## 10. Returns, gift cards and abandoned-checkout reminders

**Returns.** A return is a request to send goods back (`src/returns/`). It starts `requested`, becomes `open` when approved (or `declined`), takes goods in with `receive`, puts them back on the shelf with `restock`, and ends `closed`. The routes are under `/admin/v1/orgs/:orgId` (`POST /orders/:number/returns`, `POST /returns/:id/approve|decline|receive|restock|close|refund`, `GET /returns`). Every write is a governed action (`cm.return.*`, none moves money). A return never moves money itself: `POST /returns/:id/refund` works out what the received goods are worth and asks for the existing `cm.payment.refund`, naming the return, so the usual level, approval and Stripe path apply. A return can restock only shipped units that still have a physical return available. Return refunds reserve the value of received units under the order lock. A direct line refund reduces that value on the same order line, starting with the oldest received return line. The order balance caps the total refund. An unresolved Base refund continues to reserve its amount after an owner closes the approval.

**Gift cards.** `POST /gift-cards` issues a card and shows its code once, in the response (to an approver, when a person has to approve it). Only a hash of the code is stored. A card is spent at the cart with `cartGiftCardCodesUpdate`; the Rust pricing engine applies it after tax and shipping and never below zero. **Checkout does not take gift cards yet.** A cart whose card would pay anything is refused at checkout with a message, because Stripe cannot apply a card after tax and shipping. The ledger (`cm__gift_card_ledger`) and `redeemGiftCard` are ready for the step that spends a card at payment.

**Abandoned-checkout reminders.** Set `ABANDONED_CHECKOUT_AFTER_HOURS` (1 to 168) to turn them on; unset means no reminders. `/internal/abandoned/queue` (every 15 minutes, in `vercel.json`) queues one `checkouts/abandoned` row for each cart that has a checkout, an email and no activity for that long, and has no order. The email cron sends it through the normal recipient allowlist, and checks again at that moment that the shopper has not paid. A cart is reminded once, ever (a unique index). The mail links to the shop's cart page (`ARCHWAY_STOREFRONT_URL`), because the cart key is stored only as a hash and cannot go in an email. On a preview, call the queue route from the scheduled workflow the same way as the others.

## 11. Agents: the operator MCP and UCP

* Operator MCP (an agent runs the shop under governance): `packages/mcp`, see its README. It needs an agent key from `scripts/gov-keys.ts`. `GET /admin/v1/orgs/:orgId/{products,inventory,customers,policies}` are its read routes. Any admin call may send `X-Archway-Approval: required` to make a person approve what policy would let run.
* Shopper MCP (UCP 2026-08-25): `POST /api/ucp/mcp` and `GET /.well-known/ucp`, see `docs/ucp.md`. Check it with `UCP_URL=… UCP_QUERY=hoodie node conformance/ucp/run.ts`.

## 12. Privacy: what a data request holds and what an erasure removes

`POST /customers/:id/privacy/data-request` and `/privacy/redact` (governed, `src/customer/privacy.ts`). Besides the customer, addresses, consent and orders, both cover the tracking data, which holds no name or email (the collector drops every personal key) and is tied to a person by the order and by the browser:

- **Linked by order:** the events whose id comes from one of their orders (`purchase_<order>`, `refund_<order>_<refund>`, `fulfillment_<fulfillment>`), from the pixel and from the server-event dispatcher.
- **Linked by browser:** every other event with a `clientId` that one of those events carried.
- **Server-event deliveries:** the rows of `cm__server_event_deliveries` for those event ids.

The data request returns `events` (up to 5000, newest first; `eventsTruncated` says if there were more) and `serverEventDeliveries`. Redaction deletes the order-linked events, removes `clientId`, `sessionId` and the context from the browser-linked ones (they stay as anonymous counts), and renames each delivery row to `redacted:<outbox id>`. It keeps the delivery rows, so nothing is sent again, and the dispatcher no longer reports any order of a redacted customer to a platform. `cm__events` stays append-only for everything else: migration `0024` lets only the redaction transaction (it sets `cm.privacy_erasure` locally) delete a row or clear those three columns; changing what an event says, and TRUNCATE, are still refused. Event ids that were never tied to an order (a visitor who never bought) cannot be tied to a person and are not touched.
