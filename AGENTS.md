# Local checks

```sh
pnpm check:guardrails
pnpm typecheck
pnpm --filter @archway-ai/commerce-admin test
```

## Rule enforcement table

| Rule | Level | Command |
| --- | --- | --- |
| Migration numbers above the PR base | 2 | `node scripts/check-migration-order.ts "$base"` |
| Lock safety and expand-contract | 2 | `pnpm check:guardrails` |
| Revoke PUBLIC on SECURITY DEFINER functions after 0856 | 2 | `pnpm check:guardrails` |
| List every `cm_preorg_*` function in both activation scripts | 2 | `pnpm check:guardrails` |
| Classify `process.env` reads in SHOP_ENV or DEPLOYMENT_ENV and use `shopSettings(orgId)` for shop values | 1 and 2 | `pnpm check:guardrails` |
| Reject raw origins from `req.url` and imports of `.test.ts` files | 2 | `pnpm check:guardrails` |
| Keep money arithmetic within the baseline | 2 | `pnpm check:guardrails` |
| OSS hygiene and hashed private token blocklist | 2 | `pnpm check:guardrails` |
| Scan PR commits with gitleaks | 2 | `bash .github/scripts/run-gitleaks.sh` |
| Check the clean export with gitleaks | 2 | `pnpm check:cleanroom --require-gitleaks` |
| Fail closed on unknown CI scope or missing job results | 3 | `node --test .github/scripts/ci-scope.test.ts` |
| Match committed Wasm bytes to Rust builds | 3 | `node --test src/pricing/engine.test.ts src/functions/host-wasm.test.ts` |
| Use defined `@archwayai/ui` tokens and the shared menu: `<Page>` gives the title bar its title, and no page draws an `h1` or a menu | 3 | `pnpm --filter @archway-ai/commerce-admin test` |
| Exceptions for `raw-request-origin` or `migration-safety` only | 2 | `pnpm check:guardrails` |

```
// guardrail-allow(raw-request-origin): <reason> expires=YYYY-MM-DD approved=<name>
-- guardrail-allow(migration-safety): <reason> expires=YYYY-MM-DD approved=<name>
```

## Test doubles

Match each external SDK or webhook's wire contract and call order in every state. `FakeStripe` must reject `updateShippingAddress()` while the page has a mounted Address Element. App block provider doubles must send signed, timestamped headers.

## Design

[DESIGN.md](DESIGN.md) says how Commerce uses the shared Archway frame, sign-in and design rules. Read it before you change a screen.
