# MCP client configs

Ready-to-paste configs for the operator MCP server in `packages/mcp`. Each one starts it over stdio with `--toolsets core`. The full server lists about 360 tools. `core` lists fewer than 45 for catalog, inventory, orders, customers, metrics and approvals, which keeps you under the tool caps of Cursor (40 to 80) and OpenAI's agents (128).

## Fastest path

```sh
pnpm install --frozen-lockfile
./scripts/quickstart.sh --mcp
```

`pnpm install` adds `@modelcontextprotocol/sdk`, which the MCP server imports. The quickstart boots the Docker Compose stack, mints a 30-day agent key for the demo owner and prints a filled-in `claude mcp add` command and a Cursor and Claude Desktop JSON block. Paste one and you are done.

## Config files

| File | Client | Where it goes |
| --- | --- | --- |
| `claude_desktop_config.json` | Claude Desktop | macOS: `~/Library/Application Support/Claude/claude_desktop_config.json` |
| `cursor-mcp.json` | Cursor | `~/.cursor/mcp.json` or the project's `.cursor/mcp.json` |
| `vscode-mcp.json` | VS Code | The project's `.vscode/mcp.json`. VS Code prompts for the agent key and stores it securely. |

Replace `/path/to/archway-commerce` with your checkout's absolute path and `<org-uuid>` with your shop's ID. The quickstart demo shop is `00000000-0000-4000-8000-000000000001`, the value of `ARCHWAY_ADMIN_TOKEN_ORG` in `.env`.

Claude Code takes the same settings on its command line:

```sh
claude mcp add archway-commerce \
  --env ARCHWAY_API_URL=http://127.0.0.1:4318 \
  --env ARCHWAY_ORG_ID=00000000-0000-4000-8000-000000000001 \
  --env ARCHWAY_AGENT_KEY=<cmk_...> \
  -- node /path/to/archway-commerce/packages/mcp/src/cli.ts --toolsets core
```

## Make the agent key by hand

An agent key acts for a person. Set the shop ID once, then create both keys from the repository root.

```sh
ARCHWAY_ORG_ID=00000000-0000-4000-8000-000000000001
```

On the Docker Compose stack, run `scripts/gov-keys.ts` inside the `app` container:

1. Create the person the agent acts for. Note the `id` it prints. To reuse an existing person, find their key ID with `docker compose exec -T app node scripts/gov-keys.ts list --org "$ARCHWAY_ORG_ID"`.

   ```sh
   docker compose exec -T app node scripts/gov-keys.ts create --org "$ARCHWAY_ORG_ID" --kind person --role owner --display "Store Owner"
   ```

2. Create the agent key for that person. Put the `key` it prints in the config as `ARCHWAY_AGENT_KEY`. It is shown only once.

   ```sh
   docker compose exec -T app node scripts/gov-keys.ts create --org "$ARCHWAY_ORG_ID" --kind agent --on-behalf-of <person key id> --display "Shop agent" --expires-in-days 30
   ```

For an engine that runs on the host with `DATABASE_URL` in `.env`, replace `docker compose exec -T app node` with `node --env-file=.env` in both commands.

## Check the setup

Check the config before you open the client. The command prints the tool count and exits `0`:

```sh
ARCHWAY_API_URL=http://127.0.0.1:4318 ARCHWAY_ORG_ID="$ARCHWAY_ORG_ID" ARCHWAY_AGENT_KEY=<cmk_...> \
  node packages/mcp/src/cli.ts --check --toolsets core
```

Drop `--toolsets core` for every tool, combine toolsets (`--toolsets catalog,orders`), or add `--read-only`. See [packages/mcp/README.md](../../packages/mcp/README.md#toolsets).
