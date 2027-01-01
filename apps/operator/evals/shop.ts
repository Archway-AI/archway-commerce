// Loaded by the eval driver only. The agent receives only the MCP endpoint and bearer.
import assert from "node:assert/strict";
import { engineWorld, type EngineWorld } from "../../../packages/mcp/src/test-support.ts";
import { prepare } from "../../../packages/mcp/src/server.ts";
import { startHttp } from "../../../packages/mcp/src/http.ts";

export async function withShop(test: (w: EngineWorld) => Promise<void>) {
  const db = new URL(process.env.DATABASE_URL!);
  assert.ok(db.hostname === "127.0.0.1" && /^\/commerce_(?:operator|d2)_eval$/.test(db.pathname));
  const world = await engineWorld(4739);
  try {
    const mcp = await startHttp(await prepare(world.config()), {
      host: "127.0.0.1", port: 4740, token: process.env.ARCHWAY_MCP_TOKEN!,
    });
    try {
      await test(world);
    } finally {
      await new Promise<void>((resolve) => mcp.server.close(() => resolve()));
    }
  } finally {
    await world.close();
  }
}
