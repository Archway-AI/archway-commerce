// What a lane's admin routes get from src/admin/routes.ts: the governed write wrapper (the org and the parsed body go to a planner that
// checks the request and names its action; governance decides and runs the action's executor; caller mistakes answered as 400/404/409), a
// read wrapper with the same error handling, and the parameter readers. A lane registers its routes in its own file as `(app: Hono, kit: AdminKit) => void`, so routes.ts only gains one line each.
import type { Context } from "hono";
import type { Db } from "../db/client.ts";
import type { ActionName } from "../governance/actions.ts";
import type { Params } from "../governance/port.ts";

/** Reads and checks one request and returns the parameters the action's executor reads. */
export type PlanParams = (orgId: string, body: Record<string, unknown>, c: Context) => Promise<Params>;

/** Chooses a governed action based on the request. */
export type Plan = (orgId: string, body: Record<string, unknown>, c: Context) => Promise<{ action: ActionName; params: Params }>;

/**
 * A route whose planner refuses a request because the object is no longer in the state the request needs (a cancelled order, an approved return, a
 * price that already changed) says so with a 409 before governance sees the Idempotency-Key. When the same caller already ran this action under the same
 * key, that 409 is the retry of a request that worked: the route answers it with the first result instead, as Shopify's @idempotent does. `matches` says
 * whether the stored parameters are this request's (same object, same body); a different request under the key is still refused.
 */
export type Replay = { action: ActionName; matches: (stored: Params, body: Record<string, unknown>, c: Context) => boolean | Promise<boolean> };

export type AdminKit = {
  db: Db;
  connectEnv?: NodeJS.ProcessEnv;
  /** The route prefix, `/admin/v1/orgs/:orgId`. */
  org: string;
  /** Origins (`https://host`) the shop's media storage serves files from, beside this server's own `/media/` paths: the only other place a printable page may load an image from. */
  mediaOrigins: readonly string[];
  readBody: (c: Context) => Promise<Record<string, unknown>>;
  write: (action: ActionName, plan: PlanParams, replay?: Replay) => (c: Context) => Promise<Response>;
  writeFor: (actions: readonly ActionName[], plan: Plan, replay?: Replay) => (c: Context) => Promise<Response>;
  /** A read-only route (GET, or a read-only POST that calls `readBody`): runs `run` with the org and no transaction. */
  read: (run: (db: Db, orgId: string, c: Context) => Promise<unknown>) => (c: Context) => Promise<Response>;
  /** A uuid path parameter. */
  id: (c: Context, name: string) => string;
  /** The `expectedVersion` the caller read. */
  version: (c: Context, body: Record<string, unknown>) => number;
};
