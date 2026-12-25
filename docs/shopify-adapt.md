# Check a Shopify app against Archway

Run the adapter from the Commerce checkout with Node 26 and the frozen dependencies installed.

```sh
pnpm archway shopify adapt /path/to/shopify-app \
  --api-base-url http://127.0.0.1:4776 \
  --org-id aaff0000-1111-2222-3333-444444444444
```

Pass the UUID of the Archway shop you want the app to use. Omit the app directory to scan your current directory. Use `--output` to choose a path other than `archway.shopify.json` in the app directory. Repeating the command with the same config keeps the existing file. Choose a new output path when the config changes.

Read the coverage table before changing your app.

- **Webhooks.** The adapter checks `topics` and `compliance_topics` in `[[webhooks.subscriptions]]` against Archway's emitted event catalogue. It also checks literal topics in `webhookSubscriptionCreate` operations. Archway evaluates Shopify webhook `filter` expressions at delivery time (`docs/webhooks.md`, `src/events/shopify/filter.ts`), though this offline adapter still flags subscriptions with a `filter` for manual verification of filter syntax and `includeFields` coverage. Dotted topics such as `customer.tags_added` are accepted and reported on their own line when Archway has no such topic. Set up the callback separately through the Archway admin API. Inspect the event catalogue for the delivered payload schema. [Shopify app configuration](https://shopify.dev/docs/apps/build/cli-for-apps/app-configuration#webhooks)
- **Scopes.** The adapter reads required and optional scopes from `[access_scopes]`. Archway authorizes requests through shop keys and governance. Shopify's OAuth scope grants are unsupported. The table identifies existing Archway REST routes for common requested resources. [Shopify access scopes](https://shopify.dev/docs/api/usage/access-scopes)
- **Admin GraphQL.** The adapter validates each operation against `src/admin-graphql/schema.graphql` when present. It lists unsupported selections by field path and reports other schema validation failures by document position. Pass `--schema` to supply a GraphQL SDL (`.graphql`) or introspection JSON file from a different Archway build. The base checkout documents the Admin GraphQL API as missing. The report then marks every selection unsupported and the config sets `adminGraphql` to `null`. [Commerce coverage](parity/merchant-gaps.md)

The scan covers GraphQL files and static strings and templates in TypeScript. It resolves fragments in the same document or by a unique fragment name elsewhere in the app. Interpolated templates are reported as incomplete, and so is every operation that spreads a fragment from one. Operations assembled at runtime and topics passed through GraphQL variables need manual review. The scan skips hidden directories and dependency and build output.

Point your app's HTTP client at the URL in the generated `adminApi` entry. Set `ARCHWAY_ADMIN_TOKEN` in the app's environment to a key for the chosen shop. For REST admin requests, prepend the configured `Bearer ` prefix to the token and send it in the `Authorization` header. For a build with Admin GraphQL, use the configured `adminGraphql` URL and send the token in `X-Shopify-Access-Token`. The file stores the environment variable name. You can read and use the file without giving the adapter any credentials. [Shopify Admin GraphQL authentication](https://shopify.dev/docs/api/admin-graphql#authentication)

An unsupported item leaves the command's exit status at zero. A malformed config, an unreadable schema, or a failed write exits with status one. The command runs offline and leaves app source, Shopify configuration, and webhook registrations untouched.

Run the fixture checks against the catalogue and order apps in `fixtures/shopify-adapt`.

```sh
node --test scripts/shopify-adapt.test.ts
```
