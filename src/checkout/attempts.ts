// Payment attempts of direct (agent) checkouts, db/0705. A leaf module: release.ts, start.ts and the sweeper ask here whether a payment can still succeed.
import { and, eq, inArray } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { agentPaymentAttempts } from "../db/schema.ts";
import type { AgentPaymentStatus } from "../db/schema.ts";

/** A payment in one of these states may still take money (or already has and has no order yet): the checkout keeps its stock. */
export const LIVE_ATTEMPT_STATUSES: readonly AgentPaymentStatus[] = ["pending", "unknown", "succeeded"];

/** An attempt is left alone this long: the request that made it may still be waiting on the provider. */
export const ATTEMPT_QUIET_MS = 2 * 60 * 1000;
/** After this long with no payment found at the provider (its search lags by about a minute) nothing was taken and the stock goes back. */
export const ATTEMPT_ABANDON_MS = 15 * 60 * 1000;

/** The states whose outcome is not known yet: only these may be ended as declined, canceled or abandoned. `succeeded` has taken money and gets its order. */
export const ENDABLE_ATTEMPT_STATUSES: readonly AgentPaymentStatus[] = ["pending", "unknown"];

export async function liveAttemptOf(db: Db | Tx, orgId: string, checkoutId: string) {
  const [attempt] = await db.select().from(agentPaymentAttempts).where(and(
    eq(agentPaymentAttempts.orgId, orgId), eq(agentPaymentAttempts.checkoutId, checkoutId), inArray(agentPaymentAttempts.status, [...LIVE_ATTEMPT_STATUSES]),
  ));
  return attempt;
}
