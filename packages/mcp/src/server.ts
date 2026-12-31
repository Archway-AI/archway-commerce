// The MCP server: the tools of tools.ts and the resources of resources.ts over the SDK's low-level Server, so each tool's input schema is the
// manifest's JSON Schema as it is. The tool list is read from the engine once, when the server is made.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ErrorCode, ListResourcesRequestSchema, ListToolsRequestSchema, McpError, ReadResourceRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Config } from "./config.ts";
import { engineClient } from "./engine.ts";
import type { Engine } from "./engine.ts";
import { listResources, readResource, ResourceNotFound } from "./resources.ts";
import { buildTools } from "./tools.ts";
import type { Built, OperatorManifest } from "./tools.ts";

export const SERVER_NAME = "archway-commerce";
export const SERVER_VERSION = "0.1.0";

export class ManifestError extends Error {}

/** Reads the operator manifest with the agent key. A wrong key or an unreachable engine stops the server here, with a message that says which. */
export async function loadManifest(engine: Engine): Promise<OperatorManifest> {
  const a = await engine.call({ method: "GET", path: "/manifest/operator" });
  if (a.status === 401) throw new ManifestError("the engine refused the agent key (ARCHWAY_AGENT_KEY): it is unknown, revoked or expired, or ARCHWAY_ORG_ID is another org's");
  if (a.status !== 200) throw new ManifestError(`the engine answered ${a.status} for the operator manifest`);
  const m = a.body as OperatorManifest;
  if (!Array.isArray(m?.writes) || !Array.isArray(m?.reads)) throw new ManifestError("the operator manifest has no writes and reads: is this an Archway Commerce engine?");
  return m;
}

export type Running = { built: Built; engine: Engine; manifest: OperatorManifest };

export async function prepare(config: Config, fetchImpl?: typeof fetch): Promise<Running> {
  const engine = engineClient(config, fetchImpl);
  const manifest = await loadManifest(engine);
  return { built: buildTools(manifest, engine, { toolsets: config.toolsets ?? ["all"], readOnly: config.readOnly ?? false }), engine, manifest };
}

/** A server over the prepared tools. One per connection (the HTTP transport makes one per request). */
export function createServer(running: Running): Server {
  const { built, engine } = running;
  const server = new Server({ name: SERVER_NAME, version: SERVER_VERSION }, {
    capabilities: { tools: { listChanged: false }, resources: {} },
    instructions: "Archway Commerce operator tools. Every write is a governed action: it either runs (and answers with its receipt) or answers pending_approval, which means a person has to approve it and nothing has happened yet. Poll commerce_approval_status. Money-moving tools always wait for a person.",
  });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: built.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as { type: "object" }, annotations: t.annotations })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const tool = built.byName.get(req.params.name);
    if (!tool) throw new McpError(ErrorCode.InvalidParams, `unknown tool ${req.params.name}`);
    const args = req.params.arguments ?? {};
    return tool.run(args);
  });
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: await listResources(engine) }));
  server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    try { return { contents: [await readResource(engine, req.params.uri)] }; } catch (e) {
      if (e instanceof ResourceNotFound) throw new McpError(ErrorCode.InvalidParams, e.message);
      throw e;
    }
  });
  return server;
}
