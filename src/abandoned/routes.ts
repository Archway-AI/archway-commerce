// The scheduler's route for the abandoned-checkout job: `GET|POST /internal/abandoned/queue`, bearer = CRON_SECRET (the same secret as the
// other cron routes). It only queues reminder rows; the email cron sends them. Without ABANDONED_CHECKOUT_AFTER_HOURS it does nothing.
import { Hono } from "hono";
import type { Db } from "../db/client.ts";
import { hasBearer } from "../http/bearer.ts";
import type { AbandonedConfig } from "./config.ts";
import { queueAbandonedReminders } from "./queue.ts";

export function abandonedRoutes(db: Db, config: AbandonedConfig, cronSecret: string | undefined, org?: string | (() => string | undefined)): Hono {
  const app = new Hono();
  app.on(["GET", "POST"], "/internal/abandoned/queue", async (c) => {
    if (!hasBearer(c.req.header("authorization"), cronSecret)) return c.json({ error: "unauthorized" }, 401);
    c.header("Cache-Control", "no-store");
    const orgId = typeof org === "function" ? org() : org;
    if (config.problem) return c.json({ error: config.problem }, 503);
    if (config.afterHours === undefined) return c.json({ enabled: false, found: 0, queued: 0 });
    return c.json({ enabled: true, afterHours: config.afterHours, ...(await queueAbandonedReminders(db, { afterHours: config.afterHours, orgId })) });
  });
  return app;
}
