# Settings in two groups

The registry has two groups. The Settings menu shows Shopify's organization pages first, followed by the current store's settings. **Archway Commerce**, below a divider, holds settings for services the operator runs.

## The registry

`src/shop/settings-registry.ts` lists every settings page and tags it `parity` or `platform`. It also tags every setting in `src/shop/settings.ts` with the page that owns it. The engine serves the registry:

- `GET /settings-pages` is the index: both groups, in order.
- `GET /settings-pages/:page` is one page's own settings. A secret is only `true` (set) or `false` (not set).

`src/shop/settings-registry.test.ts` fails when:

- a setting, an admin page under `/settings`, or an engine settings route has no tag;
- a parity page's reads show a platform value, typed or chosen;
- any read shows a secret, its whole value or its last characters.

## Archway Commerce pages

These are Media, Email delivery, Payment provider credentials, Hosting and URLs, Server-side events, Agentic commerce, API and MCP access, and Data. All of them use one admin route, `/settings/archway/[page]`. The registry also groups Approvals and Storefront filters here. The menu puts Approvals beside Users and permissions in the organization section.

| Route | Action | Level | Outbox topic |
|---|---|---|---|
| `PATCH /settings` (a value, or `null` to clear it) | `cm.shop.settings_update` | 1 (existing) | existing |
| `POST /settings/secrets` | `cm.shop.secret_set` | 1 (existing) | existing |
| `POST /settings-pages/email/test-send` | `cm.email.send_test` | 2 | none: no state changes |
| `POST /settings-pages/media/test-connection` | `cm.media.test_connection` | 2 | none: no state changes |
| `POST /settings-pages/payment-provider/test-connection` | `cm.payments.test_connection` | 2 | none |

- **Send test** mails the shop's own sender address, through the shop's own email settings.
- **Test connection** stores a 1x1 PNG with the shop's media settings, then deletes it.
- On Payment provider credentials, **Test connection** uses saved credentials for a read-only request. Stripe, Braintree, Adyen, Avalara and Anrok share one limit. Live checks require the deployment to allow live payments.
- Each check allows 5 runs per shop in 10 minutes. A run is counted before the limit is checked, so a burst cannot get past the limit.
- Tests reach the provider only through `SettingsProbes`, which are fakes. No test calls a real provider.

## Organization and store settings

Only owners can open Organization, Payouts, Partner billing, Plan, and Billing. Archway has owner and staff roles. Shopify also has separate organization and store permissions. Owners and staff can open the four remaining pages below. [Shopify staff permissions](https://help.shopify.com/en/manual/your-account/users/roles/permissions/store-permissions)

| Page | What the page shows | Shopify reference |
|---|---|---|
| Organization | The owner's organization name and its store, with the store address and a link to General. Archway stores one shop per organization. | [Organization and store names](https://help.shopify.com/en/manual/your-account/manage-orgs-and-stores/manage-org-settings) |
| Payouts | Partner payout details are unavailable. The engine has no partner earnings or payout method. Store settlement currency stays on Payment provider credentials. | [Partner payout methods](https://help.shopify.com/en/partners/manage-account/manage-payouts-invoices/payout-method) |
| Partner billing | Partner fee and advertising invoices are unavailable. The engine has no partner billing account. | [Partner settings](https://help.shopify.com/en/partners/manage-account/settings) |
| Plan | Platform subscription details are unavailable. The engine's selling plans belong to products that shoppers can subscribe to. | [Store subscription plans](https://help.shopify.com/en/manual/your-account/manage-billing/managing-your-bills/billing-plan-changes) |
| Billing | The current billing cycle and past bills are unavailable. The engine has no store subscription bills. | [Managing bills](https://help.shopify.com/en/manual/your-account/manage-billing/managing-your-bills) |
| Locations | Inventory locations, addresses, fulfillment settings, and active status. Add, edit, and deactivate use the existing location actions. | [Managing locations](https://help.shopify.com/en/manual/inventory-and-locations/locations/setup) |
| Sales channels | The Online Store channel shows its configured storefront domain. The engine has no marketplace channel installer. | [Managing sales channels](https://help.shopify.com/en/manual/online-sales-channels/manage) |
| Languages | Owners and staff can review and change a market's default and additional languages. Staff changes need owner approval. The engine has no store-wide translation publishing status. | [Store languages](https://help.shopify.com/en/manual/international/languages/manage-languages) |
| Customer privacy | The privacy policy links to Policies. Customer profiles handle data requests and erasure. The engine has no cookie banner or data sharing opt-out page settings. | [Customer privacy settings](https://help.shopify.com/en/manual/privacy-and-security/privacy/customer-privacy-settings/privacy-settings) |

Location forms send `LocationAddInput` and `LocationEditInput`. The engine checks stock, open fulfillment, and default location status before deactivation. Language changes send the market version with `webPresence` in `MarketUpdateInput`. Apps keep their existing API scopes for these writes, `write_locations` and `write_markets`.

## Departures from Shopify

- Payments keeps Shopify's content: the provider's status, the methods and the capture. The Stripe keys, the payout currency and the payment page choice moved to Payment provider credentials.
- Customer events shows only the browser pixel. GA4, Meta, TikTok and Segment are server-side, so they are on Server-side events.
- Import from Shopify keeps its address, `/settings/migrate-from-shopify`. Its back link goes to Data.
- Archway Commerce lists agent checkout (ACP), agent allowances, a test payment vault, and backups as unavailable.
- Live payments are turned on for the whole deployment by `ARCHWAY_ALLOW_LIVE_STRIPE`. There is no per-shop switch. The page shows the state and does not offer a switch.
