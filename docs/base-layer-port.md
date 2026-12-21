# Base Layer governance port (optional)

Archway Commerce runs in standalone mode by default. Standalone mode is the supported default for self-hosted deployments.

Every governed admin write passes through the `Governance` port in `src/governance/port.ts`. Cart, checkout, and inbound webhook routes do not use this port. The port ships two adapters.

- `standalone` (default). Commerce decides each action locally using `src/governance/policy.ts` and any per-shop policy overrides stored in `base.cm__gov_policy`.
- `base` (optional). Commerce delegates governance decisions over HTTP (`src/governance/base.ts`) for operators who also run Archway Base Layer.

## Environment settings

The engine reads the governance mode once at startup (`src/governance/runtime.ts`) and logs a `governance.mode` event.

| Variable | Required in `base` mode | Behavior |
| --- | --- | --- |
| `ARCHWAY_GOVERNANCE` | Yes (`base`) | Sets the adapter to `standalone` (default when unset or empty) or `base`. Any other value stops startup. |
| `BASE_API_URL` | Yes | Base Layer HTTP origin. Must parse as a valid URL. |
| `BASE_AGENT_KEY` | Yes | Agent credential Commerce sends to Base Layer. |

When `ARCHWAY_GOVERNANCE=base` is set without both `BASE_API_URL` and `BASE_AGENT_KEY`, the server refuses to start. It never falls back silently to standalone decisions.

## Runtime behavior in `base` mode

Enabling `base` mode changes four operational behaviors compared to `standalone`. The HTTP status and code pairs below describe the Admin REST API. Admin GraphQL answers with HTTP `200` and reports the same refusals and Base handoffs as `userErrors` in the mutation payload (see [Admin GraphQL](admin-graphql.md)), so a GraphQL client must read `userErrors`, not only the HTTP status.

- Governed writes fail closed with HTTP `503` (`decider_unavailable`) if Base Layer cannot answer.
- The shared `ARCHWAY_ADMIN_TOKEN` is refused on governed writes, approvals, and executions with HTTP `403` (`shared_token_refused`). Read endpoints continue to accept it.
- Money-moving actions such as refunds are delegated to Base Layer rather than executed by Commerce (`409` `executed_by_base`).
- Completed non-money action outcomes are queued in the durable outcome outbox and delivered by the scheduled endpoint `/internal/governance/deliver-outcomes`. Automated module outbox delivery (`/internal/cron/deliver-modules`) skips deliveries in `base` mode.

## Current scope

Base Layer itself is a separate product and is not part of this repository. Tests in this repository exercise the `base` adapter against an in-process stand-in (`src/governance/fake-base.ts`). Unless you operate a Base Layer deployment, leave `ARCHWAY_GOVERNANCE` unset or set to `standalone`.
