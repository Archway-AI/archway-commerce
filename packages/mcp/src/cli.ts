#!/usr/bin/env node
// archway-commerce-mcp [--http [--port 4715] [--host 127.0.0.1]]
// stdio by default (what Claude Code and most clients launch); stdout carries the protocol, so everything we say goes to stderr.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { configFromEnv, ConfigError } from "./config.ts";
import { startHttp } from "./http.ts";
import { createServer, ManifestError, prepare } from "./server.ts";

const arg = (name: string): string | undefined => { const i = process.argv.indexOf(name); return i === -1 ? undefined : process.argv[i + 1]; };

async function main() {
  const config = configFromEnv(process.env);
  const running = await prepare(config);
  if (process.argv.includes("--http")) {
    const port = Number(arg("--port") ?? process.env.ARCHWAY_MCP_PORT ?? 4715);
    const host = arg("--host") ?? process.env.ARCHWAY_MCP_HOST ?? "127.0.0.1";
    const { port: bound } = await startHttp(running, { host, port, token: config.httpToken, allowedHosts: process.env.ARCHWAY_MCP_ALLOWED_HOSTS?.split(",").map((h) => h.trim()).filter(Boolean) });
    process.stderr.write(`archway-commerce-mcp: ${running.built.tools.length} tools, streamable HTTP on http://${host}:${bound}/mcp\n`);
    return;
  }
  await createServer(running).connect(new StdioServerTransport());
  process.stderr.write(`archway-commerce-mcp: ${running.built.tools.length} tools over stdio\n`);
}

main().catch((e) => {
  const known = e instanceof ConfigError || e instanceof ManifestError;
  process.stderr.write(`archway-commerce-mcp: ${known ? (e as Error).message : `could not start: ${(e as Error).message}`}\n`);
  process.exit(known ? 2 : 1);
});
