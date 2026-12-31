# Running multiple shops

One deployment serves multiple active shops. Each shop has an organization UUID, its own staff and storefront credentials, and its own Stripe account. Tables that store shop data include `org_id`. Include it on both sides of a join, including joins on a Shopify legacy ID. Different shops can use the same handle, SKU, customer email and order number.

## How a request selects a shop

The Node and Vercel entry points call `createShopApp`. Its dispatcher calls `requestShop` in `src/shop/resolve.ts` before building the shop's dependencies. Authentication and governance still run on the selected route.

| Request | How the engine identifies the shop |
| --- | --- |
| Storefront GraphQL, feeds and collection events | The public or private storefront token. The feed also accepts its existing token query parameter. |
| Admin API | The staff or agent key must belong to the org in the path. The shared automation credential is bound to its explicitly configured org. |
| Customer Account | An access token names the customer and shop. An OAuth client identifies its shop. Later sign-in steps verify that shop's signed state. Discovery uses the verified request host. |
| Checkout and order links | The cart token and key, Stripe checkout session, or signed order link identifies the shop. The designated handler checks the capability. |
| Stripe webhook | The shop handle or UUID in the path selects the account before signature verification. |
| Hydrogen, UCP and Apple Pay | Token-aware routes prefer their storefront credential. Tokenless requests use the verified request host. |
| Platform and internal jobs | Platform credentials manage shops. Cron credentials run shop jobs for each active shop. Base outcome delivery takes due rows across the deployment. |

A verified hostname and a credential on the same request must identify the same shop. The engine rejects an unknown credential on a known host. A neutral API host can serve multiple shops with credentials. For Customer Account discovery, use a verified per-shop hostname in `urls.publicUrl` so the issuer and JWKS URL identify the same shop. Configure DNS and TLS at the ingress and preserve the request hostname. The resolver reads the request URL. In local development only, set `NODE_ENV=development` and `ARCHWAY_SHOP_ORG_ID` to bind tokenless routes to a specific shop. A production deployment ignores this default.

## Provision a shop

1. Generate 32 random bytes for the deployment's platform credential. Base64url-encode them and prefix the result with `cmplat_`. Put it in the deployment secret store as `ARCHWAY_PLATFORM_ADMIN_KEY`.
2. Send an authenticated `POST /admin/v1/platform/shops` with `name`, a lowercase `handle`, and optional `currency` and `country`. Use an idempotency key. Capture the first owner's `staffKey` and the public and private storefront tokens in their intended stores. A replay returns the shop metadata. Only the request that executed creation receives the new credentials.
3. After verifying control of a custom hostname through your DNS or hosting provider, send `POST /admin/v1/platform/shops/{orgId}/domains` with `{"host":"store.example.org","verified":true}`. Send `verified:false` to withdraw verification. A host bound to another shop returns a conflict.
4. Use the staff key to configure the shop. Keep the platform credential with the deployment operator. `GET /admin/v1/platform/shops` lists lifecycle metadata. `POST /admin/v1/platform/shops/{orgId}/disable` prevents new shop requests and excludes the shop from active-shop jobs. In-flight work can finish, and the outcome scheduler still delivers its reports to Base.

Each shop has a permanent `myshopifyDomain`, the host reported to apps and in webhook `x-shopify-shop-domain` headers. Send it in the create request, or let the engine derive `<handle>.<suffix>`. The suffix is `myshopify.com` unless `ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX` names another DNS suffix; an invalid suffix refuses shop creation. The domain is unique across the deployment, cannot be changed after creation, and cannot be claimed as another shop's custom domain. Shops created before this column existed keep the domain they already reported (`urls.shopDomain`, then the `urls.publicUrl` host, then `<handle>.myshopify.com`).

Shop and domain management use platform-scoped governance. `cm.shop.create`, `cm.shop.disable`, `cm.shop.domain_set` and `cm.shop.domain_remove` are level 1 actions. They emit `shop/create`, `shop/disable`, `shop/domain_set` and `shop/domain_remove` in the affected shop.

Set `ARCHWAY_RESERVED_DOMAIN_SUFFIXES` to a comma-separated list of DNS suffixes to reserve those domains and their subdomains. The engine reserves `localhost`, `local`, `internal` and `invalid` by default. Production also reserves `test`. When you set `ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX`, a shop can bind only its own permanent name in that zone.

Send `DELETE /admin/v1/platform/shops/{orgId}/domains/{host}` to release a custom domain. If that shop has no such binding, the response includes `removed: false` and the engine queues no event. Removing a custom binding leaves the shop's permanent domain intact.

