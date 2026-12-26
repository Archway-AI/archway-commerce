import { readContracts } from "../subscriptions/contracts.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { runGoverned } from "./mutations.ts";
import { canReadContract, contractNode, findContract } from "./subscriptions.ts";

type StatusInput = { subscriptionContractId: string; actor?: "CUSTOMER" | "MERCHANT" | "PARTNER" | null };
const allowedCodes = new Set(["INVALID", "CONTRACT_TERMINATED", "PENDING_APPROVAL", "GOVERNANCE_DENIED"]);

function setStatus(action: "cm.subscription.pause" | "cm.subscription.resume" | "cm.subscription.cancel") {
  return async (_parent: unknown, { subscriptionContractId, actor }: StatusInput, ctx: AdminGraphqlCtx) => {
    const field = ["subscriptionContractId"];
    const missing = { contract: null, userErrors: [{ field, code: "INVALID", message: "Subscription contract does not exist" }] };
    const contract = await findContract(ctx, subscriptionContractId);
    if (!contract) return missing;

    // actor attributes the request. Only the authenticated caller supplies its authority.
    const by = actor ?? (ctx.credential.app ? "PARTNER" : "MERCHANT");
    const ran = await runGoverned(ctx, action, { contractId: contract.id, by, statusUpdate: true }, { field, allowedCodes });
    if (!ran.ok) return { contract: null, userErrors: ran.userErrors };

    // The cached row is from before the change. Ownership could also have changed since execution.
    const [updated] = await readContracts(ctx.db, ctx.orgId, { id: contract.id });
    if (!updated || !canReadContract(ctx, updated)) return missing;
    return { contract: contractNode(ctx, updated), userErrors: [] };
  };
}

export const subscriptionLifecycleMutationResolvers = {
  subscriptionContractPause: setStatus("cm.subscription.pause"),
  subscriptionContractActivate: setStatus("cm.subscription.resume"),
  subscriptionContractCancel: setStatus("cm.subscription.cancel"),
};
