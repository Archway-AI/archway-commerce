# Functions

Archway runs Shopify-compatible Wasm functions inside a sandboxed host. It supports **8 targets across 5 APIs**:

| Target | `apiType` | Discount classes | What it changes |
|---|---|---|---|
| `cart.lines.discounts.generate.run` | `discounts` | `PRODUCT`, `ORDER` | Line and order subtotal discounts |
| `cart.delivery-options.discounts.generate.run` | `discounts` | `SHIPPING` | Delivery option rates |
| `cart.transform.run` | `cart_transform` | none | Expand, merge, or update cart lines (`cartTransformCreate` / `cartTransformDelete`) |
| `cart.validations.generate.run` | `validation` | none | Cart and checkout validation errors (`validationCreate` / `validationUpdate`) |
| `purchase.delivery-customization.run` | `delivery_customization` | none | Hide, rename, or reorder offered delivery options (standalone / source apps) |
| `cart.delivery-options.transform.run` | `delivery_customization` | none | Hide, rename, or reorder delivery options via app registrations (`deliveryCustomizationCreate`) |
| `purchase.payment-customization.run` | `payment_customization` | none | Hide, rename, or reorder offered payment methods (standalone / source apps) |
| `cart.payment-methods.transform.run` | `payment_customization` | none | Hide, rename, or reorder payment methods via app registrations (`paymentCustomizationCreate`) |

`src/functions/targets.ts` holds this table, and `cm__functions_target_ck` (`db/0886_functions_expanded_targets.sql`, extended in `db/0933`–`db/0937`) enforces it in the database.
`host.wasm` is target-agnostic: every target is a WASI preview1 guest that reads JSON on stdin and writes JSON on stdout, so adding targets required no host ABI change.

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
| Enabled functions per shop, per target | 25 | Shopify's cap on active automatic discounts, delivery customizations and payment customizations. Enabling a 26th of one target returns 400 `MAXIMUM_EXCEEDED` |

Every execution of every target writes an audit row to `base.cm__function_runs` with target, status, error code, fuel used, fuel limit, peak memory bytes, duration, input JSON, output JSON, stderr logs, and cart ID. Rows are kept 30 days, as Shopify keeps runs: each write of a function's runs drops up to 500 of that function's older rows. A function that traps, exceeds a resource cap, times out, or emits invalid output is recorded as `status = 'failure'` and skipped (fail-open). Carts and checkouts still succeed, and other enabled functions still apply.

## Schedule

An install may carry Shopify's `startsAt` and `endsAt` (ISO 8601 date-times with an offset). Both are optional and stored in `starts_at` and `ends_at`. An enabled function runs only when `startsAt <= now < endsAt`; a missing bound is open-ended. `endsAt` must be after `startsAt` (`cm__functions_schedule_ck`). The pricing loader (`src/pricing/load.ts`) applies the window at the moment it prices, so a function starts and stops on schedule with no job. A function outside its window writes no run row.

## Discount Function API

The line target is `cart.lines.discounts.generate.run` (`apiType = "discounts"`, `apiVersion = "2026-10"`, default export `_start`). A sample Rust discount function lives in `tests/fixtures/discount-function/` and builds `discount_function.wasm` via `scripts/build-fixture-discount-wasm.sh`.

### GraphQL input schema

`src/functions/input.ts` validates each function's single query operation at install time against its target's schema, and executes it against the cart snapshot before invoking Wasm. All 8 targets (`src/functions/targets.ts`) share the core input types and differ in their root type (`Query` or `Input`) and root fields:

| Target | Root type | Root fields |
|---|---|---|
| `cart.lines.discounts.generate.run` | `Query` | `cart`, `discount`, `shop`, `presentmentCurrencyRate`, `enteredDiscountCodes` |
| `cart.delivery-options.discounts.generate.run` | `Query` | `cart`, `discount`, `shop`, `presentmentCurrencyRate`, `enteredDiscountCodes` |
| `cart.transform.run` | `Query` | `cart`, `cartTransform`, `shop`, `presentmentCurrencyRate` |
| `cart.validations.generate.run` | `Input` | `cart`, `buyerJourney`, `localization`, `validation`, `shop`, `presentmentCurrencyRate` |
| `purchase.delivery-customization.run` | `Query` | `cart`, `deliveryCustomization`, `shop`, `presentmentCurrencyRate` |
| `cart.delivery-options.transform.run` | `Input` | `cart`, `deliveryCustomization`, `localization`, `shop`, `presentmentCurrencyRate` |
| `purchase.payment-customization.run` | `Query` | `cart`, `paymentCustomization`, `paymentMethods`, `shop`, `presentmentCurrencyRate` |
| `cart.payment-methods.transform.run` | `Query` | `cart`, `paymentCustomization`, `paymentMethods`, `shop`, `presentmentCurrencyRate` |