[custom-domains.md](custom-domains.md) is the full guide to custom domains: host routing, the bind and release routes, merchant DNS records, and a Caddy on-demand TLS configuration for self-hosted deployments.

## Check a hostname for on-demand TLS

Set a dedicated `ARCHWAY_TLS_ASK_TOKEN` for the deployment. The proxy can call `GET /internal/tls/ask?domain=store.example.org` with a bearer token. For a proxy such as Caddy that sends a plain GET, include the credential in the `token` query parameter. Keep this endpoint private and exclude query strings from proxy logs.

The endpoint returns HTTP 200 for an active shop's permanent domain or verified custom domain. Other names return 404. Missing or incorrect credentials return 401. The endpoint returns 503 until you configure the token.

## Export a shop's data

`node scripts/export-tenant.ts --org <orgId> --out <dir>` writes one shop's business data, with `DATABASE_URL` set. It writes one deterministic NDJSON file per table and a `manifest.json` (format `archway.commerce.tenant_export.v1`) with each file's row count and SHA-256. The export reads in a single read-only `REPEATABLE READ` transaction bound to the shop, so it works on a login without `BYPASSRLS`. An unchanged shop exports byte-identical `.ndjson` files. `manifest.json` differs between runs only in its `exportedAt` timestamp.

The export omits secrets. It excludes sealed settings secrets, API, staff and customer credentials, sessions, sign-in codes and delivery queues. It redacts credential hashes, cart capabilities, gift card codes, Stripe Checkout Session IDs, payment links and `stripe_object_id`, and governance request parameters, outcomes and results. Webhook and compliance callback destinations, including the `webhooks.storefrontUrl` setting, are reduced to their origin. In every other value at any depth, URLs lose their userinfo, credential-like query parameters and `=`-bearing fragments. This covers absolute URLs, scheme-relative URLs (`//host/...`, and any run of two or more leading slashes or backslashes such as `///host` or `/\host`, which browsers also read as a host) and root-relative URLs with a query or fragment (`/path?...`), such as redirect targets. A relative URL keeps its path as written. Checkout Session IDs, Stripe-hosted payment pages and cart tokens inside cart gids are also replaced. The manifest lists every excluded table with its reason, every redacted column, and this URL policy (`urlPolicy`). `src/ops/tenant-export.ts` holds the classification. A tenant table or credential-like column that the classification does not cover stops the export before it writes anything.

The exporter refuses a disabled shop unless you pass `--include-disabled`. It also refuses a non-empty directory unless you pass `--force`. `--force` replaces only the files of a verified earlier export: its `manifest.json` and the table files that manifest lists. It refuses a directory with an `.ndjson` file the manifest does not list, an `.ndjson` file with no manifest, or a `manifest.json` that is not a complete `archway.commerce.tenant_export.v1` manifest. A complete manifest has a UUID `orgId`, an ISO-8601 `exportedAt`, and a `tables` array in which every entry has a unique `cm__*` `name`, a `file` equal to `<name>.ndjson`, a non-negative integer `rowCount` and a lowercase hex `sha256`. It also refuses a listed file that is a symbolic link or a directory. Other files stay. Each file is written in full and synced in a private staging directory beside the target. Files are published only after the read transaction commits. A new directory is published with one rename. Over an earlier export, the earlier files move to a backup, the new files move in, and the directory is set to mode `0700` and synced. If any of those steps fails, the earlier files are restored before the backup is removed. The exporter creates the directory with mode `0700` and each file with mode `0600`.

## Pull platform usage

Send the platform bearer credential to `GET /admin/v1/platform/usage?from=2026-01-01&to=2026-02-01`. Use ISO dates or timestamps with a time zone. The window includes `from` and excludes `to`. It must span at most 31 days.

The `archway.commerce.usage.v1` report includes disabled shops and shops with no activity. It counts orders by placement time and outbox events and webhook deliveries by creation time. Each currency total in `orders.gmvMinorByCurrency` is an exact decimal string in minor units. The delivered count covers events in that window that have a delivery timestamp. Shop status and active app installations reflect the snapshot at read time.

A shop has a `shippingLabels` field only when the window holds label ledger entries billed as `platform_consolidated` ([Archway Shipping](archway-shipping.md)). It gives `purchasedCount`, `voidedCount`, and `carrierCostMinor`, `platformFeeMinor` and `billedMinor` by currency. Entries count when they were recorded, and a void subtracts what its purchase added. A void in a later window than its purchase can make a total negative.

