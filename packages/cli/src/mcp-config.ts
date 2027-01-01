import { join } from "node:path";
import { parseToolsets } from "./constants.ts";

export const CLIENTS = ["claude-code", "cursor", "claude-desktop", "all"] as const;
export type Client = (typeof CLIENTS)[number];
export type McpConfigOptions = { apiUrl: string; orgId: string; toolsets: string; client: Client; repoRoot?: string; node: string };

const NAME = "archway-commerce";
const KEY = "$ARCHWAY_MCP_KEY";
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

const shellQuote = (word: string) => (/^[A-Za-z0-9_\/.:=@,+%-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);

export function mcpConfig(o: McpConfigOptions): string {
  const url = new URL(o.apiUrl);
  if (url.protocol !== "https:" && !LOOPBACK.has(url.hostname)) throw new Error("--api-url must be https (plain http only to 127.0.0.1 or localhost)");
  const toolsets = parseToolsets(o.toolsets).join(",");
  const command = o.repoRoot ? o.node : "archway-commerce-mcp";
  const args = o.repoRoot ? [join(o.repoRoot, "packages", "mcp", "src", "cli.ts"), "--toolsets", toolsets] : ["--toolsets", toolsets];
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
  const commandNote = o.repoRoot
    ? `# The command is the Node that ran this (${o.node}), so desktop apps without your shell's PATH find it; update it after upgrading Node.`
    : `# Ensure archway-commerce-mcp is on your PATH, or run from a checkout of archway-commerce.`;
  return [
    `# The agent key: create one as packages/mcp/README.md#quick-start shows, then export ARCHWAY_MCP_KEY=<cmk_...>.`,
    `# Claude Code expands ${KEY} from your shell. In the JSON files, replace ${KEY} with the key itself.`,
    commandNote,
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
