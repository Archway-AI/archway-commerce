// Is the request a route was just sent the one an Idempotency-Key already made? Asked BEFORE the route's planner (src/admin/routes.ts, writeFor): the
// planner reads the state the first try changed, so after a request that worked it refuses (409) or computes other parameters, and the retry of that request
// never reached governance, which would have answered with the first result. When it is the same request, the route replays the stored parameters and the
// caller gets that request's own answer and its `x-governance-request`. When it is not (another object, another body, another version), nothing is
// replayed and the planner and governance judge it as before: the same key for something else is still a conflict.
import type { Context } from "hono";
import { canonicalJson } from "../governance/canonical.ts";
import type { Params } from "../governance/port.ts";
import { expectedVersion } from "./input.ts";
import type { Replay } from "./kit.ts";

const textsOf = (value: unknown, into: Set<string> = new Set()): Set<string> => {
  if (typeof value === "string" || typeof value === "number") into.add(String(value).toLowerCase());
  else if (Array.isArray(value)) for (const v of value) textsOf(v, into);
  else if (value && typeof value === "object") for (const v of Object.values(value)) textsOf(v, into);
  return into;
};

/** Every `name=value` a value holds, down to its scalars (a scalar in a list takes the name of the list). */
const pairsOf = (value: unknown, name = "", into: Set<string> = new Set()): Set<string> => {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") into.add(`${name}=${String(value)}`);
  else if (Array.isArray(value)) for (const v of value) pairsOf(v, name, into);
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) pairsOf(v, k, into);
  return into;
};

/**
 * A route that knows its own sameness (`replay`, for a route whose stored parameters are not the plain shape) says so. Every other route is the same request when
 * it names the same objects (every path parameter is somewhere in the stored parameters), carries the same body (whole, or every value in it kept under its own
 * name) and the same `expectedVersion` (where they kept one). Anything that cannot be read is "not the same": the planner then speaks, as it always did.
 */
export async function sameRequest(stored: { action: string; params: Params }, body: Record<string, unknown>, c: Context, replay?: Replay): Promise<boolean> {
  try {
    if (replay) return stored.action === replay.action && await replay.matches(stored.params, body, c);
    const named = textsOf(stored.params);
    for (const [name, value] of Object.entries(c.req.param())) if (name !== "orgId" && !named.has(String(value).toLowerCase())) return false;
    const kept = stored.params.body;
    if (kept && typeof kept === "object") {
      if (canonicalJson(kept as Params) !== canonicalJson(body as Params)) return false;
    } else {
      // The parameters did not keep the body whole: each thing the body says must be there under its own name, with the same value. A value that is
      // not there (a route that turns "5" into 500 minor units) is not shown to be the same, and the planner and governance judge it as before.
      const had = pairsOf(stored.params);
      for (const pair of pairsOf(body)) if (!had.has(pair)) return false;
    }
    if (typeof stored.params.expectedVersion === "number" && expectedVersion(body, c.req.query("expectedVersion")) !== stored.params.expectedVersion) return false;
    return true;
  } catch {
    return false;
  }
}
