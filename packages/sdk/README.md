# @archway/commerce-sdk

`@archway/commerce-sdk` is the TypeScript module SDK in the core open-source Archway Commerce release. It stays workspace-private in this monorepo and targets Node 26 with `drizzle-orm` as a peer dependency.

## What it does

Commerce modules run inside the engine process and extend a shop with governed actions, read routes, outbox event subscriptions, SQL migrations, and customer privacy hooks. `packages/sdk/index.ts` exports the contract that modules use.

- `defineModule` registers a module name, governed `actions`, optional `reads`, `subscriptions`, `events`, `privacy` export and redaction hooks, and a `migrations` directory URL.
- `defineAction` declares a governed write action (`cm.<module>.<verb>`) with its approval `level`, `movesMoney` flag, JSON Schema `params`, input `parse`, and `execute` handler.
- `ModuleError` and `ModuleError.is` report 400, 404, or 409 validation and domain failures in Shopify-style `userErrors` format.
- `eventIdempotencyKey` derives a deterministic SHA-256 governance idempotency key from a module name, subscription name, `orgId`, and outbox event ID.
- `Schema` (`packages/sdk/schema.ts`) types the JSON Schema objects accepted by action parameters, read queries, and emitted events.

See [examples/loyalty/module.ts](../../examples/loyalty/module.ts) for a complete module and [docs/modules.md](../../docs/modules.md) for the installation and governance contract.

## Use locally

Install workspace dependencies from the repository root.

```sh
pnpm install --frozen-lockfile
```

Inside this checkout, import directly from `packages/sdk/index.ts`. To build declaration files and package a local tarball for an external project, run `pack` from the repository root.

```sh
pnpm --dir packages/sdk pack
```

The `prepack` script compiles `packages/sdk/index.ts` and `packages/sdk/schema.ts` into `packages/sdk/dist/` using `packages/sdk/tsconfig.json`.

## Run tests

Run typechecking and the module integration tests against a local PostgreSQL test server from the repository root.

```sh
pnpm typecheck
DATABASE_URL=postgres://postgres:dev@127.0.0.1:5432/commerce_dev node --test src/modules/modules.test.ts
```
