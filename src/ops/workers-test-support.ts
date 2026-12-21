// A minimal program served the way `node src/server.ts` serves (serveStandalone), with no database: src/ops/workers.test.ts runs it as a real
// process. GET /pid answers the serving process's pid; GET /slow cannot finish until the worker begins shutdown.
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import type { Server } from "node:http";
import { serveStandalone } from "./workers.ts";

const stopping = Promise.withResolvers<void>();
const app = new Hono();
app.get("/pid", (c) => c.text(String(process.pid)));
app.get("/slow", async (c) => {
  process.stdout.write(`pending ${process.pid}\n`);
  await stopping.promise;
  return c.text(`slow ${process.pid}`);
});
await serveStandalone(process.env, async (poolMax) => {
  const server = serve({ fetch: app.fetch, port: Number(process.env.PORT), hostname: "127.0.0.1" }, () => process.stdout.write(`listening ${process.pid} pool ${poolMax ?? "default"}\n`));
  return { server: server as Server, beginStop: stopping.resolve, drain: async () => { process.stdout.write(`drained ${process.pid}\n`); } };
});
