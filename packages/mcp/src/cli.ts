#!/usr/bin/env node
// stdio by default (what Claude Code and most clients launch); stdout carries the protocol, so everything we say goes to stderr.
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { configFromEnv, ConfigError, parseToolsets, TOOLSETS } from "./config.ts";
import { startHttp } from "./http.ts";
import { createServer, ManifestError, prepare, SERVER_VERSION } from "./server.ts";

const HELP = `Usage: archway-commerce-mcp [options]

Serves the Archway Commerce operator tools over MCP: stdio by default, or streamable HTTP at /mcp with --http.

Options:
  --toolsets <csv>   Tools to list: ${TOOLSETS.join(", ")} (default all, or ARCHWAY_MCP_TOOLSETS).
                     Use --toolsets core for Cursor, OpenAI clients and Claude Desktop: under 45 tools.
  --read-only        Only read-only tools (or ARCHWAY_MCP_READ_ONLY=1).
  --http             Serve streamable HTTP instead of stdio.
  --port <1-65535>   HTTP port (default 4715, or ARCHWAY_MCP_PORT).
  --host <address>   HTTP address (default 127.0.0.1, or ARCHWAY_MCP_HOST).
  --check            Check the environment and the engine, print the tool count and exit.
  -v, --version      Print the version.
  -h, --help         Print this help.

Environment: ARCHWAY_API_URL, ARCHWAY_ORG_ID and ARCHWAY_AGENT_KEY (required); ARCHWAY_MCP_TOKEN, ARCHWAY_MCP_ALLOWED_HOSTS, ARCHWAY_TIMEOUT_MS.
`;

function portOf(raw: string): number {
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || port < 1 || port > 65535) throw new ConfigError("--port must be a whole number from 1 to 65535");
  return port;
}

async function main() {
  const { values } = parseArgs({
    options: {
      help: { type: "boolean", short: "h" }, version: { type: "boolean", short: "v" }, http: { type: "boolean" }, check: { type: "boolean" },
      "read-only": { type: "boolean" }, port: { type: "string" }, host: { type: "string" }, toolsets: { type: "string" },
    },
  });
  if (values.help) return void process.stdout.write(HELP);
  if (values.version) return void process.stdout.write(`${SERVER_VERSION}\n`);
  const port = values.http ? portOf(values.port ?? process.env.ARCHWAY_MCP_PORT ?? "4715") : 0;
  const env = configFromEnv(process.env);
  const config = { ...env, toolsets: values.toolsets === undefined ? env.toolsets : parseToolsets(values.toolsets), readOnly: values["read-only"] || env.readOnly };
  const running = await prepare(config);
  const scope = `${running.built.tools.length} tools (toolsets: ${(config.toolsets ?? ["all"]).join(",")}${config.readOnly ? ", read-only" : ""})`;
  if (values.check) return void process.stdout.write(`archway-commerce-mcp: ok, ${scope} from ${config.apiUrl}\n`);
  if (values.http) {
    const host = values.host ?? process.env.ARCHWAY_MCP_HOST ?? "127.0.0.1";
    const { port: bound } = await startHttp(running, { host, port, token: config.httpToken, allowedHosts: process.env.ARCHWAY_MCP_ALLOWED_HOSTS?.split(",").map((h) => h.trim()).filter(Boolean) });
    process.stderr.write(`archway-commerce-mcp: ${scope}, streamable HTTP on http://${host}:${bound}/mcp\n`);
    return;
  }
  await createServer(running).connect(new StdioServerTransport());
  process.stderr.write(`archway-commerce-mcp: ${scope} over stdio\n`);
}

main().catch((e: Error & { code?: string }) => {
  const usage = e.code?.startsWith("ERR_PARSE_ARGS_");
  const known = usage || e instanceof ConfigError || e instanceof ManifestError;
  process.stderr.write(`archway-commerce-mcp: ${known ? e.message : `could not start: ${e.message}`}${usage ? " (see --help)" : ""}\n`);
  process.exit(known ? 2 : 1);
});
