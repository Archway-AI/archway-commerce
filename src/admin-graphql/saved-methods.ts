import { and, eq, isNull } from "drizzle-orm";
import { customerPaymentMethods, customers } from "../db/schema.ts";
import { paramsDigest } from "../governance/canonical.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, runGoverned } from "./mutations.ts";
import { customerNode } from "./queries.ts";
import { paymentMethodNode } from "./subscriptions.ts";

async function savedMethod(ctx: AdminGraphqlCtx, id: string, showRevoked = false) {
  const key = parseTypedGid(id, "CustomerPaymentMethod");
  if (key?.kind !== "uuid") return null;
  const m = customerPaymentMethods;
  const [row] = await ctx.db.select({ method: m, customer: customers }).from(m)
    .innerJoin(customers, and(eq(customers.orgId, m.orgId), eq(customers.id, m.customerId)))
    .where(and(eq(m.orgId, ctx.orgId), eq(m.id, key.id), isNull(customers.redactedAt),
      showRevoked ? undefined : isNull(m.revokedAt)));
  return row ?? null;
}

export async function savedMethodNode(ctx: AdminGraphqlCtx, id: string, showRevoked = false) {
  const row = await savedMethod(ctx, id, showRevoked);
  return row ? paymentMethodNode(ctx, row.method) : null;
}

export const savedMethodQueryResolvers = {
  customerPaymentMethod: (_: unknown, args: { id: string; showRevoked?: boolean | null }, ctx: AdminGraphqlCtx) =>
    savedMethodNode(ctx, args.id, args.showRevoked === true),
};

type Request = { customerPaymentMethodId: string; email?: Record<string, unknown> | null };

export const savedMethodMutationResolvers = {
  customerPaymentMethodSendUpdateEmail: async (_: unknown, args: Request, ctx: AdminGraphqlCtx) => {
    const action = "cm.customer.request_payment_method_update";
    const field = ["customerPaymentMethodId"];
    const invalid = (message: string, path = field) => ({ customer: null, userErrors: [{ field: path, message, code: "INVALID" }] });
    for (const [key, value] of Object.entries(args.email ?? {})) {
      if (value != null && !(key === "bcc" && Array.isArray(value) && !value.length)) {
        return invalid("Payment method notices use the configured shop sender, customer and template.", ["email", key]);
      }
    }
    const graphqlDigest = paramsDigest({ action, args });
    const prior = await findPriorGovRequest(ctx, action);
    if (prior && prior.graphqlDigest !== graphqlDigest) return invalid("The idempotency key was used with different parameters.");
    const row = await savedMethod(ctx, args.customerPaymentMethodId, !!prior);
    if (!row || (prior && prior.customerId !== row.customer.id)) return invalid("Payment method not found.");
    const result = await runGoverned(ctx, action, prior ?? {
      customerId: row.customer.id, paymentMethodId: row.method.id, graphqlDigest,
    }, { field });
    if (!result.ok) return { customer: null, userErrors: result.userErrors };
    return { customer: customerNode(ctx, row.customer), userErrors: [] };
  },
};
