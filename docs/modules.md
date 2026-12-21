# Write and install a Commerce module

Start with the [loyalty example](../examples/loyalty/module.ts). It earns ten points for an eligible paid order and takes them back, through `cm.loyalty.reverse`, when that order is fully refunded or cancelled. The balance never goes below zero. Staff can approve a redemption for a non-monetary reward. The module stores balances and awarded orders in two shop-scoped tables.

## Define the module

Call `defineModule` with a unique name. Use lowercase letters and underscores for module names, action verbs, event verbs, and subscription names. In this checkout, import the SDK from `packages/sdk/index.ts`. For a separate project, run `pnpm --dir packages/sdk pack` after installing Commerce dependencies. Install the resulting tarball and import `@archway/commerce-sdk`.

- Declare each write with `defineAction`. The registry names it `cm.<module>.<verb>`. Set `level`, `movesMoney`, `summary`, and `params`. Use a JSON object schema for the input that callers send. Commerce stores the validated input and calls `parse` again before execution. The return type of `parse` supplies the input type for `execute`. Throw `ModuleError` with a field path and code for a Shopify-style `userErrors` response.
- Call an action with `POST /admin/v1/orgs/:orgId/modules/<name>/<verb>`. The route uses the normal shop key, policy, approvals, and idempotency header. The action also appears in the action and operator manifests. Set `movesMoney: true` when an action creates or moves money. In Base mode, Base must recognize the action and runs money-moving actions itself.
- Add read paths under `reads`. A read named `balance` receives a `GET` at `/admin/v1/orgs/:orgId/modules/<name>/balance`. The SDK passes the authenticated `orgId` and query parameters to the handler, and opens a read-only transaction. Declare the parameters in `query` (an object schema) so the operator manifest shows them to agents.
- Declare the events an action emits under `events`. Use `emit(verb, payload)` for each state change. Commerce validates the payload and writes `<module>/<verb>` to the outbox in the action's transaction.

## Subscribe to the outbox

Declare a stable subscription name, a topic from `/events/catalogue`, and a verb belonging to your module. The subscription's synchronous `input` function maps the event to action parameters. Return `null` to skip an event. Keep the mapping free of side effects. The dispatcher submits the action to governance as an internal agent. If policy requires approval, the delivery is acknowledged when the request is queued for approval.

The scheduler calls `GET /internal/cron/deliver-modules` with `Authorization: Bearer <CRON_SECRET>`. In standalone mode, the job scans retained outbox rows, including rows already sent to webhooks. It retries transient failures and acknowledges deliveries independently of webhook delivery. Permanent input or policy refusals are counted separately. Base mode leaves deliveries pending because the internal agent has no Base delegator. Keep subscription names and input mappings stable for retries. A new subscription name can process retained history again.

Assume the mapper can run more than once. The SDK's `eventIdempotencyKey` derives a stable key from the module, subscription, shop, and event ID. The dispatcher uses that key for governance. The executor stores its response with its database effects, so resuming the same governance request returns the first result. Use a domain key when different events or requests describe the same change. The loyalty example uses `(org_id, order_id)` to award points once per order.

## Install the module

1. Add your definition to `installedModules` in `src/modules/installed.ts`. Installed modules are part of the Commerce build and run for its active shops.
2. Give the module a `migrations` URL that points to its own directory. Use numbered files such as `0001_points.sql`. Give every table an `org_id` and include it in primary keys, uniqueness constraints, and foreign keys that refer to shop-owned rows.
3. For local development, run `pnpm db:reset` on a scratch database. For an existing installation, run the [standard migration command](migrations.md) before starting the new code. Both runners apply core migrations before the module folders. Each module folder has its own numbering and checksum history.
4. Run `pnpm exec tsc -p tsconfig.ci.json`. Test against a scratch Postgres with `node --test src/modules/modules.test.ts`. The example checks a paid checkout, concurrent delivery and retry, cross-shop access, the manifest, and an approved redemption.

Keep applied migration files available during upgrades. Removing a module requires a plan for its migration history, pending actions, and shop policy overrides.

## Module boundaries

An action's input is checked against its `params`: a field the action does not declare is refused with a `userErrors` entry before anything is stored. A module that keeps personal data sets `privacy`. Its `export` is added to the customer's data request under `modules.<name>`, and its `redact` runs in the same transaction as the core redaction. Remove the data and close any queued events about the person.

Module code runs in the Commerce process. Install only code you trust. Keep raw writes inside governed action executors and use them only for tables your module owns. Event input mappers and admin read handlers may not perform writes. All module reads and writes must constrain `org_id` to the one passed by the SDK, including every tenant-owned join. Ignore any caller-supplied org identifier when selecting rows. Use parameterized SQL and keep secrets and personal data out of action parameters, results, and emitted events.
