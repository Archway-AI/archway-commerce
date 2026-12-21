# Archway Commerce routes

| Feature guide | Routes and checks |
|---|---|
| [Storefront GraphQL API](storefront-graphql.md) | Test catalog queries, search, and cart mutations with `POST /api/2026-10/graphql.json`. |
| [Cart and hosted checkout](cart-and-checkout.md) | Create a checkout and check `GET /checkouts/cn/:token`, its assets, the thank-you page, and order status. |
| [Admin Governance API](admin-governance-api.md) | Check staff and agent access, governed writes, approvals, and idempotency under `/admin/v1/orgs/:orgId/...`. |
| [Webhooks and invariants](webhooks-and-invariants.md) | Test signed Stripe webhooks and outbox delivery. Check money and stock invariants without changing data. |
