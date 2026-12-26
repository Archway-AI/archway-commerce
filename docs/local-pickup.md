# Show pickup stock on the Storefront

The [2026-10 locations query](https://shopify.dev/docs/api/storefront/2026-10/queries/locations) lists pickup stores. [ProductVariant.storeAvailability](https://shopify.dev/docs/api/storefront/2026-10/objects/StoreAvailability) reports the stock and pickup estimate for each of those stores. A warehouse stays private by default. These reads do not reserve inventory or set checkout delivery options.

## Publish a pickup store

Use the merchant Admin API under `/admin/v1/orgs/{orgId}`. Create this definition once with `POST /metafield-definitions`.

```json
{
  "ownerType": "LOCATION",
  "namespace": "storefront",
  "key": "pickup_time",
  "name": "Pickup time",
  "type": "single_line_text_field",
  "storefrontAccess": true
}
```

Set the following metafields on an active location with `PATCH /locations/{id}`. Review its postal address before publishing. The first flag also makes the address public through [UCP](ucp.md). The second field opts the store into public pickup estimates and quantities. Coordinates are optional.

```json
{
  "metafields": [
    { "namespace": "ucp", "key": "public", "type": "boolean", "value": "true" },
    { "namespace": "storefront", "key": "pickup_time", "type": "single_line_text_field", "value": "Usually ready in 2 hours" },
    { "namespace": "ucp", "key": "geo", "type": "json", "value": "{\"latitude\":45.42,\"longitude\":-75.69}" }
  ]
}
```

Set `ucp.public` to `false` to hide the store on both surfaces. Removing its pickup estimate leaves the UCP listing in place. Revoking storefront access on the definition withdraws pickup listings shop-wide. Location phone numbers stay private. Addresses use province codes and omit full province names.

## Verify the storefront

Send this query to `/api/2026-10/graphql.json` with a published physical product handle.

```graphql
query Pickup($handle: String!, $near: GeoCoordinateInput!) {
  locations(first: 10, sortKey: DISTANCE, near: $near) {
    nodes { id name address { formatted } }
    pageInfo { hasNextPage endCursor }
  }
  product(handle: $handle) {
    variants(first: 5) {
      nodes {
        title
        storeAvailability(first: 10, near: $near) {
          nodes { available quantityAvailable pickUpTime location { id name } }
        }
      }
    }
  }
}
```

Without coordinates, variant results sort by city and store name. A store can offer pickup without shipping online orders. Each location reports its own sellable stock after commitments and reservations. Fixed bundles require the components at one store. Untracked or oversellable items can be available at zero. A digital variant returns no pickup locations. No lead time or availability is inferred from incoming transfers. Archway does not currently model automatic pickup transfer routes.
