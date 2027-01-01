import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseToolsets } from "./constants.ts";

export const CLIENTS = ["claude-code", "cursor", "claude-desktop", "all"] as const;
export type Client = (typeof CLIENTS)[number];
export const MCP_CONFIG_MODES = ["auto", "repo", "binary"] as const;
export type McpConfigMode = (typeof MCP_CONFIG_MODES)[number];
export type McpConfigOptions = {
  apiUrl: string;
  orgId: string;
  toolsets: string;
  client: Client;
  repoRoot?: string;
  mode?: McpConfigMode;
  cwd?: string;
  node: string;
};

const NAME = "archway-commerce";
const KEY = "$ARCHWAY_MCP_KEY";
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const MCP_REPO_ENTRYPOINT = ["packages", "mcp", "src", "cli.ts"] as const;

const shellQuote = (word: string) => (/^[A-Za-z0-9_\/.:=@,+%-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);

export function detectMcpRepoRoot(startDir: string): string | undefined {
  let current = resolve(startDir);
  while (true) {
    if (existsSync(join(current, ...MCP_REPO_ENTRYPOINT))) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

export function mcpConfig(o: McpConfigOptions): string {
  const url = new URL(o.apiUrl);
  if (url.protocol !== "https:" && !LOOPBACK.has(url.hostname)) throw new Error("--api-url must be https (plain http only to 127.0.0.1 or localhost)");
  const mode = o.mode ?? "auto";
  if (!(MCP_CONFIG_MODES as readonly string[]).includes(mode)) {
    throw new Error(`--mode must be ${MCP_CONFIG_MODES.join(", ")}`);
  }
  const detectedRepoRoot = o.repoRoot ?? (o.cwd ? detectMcpRepoRoot(o.cwd) : undefined);
  if (mode === "repo" && !detectedRepoRoot) {
    throw new Error("Repo-checkout mode requires a repoRoot containing packages/mcp/src/cli.ts");
  }
  const useRepo = mode === "repo" || (mode === "auto" && Boolean(detectedRepoRoot));
  const toolsets = parseToolsets(o.toolsets).join(",");
  const command = useRepo ? o.node : "archway-commerce-mcp";
  const args = useRepo ? [join(detectedRepoRoot!, ...MCP_REPO_ENTRYPOINT), "--toolsets", toolsets] : ["--toolsets", toolsets];
  const env = { ARCHWAY_API_URL: o.apiUrl, ARCHWAY_ORG_ID: o.orgId, ARCHWAY_AGENT_KEY: KEY };
  const json = JSON.stringify({ mcpServers: { [NAME]: { command, args, env } } }, null, 2);
  const claudeCode = [
    `claude mcp add ${NAME} \\`,
    `  --env ARCHWAY_API_URL=${shellQuote(o.apiUrl)} \\`,
    `  --env ARCHWAY_ORG_ID=${o.orgId} \\`,
    `  --env "ARCHWAY_AGENT_KEY=${KEY}" \\`,
    `  -- ${[command, ...args].map(shellQuote).join(" ")}`,
  ].join("\n");
  const snippets: Record<Exclude<Client, "all">, string> = { "claude-code": claudeCode, cursor: json, "claude-desktop": json };
  if (o.client !== "all") return snippets[o.client];
  const commandNotes = useRepo
    ? [
      `# Mode: repo-checkout (${join(detectedRepoRoot!, ...MCP_REPO_ENTRYPOINT)}, matching ./scripts/quickstart.sh --mcp; install host dependencies once with pnpm install --frozen-lockfile).`,
      `# The command is the Node that ran this (${o.node}), so desktop apps without your shell's PATH find it; update it after upgrading Node.`,
      `# Standalone binary alternative: archway-commerce-mcp (note: @archway-ai/mcp is currently private and installed from a repo checkout until published to npm).`,
    ]
    : [
      `# Mode: standalone binary (archway-commerce-mcp). Note: @archway-ai/mcp is currently private and installed from a repo checkout until published to npm.`,
      `# Repo-checkout setup (matching ./scripts/quickstart.sh --mcp): run pnpm install --frozen-lockfile in an archway-commerce checkout, then run:`,
      `#   node <repo>/packages/mcp/src/cli.ts --toolsets ${toolsets}`,
      `# Or ensure archway-commerce-mcp is linked on your PATH from a checkout of archway-commerce.`,
    ];
  return [
    `# The agent key: create one as packages/mcp/README.md#quick-start shows, then export ARCHWAY_MCP_KEY=<cmk_...>.`,
    `# Claude Code expands ${KEY} from your shell. In the JSON files, replace ${KEY} with the key itself.`,
    ...commandNotes,
    `# Check the setup first: ARCHWAY_API_URL=${shellQuote(o.apiUrl)} ARCHWAY_ORG_ID=${o.orgId} ARCHWAY_AGENT_KEY="${KEY}" ${[command, ...args].map(shellQuote).join(" ")} --check`,
    "",
    "# Claude Code",
    claudeCode,
    "",
    "# Cursor: ~/.cursor/mcp.json or the project's .cursor/mcp.json",
    json,
    "",
    "# Claude Desktop: ~/Library/Application Support/Claude/claude_desktop_config.json (macOS)",
    json,
  ].join("\n");
}
