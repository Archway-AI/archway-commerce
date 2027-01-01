# Run the Archway store operator

The Eve operator serves one shop over the default HTTP API. It reads store data and requests changes through the Archway MCP server. Use Node 26 and pnpm. From the repository root, install the engine, MCP and operator packages.

```sh
pnpm install --frozen-lockfile
```

## Connect a shop

1. Start a migrated, seeded Commerce engine with its own environment. Set `DATABASE_URL` to its local database, `ARCHWAY_GOVERNANCE=standalone`, and `PORT=4739`. Run `node src/server.ts` from the repository root. See the [engine runbook](RUNBOOK.md) for shop and payment setup.
2. Set `ARCHWAY_ORG_ID` to the shop's UUID for the key commands and MCP server. Choose the existing human principal the operator will act for. Run `node scripts/gov-keys.ts list --org "$ARCHWAY_ORG_ID"` to find the person's key ID. To create an agent key, run the command below in a shell with database access. Capture its one-time value with tracing off. Supply the captured key only to the MCP process.

   ```sh
   set +x
   ARCHWAY_AGENT_KEY=$(node scripts/gov-keys.ts create --org "$ARCHWAY_ORG_ID" \
     --kind agent --on-behalf-of "$PERSON_KEY_ID" --display "Store operator" \
     --expires-in-days 30 | awk '$1 == "key" { print $2 }')
   test -n "$ARCHWAY_AGENT_KEY" && export ARCHWAY_AGENT_KEY
   ```

3. Generate a separate random bearer for the MCP listener in your secret manager. Inject it as `ARCHWAY_MCP_TOKEN` into both the MCP and Eve processes. Start the MCP with its agent key, the token, and `ARCHWAY_ORG_ID` set to the shop's UUID.

   ```sh
   ARCHWAY_API_URL=http://127.0.0.1:4739 node packages/mcp/src/cli.ts --http --port 4740 --toolsets core,catalog
   ```

   Without `--toolsets`, the MCP lists every tool, about 360. `core` keeps fewer than 45 tools for catalog, inventory, orders, customers, metrics and approvals, which is the right default for day-to-day agents in Claude, Cursor and OpenAI clients. The operator's low-stock skill also calls `cm_inventory_receive_incoming` from the `catalog` toolset, so add `catalog` here. See [MCP toolsets](../packages/mcp/README.md#toolsets).

4. In a separate environment for Eve, set `ARCHWAY_MCP_URL=http://127.0.0.1:4740/mcp` and `ARCHWAY_MCP_TOKEN`. The operator uses a gateway model for normal conversations. Provide an authorized model credential such as `AI_GATEWAY_API_KEY` only when starting a model-backed session. The deterministic evals below supply their own model.

   ```sh
   cd apps/operator
   pnpm dev --port 4839
   ```

5. Check `GET http://127.0.0.1:4839/eve/v1/health`. To start a conversation, POST `{"message":"What needs my approval?"}` to `/eve/v1/session`. Read `/eve/v1/session/{sessionId}/stream` for the reply or an approval request. Eve admits local development callers on loopback.

## Decide a write

Eve pauses each write before sending it to MCP. Its policy skips the prompt only when the configured MCP server marks the tool `readOnlyHint: true`. Review the named tool and its exact arguments. To answer on the HTTP API, POST `{"answers":[{"interactionId":"<id from stream>","optionId":"approve"}]}` to `/eve/v1/session/{sessionId}`. Use the denial option offered by the interaction to stop the proposal there.

After Eve approval, MCP sends the write to the engine using the shop-scoped agent key. Shop policy at level 0 refuses the request. Level 1 requires a person to decide. Levels 2 and 3 can apply it immediately. MCP requires a human hold for a refund. In standalone mode the engine honors the hold even when the amount would normally run immediately. In Base mode configure a human approval policy for refunds, or the engine refuses the request.

For an engine hold, open the Archway admin Approvals page and use your own eligible owner or staff identity. A two-person rule also excludes the person the agent represents. The operator can check the request with `commerce_approval_status`. The engine receipt identifies its append-only audit history. A denial in Eve never reaches the engine and has no engine receipt.

## Read the morning briefing

At 08:00 UTC, the schedule requests the preceding complete UTC day. It reports orders placed, net revenue, successful refunds and retained failed webhook deliveries created in that interval. The failure count covers exhausted retries on current subscriptions. Deleting a subscription removes its delivery history. Low stock and pending approvals are current snapshots. Low stock counts inventory-item and location pairs at or below their shop-defined threshold.

The scheduled session stores its reply in the Eve stream. In development, POST to `/eve/v1/dev/schedules/daily-briefing` to start a run and get the session ID. The dev server runs schedules on demand. The built Node server and Vercel run them on their cron cadence.

## Run the deterministic evals

Set local database credentials in the environment. The runner uses the local `commerce_operator_eval` database on `127.0.0.1:5432` and starts test services on engine port 4739 and MCP port 4740. Stop manual servers on these ports before running it. The test project copies the shipped agent and replaces its model with Eve's `mockModel`. The engine uses its Stripe test adapter. Model-provider credentials are unnecessary.

```sh
cd apps/operator
pnpm typecheck
pnpm eval
```

## Deploy later

Make the MCP reachable over HTTPS. Configure its host allowlist and give each shop its own MCP endpoint, agent key, token and Eve deployment. Set the MCP URL, bearer and model credential in the deployment environment. The default channel accepts trusted Vercel OIDC callers. To admit merchant users, configure a verified route authenticator that grants access to this shop and protects session continuation and approval responses. Sharing one deployment among shops requires outbound credentials selected from the verified tenant identity.

For a self-hosted Node process, run `pnpm build`, then `pnpm exec eve start` behind your authenticated HTTPS endpoint. For Vercel, choose `apps/operator` as the application root, link the intended project with `pnpm exec eve link` and deploy with `pnpm exec eve deploy`. See [Eve's deployment guide](https://github.com/vercel/eve/blob/main/docs/guides/deployment/vercel.mdx) and [tenant authentication guide](https://github.com/vercel/eve/blob/main/docs/patterns/multi-tenant-auth.md).
