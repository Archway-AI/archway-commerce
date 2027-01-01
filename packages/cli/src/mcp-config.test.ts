import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { mcpConfig } from "./mcp-config.ts";
import type { McpConfigOptions } from "./mcp-config.ts";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const entry = `${repoRoot}/packages/mcp/src/cli.ts`;
const ORG = "00000000-0000-4000-8000-000000000001";
const ORG2 = "11111111-2222-4333-8444-555555555555";
const run = (args: string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [cli, "mcp", "config", ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", ...env } });
const base: McpConfigOptions = { apiUrl: "http://127.0.0.1:4318", orgId: ORG, toolsets: "core", client: "all", repoRoot: "/srv/archway commerce", node: "/usr/local/bin/node" };

type Server = { command: string; args: string[]; env: Record<string, string> };
const server = (json: string) => (JSON.parse(json) as { mcpServers: Record<string, Server> }).mcpServers["archway-commerce"];

describe("archway mcp config", () => {
  test("the JSON for Cursor and Claude Desktop starts this checkout's MCP server with --toolsets core and a key placeholder", () => {
    for (const client of ["cursor", "claude-desktop"] as const) {
      assert.deepEqual(server(mcpConfig({ ...base, client })), {
        command: "/usr/local/bin/node",
        args: ["/srv/archway commerce/packages/mcp/src/cli.ts", "--toolsets", "core"],
        env: { ARCHWAY_API_URL: "http://127.0.0.1:4318", ARCHWAY_ORG_ID: ORG, ARCHWAY_AGENT_KEY: "$ARCHWAY_MCP_KEY" },
      });
    }
  });

  test("the claude mcp add command quotes paths with spaces and leaves the key for the shell to expand", () => {
    assert.equal(mcpConfig({ ...base, client: "claude-code", toolsets: "catalog, orders" }), [
      "claude mcp add archway-commerce \\",
      "  --env ARCHWAY_API_URL=http://127.0.0.1:4318 \\",
      `  --env ARCHWAY_ORG_ID=${ORG} \\`,
      '  --env "ARCHWAY_AGENT_KEY=$ARCHWAY_MCP_KEY" \\',
      "  -- /usr/local/bin/node '/srv/archway commerce/packages/mcp/src/cli.ts' --toolsets catalog,orders",
    ].join("\n"));
    assert.match(mcpConfig({ ...base, client: "claude-code", repoRoot: "/it's/here" }), /'\/it'\\''s\/here\/packages\/mcp\/src\/cli\.ts'/);
  });

  test("--client all prints every client under a heading, with the key and check instructions", () => {
    const out = mcpConfig(base);
    for (const heading of ["# Claude Code\nclaude mcp add", "# Cursor: ~/.cursor/mcp.json", "# Claude Desktop: ~/Library/Application Support/Claude/claude_desktop_config.json"]) assert.ok(out.includes(heading), heading);
    assert.match(out, /export ARCHWAY_MCP_KEY=<cmk_\.\.\.>/);
    assert.match(out, /--toolsets core --check$/m);
  });

  test("the URL and toolsets are held to the MCP server's own rules", () => {
    assert.throws(() => mcpConfig({ ...base, apiUrl: "http://commerce.example.com" }), /https \(plain http only to 127\.0\.0\.1 or localhost\)/);
    assert.doesNotThrow(() => mcpConfig({ ...base, apiUrl: "https://commerce.example.com" }));
    assert.doesNotThrow(() => mcpConfig({ ...base, apiUrl: "http://localhost:4318" }));
    assert.throws(() => mcpConfig({ ...base, toolsets: "core,bogus" }), /Unknown toolset bogus/);
  });

  test("the command points at the real entrypoint and defaults to the demo shop on 127.0.0.1:4318", () => {
    assert.ok(existsSync(entry));
    const out = run(["--client", "cursor"]);
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(server(out.stdout), {
      command: process.execPath, args: [entry, "--toolsets", "core"],
      env: { ARCHWAY_API_URL: "http://127.0.0.1:4318", ARCHWAY_ORG_ID: ORG, ARCHWAY_AGENT_KEY: "$ARCHWAY_MCP_KEY" },
    });
  });

  test("ARCHWAY_API_URL, ARCHWAY_ORG_ID and ARCHWAY_ADMIN_TOKEN_ORG fill the defaults; flags win", () => {
    const env = (args: string[], vars: Record<string, string>) => server(run(["--client", "claude-desktop", ...args], vars).stdout).env;
    assert.deepEqual(env([], { ARCHWAY_API_URL: "https://shop.example.com/", ARCHWAY_ADMIN_TOKEN_ORG: ORG2 }), { ARCHWAY_API_URL: "https://shop.example.com", ARCHWAY_ORG_ID: ORG2, ARCHWAY_AGENT_KEY: "$ARCHWAY_MCP_KEY" });
    assert.equal(env([], { ARCHWAY_ORG_ID: ORG, ARCHWAY_ADMIN_TOKEN_ORG: ORG2 }).ARCHWAY_ORG_ID, ORG);
    assert.deepEqual(env(["--api-url", "http://localhost:5000", "--org-id", ORG2.toUpperCase()], { ARCHWAY_API_URL: "https://shop.example.com", ARCHWAY_ORG_ID: ORG }), { ARCHWAY_API_URL: "http://localhost:5000", ARCHWAY_ORG_ID: ORG2, ARCHWAY_AGENT_KEY: "$ARCHWAY_MCP_KEY" });
  });

  test("bad flags exit 1 with the reason, --help prints the usage, and no secret from the environment is printed", () => {
    for (const [args, reason] of [[["--client", "vim"], /--client must be claude-code, cursor, claude-desktop, all/], [["--org-id", "nope"], /--org-id must be/], [["--api-url", "ftp://x"], /--api-url must be/], [["--toolsets", "nope"], /Unknown toolset nope/], [["--bogus"], /Usage: archway mcp config/]] as const) {
      const out = run([...args]);
      assert.equal(out.status, 1, args.join(" "));
      assert.match(out.stderr, new RegExp(`^archway mcp config: ${reason.source}`));
    }
    assert.match(run(["--help"]).stdout, /^Usage: archway mcp config \[--api-url <url>\] \[--org-id <uuid>\] \[--toolsets <csv>\] \[--client claude-code\|cursor\|claude-desktop\|all\]/);
    const key = `cmk_${"s".repeat(43)}`;
    const out = run([], { ARCHWAY_MCP_KEY: key, ARCHWAY_AGENT_KEY: key, ARCHWAY_OWNER_KEY: key });
    assert.equal(out.status, 0);
    assert.ok(!out.stdout.includes(key));
  });
});
