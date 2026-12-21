import { randomUUIDv7 } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Hono } from "hono";
import { ModuleError } from "../../packages/sdk/index.ts";
import type { ModuleReadContext } from "../../packages/sdk/index.ts";
import { UserError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import type { Write } from "../content/executors.ts";
import { withTx } from "../db/client.ts";
import type { Tx } from "../db/client.ts";
import { govRequests, moduleActionResults, outbox } from "../db/schema.ts";
import { problems } from "../events/schema.ts";
import type { Executors } from "../governance/run.ts";
import { moduleActions, moduleReads, moduleTopics } from "./registry.ts";

const contextFor = (tx: Tx, orgId: string): ModuleReadContext => ({
  orgId,
  query: async <Row extends Record<string, unknown>>(statement: Parameters<ModuleReadContext["query"]>[0]) => (await tx.execute(statement)).rows as Row[],
});

function userError(error: ModuleError): UserError {
  return new UserError(error.status, error.message, { field: error.field, code: error.code });
}

export function moduleExecutors(write: Write): Executors {
  const executors: Executors = {};
  for (const name of Object.keys(moduleActions) as (keyof typeof moduleActions)[]) {
    const action = moduleActions[name];
    const run = write(action.status ?? 200, async (tx, orgId, params, requestId) => {
      // Keep the result and module effects together so a stale governance claim can be resumed after a crash.
      const [request] = await tx.select({ id: govRequests.id }).from(govRequests)
        .where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, requestId))).for("update");
      if (!request) throw new Error("Missing module governance request");
      const [prior] = await tx.select({ body: moduleActionResults.body }).from(moduleActionResults)
        .where(and(eq(moduleActionResults.orgId, orgId), eq(moduleActionResults.requestId, requestId)));
      if (prior) return prior.body;

      const body = await action.execute({
        ...contextFor(tx, orgId),
        requestId,
        async emit(verb, payload) {
          const topic = `${action.module}/${verb}` as const;
          const definition = moduleTopics[topic];
          if (!definition?.emittedBy.includes(name)) throw new Error(`${name} cannot emit ${topic}`);
          if (problems(definition.payload, payload).length) throw new Error(`${name} emitted an invalid ${topic} payload`);
          await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic, payload });
        },
      }, params);
      await tx.insert(moduleActionResults).values({ orgId, requestId, body });
      return body;
    });
    executors[name] = async (context, params) => {
      try {
        return await run(context, params);
      } catch (error) {
        if (ModuleError.is(error)) throw userError(error);
        throw Object.assign(new Error(`Module action ${name} could not complete`, { cause: error }), { outcomeUnknown: true });
      }
    };
  }
  return executors;
}

export function registerModuleRoutes(app: Hono, kit: AdminKit) {
  for (const name of Object.keys(moduleActions) as (keyof typeof moduleActions)[]) {
    const action = moduleActions[name];
    app.post(`${kit.org}${action.path}`, kit.write(name, async (_orgId, body) => {
      try {
        action.parse(body);
        return body;
      } catch (error) {
        if (ModuleError.is(error)) throw userError(error);
        throw error;
      }
    }));
  }
  for (const read of moduleReads) {
    app.get(`${kit.org}${read.path}`, kit.read(async (db, orgId, c) => {
      try {
        return await withTx(db, tx => read.read(contextFor(tx, orgId), c.req.query()), { accessMode: "read only", orgId });
      } catch (error) {
        if (ModuleError.is(error)) throw userError(error);
        throw error;
      }
    }));
  }
}
