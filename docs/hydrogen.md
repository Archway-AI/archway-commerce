# Connect a Hydrogen storefront

Hydrogen is Shopify's storefront framework. It connects to the Archway Commerce Storefront GraphQL API at `POST /api/:version/graphql.json` across the rolling `2026-01` to `2026-10` version window (canonical `2026-10`, returning `X-Shopify-API-Version: 2026-10`). The verification runner uses the upstream `templates/react-router` template targeting `2026-10`.

## Configure Hydrogen

1. Start Commerce and seed the demo shop with the [quickstart](../README.md#quickstart).
2. In an installed Hydrogen app, set `PUBLIC_STORE_DOMAIN` in `.env` to the Commerce origin, including the scheme and any port. Set `PRIVATE_STOREFRONT_API_TOKEN` to the shop's Storefront token. These are the demo values.

   ```dotenv
   PUBLIC_STORE_DOMAIN=http://127.0.0.1:4318
   PRIVATE_STOREFRONT_API_TOKEN=prototype-not-a-secret
   ```

3. Start the Hydrogen app. For the upstream template with its dependencies installed, run this command from `templates/react-router` and open `http://127.0.0.1:15173`.

   ```sh
   pnpm exec vite dev --host 127.0.0.1 --port 15173 --strictPort
   ```

The Hydrogen server must be able to reach the Commerce origin. Keep tokens for your own shop in the server environment.

For a deployed storefront, give the engine its public `ARCHWAY_PUBLIC_URL`. Set `ARCHWAY_STOREFRONT_URL` and `STOREFRONT_ORIGIN` for the Hydrogen site. See the [deployment settings](self-hosting.md#deployment-settings).

## Verify the connection

Install Node.js 26, pnpm, Git, and Chromium (or let Playwright use its installed Chromium). The runner auto-detects common system Chromium and Chrome paths, falls back to Playwright's Chromium, and honors `CHROMIUM_PATH` when set. The runner needs network access to fetch Hydrogen and install dependencies. It sets the two Hydrogen environment variables itself and uses a local proxy to record Storefront requests.

From the Commerce repository root, run the browser tests against the seeded engine from the quickstart. The ref below pins Hydrogen to the revision in the recorded baseline.

```sh
pnpm install --frozen-lockfile
node scripts/verify-hydrogen/run.ts --archway-url http://127.0.0.1:4318 \
  --hydrogen-ref d36d7278836f7512e80351710597961b6be348bb
```

To let the runner start Commerce, set `DATABASE_URL` to a disposable local PostgreSQL database and omit `--archway-url`. This mode drops and rebuilds the named database before seeding it.

```sh
node scripts/verify-hydrogen/run.ts --hydrogen-ref d36d7278836f7512e80351710597961b6be348bb
```

The runner prints a report and exits successfully when all six browser checks pass and there are zero failed Storefront GraphQL operations in the report. Use `--keep-work-dir` to keep the report and traces. See the [runner README](../scripts/verify-hydrogen/README.md) for all options and the recorded result.

## What the tests cover

- Catalog browsing. The home page lists products and collections. Collection and product pages show the product grid, gallery, and prices.
- Carts. A shopper can add an item and see it in the cart drawer. The cart page retains the item and estimated total in the saved browser session and renders a Checkout link.
- Search. Predictive search and the full search page return matching products.

## Known gaps

The runner checks the Checkout link up to the point where it appears. Payment completion and customer account flows are outside its coverage. Archway serves the rolling `2026-01` to `2026-10` Storefront API window (canonical `2026-10`) and includes a narrow, read-only, tokenless `consentManagement` shim on `POST /api/unstable/graphql.json` (`src/server.ts`) so unmodified Hydrogen's `<ShopifyScripts>` consent probe succeeds. Other `unstable` operations still return HTTP `404` `UNSUPPORTED_API_VERSION`, and the runner does not verify third-party Shopify consent scripts loaded from Shopify's CDN.
