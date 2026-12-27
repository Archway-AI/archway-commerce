# Merchant metaobjects in the Admin GraphQL API

The [Admin GraphQL endpoint](admin-graphql.md) serves merchant-owned metaobjects and their definitions for API version `2026-10`. Apps use `read_metaobjects` and `write_metaobjects` for entries. Definition access has separate `read_metaobject_definitions` and `write_metaobject_definitions` scopes. Each write scope includes the corresponding read scope.

## Reading entries

Use `metaobject(id:)`, `metaobjectByHandle(handle:)`, or `metaobjects(type:)`. Definitions have matching `metaobjectDefinition(id:)`, `metaobjectDefinitionByType(type:)`, and `metaobjectDefinitions` queries. Both resources support `node(id:)`. Admin reads include drafts. The Storefront API still checks publication status and storefront access.

```graphql
query Cards($after: String) {
  metaobjects(type: "card", sortKey: "updated_at", reverse: true, first: 25, after: $after) {
    nodes {
      id
      handle
      label: field(key: "label") { value }
      values
    }
    pageInfo { hasNextPage endCursor }
  }
}
```

Entry lists use PostgreSQL cursor pagination. Sort by `id`, `type`, `updated_at`, or `display_name`. Search supports ID and timestamp comparisons, handle and display name matching, and plain text. The engine does not index custom `fields.*` filters.

## Writing entries and definitions

- `metaobjectCreate`, `metaobjectUpdate`, `metaobjectUpsert`, and `metaobjectDelete` use the existing content governance actions. Send the same `Idempotency-Key` for retries of the same operation. A pending approval returns `PENDING_APPROVAL` and the request ID.
- Supply `fields` for per-key patches. Supply [`values` for full replacement](https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/MetaobjectUpdateInput). Omitted keys are cleared. Validation still applies to required fields and reference targets. For [upserts](https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/metaobjectUpsert), send either the `metaobject` argument or the separate `values` argument. Rename an entry with `metaobjectUpdate`.
- `metaobjectDefinitionCreate` defaults storefront access to `NONE` and publishing capability to disabled. To store drafts, enable `capabilities.publishable.enabled` on the definition and set the entry's `capabilities.publishable.status` to `DRAFT`. Turning the capability off makes existing drafts active.
- `metaobjectDefinitionUpdate` supports adding fields and editing their metadata and validations. Field deletion and changing an existing field's type are unsupported. `metaobjectDefinitionDelete` requires an empty definition.
- App-reserved types are unavailable because the merchant definition store has no app ownership record. Shopify standard definitions and Archway landing page sections are read-only through these operations. Use the sections workflow for publishing changes.