- `cart` exposes `lines` (`id`, `quantity`, `cost`, `merchandise`, `attribute`), `deliveryGroups`, `cost` (`subtotalAmount`, `totalAmount`, plus `totalTaxAmount` on `cart.validations.generate.run`, `cart.delivery-options.transform.run`, and `cart.payment-methods.transform.run`), `buyerIdentity` (`email`, `isAuthenticated`, `customer`, plus `phone` on transform and validation targets), `attribute`, `billingAddress` (transform and validation targets), and `metafield(namespace, key)` (`cart.validations.generate.run` and `cart.delivery-options.transform.run`).
- `deliveryGroups` holds the cart's one group when something ships and a rate is offered: `id` (`gid://shopify/CartDeliveryGroup/<cart token>`), `deliveryAddress` (`address1`, `address2`, `city`, `provinceCode`, `countryCode`, `zip`, `company`, `phone`, plus `firstName` and `lastName` on validation and delivery-options transform targets), `deliveryOptions`, `selectedDeliveryOption`, and (on `cart.delivery-options.transform.run`) `cartLines` and `groupType`. Each `CartDeliveryOption` has `handle` (the rate id), `title`, `code`, `deliveryMethodType` (`SHIPPING`, `PICK_UP` or `LOCAL`) and `cost` (the rate before discounts).
- For payment customization targets, `cart.cost.totalAmount` is the checkout total (items, shipping and tax after discounts). For the other targets it is the subtotal before discounts.
- `merchandise` resolves the `ProductVariant` union member (`id`, `title`, `sku`, `product` with `id`, `title`, `handle`, `vendor`, `productType`, `inCollection`, `inCollections`, `inAnyCollection`, `hasAnyTag`, `hasTags`, plus `requiresShipping`, `weight`, `weightUnit`, `isGiftCard`, and `sellingPlanAllocation` on transform and validation targets).
- `discount`, `deliveryCustomization`, `paymentCustomization`, `cartTransform`, and `validation` expose `metafield(namespace, key)`. Standalone and manifest targets read from the function's stored JSON `configuration`; app-registered targets (`cart.transform.run`, `cart.validations.generate.run`, `cart.delivery-options.transform.run`, `cart.payment-methods.transform.run`) resolve registration metafields. `discount` also exposes `discountClasses`.
- `buyerJourney` (`cart.validations.generate.run`) exposes `step` (`CART_INTERACTION`, `CHECKOUT_INTERACTION`, or `CHECKOUT_COMPLETION`). `localization` (`cart.validations.generate.run` and `cart.delivery-options.transform.run`) exposes `language { isoCode }` and `country { isoCode }`.
- `paymentMethods` lists the checkout's payment methods as `PaymentCustomizationPaymentMethod` (`id`, `name`, plus `placements` on `cart.payment-methods.transform.run`). See "Payment customization" below.
- `shop` exposes `localTime.date`.

### Output validation

`src/functions/output.ts` strictly validates stdout JSON against `CartLinesDiscountsGenerateRunResult`. The root object must contain only `operations`, where each operation is either `productDiscountsAdd` or `orderDiscountsAdd`.

- Unknown keys anywhere in the payload fail validation with `INVALID_OUTPUT`.
- Operations outside the function's registered `discountClasses` fail validation with `INVALID_OUTPUT`.
- Percentages must be finite values between 0 and 100. Fixed amounts must be non-negative decimal strings converted to exact `BigInt` minor units via `decimalToMinor` with half-up rounding.
- Selection strategies must be `FIRST`, `MAXIMUM`, or `ALL` for product discounts, and `FIRST` or `MAXIMUM` for order discounts.

### Delivery option discounts

`cart.delivery-options.discounts.generate.run` functions run when the cart has a delivery option. Their output is validated by `validateDeliveryDiscountOutput` (`src/functions/output.ts`): `{ operations: [{ deliveryDiscountsAdd: { selectionStrategy, candidates } }] }`, with at most one operation.

- Each candidate has `targets` (one or more of `{ deliveryOption: { handle } }` and `{ deliveryGroup: { id } }`), `value` (`{ percentage: { value } }` or `{ fixedAmount: { amount } }`), and optional `message` and `associatedDiscountCode`.
- A `deliveryOption` target names one offered option. A `deliveryGroup` target names every option of the cart's group, and only when its `id` is the cart's group. A target that names nothing offered is ignored.
- `selectionStrategy` is `ALL` (every candidate), `FIRST` (the first candidate that takes something off) or `MAXIMUM` (the candidate with the largest saving on one option).
- A reduction is never more than the option's rate, so a rate never goes below zero. A function never adds an option.

