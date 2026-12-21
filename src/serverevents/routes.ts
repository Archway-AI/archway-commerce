// The scheduler's route for the server-side events: `GET|POST /internal/serverevents/dispatch`, bearer = CRON_SECRET (the same secret as the other
// cron routes). It sends what the outbox holds about paid orders, refunds and fulfilments to the platforms the environment configures
// (src/serverevents/adapters.ts). It records purchases locally even with no platforms configured.
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import type { Db } from "../db/client.ts";
import { hasBearer } from "../http/bearer.ts";
import { shopCronDeadline } from "../ops/shop-schedule.ts";
import type { ShopCronBindings } from "../ops/shop-schedule.ts";
import { dispatchServerEvents } from "./dispatch.ts";
import type { ServerEventsAdapter } from "./port.ts";

/** `adapters` is read on each call, so a process that learns its settings late still sends. */
export function serverEventRoutes(db: Db, adapters: () => ServerEventsAdapter[], cronSecret: string | undefined, org?: string | (() => string | undefined)) {
  const app = new Hono<{ Bindings: ShopCronBindings }>();
  app.on(["GET", "POST"], "/internal/serverevents/dispatch", async (c) => {
    if (!hasBearer(c.req.header("authorization"), cronSecret)) return c.json({ error: "unauthorized" }, 401);
    c.header("Cache-Control", "no-store");
    const orgId = typeof org === "function" ? org() : org;
    const configured = adapters();
    // One run at a time: a run that outlasts its minute must not be joined by the next, which would send the same rows twice.
    return db.transaction(async (tx) => {
      const [lock] = (await tx.execute<{ ok: boolean }>(sql`select pg_try_advisory_xact_lock(hashtext('cm.serverevents.dispatch')) as ok`)).rows;
      if (!lock?.ok) return c.json({ configured: configured.length, examined: 0, sent: 0, skipped: 0, failed: 0, busy: true });
      return c.json({ configured: configured.length, ...(await dispatchServerEvents(tx as unknown as Db, configured, { orgId, deadline: c.env?.[shopCronDeadline] })) });
    });
  });
  return app;
}
