# Functions

Archway runs Shopify-compatible Wasm functions inside a sandboxed host. The first slice implements the Discount Function API for cart and checkout pricing.

## Host architecture

The host crate lives in `crates/function-host` and compiles to `src/functions/host.wasm` for `wasm32-unknown-unknown` using `scripts/build-function-host-wasm.sh`. It embeds the `wasmi` interpreter with deterministic instruction fuel metering and a `ResourceLimiter` that bounds linear memory, tables, and instances.

`src/functions/host.ts` bridges Node and `host.wasm`.

- Install-time validation (`validateFunctionModule`) runs in-process. It parses the Wasm binary, checks module size, verifies allowed WASI imports, checks initial memory bounds, and verifies the exported entrypoint and `memory` export. It then instantiates the module with no fuel under the run's limits, so an import of the wrong kind or signature, a second memory, or a table past the limits is refused at install. A start function traps on its first instruction, so no guest code runs.
- Execution (`executeFunction`) runs inside a pooled `node:worker_threads` worker (`src/functions/worker.ts`). The pool holds up to 4 idle workers and calls `unref()` on idle workers so processes exit cleanly. Each worker runs one guest call at a time. At most 4 calls run at once and 32 wait in a queue. One shop may have at most 8 calls running or queued, so no shop can fill the queue. A call waits at most 4,000 ms for a worker (32 queued calls at 4 workers, each up to the 500 ms timeout). Past either limit the call fails with `HOST_BUSY`, which is recorded like any other function failure. Each call gets a fresh `host.wasm` instance. When a guest exceeds the wall-clock timeout, the host calls `worker.terminate()` and returns `TIMEOUT` without stalling the main event loop or affecting concurrent requests.

The WASI preview1 sandbox (`crates/function-host/src/wasi.rs`) exposes stdin (`fd 0`), stdout (`fd 1`), and stderr (`fd 2`) only. A guest reads JSON input from stdin, writes JSON output to stdout, and writes diagnostic logs to stderr. Only 19 `wasi_snapshot_preview1` imports are allowed (`args_get`, `args_sizes_get`, `clock_res_get`, `clock_time_get`, `environ_get`, `environ_sizes_get`, `fd_close`, `fd_fdstat_get`, `fd_fdstat_set_flags`, `fd_filestat_get`, `fd_prestat_dir_name`, `fd_prestat_get`, `fd_read`, `fd_seek`, `fd_write`, `poll_oneoff`, `proc_exit`, `random_get`, `sched_yield`). Clock, random, and poll calls return `ENOSYS` so execution stays deterministic. Modules importing filesystem (`path_*`) or socket (`sock_*`) symbols fail both install validation and runtime execution with `DISALLOWED_IMPORT`.

## Resource limits and fault isolation

The host enforces Shopify's published function limits (`src/functions/limits.ts`, `crates/function-host/src/limits.rs`). Carts up to 200 lines receive the base budgets. Larger carts scale instruction, input, and output budgets linearly in 200-line blocks, up to 80 blocks (16,000 lines). Shopify documents no ceiling; at 80 blocks the input budget already fills the 10 MiB linear memory.

| Limit | Base cap | Scaling or behavior |
|---|---|---|
| Compiled Wasm module | 256 KiB | Rejected at install and runtime (`MODULE_TOO_LARGE`) |
| GraphQL input query | 3,000 UTF-8 bytes, 1,000 tokens, cost 30 | Rejected at install (`INVALID`). Cost as Shopify counts it: a leaf 1, a metafield, `hasAnyTag`, `hasTags`, `inAnyCollection` or `inCollections` 3. A query stored before the cost cap still runs |
| Function `configuration` | 10,000 bytes as JSON | Rejected at install (`INVALID`); Shopify does not return a larger metafield value |
| Instruction fuel | 11,000,000 instructions | Scales per 200 cart lines (`INSTRUCTION_LIMIT_EXCEEDED`) |
| Linear memory | 10 MiB | Fixed cap across cart sizes (`MEMORY_LIMIT_EXCEEDED`) |
| Call stack | 512 KiB | Fixed cap (`STACK_OVERFLOW`) |
| Input JSON payload | 128 KiB | Scales per 200 cart lines (`INPUT_LIMIT_EXCEEDED`) |
| Output JSON payload | 40,000 bytes | Scales per 200 cart lines (`OUTPUT_LIMIT_EXCEEDED`) |
| Stderr logs | 1 KiB | Truncated after 1,024 bytes |
| Wall-clock timeout | 500 ms | Worker terminated (`TIMEOUT`) |
| Wasm tables and memories | 10,000 elements, 4 tables, 1 memory, 1 instance | Enforced by `ResourceLimiter`, and at install |
| WASI iovecs per `fd_read` or `fd_write` | 1,024 (IOV_MAX) | More returns `EINVAL`; each iovec costs one instruction of fuel |
| Enabled discount functions per shop | 25 | Shopify's cap on active automatic discounts. Enabling a 26th returns 400 `MAXIMUM_EXCEEDED` |

