# ACP conformance fixtures (2026-04-17)

Each file in `fixtures/` tests one part of the Agentic Commerce Protocol against a running server (`conformance/acp/run.ts`) and in-process (`src/acp/acp.test.ts`).

Sources: `github.com/agentic-commerce-protocol/agentic-commerce-protocol` (`spec/2026-04-17/openapi/openapi.agentic_checkout.yaml`, `openapi.delegate_payment.yaml`, `json-schema/schema.agentic_checkout.json`, `json-schema/schema.feed.json`).

`expect` uses the same subset matcher as `conformance/ucp/` (`<string>`, `<int>`, `<bool>`, `<array>`, `<object>`, `<url>`). `{{variant}}`, `{{session}}`, `{{token}}`, `{{total}}`, `{{merchantId}}` are interpolated from earlier steps.

Run against a live server:
```
ACP_URL=http://127.0.0.1:4738 STOREFRONT_TOKEN=prototype-not-a-secret node conformance/acp/run.ts
```
