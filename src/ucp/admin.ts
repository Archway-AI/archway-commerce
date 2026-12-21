// Admin routes of the UCP platform registry, under /admin/v1/orgs/:orgId. Each write is one governed action; the route's planner checks the request.
import type { Hono } from "hono";
import type { AdminKit } from "../admin/kit.ts";
import { WriteError } from "../admin/input.ts";
import { listPlatforms, planPlatform } from "./platforms.ts";

export function registerUcpAdminRoutes(app: Hono, kit: AdminKit): void {
  const { org, write, read, id: param } = kit;
  app.get(`${org}/ucp/platforms`, read(async (db, orgId) => ({ platforms: await listPlatforms(db, orgId) })));
  app.post(`${org}/ucp/platforms`, write("cm.ucp_platform.register", async (_orgId, body) => {
    if (!body || typeof body !== "object") throw new WriteError(400, "send a JSON object with name, profileUrl and keys");
    return { plan: planPlatform(body) };
  }));
  app.post(`${org}/ucp/platforms/:platformId/revoke`, write("cm.ucp_platform.revoke", async (_orgId, _body, c) => ({ id: param(c, "platformId") })));
}