Every execution writes an audit row to `base.cm__function_runs` with status, error code, fuel used, fuel limit, peak memory bytes, duration, input JSON, output JSON, stderr logs, and cart ID. Rows are kept 30 days, as Shopify keeps runs: each write of a function's runs drops up to 500 of that function's older rows. A function that traps, exceeds a resource cap, times out, or emits invalid output is recorded as `status = 'failure'` and skipped. Carts and checkouts still succeed, and other enabled functions still apply.

## Discount Function API

Supported target is `cart.lines.discounts.generate.run` (`apiType = "discounts"`, `apiVersion = "2026-10"`, default export `_start`). A sample Rust discount function lives in `tests/fixtures/discount-function/` and builds `discount_function.wasm` via `scripts/build-fixture-discount-wasm.sh`.

### GraphQL input schema

`src/functions/input.ts` validates each function's single query operation at install time and executes it against the cart snapshot before invoking Wasm. The root `Query` exposes `cart`, `discount`, `shop`, `presentmentCurrencyRate`, and `enteredDiscountCodes`.

- `cart` exposes `lines` (`id`, `quantity`, `cost`, `merchandise`, `attribute`), `cost` (`subtotalAmount`, `totalAmount`), `buyerIdentity` (`email`, `isAuthenticated`, `customer`), and `attribute`.
- `merchandise` resolves the `ProductVariant` union member (`id`, `title`, `sku`, `product` with `id`, `title`, `handle`, `vendor`, `productType`, `inCollection`, `inCollections`, `inAnyCollection`, `hasAnyTag`, `hasTags`).
- `discount` exposes `discountClasses` and `metafield(namespace, key)` backed by the function's stored JSON `configuration`.
- `shop` exposes `localTime.date`.

### Output validation

`src/functions/output.ts` strictly validates stdout JSON against `CartLinesDiscountsGenerateRunResult`. The root object must contain only `operations`, where each operation is either `productDiscountsAdd` or `orderDiscountsAdd`.

- Unknown keys anywhere in the payload fail validation with `INVALID_OUTPUT`.
- Operations outside the function's registered `discountClasses` fail validation with `INVALID_OUTPUT`.
- Percentages must be finite values between 0 and 100. Fixed amounts must be non-negative decimal strings converted to exact `BigInt` minor units via `decimalToMinor` with half-up rounding.
- Selection strategies must be `FIRST`, `MAXIMUM`, or `ALL` for product discounts, and `FIRST` or `MAXIMUM` for order discounts.

### Combination rules

`src/functions/merge.ts` merges valid function outputs with built-in discount codes and built-in automatic discounts using Shopify's combination rules, then delegates final pricing, line allocation, shipping, tax, and gift-card settlement to `src/pricing/engine.wasm`.

- Product discounts apply to eligible line subtotals first. Order discounts apply next to the remaining post-product subtotal.
- Two discounts combine only when both allow each other's active discount classes (`combinesWith.productDiscounts`, `combinesWith.orderDiscounts`, `combinesWith.shippingDiscounts`). A multi-class function requires its partner to allow every active class it produces.
- When two discounts conflict, the candidate producing the larger saving wins. Ties break deterministically in favor of discount codes, then built-in automatic discounts, then functions.
- A built-in discount code that loses a conflict is reported as `DISCOUNT_CODE_NOT_HONOURED` on the cart and its `used_count` is not incremented at checkout.
- Paid orders record function discounts in `base.cm__order_discounts` with `discount_code_id = NULL` and the discount message as `code`.

