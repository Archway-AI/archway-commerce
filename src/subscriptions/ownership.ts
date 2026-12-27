// Which app owns a selling plan group, a subscription contract or a draft (db/0807 app_id). A row whose app_id is null is the shop's: a person changes it,
// an app never does. An app changes only its own rows, and a draft only while it also owns the draft's contract.
//
// `app` below is the requesting app's id (Actor.app.appId), or undefined for a person or an agent key, which these checks let through: who else may run
// an action is governance's (src/governance/person-only.ts). Every check is made twice: by the Admin GraphQL API before the request is submitted
// (src/admin-graphql/mutations.ts runGoverned), so an app that does not own the row stores nothing and hands nothing to Base; and by the action under the
// row's lock, so an approved request replayed later, or one whose contract a person reassigned meanwhile, does not run (lesson 19).
import { and, eq, inArray } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import type { Queryable } from "../db/client.ts";
import * as cm from "../db/schema.ts";

export const NOT_CONTRACT_OWNER = "The app does not own this subscription contract";
export const NOT_GROUP_OWNER = "The app does not own this selling plan group";

type Owned = { appId: string | null };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idParam = (value: unknown) => (typeof value === "string" && UUID.test(value) ? value : undefined);

/** Refuses an app whose id is not `row`'s owner. A missing row is left to the caller's own not-found answer. */
export function requireOwner(app: string | undefined, row: Owned | null | undefined, message = NOT_CONTRACT_OWNER): void {
  if (app !== undefined && row && row.appId !== app) throw new WriteError(403, message, [{ field: null, message, code: "INVALID" }]);
}

/** A draft and, for an existing contract's draft, its contract: both must be the app's. */
export function requireDraftOwner(app: string | undefined, draft: Owned | null | undefined, contract: Owned | null | undefined): void {
  requireOwner(app, draft);
  requireOwner(app, contract);
}

/** Whether `app` owns the contract or draft a subscription action's parameters name. Read without a lock: the action checks again under its own. */
export async function ownsSubscriptionTarget(q: Queryable, orgId: string, app: string, params: Record<string, unknown>): Promise<boolean> {
  const t = cm.subscriptionContracts;
  const d = cm.subscriptionDrafts;
  // A key that is there but names no row id is not one the app owns.
  if ((params.draftId !== undefined && !idParam(params.draftId)) || (params.contractId !== undefined && !idParam(params.contractId))) return false;
  const draftId = idParam(params.draftId);
  const contractId = idParam(params.contractId);
  if (draftId) {
    const [row] = await q.select({ draft: d.appId, contractId: d.contractId, contract: t.appId }).from(d)
      .leftJoin(t, and(eq(t.orgId, d.orgId), eq(t.id, d.contractId))).where(and(eq(d.orgId, orgId), eq(d.id, draftId)));
    // A draft that is not there is not the app's: refused like another app's (fail closed), with nothing submitted.
    if (!row) return false;
    return row.draft === app && (row.contractId === null || row.contract === app);
  }
  if (contractId) {
    const [row] = await q.select({ appId: t.appId }).from(t).where(and(eq(t.orgId, orgId), eq(t.id, contractId)));
    return row !== undefined && row.appId === app;
  }
  return true;
}

/**
 * Whether `app` may run a selling plan group action with these parameters: the group it names (`id`) is there and is the app's, and a new group names
 * no other owner. Read without a lock: the action checks again under its own (plans.ts groupOwner, requireGroupWriter).
 */
export async function ownsSellingPlanGroup(q: Queryable, orgId: string, app: string, params: Record<string, unknown>): Promise<boolean> {
  const asked = (params.body as { appId?: unknown } | undefined)?.appId;
  if (asked !== undefined && asked !== app) return false;
  const targets = (params.body as { targets?: unknown } | undefined)?.targets;
  if (targets !== undefined) {
    if (!Array.isArray(targets) || !targets.length || targets.length > 250 || params.id !== undefined) return false;
    const ids = targets.map(target => idParam(target?.id)).filter((id): id is string => !!id);
    if (ids.length !== targets.length) return false;
    const g = cm.sellingPlanGroups;
    const owned = await q.select({ id: g.id }).from(g).where(and(eq(g.orgId, orgId), eq(g.appId, app), inArray(g.id, ids)));
    return owned.length === ids.length;
  }
  if (params.id === undefined) return true;
  const id = idParam(params.id);
  if (!id) return false;
  const g = cm.sellingPlanGroups;
  const [row] = await q.select({ appId: g.appId }).from(g).where(and(eq(g.orgId, orgId), eq(g.id, id)));
  return row !== undefined && row.appId === app;
}

/** Refuses an app id that names no app of the shop. Null (the shop's) is always allowed. */
export async function requireShopApp(q: Queryable, orgId: string, appId: string | null): Promise<void> {
  if (appId === null) return;
  const [row] = await q.select({ id: cm.apps.id }).from(cm.apps).where(and(eq(cm.apps.orgId, orgId), eq(cm.apps.id, appId)));
  if (!row) throw new WriteError(422, "App not found", [{ field: ["appId"], message: "App not found", code: "INVALID" }]);
}
