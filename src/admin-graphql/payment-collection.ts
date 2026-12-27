import { reminderBalance } from "../email/notice-queue.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { adminGid, parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, runGoverned } from "./mutations.ts";
import { findPaymentScheduleOrder } from "./payment-terms.ts";
import { findOrderByGid } from "./queries.ts";

const action = "cm.order.send_payment_reminder";
const field = ["paymentScheduleId"];
const fallbackCode = "PAYMENT_REMINDER_SEND_UNSUCCESSFUL";
const allowedCodes = new Set([fallbackCode, "GOVERNANCE_DENIED", "PENDING_APPROVAL"]);

function fail(message: string, at: string[] | null = field) {
  return { success: null, userErrors: [{ code: fallbackCode, field: at, message }] };
}

export const paymentCollectionMutationResolvers = {
  paymentReminderSend: async (_: unknown, { paymentScheduleId }: { paymentScheduleId: string }, ctx: AdminGraphqlCtx) => {
    const key = parseTypedGid(paymentScheduleId, "PaymentSchedule");
    if (key?.kind !== "uuid") return fail("Payment schedule not found.");
    const prior = await findPriorGovRequest(ctx, action);
    if (prior && prior.scheduleId !== key.id) return fail("This key already identifies a different request.");
    const order = prior ? await findOrderByGid(ctx, adminGid("Order", String(prior.id)))
      : await findPaymentScheduleOrder(ctx, key.id);
    if (!order) return fail("Payment schedule not found.");
    let params = prior;
    if (!params) {
      if (!order.email) return fail("The order has no email address.");
      const balance = await reminderBalance(ctx.db, order, key.id);
      if (!balance) {
        if (order.manualPaymentTerms?.completedAt || order.financialStatus === "paid") return fail("Payment schedule is already completed", null);
        return fail("A payment reminder requires an open schedule with a due date and an outstanding balance.", null);
      }
      params = { id: order.id, scheduleId: key.id, expectedVersion: order.version, expectedRevision: balance.revision };
    }
    const result = await runGoverned(ctx, action, params, { field, allowedCodes, fallbackCode });
    if (result.ok) return { success: true, userErrors: [] };
    if (result.userErrors[0]?.code === fallbackCode) return fail(result.userErrors[0].message, null);
    return { success: false, userErrors: result.userErrors };
  },
};