## Admin API, governance, and outbox

Migration `db/0706_functions.sql` adds `base.cm__functions` and `base.cm__function_runs`, both scoped by `org_id`. All routes live under `/admin/v1/orgs/:orgId/functions` (`src/functions/routes.ts`).

| Route | Action | Level | Behavior |
|---|---|---|---|
| `GET /functions` | Read | None | Lists installed functions for the org without `wasmBytes` |
| `GET /functions/:functionId` | Read | None | Returns one function without `wasmBytes` |
| `GET /functions/:functionId/runs` | Read | None | Lists recent run logs (`limit` 1 to 100, default 50) |
| `POST /functions` | `cm.function.install` | L2 | Validates Wasm, SHA-256, and query. Inserts disabled at version 1 |
| `POST /functions/:functionId/enable` | `cm.function.enable` | L2 | Requires `expectedVersion`. Sets `enabled = true` and increments version |
| `POST /functions/:functionId/disable` | `cm.function.disable` | L2 | Requires `expectedVersion`. Sets `enabled = false` and increments version |

All three write actions are level 2 (act and notify, no direct money movement), so an agent key can execute them immediately while governance records the request and notifies operators. Validation errors return HTTP 400 and duplicate handles or stale versions return HTTP 409, both with Shopify-shaped `userErrors` (`{ field, message, code }`).

Every install, enable, and disable queues an outbox row under topic `functions/update` inside the write transaction. Its payload schema is registered in `EVENT_CATALOGUE` (`src/events/catalogue.ts`) and never contains raw Wasm bytes.

### Install body

`POST /functions` follows Shopify's `DiscountAutomaticAppInput` where this slice implements it: `title`, `combinesWith` (`DiscountCombinesWithInput`: `productDiscounts`, `orderDiscounts`, `shippingDiscounts`) and `discountClasses`. Archway adds `handle`, `inputQuery`, `target`, `apiType`, `apiVersion`, `exportName`, `configuration`, `wasmSha256` and the module itself as base64 in `wasmBase64` (not `moduleBase64`).

`startsAt`, `endsAt` and `metafields` are Shopify fields this slice does not implement. A function is live from enable to disable. Sending one of them returns 400 with a `userErrors` entry `{ field: [name], code: "NOT_SUPPORTED" }`, so a client never believes a schedule was stored. A fixture in `src/functions/functions.test.ts` ("install input contract") pins this.

### The `functions/update` event is Archway-specific

Shopify has no `functions/update` webhook topic. Its `discounts/update` payload names a discount by GraphQL id and carries its status; ours names a function module by UUID with its SHA-256 and `enabled` flag, and is queued on install, enable and disable. Subscribers must treat `functions/update` as an Archway topic. Its `EVENT_CATALOGUE` description starts "Archway-specific (no Shopify topic)", and a fixture in `src/functions/event-contract.test.ts` fails if that marking is removed. Shopify's own `discounts/*` topics are not emitted by this slice.

## Intentional first-slice departures

This first slice makes three deliberate departures from Shopify's full Functions platform.

1. Guest modules use the WASI preview1 stdin and stdout JSON protocol (matching Rust `wasm32-wasip1` and Javy-compiled Shopify functions) rather than Shopify's newer `shopify_function_wasm_api` custom hostcall ABI.
2. Only `PRODUCT` and `ORDER` discount classes on `cart.lines.discounts.generate.run` are supported. `SHIPPING` discounts (`cart.delivery-options.discounts.generate.run`) and non-discount targets (payment customization, delivery customization, cart transform) are deferred to later slices.
3. Management endpoints are exposed under `/admin/v1/orgs/:orgId/functions` ahead of sprint C3's Admin GraphQL server, where Shopify's Admin GraphQL mutations and queries will wrap the same storage and executors.
