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

function fail(message: string) {
  return { success: false, userErrors: [{ code: fallbackCode, field, message }] };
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
      if (!balance) return fail("This payment schedule has no outstanding payment to remind the buyer about.");
      params = { id: order.id, scheduleId: key.id, expectedVersion: order.version, expectedRevision: balance.revision };
    }
    const result = await runGoverned(ctx, action, params, { field, allowedCodes, fallbackCode });
    return result.ok ? { success: true, userErrors: [] } : { success: false, userErrors: result.userErrors };
  },
};
