import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { DEFAULT_MCP_URL, mcpConfig } from "./mcp-config.ts";
import type { McpConfigOptions } from "./mcp-config.ts";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const entry = `${repoRoot}/packages/mcp/src/cli.ts`;
const ORG = "00000000-0000-4000-8000-000000000001";
const ORG2 = "11111111-2222-4333-8444-555555555555";
const run = (args: string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [cli, "mcp", "config", ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", ...env } });
const base: McpConfigOptions = { apiUrl: "http://127.0.0.1:4318", orgId: ORG, toolsets: "core", client: "all", repoRoot: "/srv/archway commerce", node: "/usr/local/bin/node" };

type StdioServer = { command: string; args: string[]; env: Record<string, string> };
type HttpServer = { type: "http"; url: string; headers?: Record<string, string> };
const server = (json: string) => (JSON.parse(json) as { mcpServers: Record<string, StdioServer> }).mcpServers["archway-commerce"];
const httpServer = (json: string) => (JSON.parse(json) as { mcpServers: Record<string, HttpServer> }).mcpServers["archway-commerce"];

describe("archway mcp config", () => {
  test("the JSON for Cursor and Claude Desktop starts this checkout's MCP server with --toolsets core and $ARCHWAY_AGENT_KEY placeholder", () => {
    for (const client of ["cursor", "claude-desktop"] as const) {
      assert.deepEqual(server(mcpConfig({ ...base, client })), {
        command: "/usr/local/bin/node",
        args: ["/srv/archway commerce/packages/mcp/src/cli.ts", "--toolsets", "core"],
        env: { ARCHWAY_API_URL: "http://127.0.0.1:4318", ARCHWAY_ORG_ID: ORG, ARCHWAY_AGENT_KEY: "$ARCHWAY_AGENT_KEY" },
      });
    }
  });

  test("the claude mcp add command quotes paths with spaces and leaves $ARCHWAY_AGENT_KEY for the shell to expand", () => {
    assert.equal(mcpConfig({ ...base, client: "claude-code", toolsets: "catalog, orders" }), [
      "claude mcp add archway-commerce \\",
      "  --env ARCHWAY_API_URL=http://127.0.0.1:4318 \\",
      `  --env ARCHWAY_ORG_ID=${ORG} \\`,
      '  --env "ARCHWAY_AGENT_KEY=$ARCHWAY_AGENT_KEY" \\',
      "  -- /usr/local/bin/node '/srv/archway commerce/packages/mcp/src/cli.ts' --toolsets catalog,orders",
    ].join("\n"));
    assert.match(mcpConfig({ ...base, client: "claude-code", repoRoot: "/it's/here" }), /'\/it'\\''s\/here\/packages\/mcp\/src\/cli\.ts'/);
  });

  test("--client all prints every client under a heading, uses ARCHWAY_AGENT_KEY, and reminds JSON users about literal keys", () => {
    const out = mcpConfig(base);
    for (const heading of ["# Claude Code\nclaude mcp add", "# Cursor: ~/.cursor/mcp.json", "# Claude Desktop: ~/Library/Application Support/Claude/claude_desktop_config.json"]) assert.ok(out.includes(heading), heading);
    assert.match(out, /export ARCHWAY_AGENT_KEY="cmk_\.\.\."/);
    assert.match(out, /JSON configs do NOT expand shell variables/);
    assert.match(out, /--toolsets core --check$/m);
    assert.doesNotMatch(out, /ARCHWAY_MCP_KEY|<cmk_/);
  });

  test("--transport http emits Streamable HTTP configs for loopback and remote HTTPS endpoints", () => {
    assert.equal(DEFAULT_MCP_URL, "http://127.0.0.1:4715/mcp");
    assert.equal(
      mcpConfig({ ...base, client: "claude-code", transport: "http" }),
      "claude mcp add --transport http archway-commerce http://127.0.0.1:4715/mcp",
    );
    for (const client of ["cursor", "claude-desktop"] as const) {
      assert.deepEqual(httpServer(mcpConfig({ ...base, client, transport: "http" })), {
        type: "http",
        url: "http://127.0.0.1:4715/mcp",
      });
    }

    const remoteUrl = "https://mcp.example.com/mcp";
    assert.equal(
      mcpConfig({ ...base, client: "claude-code", mcpUrl: remoteUrl }),
      [
        "claude mcp add --transport http archway-commerce \\",
        '  --header "Authorization: Bearer $ARCHWAY_MCP_TOKEN" \\',
        "  https://mcp.example.com/mcp",
      ].join("\n"),
    );
    assert.deepEqual(httpServer(mcpConfig({ ...base, client: "cursor", transport: "http", mcpUrl: `${remoteUrl}/` })), {
      type: "http",
      url: remoteUrl,
      headers: { Authorization: "Bearer $ARCHWAY_MCP_TOKEN" },
    });

    const httpAll = mcpConfig({ ...base, client: "all", transport: "http" });
    assert.match(httpAll, /Transport: Streamable HTTP \(http:\/\/127\.0\.0\.1:4715\/mcp\)/);
    assert.match(httpAll, /--http --port 4715/);
    assert.match(httpAll, /claude mcp add --transport http archway-commerce/);
    assert.match(httpAll, /"type": "http"/);

    const httpCustomPort = mcpConfig({ ...base, client: "all", transport: "http", mcpUrl: "http://127.0.0.1:5000/mcp" });
    assert.match(httpCustomPort, /--http --port 5000/);
    assert.match(httpCustomPort, /curl -sf http:\/\/127\.0\.0\.1:5000\/health/);

    assert.throws(() => mcpConfig({ ...base, transport: "http", mcpUrl: "http://mcp.example.com/mcp" }), /--mcp-url must be https/);
    assert.throws(() => mcpConfig({ ...base, transport: "stdio", mcpUrl: DEFAULT_MCP_URL }), /--mcp-url can only be used with --transport http/);
  });

  test("the URL and toolsets are held to the MCP server's own rules", () => {
    assert.throws(() => mcpConfig({ ...base, apiUrl: "http://commerce.example.com" }), /https \(plain http only to 127\.0\.0\.1 or localhost\)/);
    assert.doesNotThrow(() => mcpConfig({ ...base, apiUrl: "https://commerce.example.com" }));
    assert.doesNotThrow(() => mcpConfig({ ...base, apiUrl: "http://localhost:4318" }));
    assert.throws(() => mcpConfig({ ...base, toolsets: "core,bogus" }), /Unknown toolset bogus/);
  });

  test("the command points at the real entrypoint, defaults to demo shop, and warns on stderr about JSON variable expansion without corrupting stdout JSON", () => {
    assert.ok(existsSync(entry));
    const out = run(["--client", "cursor"]);
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(server(out.stdout), {
      command: process.execPath, args: [entry, "--toolsets", "core"],
      env: { ARCHWAY_API_URL: "http://127.0.0.1:4318", ARCHWAY_ORG_ID: ORG, ARCHWAY_AGENT_KEY: "$ARCHWAY_AGENT_KEY" },
    });
    assert.match(out.stderr, /do not expand shell variables.*ARCHWAY_AGENT_KEY/);

    const httpOut = run(["--transport", "http", "--client", "cursor"]);
    assert.equal(httpOut.status, 0, httpOut.stderr);
    assert.deepEqual(httpServer(httpOut.stdout), { type: "http", url: "http://127.0.0.1:4715/mcp" });
    assert.equal(httpOut.stderr, "", "loopback HTTP config needs no placeholder warning");

    const remoteHttpOut = run(["--transport", "http", "--mcp-url", "https://mcp.example.com/mcp", "--client", "claude-desktop"]);
    assert.equal(remoteHttpOut.status, 0, remoteHttpOut.stderr);
    assert.deepEqual(httpServer(remoteHttpOut.stdout), {
      type: "http",
      url: "https://mcp.example.com/mcp",
      headers: { Authorization: "Bearer $ARCHWAY_MCP_TOKEN" },
    });
    assert.match(remoteHttpOut.stderr, /do not expand shell variables.*ARCHWAY_MCP_TOKEN/);
  });

  test("ARCHWAY_API_URL, ARCHWAY_ORG_ID and ARCHWAY_ADMIN_TOKEN_ORG fill the defaults; flags win", () => {
    const env = (args: string[], vars: Record<string, string>) => server(run(["--client", "claude-desktop", ...args], vars).stdout).env;
    assert.deepEqual(env([], { ARCHWAY_API_URL: "https://shop.example.com/", ARCHWAY_ADMIN_TOKEN_ORG: ORG2 }), { ARCHWAY_API_URL: "https://shop.example.com", ARCHWAY_ORG_ID: ORG2, ARCHWAY_AGENT_KEY: "$ARCHWAY_AGENT_KEY" });
    assert.equal(env([], { ARCHWAY_ORG_ID: ORG, ARCHWAY_ADMIN_TOKEN_ORG: ORG2 }).ARCHWAY_ORG_ID, ORG);
    assert.deepEqual(env(["--api-url", "http://localhost:5000", "--org-id", ORG2.toUpperCase()], { ARCHWAY_API_URL: "https://shop.example.com", ARCHWAY_ORG_ID: ORG }), { ARCHWAY_API_URL: "http://localhost:5000", ARCHWAY_ORG_ID: ORG2, ARCHWAY_AGENT_KEY: "$ARCHWAY_AGENT_KEY" });
  });

  test("bad flags exit 1 with the parse error before usage, --help prints rich usage, and no secret from the environment is printed", () => {
    for (const [args, reason] of [
      [["--client", "vim"], /--client must be claude-code, cursor, claude-desktop, all/],
      [["--transport", "sse"], /--transport must be stdio, http/],
      [["--org-id", "nope"], /--org-id must be/],
      [["--api-url", "ftp://x"], /--api-url must be/],
      [["--toolsets", "nope"], /Unknown toolset nope/],
      [["--bogus"], /Unknown option '--bogus'\nUsage: archway mcp config/],
    ] as const) {
      const out = run([...args]);
      assert.equal(out.status, 1, args.join(" "));
      assert.match(out.stderr, new RegExp(`^archway mcp config: ${reason.source}`));
    }
    const help = run(["--help"]);
    assert.match(help.stdout, /^Usage: archway mcp config \[--api-url <url>\] \[--org-id <uuid>\] \[--toolsets <csv>\] \[--client claude-code\|cursor\|claude-desktop\|all\]/);
    assert.match(help.stdout, /--transport stdio\|http/);
    assert.match(help.stdout, /do not expand shell variables/);
    const key = `cmk_${"s".repeat(43)}`;
    const out = run([], { ARCHWAY_MCP_KEY: key, ARCHWAY_AGENT_KEY: key, ARCHWAY_OWNER_KEY: key, ARCHWAY_MCP_TOKEN: key });
    assert.equal(out.status, 0);
    assert.ok(!out.stdout.includes(key));
  });
});