To detect an unchanged report, compare `digest`. It contains `sha256:` and the lowercase hexadecimal SHA-256 of the compact UTF-8 JSON object containing `window` and `shops`. Sort object keys recursively and keep shops in ascending organization ID order. The digest excludes `generatedAt`.

## Platform apps

A platform app is a first-party app registered once for the deployment and installed into individual shops. Its client ID and secret are shared by every installation. The secret is derived from `ARCHWAY_WEBHOOK_KEY`, so set that key on every engine instance before creating one; a shop's own webhook signing key is never used for a platform app.

All routes need the platform credential and an idempotency key on writes:

| Route | Action |
|---|---|
| `GET /admin/v1/platform/apps`, `GET /admin/v1/platform/apps/{handle}` | List or read registrations. The secret is never returned. |
| `POST /admin/v1/platform/apps` | `cm.platform_app.create`. Returns the client secret once. |
| `PATCH /admin/v1/platform/apps/{handle}` | `cm.platform_app.update`, with `expectedVersion`. Installed shops pick up the change on their next install. |
| `POST /admin/v1/platform/apps/{handle}/rotate-secret` | `cm.platform_app.rotate_secret`. Returns the new secret once. |
| `POST /admin/v1/platform/apps/{handle}/disable` | `cm.platform_app.disable`. Refuses new installs. Existing installations keep working, including their OAuth token requests and webhooks, until each shop's installation is uninstalled. A platform app is disabled, never deleted. |
| `POST /admin/v1/platform/shops/{orgId}/apps/{handle}/install` | `cm.platform_app.install`, with optional `scopes` (a subset of the requested scopes). Returns the shop's access token once; a repeat install keeps the existing token. |
| `POST /admin/v1/platform/shops/{orgId}/apps/{handle}/uninstall` | `cm.platform_app.uninstall`. Other shops keep their installations. |

All six are level 1 actions. Inside a shop, the per-app secret, update and rotate-secret routes answer `403 PLATFORM_MANAGED` for a platform app. OAuth token requests for a platform client ID must name the shop, either by request host or by the `shop` parameter set to its `myshopifyDomain`; a request where the two disagree is refused. Admin GraphQL reports the platform client ID as `app.apiKey`.

