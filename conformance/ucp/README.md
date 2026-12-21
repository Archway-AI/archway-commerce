# UCP conformance fixtures (2026-08-25)

Each file in `fixtures/` is one request and the shape its answer must have. The requests and answers follow the examples on the pages the sprint
brief names: shopify.dev/docs/agents/catalog/storefront-catalog, .../carts-and-checkout/cart-mcp, .../checkout-mcp, the retirement note on
shopify.dev/docs/apps/build/storefront-mcp, and the UCP specification at ucp.dev/2026-08-25/specification/shopping/{catalog,cart}.

**What these are, and are not.** The fetch tool the lane had summarises long pages and caps quotations, so the example bodies could not be copied byte for byte.
The fixtures are written from the field lists, types, ids and codes the pages state (the field names, which fields are required, `amount` as an integer in minor
units, `has_next_page` and `cursor`, `messages` with `not_found` info for unmatched ids, `ucp.status: "error"` for failures). Each fixture's `source` names the page
its shape comes from. When someone with the pages open pastes the verbatim examples in, only the `expect` side needs to change.

`expect` is a subset match: every key written must be in the answer with that value. A string `"<string>"`, `"<int>"`, `"<bool>"`, `"<array>"`, `"<object>"` matches any
value of that type; `"<url>"` any https or http URL. `{{variant}}`, `{{product}}`, `{{cart}}` in a request are filled from earlier answers.
`"$absent": ["a", "b"]` lists keys that must not be present.

`run.ts` replays them against a running server (`UCP_URL`, default http://127.0.0.1:4714; `UCP_QUERY` is a word that finds a product, default `hoodie`),
and `src/ucp/ucp.test.ts` replays the same files in-process on a fresh database.