The function competes in the combination pool below as a `shipping` class discount. Its rates are lowered before the engine prices the cart, so the engine's default option is the cheapest after discounts. The option list keeps each rate's full price in `amountMinor` and the discounted price in `discountedMinor`. The checkout's shipping offer lists the function's discount with `discountCodeId = null` and its `functionId`. A paid order records it in `base.cm__order_discounts` with `discount_code_id = NULL`, the message as `code`, its kind (`percentage` or `fixed_amount`) and `amount_minor = 0`. As for a built-in free shipping discount, what it took off is the shipping rate, not the items.

### Combination rules

`src/functions/merge.ts` merges valid function outputs with built-in discount codes and built-in automatic discounts using Shopify's combination rules, then delegates final pricing, line allocation, shipping, tax, and gift-card settlement to `src/pricing/engine.wasm`.

- Product discounts apply to eligible line subtotals first. Order discounts apply next to the remaining post-product subtotal.
- Two discounts combine only when both allow each other's active discount classes (`combinesWith.productDiscounts`, `combinesWith.orderDiscounts`, `combinesWith.shippingDiscounts`). A multi-class function requires its partner to allow every active class it produces.
- When two discounts conflict, the candidate producing the larger saving wins. Ties break deterministically in favor of discount codes, then built-in automatic discounts, then functions.
- A built-in discount code that loses a conflict is reported as `DISCOUNT_CODE_NOT_HONOURED` on the cart and its `used_count` is not incremented at checkout.
- Paid orders record function discounts in `base.cm__order_discounts` with `discount_code_id = NULL` and the discount message as `code`.

## Delivery customization

`purchase.delivery-customization.run` functions run before the cart is priced, in cart reads, cart writes and checkout. Their output is validated by `validateDeliveryCustomizationOutput`: `{ operations: [{ hide: { deliveryOptionHandle } } | { rename: { deliveryOptionHandle, title } } | { move: { deliveryOptionHandle, index } }] }`.

`applyCustomizations` applies every function's operations in a fixed order: every hide, then every rename, then every move in the order given. An operation that names an option not offered is ignored.

- A hide removes the rate before pricing, so the default option and the totals are those of the options left. Hides that would leave no option at all are ignored, so a function cannot stop checkout.
- A rename changes the title shown in the cart's `deliveryGroups`, the checkout offer and Stripe's shipping options. It never changes a price.
- A move changes the order of the cart's `deliveryOptions`. The default option is still the cheapest one, and the checkout still offers it first.

## Payment customization

`purchase.payment-customization.run` functions run once per checkout (`prepareCheckout` in `src/checkout/start.ts`), after the checkout is priced and before any payment method is chosen or shown. Their output is validated by `validatePaymentCustomizationOutput`: `{ operations: [{ hide: { paymentMethodId, placements? } } | { rename: { paymentMethodId, name } } | { move: { paymentMethodId, index } }] }`.

`paymentMethods` is the catalogue in `src/checkout/payment-methods.ts`: `card` (Credit card), `paypal`, `venmo`, `apple_pay` and `google_pay`. Each `id` is `gid://shopify/PaymentCustomizationPaymentMethod/<key>`. The result is kept on the prepared checkout as `paymentMethods`.

- The Braintree page offers its methods (card, PayPal, Venmo) in the function's order, without the hidden ones. Fastlane is offered only while the card is.
- The PayPal-primary checkout applies payment customizations to its funding options (`paypal` and `venmo`) using the persisted checkout `paymentSelection`.
- The Adyen page offers its express wallets (Apple Pay, Google Pay, PayPal) in the function's order, without the hidden ones.
- A `hide` applies across every placement: `placements` is validated but does not narrow it.
- A `rename` is recorded in the result and the function's run output, but the Braintree and Adyen pages render each method by its key, so the custom label is not shown there.
- Hides that would leave no method are ignored, so a broken function cannot leave the buyer with no way to pay. This is checked against the whole catalogue and again against what the Braintree page offers (a non-US shop's card and PayPal, or a card-blocked shop's PayPal and Venmo). Adyen always keeps its card form, so hiding every wallet there is honoured.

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

The install route requires a person. Governance records each write and its requester. Validation errors return HTTP 400 and duplicate handles or stale versions return HTTP 409, both with Shopify-shaped `userErrors` (`{ field, message, code }`).

Every install, enable, and disable queues an outbox row under topic `functions/update` inside the write transaction. Its payload schema is registered in `EVENT_CATALOGUE` (`src/events/catalogue.ts`) and never contains raw Wasm bytes.

### Install body

