# Live Demo Headless Storefront

A zero-dependency headless storefront that talks live over **Shopify `2026-10` Storefront GraphQL** to a running Archway Commerce engine (`http://127.0.0.1:4318`). It needs no `pnpm install`, no build step, and no third-party packages.

## Quick Start

### Option 1: One command with Quickstart (Docker Compose, no host Node required)

```sh
./scripts/quickstart.sh --prebuilt --storefront
```

Combine with `--tour` and `--mcp` to run the checkout-to-refund verification tour and print agent MCP configs in the same boot:

```sh
./scripts/quickstart.sh --prebuilt --tour --storefront
```

Open **http://127.0.0.1:4321**. Stop the stack with `docker compose -f docker-compose.prebuilt.yml -f examples/demo-storefront/docker-compose.storefront.yml down`.

### Option 2: Run directly with Node 26 (no `pnpm install`)

```sh
./scripts/quickstart.sh --prebuilt
node examples/demo-storefront/server.ts
```

Open **http://127.0.0.1:4321**.

### Option 3: Attach the Compose overlay manually

```sh
./scripts/quickstart.sh --prebuilt
docker compose -f docker-compose.prebuilt.yml -f examples/demo-storefront/docker-compose.storefront.yml up -d
```

Open **http://127.0.0.1:4321**.

Using a locally built image from `docker-compose.yml`? Run `./scripts/quickstart.sh --storefront`, or prefix the manual Compose command with `ARCHWAY_ENGINE_IMAGE=archway-commerce:local`.

## What to Try in 30 Seconds

1. **Browse live products and variants** loaded via Storefront GraphQL `products(first: 20)` with local `/media/demo/*` catalog art.
2. **Open the Cart drawer and click Apply $0 demo** to run real Storefront mutations (`cartDiscountCodesUpdate` with `WELCOME10`, `cartGiftCardCodesUpdate` with `DEMO-GIFT-CARD-2026`, and `cartBuyerIdentityUpdate`).
3. **Complete a real $0 Hosted Checkout** by clicking **Complete $0 Hosted Checkout** (no Stripe keys required), then inspect the paid order live in **Merchant Admin** (`http://127.0.0.1:3713/orders`).
4. **Toggle GraphQL Wire in the header** to inspect every live Shopify `2026-10` query, mutation, variables object, latency in milliseconds, and JSON response, or copy any call as `curl`.

## Configuration

| Environment Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `4321` | Storefront HTTP listen port |
| `HOST` | `127.0.0.1` | Storefront bind address (`0.0.0.0` in Docker) |
| `ARCHWAY_API_URL` | `http://127.0.0.1:4318` | Upstream engine URL for server-side GraphQL & `/media/*` proxy |
| `ARCHWAY_PUBLIC_API_URL` | `ARCHWAY_API_URL` | Browser-reachable engine URL for Hosted Checkout & Playground links |
| `ADMIN_BASE_URL` | `http://127.0.0.1:3713` | Merchant Admin URL shown in the header and cart drawer |
| `ARCHWAY_STOREFRONT_TOKEN` | `prototype-not-a-secret` | Storefront access token forwarded as `X-Shopify-Storefront-Access-Token` |

## Tests

Run the loopback test suite without a database or running engine:

```sh
node --test examples/demo-storefront/index.test.ts
```
