# Apps and access scopes

A developer can point a Shopify app at an Archway shop and install it as on Shopify. This page says what works, what does not, and where Archway differs from Shopify, with the reason for each difference. Code is in `src/apps/`. The tests are `src/apps/*.test.ts` and the app checks of `conformance/admin-graphql/run.ts`.

## What an app is

- A **custom app** is made by the shop owner in Settings > Apps and sales channels > Develop apps. The owner picks the scopes and installs it. The install shows the Admin API access token once.
- An **OAuth app** (the kind Shopify calls public or custom distribution) carries a client id, a client secret and a redirect URL allow-list. A merchant installs it through `GET /admin/oauth/authorize`.
- Each app has a 32 hex character client id. The client secret (`cmss_` plus 32 hex) is derived from the shop's webhook signing key and a version number, not stored. The owner can read it again; rotating it bumps the version and the old secret stops working at once.
- Tokens are stored only as SHA-256. Offline tokens are `cmat_`, online tokens `cmua_`, each plus 32 hex (next to the engine's `cmk_` keys). Archway does not reuse Shopify's `shpat_`, `shpua_` and `shpss_`: GitHub secret scanning has them registered as Shopify secrets, so a leaked Archway token would be reported to Shopify and look like a Shopify credential. An app must treat a token as an opaque string, which Shopify requires too; `@shopify/shopify-api` does not read the prefix. An online token lasts 24 hours.
- Apps need the shop setting `webhooks.signingKey`. Without it the app endpoints answer `409 NOT_CONFIGURED`.
- Every write is a governed action at level L2 with `movesMoney` false: `cm.app.create`, `update`, `install`, `uninstall`, `rotate_secret`, and for an app's own webhook subscriptions `cm.app.webhook_subscribe` and `webhook_unsubscribe`. Each writes an outbox event (`app/create`, `app/update`, `app/install`, `app/scopes_update`, `app/rotate_secret`, `app/uninstalled`). Only an owner may run them.

## OAuth

| Step | Route | Notes |
| --- | --- | --- |
| Begin | `GET /admin/oauth/authorize?client_id&scope&redirect_uri&state` and `grant_options[]=per-user` | The shop is found from the client id. `redirect_uri` must be on the app's allow-list. An unknown scope is `invalid_scope`. |
| Consent | same URL | Shown only to a signed-in owner of the app's shop. Anyone else signs in first and returns here. If the app already holds every scope asked for, the screen is skipped, except for a per-user grant to a person who has not approved the app for their own use. |
| Redirect | `redirect_uri?code&hmac&shop&host&state&timestamp` | `hmac` is HMAC-SHA256 hex over the sorted params with the client secret, as Shopify's. Codes are single use and short lived. Cancel sends `error=access_denied`. |
| Token | `POST /admin/oauth/access_token` | `client_id`, `client_secret`, `code`. Answers `{access_token, scope}`; an online token also gives `expires_in`, `associated_user_scope` and `associated_user`. |
| Exchange | same route, grant `urn:ietf:params:oauth:grant-type:token-exchange` | The subject token is an HS256 session token signed with the client secret (`aud`, `dest`, `iss`, `exp`, `nbf` checked). `requested_token_type` is offline or online. An online token is given only for a person who already approved the app for their own use at install, while one of the online tokens that approval left is not revoked (see departure 11). |
| Client credentials | `POST /admin/oauth/access_token` | Send `client_id`, `client_secret` and `grant_type=client_credentials` for an installed app. The response includes `access_token`, `scope` and `expires_in` (86,399 seconds). Request a new token before it expires. |
| Refresh | same route | Send `client_id`, `client_secret`, `grant_type=refresh_token` and the current `refresh_token`. Store the new pair atomically. |
| Read | `GET /admin/oauth/access_scopes.json`, `currentAppInstallation { accessScopes }` | |
| Revoke | `DELETE /admin/api_permissions/current.json`, `appUninstall` | |

For an offline code or session token exchange, add `expiring=1` or `expiring=true` for an access token valid for 3,600 seconds and a single-use refresh token valid for 7,776,000 seconds. The response gives both lifetimes in seconds as `expires_in` and `refresh_token_expires_in`. Refresh works after access expires. It revokes the old pair. Serialize refresh requests because concurrent or replayed uses of the same credential fail with `invalid_grant`. If the refresh credential expires or a response is lost, exchange a new code or session token.

Each installation keeps separate offline grants for client credentials, refreshable pairs and legacy access without expiry. New issues replace the previous grant of that kind. Uninstall revokes all three. Scope changes still need the owner to approve them.

## Enforcement

Every Admin GraphQL field that returns data of an object type (including the fields of a mutation's payload), every mutation, and `node` and `nodes` by id type is checked against the installation's scopes (`src/apps/guard.ts`). A write scope implies its read scope. A missing scope returns HTTP 200 with Shopify's error:

```json
{ "errors": [{ "message": "Access denied for orders field. Required access: `read_orders` access scope.",
  "path": ["orders"], "extensions": { "code": "ACCESS_DENIED", "documentation": "https://shopify.dev/api/usage/access-scopes", "requiredAccess": "`read_orders` access scope." } }] }
```

Other fields of the same query still answer; a non-null root field makes `data` null, as on Shopify. For an online token the rights are the granted scopes cut down to what the signed-in person may do: owner-only write scopes drop for staff. Orders older than 60 days need `read_all_orders`; this holds for the `orders` field, `Customer.orders`, `node` reads of an order, a fulfillment or a refund, a subscription contract's `originOrder` and `orders`, a billing attempt's `order`, and `fulfillmentCreate`. Customer personal data needs `read_customers`.

Governed actions an app triggers record the app installation as the actor and, for an online token, the person on whose behalf it acted. `GET /admin/v1/*` (the Archway admin API) does not accept app tokens.

## Supported scopes

The registry (`src/apps/scopes.ts`) lists 184 handles from the Shopify access scope index and the [2026-10 purchase order reference](https://shopify.dev/docs/api/admin-graphql/2026-10/queries/inventoryPurchaseOrders). Each handle has one of three support levels.

- **api** covers 81 handles. These include the read and write pairs for `assigned_fulfillment_orders`, `merchant_managed_fulfillment_orders`, `third_party_fulfillment_orders`, `cart_transforms`, `content`, `customers`, `delivery_customizations`, `discounts`, `draft_orders`, `files`, `fulfillments`, `gift_cards`, `inventory`, `inventory_shipments`, `inventory_shipments_received_items`, `inventory_transfers`, `legal_policies`, `locales`, `locations`, `markets`, `metaobject_definitions`, `metaobjects`, `online_store_navigation`, `order_edits`, `orders`, `own_subscription_contracts`, `payment_customizations`, `payment_terms`, `pixels`, `products`, `publications`, `returns`, `shipping`, `translations`, `validations`, and `purchase_options`, plus `read_all_orders`, `read_market_metafields`, `read_customer_payment_methods`, `read_inventory_purchase_orders`, `read_online_store_pages`, `write_online_store_pages`, `read_customer_events`, `read_channels`, and `write_channels`. A write grant includes read access. Available mutations depend on the [Admin subset](admin-graphql.md).
- **webhooks** covers 0 handles (`read_shipping` and `write_shipping` are now enforced at the `api` level as well).
- **recorded** covers 103 handles: 74 Admin handles (including 2 retired `price_rules` scopes that new requests cannot use), 13 Storefront (`unauthenticated_*`) handles, and 16 Customer Account (`customer_*`) handles. Developers can declare non-retired handles and merchants can grant them so they appear in `accessScopes`, but they grant zero Admin GraphQL access. Storefront and Customer Account APIs use their own credentials.

`GET /admin/v1/orgs/:orgId/scopes` lists every handle with its support. The admin shows the same list.

A scope on a parent resource does not grant access to related resources. For example, reading a draft line's product requires product access. A metafield definition follows the owner's scope, including through `node`. Deleting a batch of metafields requires permission for every owner in the batch. Location identifiers and metafields require `read_locations` even for apps that can read location names through inventory.

## Uninstall

Uninstall runs `cm.app.uninstall`. It revokes every token, deletes the app's webhook subscriptions, and emits `app/uninstalled` to the app's own `app/uninstalled` subscription. Two subscriptions are kept: `app/uninstalled`, until its delivery is settled, and `shop/redact`, until the app has been told (48 hours later). Each is then deleted. Deliveries to an app are signed with that app's client secret, and the library `webhooks.validate` accepts them.

Shopify sends `shop/redact` 48 hours after an uninstall (and `customers/redact` and `customers/data_request` on request). Archway sends all three to the address the app names in its configuration (`complianceUrls`); installing the app again within the 48 hours takes the queued `shop/redact` back. See [webhooks.md](webhooks.md).

## Departures from Shopify

Each has a test; the first four are also in `conformance/admin-graphql/run.ts`.

1. **App tokens work on the Admin GraphQL endpoint (`POST /admin/api/:version/graphql.json`), the minimal shop probe (`GET /admin/api/:version/shop.json`), the webhook routes of the REST Admin API (`/admin/api/:version/webhooks.json`, `webhooks/count.json`, `webhooks/{id}.json`), `access_scopes.json`, and `api_permissions/current.json`, across the rolling `2026-01` to `2026-10` version window (canonical `2026-10`, returning `X-Shopify-API-Version: 2026-10`).** The rest of Shopify's REST Admin routes are not provided (`/admin/v1/*` is Archway's own API). Reason: Archway provides no legacy REST Admin resource surface beyond the shop probe and webhook routes, which map to the same subscriptions as GraphQL.
2. **`read_marketplace_orders` does not open orders.** Only `read_orders` does. Archway has no marketplace orders.
3. **`read_customers` gates personal data** (name, email, phone, addresses of a customer and of an order). Shopify gates this by the Protected customer data review, which Archway does not have. The compliance webhooks are the exception: `customers/data_request` carries the customer's email and phone to the address the app named, whatever scopes the app holds, because the shop made the request for that app.
4. **`Location` opens with `read_locations` or `read_inventory`**, because inventory levels name their location.
5. **Legacy offline tokens remain available.** Omit `expiring` to continue using a non-expiring grant.
6. **Level L1 actions from an app go to approval**, as for any agent: deletes and other L1 actions answer `PENDING_APPROVAL` and wait for a person.
7. **"Approval required" scopes need no approval.** The owner's consent is the only approval.
8. **The compliance webhooks are configured on the app, as on Shopify, but timed differently.** `customers/data_request` and `customers/redact` are sent when the request is recorded or the redaction runs, not up to 5 days later. `shop/redact` is sent 48 hours after the uninstall, as on Shopify.
9. **The shop domain** an app uses is the shop setting `urls.shopDomain`, else the host of the public URL, else `<handle>.myshopify.com`. The official library accepts only `*.myshopify.com` hosts unless told otherwise, so set `urls.shopDomain` to such a name for it.
10. **Redirect URL rules**: `https` only. `http` is allowed for `localhost`, `127.0.0.1` and `[::1]`, and for any host when the server runs with insecure webhooks allowed (development).

## Using the official library

`src/apps/oauth.test.ts` installs an app with `@shopify/shopify-api` over real HTTP. What had to be configured:

- the shop setting `urls.shopDomain` as a `*.myshopify.com` name and the secret `webhooks.signingKey`;
- `hostScheme: "http"` and the library's fetch rewritten to the local server (`setAbstractFetchFunc`), because the library always calls `https://<shop>/admin/...`;
- `apiVersion: ApiVersion.October26` (`2026-10`, canonical within Archway's rolling `2026-01` to `2026-10` compatibility window in `src/http/api-version.ts`; every supported version is served with `2026-10` behavior and returns `X-Shopify-API-Version: 2026-10`).

## Departures added after review

11. **Token exchange gives an online token only to a person who approved the app.** Shopify signs the session token itself; Archway has no embedded admin to do that, so the app signs its own. Without this rule an app could name any owner and act as them. Today only an owner can approve an install, so only owners can get online tokens this way.
12. **Webhook topics that carry customer data need `read_customers` as well as the resource scope**: `orders/*`, `checkouts/*`, `fulfillments/*`, `draft_orders/*`, `refunds/*`, `returns/*`. Shopify instead strips protected fields from the payload. Archway sends payloads whole, so the subscribe step is the gate. The shipped check is at subscribe time (`cm.app.webhook_subscribe`) and again when the owner narrows the grant: subscriptions the new grant no longer allows are deleted.
13. **`read_marketplace_returns` does not open `returns/*` topics**, as for departure 2.

## Known limits

- A retired `app/uninstalled` subscription stays until its delivery settles. If the app is re-installed while that retry window is open, subscribing `app/uninstalled` again at the same address answers a duplicate error. The app can subscribe once the delivery has settled or after it changes the address.
- For `/admin/oauth/*` the shop is chosen from the client id alone. A consent page opened on another shop's host still shows the right app, and the install is refused unless the signed-in owner belongs to the app's shop.

## Governed actions an app may run

Every write an app makes runs through governance, and `runGoverned` (`src/admin-graphql/mutations.ts`) first checks `actionNeeds` (`src/apps/scopes.ts`) for the Shopify scope that covers the action's area. An area or action the table marks `null` is refused to apps regardless of granted scopes: shop settings and money setup, keys, imports, agent platforms, saved views, metafields (whose scope depends on the owner resource), and the shop's own webhooks. Market, order edit, order risk/archive, content, and product catalog actions map to `write_markets` (markets and exchange rates), `write_order_edits` (staged edits and one-step edits), `write_orders` (risk, bulk archive), `write_content` or `write_online_store_pages` (articles, blogs, pages, previews), and `write_products` (options, bulk status). An app changes only the subscription contracts it owns (next section).

### Subscription contracts an app owns (db/0807)

Selling plan groups, subscription contracts and subscription drafts each have an `app_id`. A null `app_id` means the shop owns the row. Deleting an app sets `app_id` back to null on everything it owned.

- **Who owns a contract.** Checkout gives a contract to an app when every selling plan in it belongs to a group that app owns. Otherwise the shop owns it: when any plan is the shop's, when a plan no longer exists, or when the plans belong to more than one app. `subscriptionContractCreate` and `subscriptionContractAtomicCreate` called by an app create a contract that app owns. Called by a person, they create one the shop owns. The shop owner can give an existing contract to an app, or back to the shop, with `POST /admin/v1/orgs/:orgId/subscription-contracts/:id/app` and the body `{ "appId": "<app id>" | null }`. That route runs `cm.subscription.assign_app`, which only an owner may run. Every app, staff person and agent key is refused. A selling plan group's owner is set with `appId` on the REST group routes, again only by an owner. A staff person or an agent key that names a different owner there is refused at once with `403` and the code `owner_only`, before governance stores a request. A group an app makes is that app's. An app cannot give its group away, or change or delete the shop's group or another app's group.
- **What an app may change.** An app needs `write_own_subscription_contracts` for every `cm.subscription.*` action. It also must own the contract. For a draft, it must own both the draft and the draft's contract. Otherwise the request is refused with `INVALID` and the message "The app does not own this subscription contract". This applies to contracts the shop owns, contracts another app owns, and drafts a person or another app opened. The Admin GraphQL API checks ownership before the request reaches governance, so a refused app creates no governance request and sends nothing to Base. Each action checks ownership again under the contract's lock. That second check covers an approved request replayed later, and a contract the owner reassigned while the app's draft was open. Reassigning a contract also creates a new contract version, so any draft opened before the reassignment is stale. An app may run only approved requests it made itself.
- **What stays refused.** An agent key that is not an app is still refused every subscription action reserved for a person, at every policy level and in both governance modes. Cancelling an order together with its subscription (`cancelSubscription`) is still refused to apps. An app cancels a contract it owns through a draft whose status is `CANCELLED`.
- **Reads.** `read_own_subscription_contracts` scopes every Admin GraphQL subscription read (`subscriptionContracts`, `subscriptionContract`, `Customer.subscriptionContracts`, `CustomerPaymentMethod.subscriptionContracts`, `subscriptionBillingAttempts`, `subscriptionBillingAttempt`, `subscriptionBillingCycles`, `subscriptionBillingCycle`, and `subscriptionDraft`) strictly to contracts and drafts the calling app owns. Shop-owned and other apps' contracts return `null` on direct lookup and are omitted from connections and cursors. A draft whose contract is reassigned away from the app is no longer readable by that app. Person and admin credentials still read every contract in the shop.
- **Ids that name nothing.** A contract or draft id that names no row is treated like another app's row: refused with `INVALID` before anything is submitted.

### Selling plan groups in the Admin GraphQL API

A subscription app makes and manages its selling plan groups with Shopify's operations. Each mutation runs one governed action (`cm.selling_plan_group.create`, `.update` or `.delete`), so the shop's policy applies. By default these actions are level 1: an app's request waits for a person to approve it, and the group is still the app's once it runs.

| Operation | Scope (any one) | Governed action |
|---|---|---|
| `sellingPlanGroup(id)`, `sellingPlanGroups(first, after, last, before, reverse, sortKey, query)` | `read_products`, `read_purchase_options` | none (read) |
| `sellingPlanGroupCreate(input, resources)` | `write_purchase_options` | `cm.selling_plan_group.create` |
| `sellingPlanGroupUpdate(id, input)` | `write_purchase_options` | `cm.selling_plan_group.update` |
| `sellingPlanGroupDelete(id)` | `write_purchase_options` | `cm.selling_plan_group.delete` |
| `sellingPlanGroupAddProducts`, `sellingPlanGroupRemoveProducts`, `sellingPlanGroupAddProductVariants`, `sellingPlanGroupRemoveProductVariants` | `write_purchase_options` | `cm.selling_plan_group.update` (the whole product or variant list after the change, at the version read) |

- **Ownership.** A group an app creates belongs to that app, and every contract a checkout of its plans makes belongs to the app too. The app can then change those contracts with `write_own_subscription_contracts`. An app updates, adds products to, removes products from and deletes only its own groups. A shop's group or another app's group is refused with `INVALID` and the message "The app does not own this selling plan group", before governance stores a request. The action checks again under the group's lock. A person's token changes any group.
- **`appId` is a label.** Shopify's `SellingPlanGroupInput.appId` and `SellingPlanGroup.appId` are the app's own label for the group (Archway's `app_name`, and `app_id` in the webhook payload). They never set or show which app owns the group.
- **Ids.** Group, plan, product and variant ids are read as `gid://shopify/...` or `gid://archway/...`, by legacy id or uuid. Answers always use `gid://shopify/...`.
- **What a group holds.** A group has a name, option names, plans, and the products and variants it is offered on. The `merchantCode` field is answered with the name; a `merchantCode` input is refused with `INVALID`, since Archway does not store one. A plan bills and delivers on one recurring interval, which must be the same for both. It has at most one fixed pricing policy: `PERCENTAGE` (a whole percentage), `FIXED_AMOUNT` or `PRICE`, in the shop's currency. Archway refuses, rather than drops, what it cannot store. That includes a group `description`, `position` or `merchantCode`, a plan `position` (plans keep the order they are given in), fixed billing or delivery, anchors, minimum and maximum cycles, a delivery cutoff, recurring pricing policies, plan metafields and inventory policies, and a category other than `SUBSCRIPTION`. `sellingPlansToUpdate` and `sellingPlansToDelete` name plans by id. Plans the input does not name are kept. An input the action would refuse (a name or label over 255 characters, more than 3 options or 31 plans, option values that do not match the group's options, two plans with the same name or option values, an interval count over 365, a percentage outside 0 to 100) is refused at once with its `userErrors`, and no approval request is stored.
- **Not in the subset.** `SellingPlanGroup.description`, `position`, `summary` and `translations`; `SellingPlan` metafields, inventory policy and translations.

`cm.tags.bulk_update` needs the scope of the resource it tags. Automated scope tests verify the scope mapping against every governed action.

## GitHub-repo apps (`archway.app.v1`)

In addition to Shopify OAuth apps, a shop owner can install, upgrade, and uninstall apps directly from a GitHub repository or HTTPS manifest URL, with no centralized marketplace or partner review required (`db/0900_github_source_apps.sql`, `src/apps/manifest.ts`, `src/apps/source-resolver.ts`, `src/apps/source-install.ts`).

### Supported source specifiers

| Form | Example |
| --- | --- |
| GitHub shorthand (`owner/repo[/subpath][@ref]`) | `Archway-AI/archway-growth-kit/examples/app-starters/function@main` |
| Explicit `github:` prefix | `github:owner/repo/apps/my-app@v1.0.0` |
| GitHub web URL (repo root or monorepo subpath) | `https://github.com/Archway-AI/archway-growth-kit/tree/main/examples/app-starters/function` |
| Direct manifest URL | `https://example.com/apps/my-app/archway-app.json` (HTTPS required outside dev) |

GitHub sources resolve the requested branch or tag to its exact 40-character commit SHA before downloading `archway-app.json` and any referenced Wasm or pixel assets, preventing mid-install ref drift.

### Manifest contract (`archway-app.json`)

An app declares `schema: "archway.app.v1"`, `slug`, `name`, `version`, `description`, `developer`, an optional `console` surface (`group`, `storeScope`, `studioUrl`, `redirectUris`, `allowedRoles`), and one or more host extension entries under `extends`.

Under `extends.commerce`, an app can bundle:

- **`oauth`**: `appUrl`, `redirectUrls`, `complianceUrls`, and Shopify-compatible `scopes`.
- **`webhooks`**: `{ topic, path }` subscriptions registered for the app.
- **`functions`**: WASI preview1 Wasm modules across all 8 target IDs in `src/functions/targets.ts` (`cart.lines.discounts.generate.run`, `cart.delivery-options.discounts.generate.run`, `cart.transform.run`, `cart.validations.generate.run`, `cart.delivery-options.transform.run`, `purchase.delivery-customization.run`, `cart.payment-methods.transform.run`, and `purchase.payment-customization.run`, where the two `purchase.*` entries are legacy aliases), each pinned with a verified `sha256` digest, `inputQuery`, and optional `defaultConfiguration`. The 4 app-bound targets (`cart.transform.run`, `cart.validations.generate.run`, `cart.delivery-options.transform.run`, and `cart.payment-methods.transform.run`) start disabled until registered.
- **`checkoutBlocks`**: checkout UI block manifests registered for the shop.
- **`pixels`**: sandboxed browser pixel source files, each verified against its declared `sha256` digest, `allowedDomains`, and `cookieNames`. See [docs/custom-pixels.md](custom-pixels.md) for the checkout sandbox contract and storefront pre-checkout bridge.
- **`metafields`**: metafield definitions (`ownerType`, `key`, `type`, `name`, `storefrontAccess`).

Cross-estate manifests can also declare optional or required capabilities for `subscriptions`, `convert`, `campaigns`, `reviews`, `helpdesk`, `connections`, `attribution`, `flows`, `action-ledger`, and `agent` (MCP URL + skills).

### Inspect from the command line

`pnpm archway app inspect` calls `POST /apps/inspect-source` and prints the pinned commit, whether the app is installable, its outbound hosts, resources, blockers and warnings. Nothing is installed. It reads the owner key from `--token`, `ARCHWAY_OWNER_KEY`, `ARCHWAY_ADMIN_KEY`, or `ARCHWAY_ADMIN_TOKEN`. `--api-url` defaults to `ARCHWAY_API_URL` or `http://127.0.0.1:4318`, and `--org-id` defaults to `ARCHWAY_ORG_ID`, `ARCHWAY_ADMIN_TOKEN_ORG`, or the demo shop (`00000000-0000-4000-8000-000000000001`). Add `--json` for the raw plan.

```sh
export ARCHWAY_OWNER_KEY='cmk_...' # Replace with your shop owner key
pnpm archway app inspect \
  https://github.com/Archway-AI/archway-growth-kit/tree/main/examples/app-starters/function \
  --api-url http://127.0.0.1:4318 \
  --org-id 00000000-0000-4000-8000-000000000001
```

### Install, upgrade, and uninstall routes

All four routes live under `/admin/v1/orgs/:orgId` and require a real shop owner credential (`cmk_...` person key with role `owner`; read-only shared admin tokens are refused). Every mutation runs as a governed action with an `Idempotency-Key`.

| Action | Route | Governed action | Notes |
| --- | --- | --- | --- |
| Dry-run inspect & diff | `POST /apps/inspect-source` | none (read) | Body: `{ source, appId? }`. Fetches manifest, resolves commit SHA, verifies artifact SHA-256 digests, and returns the install plan or capability diff against `appId`. |
| Install from source | `POST /apps/install-source` | `cm.app.install_source` | Body: `{ source, expectedSha?, expectedManifestSha256?, enableFunctions?, connectPixels? }`. Pins exact SHA and installs all declared extensions atomically. Functions start disabled and pixels disconnected unless opted in. |
| Upgrade pinned source | `POST /apps/:appId/upgrade-source` | `cm.app.upgrade_source` | Body: `{ ref?, source?, expectedSha?, expectedManifestSha256?, acknowledgeDiffHash?, enableFunctions?, connectPixels? }`. Preserves monorepo subpaths across ref updates and requires `acknowledgeDiffHash` when privileges expand. |
| Uninstall & cascade | `POST /apps/:appId/uninstall` | `cm.app.uninstall` | Revokes all tokens and atomically removes every function, checkout block, custom pixel, and webhook subscription owned by the app. |

### Scaffold and local shadow sync

Run [`@archwayai/app-cli`](https://www.npmjs.com/package/@archwayai/app-cli) directly from npm ([source](https://github.com/Archway-AI/archway-growth-kit/tree/main/packages/app-cli)) alongside the public starters in [`Archway-AI/archway-growth-kit/examples/app-starters`](https://github.com/Archway-AI/archway-growth-kit/tree/main/examples/app-starters):

```sh
npx @archwayai/app-cli init my-archway-app --template function
npx @archwayai/app-cli validate ./my-archway-app
npx @archwayai/app-cli plan ./my-archway-app
```

