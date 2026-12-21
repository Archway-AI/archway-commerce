// The operator's recovery routes. Each checks its own bearer, so mounting order does not matter.
//
//   POST /admin/v1/orgs/:orgId/checkouts/:id/recover   a key or the admin token; governed (cm.checkout.recover). Makes the order for a checkout Stripe reports paid (see recover.ts).
//   GET  /internal/ops/health                          cron secret. Read-only counts for an alert (see health.ts).
import { Hono } from "hono";
import type { Db } from "../db/client.ts";
import { authenticate } from "../governance/auth.ts";
import type { SharedToken } from "../governance/auth.ts";
import { actorFor, governedRoute, idempotencyKeyOf, respond } from "../governance/http.ts";
import type { GovRuntime } from "../governance/run.ts";
import { hasBearer } from "../http/bearer.ts";
import { errorBody, respondError, unauthorizedBody } from "../http/errors.ts";
import { uuid } from "../admin/input.ts";
import { opsHealth } from "./health.ts";
import { checkoutRef } from "./recover.ts";

export function opsRoutes(db: Db, rt: GovRuntime, secrets: { shared?: SharedToken; cronSecret?: string }): Hono {
  const app = new Hono();

  const recover = "cm.checkout.recover";
  app.post("/admin/v1/orgs/:orgId/checkouts/:id/recover", authenticate(db, secrets.shared), governedRoute(rt, [recover], async (c, run) => {
    try {
      const orgId = uuid(c.req.param("orgId"), "orgId");
      const actor = { ...actorFor(rt, c), orgId };
      const ref = c.req.param("id") ?? "";
      checkoutRef(ref); // a malformed reference is refused here, before anything is asked or stored
      return respond(c, await run({ action: recover, params: { ref }, actor, idempotencyKey: idempotencyKeyOf(c) }));
    } catch (error) {
      const refused = respondError(c, error);
      if (refused) return refused;
      throw error;
    }
  }));

  app.get("/internal/ops/health", async (c) => {
    if (!secrets.cronSecret) return c.json(errorBody(503, "CRON_SECRET is not set"), 503);
    if (!hasBearer(c.req.header("authorization"), secrets.cronSecret)) return c.json(unauthorizedBody(), 401);
    c.header("Cache-Control", "no-store");
    return c.json(await opsHealth(db));
  });

  return app;
}