`POST /functions` follows Shopify's `DiscountAutomaticAppInput` where Archway implements it: `title`, `combinesWith` (`DiscountCombinesWithInput`: `productDiscounts`, `orderDiscounts`, `shippingDiscounts`), `discountClasses`, `startsAt` and `endsAt`. Archway adds `handle`, `inputQuery`, `target`, `apiType`, `apiVersion`, `exportName`, `configuration`, `wasmSha256` and the module itself as base64 in `wasmBase64` (not `moduleBase64`).

- `target` defaults to `cart.lines.discounts.generate.run`. `apiType` may be left out; when given it must be the target's.
- `discountClasses` defaults to `PRODUCT` for the line target and `SHIPPING` for the delivery option target. A customization target takes no discount classes.
- `inputQuery` is validated against the target's schema.

`metafields` is a Shopify field Archway does not implement: pass `configuration` instead. Sending it returns 400 with a `userErrors` entry `{ field: ["metafields"], code: "NOT_SUPPORTED" }`. A fixture in `src/functions/functions.test.ts` ("install input contract") pins this.

### Merchant settings for an installed app

Use `description` and `ui` on a Function deployment or in a source app's `extends.commerce.functions` entry. Each deployment describes its own settings. These fields stay separate from the Wasm input and the per-registration metafields.

```json
{
  "description": "Offer local delivery on weekdays.",
  "ui": {
    "enableCreate": false,
    "paths": { "create": "/rules/new", "details": "/rules/:id" }
  }
}
```

The [Shopify Function configuration](https://shopify.dev/docs/apps/build/functions/input-queries/metafields-for-input-queries) calls the flag `ui.enable_create`. Archway's JSON uses `enableCreate`. It defaults to true and both paths default to `/`. Use paths inside the app. An absolute URL, traversal or a create path containing `:id` fails validation. An upgrade that omits these fields restores the defaults and clears the description. Read the resulting values with `shopifyFunction` or filter `shopifyFunctions` by `useCreationUi`. The `appBridge` object returns the path templates.

An owner can open **Settings → Apps → the installed app → Function settings** for a directly deployed delivery customization, payment customization, validation or cart transform. The app must have the corresponding write scope and an HTTPS app URL. Loopback development URLs can use HTTP. Archway resolves each route beneath the app URL's path, discards its query string and substitutes the registration UUID for `:id`. For example, an app at `https://example.com/console` receives `/console/rules/<registration UUID>`. Links open in a new tab. The app provides its own authentication and editor.

Setting `enableCreate` to false hides the creation link. The app can still create registrations through GraphQL and the merchant can open existing registrations. The single cart transform slot also suppresses creation while occupied. Removing the registration, revoking the write scope or uninstalling the app removes the corresponding links. Manifest-managed Functions retain their metadata across reads and follow the source app upgrade flow. Archway does not host Shopify Admin UI extensions.

### The `functions/update` event is Archway-specific

Shopify has no `functions/update` webhook topic. Its `discounts/update` payload names a discount by GraphQL id and carries its status; ours names a function module by UUID with its SHA-256 and `enabled` flag, and is queued on install, enable and disable. Subscribers must treat `functions/update` as an Archway topic. Its `EVENT_CATALOGUE` description starts "Archway-specific (no Shopify topic)", and a fixture in `src/functions/event-contract.test.ts` fails if that marking is removed. Shopify's own `discounts/*` topics are not emitted by this slice.

## Intentional departures

Archway makes these deliberate departures from Shopify's full Functions platform.

1. Guest modules use the WASI preview1 stdin and stdout JSON protocol (matching Rust `wasm32-wasip1` and Javy-compiled Shopify functions) rather than Shopify's newer `shopify_function_wasm_api` custom hostcall ABI.
2. Cart transforms (`cart.transform.run`) and cart & checkout validations (`cart.validations.generate.run`) are supported alongside discounts, delivery customizations, and payment customizations. Fulfillment constraint and order routing targets are not supported.
3. A delivery customization `move` reorders the options shown but does not change the default option, which is the cheapest. A payment customization sees a fixed catalogue of methods, not only those the checkout's provider offers. PayPal-primary checkout applies payment customizations to its funding options (`paypal` and `venmo`), while Stripe hosted checkout (`CHECKOUT_UI=hosted`) chooses its own methods on Stripe's hosted page and ignores payment customizations.
4. With custom shipping profiles, a delivery customization hide and a delivery option discount apply to the shop's own rate ids, not to the combined options the profiles build.
5. Management is exposed via Admin REST (`/admin/v1/orgs/:orgId/functions`), the Merchant Admin UI (**Settings → Apps → Functions**), and Shopify-compatible Admin GraphQL queries and mutations backed by the same storage and governed executors.
