import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseToolsets } from "./constants.ts";

export const CLIENTS = ["claude-code", "cursor", "claude-desktop", "codex", "windsurf", "zed", "all"] as const;
export type Client = (typeof CLIENTS)[number];
export const MCP_CONFIG_MODES = ["auto", "repo", "binary"] as const;
export type McpConfigMode = (typeof MCP_CONFIG_MODES)[number];
export const MCP_TRANSPORTS = ["stdio", "http"] as const;
export type McpTransport = (typeof MCP_TRANSPORTS)[number];
export const DEFAULT_MCP_URL = "http://127.0.0.1:4715/mcp";
export type McpConfigOptions = {
  apiUrl: string;
  orgId: string;
  toolsets: string;
  client: Client;
  transport?: McpTransport;
  mcpUrl?: string;
  repoRoot?: string;
  mode?: McpConfigMode;
  cwd?: string;
  node: string;
};

const NAME = "archway-commerce";
const KEY = "$ARCHWAY_AGENT_KEY";
const HTTP_TOKEN = "$ARCHWAY_MCP_TOKEN";
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const MCP_REPO_ENTRYPOINT = ["packages", "mcp", "src", "cli.ts"] as const;

const shellQuote = (word: string) => (/^[A-Za-z0-9_\/.:=@,+%-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);
const tomlString = (value: string) => JSON.stringify(value);

export function detectMcpRepoRoot(startDir: string): string | undefined {
  let current = resolve(startDir);
  while (true) {
    if (existsSync(join(current, ...MCP_REPO_ENTRYPOINT))) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function validateEndpointUrl(raw: string, flag: string): { href: string; isLoopback: boolean; origin: string; port: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${flag} must be an absolute HTTP or HTTPS URL`);
  }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error(`${flag} must be an HTTP or HTTPS URL without credentials, a query or a fragment`);
  }
  const isLoopback = LOOPBACK.has(url.hostname);
  if (url.protocol !== "https:" && !isLoopback) {
    throw new Error(`${flag} must be https (plain http only to 127.0.0.1 or localhost)`);
  }
  return { href: url.href.replace(/\/+$/, ""), isLoopback, origin: url.origin, port: url.port };
}

export function mcpConfig(o: McpConfigOptions): string {
  const apiEndpoint = validateEndpointUrl(o.apiUrl, "--api-url");
  const mode = o.mode ?? "auto";
  if (!(MCP_CONFIG_MODES as readonly string[]).includes(mode)) {
    throw new Error(`--mode must be ${MCP_CONFIG_MODES.join(", ")}`);
  }
  if (o.transport !== undefined && !(MCP_TRANSPORTS as readonly string[]).includes(o.transport)) {
    throw new Error(`--transport must be ${MCP_TRANSPORTS.join(", ")}`);
  }
  if (o.transport === "stdio" && o.mcpUrl !== undefined) {
    throw new Error("--mcp-url can only be used with --transport http");
  }
  const transport: McpTransport = o.transport ?? (o.mcpUrl !== undefined ? "http" : "stdio");
  const detectedRepoRoot = o.repoRoot ?? (o.cwd ? detectMcpRepoRoot(o.cwd) : undefined);
  if (mode === "repo" && !detectedRepoRoot) {
    throw new Error("Repo-checkout mode requires a repoRoot containing packages/mcp/src/cli.ts");
  }
  const useRepo = mode === "repo" || (mode === "auto" && Boolean(detectedRepoRoot));
  const toolsets = parseToolsets(o.toolsets).join(",");
  const command = useRepo ? o.node : "archway-commerce-mcp";
  const args = useRepo ? [join(detectedRepoRoot!, ...MCP_REPO_ENTRYPOINT), "--toolsets", toolsets] : ["--toolsets", toolsets];

  if (transport === "http") {
    const endpoint = validateEndpointUrl(o.mcpUrl ?? DEFAULT_MCP_URL, "--mcp-url");
    const needsBearer = !endpoint.isLoopback;
    const headers = needsBearer ? { Authorization: `Bearer ${HTTP_TOKEN}` } : undefined;
    const serverConfig = needsBearer
      ? { type: "http", url: endpoint.href, headers }
      : { type: "http", url: endpoint.href };
    const json = JSON.stringify({ mcpServers: { [NAME]: serverConfig } }, null, 2);
    const windsurfJson = JSON.stringify(
      { mcpServers: { [NAME]: needsBearer ? { serverUrl: endpoint.href, headers } : { serverUrl: endpoint.href } } },
      null,
      2,
    );
    const zedJson = JSON.stringify(
      { context_servers: { [NAME]: needsBearer ? { url: endpoint.href, headers } : { url: endpoint.href } } },
      null,
      2,
    );
    const codexToml = [
      `[mcp_servers.${NAME}]`,
      `url = ${tomlString(endpoint.href)}`,
      ...(needsBearer ? [`bearer_token_env_var = "ARCHWAY_MCP_TOKEN"`] : []),
    ].join("\n");
    const claudeCode = needsBearer
      ? [
        `claude mcp add --transport http ${NAME} \\`,
        `  --header "Authorization: Bearer ${HTTP_TOKEN}" \\`,
        `  ${shellQuote(endpoint.href)}`,
      ].join("\n")
      : `claude mcp add --transport http ${NAME} ${shellQuote(endpoint.href)}`;
    const snippets: Record<Exclude<Client, "all">, string> = {
      "claude-code": claudeCode,
      cursor: json,
      "claude-desktop": json,
      codex: codexToml,
      windsurf: windsurfJson,
      zed: zedJson,
    };
    if (o.client !== "all") return snippets[o.client];
    const startCmd = [command, ...args, "--http", ...(endpoint.port ? ["--port", endpoint.port] : [])].map(shellQuote).join(" ");
    const authNotes = needsBearer
      ? [
        `# Remote HTTPS endpoint: export ARCHWAY_MCP_TOKEN="your-bearer-token" before running Claude Code or Codex.`,
        `# JSON configs for Cursor, Claude Desktop, Windsurf, and Zed do NOT expand shell variables; replace "${HTTP_TOKEN}" in JSON with the literal token.`,
      ]
      : [
        `# Loopback HTTP endpoint needs no bearer token; start the MCP server once (or via ./scripts/quickstart.sh --mcp):`,
        `#   ARCHWAY_API_URL=${shellQuote(apiEndpoint.href)} ARCHWAY_ORG_ID=${o.orgId} ARCHWAY_AGENT_KEY="${KEY}" ${startCmd}`,
      ];
    return [
      `# Transport: Streamable HTTP (${endpoint.href}) — connects clients without cloning the repo or installing an MCP binary locally.`,
      ...authNotes,
      `# Verify the MCP HTTP server is up: curl -sf ${shellQuote(`${endpoint.origin}/health`)}`,
      "",
      "# Claude Code",
      claudeCode,
      "",
      "# Cursor: ~/.cursor/mcp.json or the project's .cursor/mcp.json",
      json,
      "",
      "# Claude Desktop: Settings -> Connectors (add URL) or ~/Library/Application Support/Claude/claude_desktop_config.json (macOS)",
      json,
      "",
      "# Codex: ~/.codex/config.toml or .codex/config.toml",
      codexToml,
      "",
      "# Windsurf: ~/.codeium/windsurf/mcp_config.json",
      windsurfJson,
      "",
      "# Zed: ~/.config/zed/settings.json",
      zedJson,
    ].join("\n");
  }

  const env = { ARCHWAY_API_URL: apiEndpoint.href, ARCHWAY_ORG_ID: o.orgId, ARCHWAY_AGENT_KEY: KEY };
  const json = JSON.stringify({ mcpServers: { [NAME]: { command, args, env } } }, null, 2);
  const zedJson = JSON.stringify({ context_servers: { [NAME]: { command, args, env } } }, null, 2);
  const codexToml = [
    `[mcp_servers.${NAME}]`,
    `command = ${tomlString(command)}`,
    `args = [${args.map(tomlString).join(", ")}]`,
    `env_vars = ["ARCHWAY_AGENT_KEY"]`,
    "",
    `[mcp_servers.${NAME}.env]`,
    `ARCHWAY_API_URL = ${tomlString(apiEndpoint.href)}`,
    `ARCHWAY_ORG_ID = ${tomlString(o.orgId)}`,
  ].join("\n");
  const claudeCode = [
    `claude mcp add ${NAME} \\`,
    `  --env ARCHWAY_API_URL=${shellQuote(apiEndpoint.href)} \\`,
    `  --env ARCHWAY_ORG_ID=${o.orgId} \\`,
    `  --env "ARCHWAY_AGENT_KEY=${KEY}" \\`,
    `  -- ${[command, ...args].map(shellQuote).join(" ")}`,
  ].join("\n");
  const snippets: Record<Exclude<Client, "all">, string> = {
    "claude-code": claudeCode,
    cursor: json,
    "claude-desktop": json,
    codex: codexToml,
    windsurf: json,
    zed: zedJson,
  };
  if (o.client !== "all") return snippets[o.client];
  const commandNotes = useRepo
    ? [
      `# Mode: repo-checkout (${join(detectedRepoRoot!, ...MCP_REPO_ENTRYPOINT)}, matching ./scripts/quickstart.sh --mcp; install host dependencies once with pnpm install --frozen-lockfile).`,
      `# The command is the Node that ran this (${o.node}), so desktop apps without your shell's PATH find it; update it after upgrading Node.`,
      `# Standalone binary alternative: archway-commerce-mcp (note: @archway-ai/mcp is currently private and installed from a repo checkout until published to npm).`,
      `# Zero-clone HTTP alternative: archway mcp config --transport http`,
    ]
    : [
      `# Mode: standalone binary (archway-commerce-mcp). Note: @archway-ai/mcp is currently private and installed from a repo checkout until published to npm.`,
      `# Repo-checkout setup (matching ./scripts/quickstart.sh --mcp): run pnpm install --frozen-lockfile in an archway-commerce checkout, then run:`,
      `#   node /path/to/archway-commerce/packages/mcp/src/cli.ts --toolsets ${toolsets}`,
      `# Or connect without cloning via Streamable HTTP: archway mcp config --transport http`,
    ];
  return [
    `# The agent key: create one as packages/mcp/README.md#quick-start shows, then export ARCHWAY_AGENT_KEY="cmk_...".`,
    `# Claude Code and Codex read ${KEY} from your environment. Cursor, Claude Desktop, Windsurf, and Zed JSON configs do NOT expand shell variables — replace "${KEY}" in JSON with your literal cmk_... key.`,
    ...commandNotes,
    `# Check the setup first: ARCHWAY_API_URL=${shellQuote(apiEndpoint.href)} ARCHWAY_ORG_ID=${o.orgId} ARCHWAY_AGENT_KEY="${KEY}" ${[command, ...args].map(shellQuote).join(" ")} --check`,
    "",
    "# Claude Code",
    claudeCode,
    "",
    "# Cursor: ~/.cursor/mcp.json or the project's .cursor/mcp.json",
    json,
    "",
    "# Claude Desktop: ~/Library/Application Support/Claude/claude_desktop_config.json (macOS)",
    json,
    "",
    "# Codex: ~/.codex/config.toml or .codex/config.toml",
    codexToml,
    "",
    "# Windsurf: ~/.codeium/windsurf/mcp_config.json",
    json,
    "",
    "# Zed: ~/.config/zed/settings.json",
    zedJson,
  ].join("\n");
}
