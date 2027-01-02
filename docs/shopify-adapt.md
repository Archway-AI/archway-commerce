# Check a Shopify app against Archway

Run the adapter from the Commerce checkout with Node 26 and the frozen dependencies installed.

```sh
pnpm archway shopify adapt /path/to/shopify-app \
  --api-base-url http://127.0.0.1:4318 \
  --org-id aaff0000-1111-2222-3333-444444444444
```

Pass the UUID of the Archway shop you want the app to use. Omit the app directory to scan your current directory. Use `--output` to choose a path other than `archway.shopify.json` in the app directory. Repeating the command with the same config keeps the existing file. Choose a new output path when the config changes.

Read the coverage table before changing your app.

- **Webhooks.** The adapter checks `topics` and `compliance_topics` in `[[webhooks.subscriptions]]` against Archway's emitted event catalogue. It also checks literal topics in `webhookSubscriptionCreate` operations. Subscriptions with a Shopify webhook `filter` are validated with `src/events/shopify/filter.ts` (the same parser Archway runs at subscription creation and delivery time, `docs/webhooks.md`): emitted topics with a valid filter are reported as `Supported`, while malformed filters are reported as `Unsupported` with the parser error. Dotted topics such as `customer.tags_added` are accepted and reported on their own line when Archway has no such topic. Inspect the event catalogue for the delivered payload schema. [Shopify app configuration](https://shopify.dev/docs/apps/build/cli-for-apps/app-configuration#webhooks)
- **Scopes.** The adapter checks required and optional scopes from `[access_scopes]` against Archway's OAuth scope registry (`src/apps/scopes.ts`). Scopes enforced on the Admin GraphQL API (`api`) are reported as `Supported`; webhook-only scopes (`webhooks`) as `Supported (webhooks)`; scopes recorded on OAuth grants without Admin GraphQL enforcement (`recorded`, such as `read_themes`) as `Recorded`; and unknown or retired scopes (such as `read_price_rules` and `write_price_rules`, removed in `2026-10`) as `Unsupported`. [Shopify access scopes](https://shopify.dev/docs/api/usage/access-scopes)
- **Admin GraphQL.** The adapter validates each operation against `src/admin-graphql/schema.graphql` when present. Valid operations are reported as `Schema compatible` (a schema check, not a runtime proof), known refused inputs as `Explicitly refused at runtime`, and runtime-gated inputs as `Conditionally supported`. It lists unsupported selections by field path and reports other schema validation failures by document position. Pass `--schema` to supply a GraphQL SDL (`.graphql`) or introspection JSON file from a different Archway build. If no Admin GraphQL schema is present, the report marks every selection unsupported and sets `adminGraphql` to `null`. [Compatibility matrix](compatibility-matrix.md) and [Commerce coverage](parity/merchant-gaps.md)

The scan covers GraphQL files and static strings and templates in TypeScript. It resolves fragments in the same document or by a unique fragment name elsewhere in the app. Interpolated templates are reported as incomplete, and so is every operation that spreads a fragment from one. Operations assembled at runtime and topics passed through GraphQL variables need manual review. The scan skips hidden directories and dependency and build output.

Point your app's HTTP client at the URL in the generated `adminApi` or `adminGraphql` entry. For Admin GraphQL (and the REST probe `/admin/api/<version>/shop.json` and `/admin/api/<version>/webhooks.json`), send either an OAuth app access token, a shop staff/owner key, or a shop-bound `ARCHWAY_ADMIN_TOKEN` in `X-Shopify-Access-Token`. For Archway REST admin requests under `/admin/v1/orgs/<orgId>`, send the key in `Authorization` with the `Bearer ` prefix. The generated file stores only the environment variable name (`ARCHWAY_OWNER_KEY` when write scopes or mutations are detected, otherwise `ARCHWAY_ADMIN_TOKEN`), never a credential. [Shopify Admin GraphQL authentication](https://shopify.dev/docs/api/admin-graphql#authentication)

An unsupported item leaves the command's exit status at zero. A malformed config, an unreadable schema, or a failed write exits with status one. The command runs offline and leaves app source, Shopify configuration, and webhook registrations untouched.

Run the fixture checks against the catalogue and order apps in `fixtures/shopify-adapt`.

```sh
node --test scripts/shopify-adapt.test.ts
```
