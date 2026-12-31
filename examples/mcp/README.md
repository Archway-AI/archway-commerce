# MCP client configs

Ready-to-paste configs for the operator MCP server in `packages/mcp`. Each one starts it over stdio with `--toolsets core`, which lists fewer than 45 tools for catalog, inventory, orders, customers, metrics and approvals and keeps you under the tool caps of Cursor (40 to 80) and OpenAI's agents (128).

| File | Client | Where it goes |
| --- | --- | --- |
| `claude_desktop_config.json` | Claude Desktop | macOS: `~/Library/Application Support/Claude/claude_desktop_config.json` |
| `cursor-mcp.json` | Cursor | `~/.cursor/mcp.json` or the project's `.cursor/mcp.json` |
| `vscode-mcp.json` | VS Code | The project's `.vscode/mcp.json`. VS Code prompts for the agent key and stores it securely. |

Claude Code takes the same settings on its command line:

```sh
claude mcp add archway-commerce \
  --env ARCHWAY_API_URL=http://127.0.0.1:4318 \
  --env ARCHWAY_ORG_ID=<org-uuid> \
  --env ARCHWAY_AGENT_KEY=<cmk_...> \
  -- node /path/to/archway-commerce/packages/mcp/src/cli.ts --toolsets core
```

## Make the agent key

Replace `/path/to/archway-commerce` with your checkout's absolute path and `<org-uuid>` with your shop's id. Then create the key in two steps from the repository root, with database access:

1. Create the person the agent acts for. Note the `id` it prints.

   ```sh
   node --env-file=.env scripts/gov-keys.ts create --org "$ARCHWAY_ORG_ID" --kind person --role owner --display "Store Owner"
   ```

2. Create the agent key for that person. Put the `key` it prints in the config as `ARCHWAY_AGENT_KEY`. It is shown only once.

   ```sh
   node --env-file=.env scripts/gov-keys.ts create --org "$ARCHWAY_ORG_ID" --kind agent --on-behalf-of <person key id> --display "Shop agent" --expires-in-days 30
   ```

Check the setup before you open the client. The command prints the tool count and exits `0`:

```sh
ARCHWAY_API_URL=http://127.0.0.1:4318 ARCHWAY_ORG_ID=<org-uuid> ARCHWAY_AGENT_KEY=<cmk_...> \
  node packages/mcp/src/cli.ts --check --toolsets core
```

Drop `--toolsets core` for every tool, combine toolsets (`--toolsets catalog,orders`), or add `--read-only`. See [packages/mcp/README.md](../../packages/mcp/README.md#toolsets).
