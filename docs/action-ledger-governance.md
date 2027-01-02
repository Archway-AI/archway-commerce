# Action Ledger governance (`war_v1`)

Archway Commerce runs in `standalone` governance mode by default. Set `ARCHWAY_GOVERNANCE=action_ledger` to connect a deployment to Archway Action Ledger for centralized policy evaluation, UTC daily spend caps, instant kill switches, human-only Cockpit and Slack approvals, signed single-use `war_v1` execution warrants, and hash-chained audit receipts.

Commerce keeps its own PostgreSQL database, provider credentials, and executors (`executor: "commerce"`). Action Ledger decides whether an action is allowed and issues a signed `war_v1` warrant; Commerce executes the action and reports the outcome.

## Standalone vs Action Ledger

| Behavior | `standalone` (default) | `action_ledger` |
| --- | --- | --- |
| Policy and approval authority | Local `src/governance/policy.ts` and `base.cm__gov_policy` | Remote Action Ledger (`POST /v1/actions`) |
| Human approvals | Local `/approvals/:id/approve` and `/reject` | Action Ledger Cockpit or Slack, refreshed via `GET /approvals/:id` |
| Warrant verification | Not used | Required `war_v1` claim and expiry check plus optional offline HMAC-SHA256 signature verification with rotation keys |
| Execution | Commerce executors | Commerce executors after live warrant verification |
| Shared `ARCHWAY_ADMIN_TOKEN` writes | Optional (`ARCHWAY_ADMIN_TOKEN_WRITES=1`) | Refused (`403 shared_token_refused`) |
| Agent owner-only requests | Held for local shop owner approval | Refused (`403 owner_only`); submit directly with a shop owner key |
| Decider outage | N/A | Fail closed (`503 decider_unavailable`), never falls back to `standalone` |

## Environment variables

The engine validates governance settings once at startup (`src/governance/runtime.ts`) and logs a `governance.mode` event without logging secrets.

| Variable | Required | Description |
| --- | --- | --- |
| `ARCHWAY_GOVERNANCE` | Yes (`action_ledger`) | `standalone` (default), `action_ledger`, or legacy `base`. Unknown values stop startup. |
| `ACTION_LEDGER_URL` | Yes | Action Ledger HTTP or HTTPS origin (for example `https://ledger.archwayai.com`). |
| `ACTION_LEDGER_API_KEY` | Yes | Action Ledger agent key (`al_...`) with `actions:read` and `actions:write` scopes. |
| `ACTION_LEDGER_WARRANT_SECRET` | Recommended | Active HMAC-SHA256 signing secret (at least 32 UTF-8 bytes) for offline `war_v1` signature verification. |
| `ACTION_LEDGER_WARRANT_PREVIOUS_SECRETS` | Optional | Comma-separated previous HMAC-SHA256 secrets accepted during key rotation (each at least 32 UTF-8 bytes). Requires `ACTION_LEDGER_WARRANT_SECRET`. |
| `ACTION_LEDGER_TIMEOUT_MS` | Optional | Total per-operation timeout budget in milliseconds (`100` to `120000`, default `5000`). |

## Offline `war_v1` verification and key rotation

Commerce always requires a non-empty `war_v1` warrant on every approved response and checks its claims (`orgId`, `agentId`, `actionId`, `action`), expiry, and domain-separated RFC 8785 digest `sha256("action_ledger.action_payload.v1" || 0x00 || canonicalJson({ action, target, input, amountCents, currency }))`. When `ACTION_LEDGER_WARRANT_SECRET` is configured, Commerce also checks the HMAC-SHA256 signature offline in constant time against `ACTION_LEDGER_WARRANT_SECRET` and then each entry in `ACTION_LEDGER_WARRANT_PREVIOUS_SECRETS`. Missing, tampered, expired, cross-org, cross-agent, wrong-action, or mismatched-digest warrants fail closed with HTTP `403`.

Money-moving actions (`movesMoney: true`) resolve their minor-unit amount and ISO-4217 currency before calling Action Ledger so spend caps evaluate exact monetary values, and fail closed with `403 money_amount_unavailable` if either value cannot be established (including `cm.order.collect_balance` without an explicit `scheduleId`).

To rotate warrant signing keys with zero downtime:

1. Copy the current `ACTION_LEDGER_WARRANT_SECRET` into `ACTION_LEDGER_WARRANT_PREVIOUS_SECRETS` and set the new active key in `ACTION_LEDGER_WARRANT_SECRET` on Commerce.
2. Deploy Commerce so it accepts both active and previous keys.
3. Rotate the signing key on Action Ledger.
4. After the maximum warrant TTL has elapsed, remove the retired key from `ACTION_LEDGER_WARRANT_PREVIOUS_SECRETS`.

## Pending approvals, crash recovery, and `outcome_unknown`

### Pending approvals and revalidation

When Action Ledger returns `202 pending_approval`, Commerce records a local `pending` request referencing the Action Ledger action ID. Local `POST /approvals/:id/approve` and `POST /approvals/:id/reject` fail closed with `403 decided_in_action_ledger` because human approval authentication belongs to Action Ledger Cockpit and Slack. Calling `GET /approvals/:id` or `POST /approvals/:id/execute` polls `GET /v1/actions/:id`, verifies the issued `war_v1` warrant, and moves the request to `approved`, `rejected`, or `expired`. Runnable unclaimed approvals perform a live `GET /v1/actions/:id` revalidation before execution so revoked/denied actions, expired warrants, or pre-existing standalone requests cannot execute without active Action Ledger authorization.

### Fail-closed outages

Network errors, timeouts, `401`, `429`, `5xx`, or non-JSON responses fail closed with `503 decider_unavailable`. Commerce never falls back to `standalone` rules.

### Durable outcome reporting

After execution, Commerce calls `POST /v1/actions/:id/complete` with the `war_v1` warrant and the outcome (`succeeded`, `failed`, or `unknown`) within one shared `ACTION_LEDGER_TIMEOUT_MS` deadline. If Action Ledger is transiently unreachable, the outcome stays queued in `cm__gov_outcome_outbox` and `/internal/governance/deliver-outcomes` retries it with exponential backoff. If the Commerce process restarts before delivery, `deliverOutcomes()` looks up `GET /v1/actions/:id` to recover a live warrant; if the single-use warrant already expired or was consumed by an earlier `outcome_unknown` report, Commerce records the final outcome through `POST /v1/actions/:id/outcome`.

### `outcome_unknown`

If a downstream provider times out and Commerce cannot tell whether the effect occurred, Commerce records `outcome_unknown` locally, releases the execution claim, and reports `outcome: "unknown"` to Action Ledger so the action is never misclassified as `failed`. If a retry of the same `Idempotency-Key` later finishes with a final result, Commerce reports that final status via `POST /v1/actions/:id/outcome`.
