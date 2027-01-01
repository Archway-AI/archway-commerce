// Admin routes of subscriptions, under /admin/v1/orgs/:orgId. Every write is a governed action: the planner checks the request and names the action,
// governance decides, and the executor in executors.ts runs it.
import { and, eq } from "drizzle-orm";
import type { Context, Hono } from "hono";
import type { AdminKit } from "../admin/kit.ts";
import { WriteError } from "../admin/input.ts";
import { withReadOnlyOrgTx } from "../db/client.ts";
import { sellingPlanGroups, subscriptionContracts } from "../db/schema.ts";
import { credentialOf } from "../governance/auth.ts";
import { GovernanceError, isOwnerPerson } from "../governance/port.ts";
import { findOrder } from "../orders/common.ts";
import { present as presentContract, readContracts } from "./contracts.ts";
import { groupInput, present, readGroups } from "./plans.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GROUP_APP_REASON = "Only an owner can choose which app owns a selling plan group";

/**
 * Only an owner names a group's app (plans.ts groupOwner), so a staff person or an agent key that asks to is refused here, before governance stores a
 * request: a pending request it could never run would only wait for an approver. Asking for the owner the group already has (`current`) changes nothing.
 */
function requireGroupAppChooser(c: Context, asked: string | null | undefined, current: string | null) {
  if (asked !== undefined && asked !== current && !isOwnerPerson(credentialOf(c).actor)) throw new GovernanceError(403, "owner_only", GROUP_APP_REASON);
}

export function registerSubscriptionRoutes(app: Hono, kit: AdminKit): void {
  const { db, org, write, read, id, version } = kit;

  // Selling plan groups
  app.get(`${org}/selling-plan-groups`, read(async (_db, orgId) => ({ groups: (await readGroups(db, orgId)).map(present) })));
  app.get(`${org}/selling-plan-groups/:groupId`, read(async (_db, orgId, c) => {
    const [group] = await readGroups(db, orgId, { groupId: id(c, "groupId") });
    if (!group) throw new WriteError(404, "Selling plan group not found");
    return present(group);
  }));
  app.post(`${org}/selling-plan-groups`, write("cm.selling_plan_group.create", async (_o, body, c) => {
    requireGroupAppChooser(c, groupInput(body, true).appId, null);
    return { body };
  }));
  app.patch(`${org}/selling-plan-groups/:groupId`, write("cm.selling_plan_group.update", async (orgId, body, c) => {
    const { appId } = groupInput(body);
    const groupId = id(c, "groupId");
    if (appId !== undefined) {
      const [row] = await db.select({ appId: sellingPlanGroups.appId }).from(sellingPlanGroups).where(and(eq(sellingPlanGroups.orgId, orgId), eq(sellingPlanGroups.id, groupId)));
      if (!row) throw new WriteError(404, "Selling plan group not found");
      requireGroupAppChooser(c, appId, row.appId);
    }
    return { id: groupId, expectedVersion: version(c, body), body };
  }));
  app.delete(`${org}/selling-plan-groups/:groupId`, write("cm.selling_plan_group.delete", async (_o, body, c) => ({ id: id(c, "groupId"), expectedVersion: version(c, body) })));

  // Subscription contracts: read them, and cancel, pause, resume or skip one for the customer (the customer's own requests come through the Customer Account API).
  app.get(`${org}/subscription-contracts`, read(async (_db, orgId, c) => {
    const customerId = c.req.query("customerId");
    const originOrderId = c.req.query("originOrderId");
    if (originOrderId !== undefined && !UUID.test(originOrderId)) throw new WriteError(400, "originOrderId must be a UUID");
    const originOrderRef = c.req.query("originOrderRef")?.trim() || undefined;
    const rawLimit = c.req.query("limit");
    let limit: number | undefined;
    if (rawLimit !== undefined) {
      limit = Number(rawLimit);
      if (!/^\d+$/.test(rawLimit) || limit < 1 || limit > 500) throw new WriteError(400, "limit must be between 1 and 500");
    }
    return withReadOnlyOrgTx(db, orgId, async () => {
      let resolvedOrderId = originOrderId?.toLowerCase();
      if (originOrderRef) {
        let refOrderId: string;
        if (UUID.test(originOrderRef)) {
          refOrderId = originOrderRef.toLowerCase();
        } else {
          try {
            refOrderId = (await findOrder(db, orgId, originOrderRef)).id;
          } catch (error) {
            if (error instanceof WriteError && error.status === 404) return { contracts: [] };
            throw error;
          }
        }
        if (resolvedOrderId && resolvedOrderId !== refOrderId) return { contracts: [] };
        resolvedOrderId = refOrderId;
      }
      return { contracts: (await readContracts(db, orgId, { customerId: customerId || undefined, originOrderId: resolvedOrderId, limit })).map(presentContract) };
    });
  }));
  app.get(`${org}/subscription-contracts/:contractId`, read(async (_db, orgId, c) => {
    const [contract] = await readContracts(db, orgId, { id: id(c, "contractId") });
    if (!contract) throw new WriteError(404, "Subscription contract not found");
    return presentContract(contract);
  }));
  const act = (action: "cm.subscription.cancel" | "cm.subscription.pause" | "cm.subscription.resume" | "cm.subscription.skip") =>
    write(action, async (orgId, body, c) => {
      const contractId = id(c, "contractId");
      const [row] = await db.select({ id: subscriptionContracts.id }).from(subscriptionContracts).where(and(eq(subscriptionContracts.orgId, orgId), eq(subscriptionContracts.id, contractId)));
      if (!row) throw new WriteError(404, "Subscription contract not found");
      const by = typeof body.by === "string" && body.by.trim() ? body.by.trim().slice(0, 200) : "staff";
      return { contractId, by };
    });
  app.post(`${org}/subscription-contracts/:contractId/cancel`, act("cm.subscription.cancel"));
  app.post(`${org}/subscription-contracts/:contractId/pause`, act("cm.subscription.pause"));
  app.post(`${org}/subscription-contracts/:contractId/resume`, act("cm.subscription.resume"));
  app.post(`${org}/subscription-contracts/:contractId/skip`, act("cm.subscription.skip"));
  // Which app owns the contract (db/0807), or none: an owner's. Only that app may then change it.
  app.post(`${org}/subscription-contracts/:contractId/app`, write("cm.subscription.assign_app", async (orgId, body, c) => {
    const contractId = id(c, "contractId");
    if (body.appId !== null && (typeof body.appId !== "string" || !UUID.test(body.appId))) throw new WriteError(400, "appId must be an app's id, or null to give the contract back to the shop");
    const [row] = await db.select({ id: subscriptionContracts.id }).from(subscriptionContracts).where(and(eq(subscriptionContracts.orgId, orgId), eq(subscriptionContracts.id, contractId)));
    if (!row) throw new WriteError(404, "Subscription contract not found");
    return { contractId, appId: body.appId };
  }));
}