The catalogue (`base.cm__platform_apps`) has no shop. Once tenant row-level security is active, every session reads it, only a transaction bound to the platform org inserts or updates it, and no app login can delete from it. Create or install a platform app only after every engine instance and webhook worker runs a release that knows platform apps; [the migration notes](migrations.md#files-with-their-own-deploy-order) give the rollout order.

## Settings and secrets

Use `PATCH /admin/v1/orgs/{orgId}/settings` for public settings. This example updates three sections and selects hosted checkout.

```json
{
  "commerce": { "currency": "CAD", "taxMode": "stripe_tax" },
  "email": { "senderName": "Example Shop", "senderAddress": "orders@example.org" },
  "urls": { "publicUrl": "https://api.example.org", "storefrontUrl": "https://store.example.org" },
  "checkout": { "ui": "hosted" }
}
```

Use `checkout.applePayDomainAssociation` for Apple's file. Outbound webhooks report the shop's permanent `myshopifyDomain` (see [Provision a shop](#provision-a-shop)). `urls.shopDomain` is only a fallback, for a shop created before that column existed whose `myshopify_domain` is still null. Domain ownership is managed through the platform endpoint above. Currency and tax mode also update the existing shop columns used by pricing.

`webhooks.includeOrderStatusUrl` defaults to false. To opt in, send `{"webhooks":{"includeOrderStatusUrl":"true"}}` in the settings patch. The API accepts the text values `"true"` and `"false"`, or `null` to restore the default. The [webhook documentation](webhooks.md#order-status-links) describes the signing key and receiver permissions.

Send `POST /admin/v1/orgs/{orgId}/settings/secrets` over TLS with JSON fields `name` and `value`. Examples of secret names are `stripe.secretKey`, `stripe.webhookSecret` and `customer.secret`. Generate secret request bodies from your secret store without echoing them. `GET /admin/v1/orgs/{orgId}/settings` returns public values and a boolean for each secret. Set the destination before its delivery credential. For an SMTP password, include a `destination` object with the configured `host`, `user`, numeric `port` and `security` (`starttls` or `tls`). For a storefront protection-bypass credential, set `destination` to the complete configured HTTPS callback URL. Changing a destination clears its old credential and outstanding proposals. Both transports check public IP addresses when connecting.

Both writes are governed level 1 actions, `cm.shop.settings_update` and `cm.shop.secret_set`. They emit `shop/update` and `shop/secret_set`. None of the lifecycle or settings actions moves money.

Set `ARCHWAY_SECRETS_KEY` on all engine instances and operator jobs. For one key, use a standard base64-encoded 32-byte key. Each encrypted value has a fresh AES-256-GCM nonce, an authentication tag and a key ID. Authenticated data binds it to the shop, field and key ID. Governance records an opaque reference to an encrypted proposal while the action awaits approval.

For rotation, supply a JSON keyring with an `active` key ID and a `keys` object mapping IDs to base64 keys. When converting a single key, use its existing database `key_id` as its ID. Deploy the ring to all readers before switching writers to the new ID. Re-submit secrets to write them under the active key. Retain prior keys until stored values, outstanding proposals and any backups that need them can be decrypted with the retained keys.

A stored setting never locks a merchant out. A stored value that is not text, a key no setting has, an address that does not parse as http or https, and a secret that cannot be opened (damaged, or sealed under a key the ring no longer holds) all read as unset; the engine keeps answering, and `GET /settings` and `GET /settings-pages/:page` list them in `ignored`, each with its reason (`invalid`, `unknown` or `unreadable`), which the admin shows as "Not in use: <reason>". The stored text of an address that does not parse is still shown, so it can be corrected. An unreadable secret is replaced with `POST /settings/secrets`. When the deployment has no usable secrets key at all, the settings and secrets routes are still served (on the deployment's defaults) so the shop can be repaired; every other route fails until the key is back. `urls.checkoutUrl` is an origin: the write check refuses a path, a query and a fragment, and checkout links are built on the origin of whichever address is used.

`loadShopSettings(db, orgId)` caches a database snapshot for two seconds. A local governed write invalidates the entry. `withShopSettings` binds that snapshot to one asynchronous request or job. Storefront GraphQL reads only its public URL settings with the token lookup. Inside a request, use `shopSettings(orgId)` or `paymentsFor(orgId)`. A different org ID in the same scope raises an error.

## Stripe per shop

Set the shop's Stripe secret key and webhook signing secret separately. For Elements, also set `stripe.publishableKey` as a public setting. Checkout, refunds, subscriptions, tax, recovery, replay and reconciliation use the selected account. The payment port withholds live-mode clients unless the deployment has explicitly enabled `ARCHWAY_ALLOW_LIVE_STRIPE=1`. Operator commands check the same restriction. A shop can update its settings while payments are unavailable.

Checkout session IDs retain their existing database-wide unique constraint. If two accounts returned the same session ID, the database would refuse the second checkout attachment.

Register `POST /webhooks/stripe/{shopHandle}` in that shop's Stripe account. Existing UUID paths also work. The engine verifies the raw body with that shop's signing secret and checks event mode and ownership before processing it. Stripe Connect could provide an account-scoped client behind the payment port. No Connect onboarding or external verification service is included here.

The scheduler selects active shops and limits each queue claim to its shop. Operator tools accept an org for targeted recovery or reconciliation. The sweeper and replay tool can iterate active shops. Each selects its client before handling that shop's records.

## Migrate a single-shop preview

1. Apply the additive migration in `db/0140_shop_settings.sql`. On a database with exactly one existing shop, the migration pins the legacy `/webhooks/stripe` endpoint to that org. When there are multiple existing shops, it leaves that endpoint unassigned.
2. Preserve the preview's organization UUID and existing tokens. Configure the encryption key and the platform credential in the deployment secret store. Obtain an owner key for the existing org.
3. Before moving traffic, populate that org's settings and secrets through the governed API on the new deployment. Map the previous Stripe secret, publishable and webhook keys to the corresponding `stripe` fields. Preserve the customer signing secret so existing signed links continue to work. Copy the public and storefront URLs, sender, email credentials, webhook destinations and signers, analytics credentials, and checkout configuration used by that preview. See the field mapping in `src/shop/settings.ts`.
4. Bind the verified domain. Check the shop's public settings and presence flags, fetch its Apple Pay file, then check a signed test webhook, Customer Account sign-in and storefront request. Switch the Stripe endpoint to the org UUID path if the migrated shop has no handle. Update the ingress and scheduled jobs together.
5. Remove the previous process-wide shop credentials after cutover. Review pending checkouts and jobs before disabling a shop. The isolation and invariant checks are in `src/shop/isolation.test.ts` and `scripts/check-invariants.sql`.

Subscriber webhook delivery and the Stripe Tax status route resolve the shop through the shop settings lookup. Delivery sends only rows of the configured shop with `X-Shopify-Shop-Domain`, and the Tax status route reads only the asking shop's account.
