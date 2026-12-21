# Local checks

```sh
pnpm check:guardrails
pnpm --filter @archway-ai/commerce-admin test
```

## Test doubles

Test doubles for external SDKs and partner webhooks must enforce the real wire contracts and call order for each state. `FakeStripe` must reject `updateShippingAddress()` while the page has a mounted Address Element. App block provider doubles must send signed, timestamped headers.
