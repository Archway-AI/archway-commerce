import { and, eq, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { eventIdempotencyKey, ModuleError } from "../../packages/sdk/index.ts";
import { WriteError } from "../admin/input.ts";
import { withOrg } from "../db/org-scope.ts";
import { moduleDeliveries, outbox } from "../db/schema.ts";
import { isTopic } from "../events/catalogue.ts";
import { GovernanceError } from "../governance/port.ts";
import { governed } from "../governance/run.ts";
import type { GovRuntime } from "../governance/run.ts";
import { hasBearer } from "../http/bearer.ts";
import { queueSchedule, runShopSchedule, shopCronDeadline } from "../ops/shop-schedule.ts";
import type { ShopCronBindings } from "../ops/shop-schedule.ts";
import { moduleActions, moduleSubscriptions } from "./registry.ts";

const batchSize = 25;
for (const subscription of moduleSubscriptions) {
  if (!isTopic(subscription.topic)) throw new Error(`Unknown topic for ${subscription.module}/${subscription.name}: ${subscription.topic}`);
}

export function deliverModuleEvents(rt: GovRuntime, orgId: string, deadline = Infinity): ReturnType<typeof deliverModuleEventsOnce> {
  return withOrg(orgId, () => deliverModuleEventsOnce(rt, orgId, deadline));
}

async function deliverModuleEventsOnce(rt: GovRuntime, orgId: string, deadline: number) {
  const totals = { examined: 0, delivered: 0, refused: 0, failed: 0 };
  if (rt.gov.mode !== "standalone") return { ...totals, skipped: true };
  for (const subscription of moduleSubscriptions) {
    if (Date.now() >= deadline) break;
    const { module, name, topic, action } = subscription;
    const events = await rt.db.select({ id: outbox.id, orgId: outbox.orgId, topic: outbox.topic, payload: outbox.payload })
      .from(outbox).leftJoin(moduleDeliveries, and(
        eq(moduleDeliveries.orgId, outbox.orgId), eq(moduleDeliveries.outboxId, outbox.id),
        eq(moduleDeliveries.module, module), eq(moduleDeliveries.subscription, name),
      ))
      .where(and(eq(outbox.orgId, orgId), eq(outbox.topic, topic), or(isNull(moduleDeliveries.outboxId), lte(moduleDeliveries.nextAttemptAt, sql`now()`))))
      .orderBy(sql`coalesce(${moduleDeliveries.nextAttemptAt}, ${outbox.createdAt})`, outbox.id)
      .limit(batchSize);

    for (const event of events) {
      if (Date.now() >= deadline) return totals;
      totals.examined++;
      let result: "delivered" | "refused" | "failed" = "delivered";
      try {
        const input = subscription.input(event);
        if (input !== null) {
          moduleActions[action].parse(input);
          const id = `module:${module}`;
          const run = await governed(rt, {
            action, params: input,
            actor: { orgId, id, kind: "agent", role: "agent", display: id },
            idempotencyKey: eventIdempotencyKey(module, name, event),
          });
          if (run.kind === "running" || (run.kind === "executed" && run.request.status === "approved")) result = "failed";
          else if (run.kind === "ended") result = "refused";
        }
      } catch (error) {
        // An unreadable shop policy is not a decision: the event stays queued and is tried again once the policy is fixed.
        const unreadablePolicy = error instanceof GovernanceError && error.code === "policy_invalid";
        result = !unreadablePolicy && (ModuleError.is(error) || ((error instanceof WriteError || error instanceof GovernanceError) && error.status < 500)) ? "refused" : "failed";
      }

      // A null time acknowledges delivery. A late failing worker cannot reopen an acknowledged row.
      const nextAttemptAt = result === "failed" ? sql`now() + interval '1 minute'` : null;
      await rt.db.insert(moduleDeliveries).values({ orgId, module, subscription: name, outboxId: event.id, nextAttemptAt })
        .onConflictDoUpdate({
          target: [moduleDeliveries.orgId, moduleDeliveries.module, moduleDeliveries.subscription, moduleDeliveries.outboxId],
          set: { nextAttemptAt },
          setWhere: isNotNull(moduleDeliveries.nextAttemptAt),
        });
      totals[result]++;
    }
  }
  return totals;
}

export function moduleCronRoutes(runtime: GovRuntime, secret: string | undefined, org?: string | (() => string | undefined)) {
  const app = new Hono<{ Bindings: ShopCronBindings }>();
  app.on(["GET", "POST"], "/internal/cron/deliver-modules", async c => {
    const onlyOrgId = typeof org === "function" ? org() : org;
    if (!secret) return c.json({ error: "CRON_SECRET is not set" }, 503);
    if (!hasBearer(c.req.header("authorization"), secret)) return c.json({ error: "unauthorized" }, 401);
    c.header("Cache-Control", "no-store");
    if (onlyOrgId) return c.json(await deliverModuleEvents(runtime, onlyOrgId, c.env?.[shopCronDeadline]));
    const totals = { examined: 0, delivered: 0, refused: 0, failed: 0 };
    const batch = await runShopSchedule(queueSchedule(runtime.db, c.req.path), (orgId, deadline) => deliverModuleEvents(runtime, orgId, deadline));
    for (const attempt of batch.attempts) {
      if ("error" in attempt) { totals.failed++; continue; }
      const result = attempt.value;
      for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += result[key];
    }
    return c.json(runtime.gov.mode !== "standalone" ? { ...totals, skipped: true } : totals);
  });
  return app;
}
