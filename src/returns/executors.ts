// What each return, exchange and return-policy action does when governance lets it run (src/governance/executors.ts hands this file the one-transaction write wrapper).
// Each executor validates its stored plain-JSON parameters with the same parsers the planners in admin.ts used.
// Return actions do not move money, except exchange settlement (`cm.return.settle_exchange`), which runs only when Stripe is configured and enforces the payments-shop guard.
// A refund is its own request, `cm.payment.refund`, which names the return in its parameters.
import { lockOrder } from "../orders/common.ts";
import { moneySnapshot, processReturn, stampReturnReceipt, type ProcessPlan } from "./process.ts";
import { relatedReturns } from "./history.ts";
import { removeFromReturn, type RemovePlan } from "./remove.ts";
import { deliveriesOf, writeDelivery, type DeliveryPlan } from "./delivery.ts";
import { disposeReturn, dispositionsOf, restockReturn, type DispositionInput } from "./reverse.ts";
import { WriteError } from "../admin/input.ts";
import type { StripePort } from "../checkout/stripe.ts";
import type { EmailDeps } from "../email/config.ts";
import { deliverEmailsInBackground } from "../email/deliver.ts";
import type { Write } from "../content/executors.ts";
import type { Db, Tx } from "../db/client.ts";
import type { Params } from "../governance/port.ts";
import type { Executor, Executors } from "../governance/run.ts";
import { PAYMENTS_SHOP_CODE, paymentsShopMessage, requirePaymentsShop } from "../ops/payments-shop.ts";
import type { CompletePayment } from "../orders/drafts.ts";
import { parseSettleMode, settleExchangeCharge } from "./exchange.ts";
import { parseReturnPolicyInput, saveReturnPolicy } from "./policy.ts";
import {
  approveReturn, checkedRequestPlan, createOpenReturn, declineReturn, loadReturn,
  parseDeclineBody, parseItems, receiveReturn, requestReturn, transitionReturn, type ReturnTransition,
} from "./store.ts";

const text = (p: Params, name: string) => p[name] as string;
const version = (p: Params) => p.expectedVersion as number;

export type ReturnExecutorDeps = {
  stripe?: StripePort;
  checkout?: CompletePayment;
  paymentsShop?: string;
  afterWrite?: (db: Db) => void;
};

const defaultPay: CompletePayment = { publicUrl: "http://127.0.0.1:4318", storefrontUrl: "http://127.0.0.1:3000", tag: { env: "local", host: "127.0.0.1:4318" } };

async function orderSnapshot(tx: Tx, orgId: string, saved: { id: string; order: { id: string } }) {
  const order = await lockOrder(tx, orgId, saved.order.id);
  return { money: moneySnapshot(order), related: await relatedReturns(tx, orgId, order.id, saved.id) };
}

export function returnExecutors(write: Write, deps: ReturnExecutorDeps = {}, email?: EmailDeps): Executors {
  // Snapshot the order when the return starts or is decided, before later
  // inspections and refunds can change a replay's nested order history.
  const initial = (status: 200 | 201, run: (tx: Tx, orgId: string, p: Params, by: string) => ReturnType<typeof requestReturn>) =>
    write(status, async (tx, org, p, requestId, requester) => {
      if (status === 200) await lockOrder(tx, org, (await loadReturn(tx, org, text(p, "id"))).orderId);
      const result = await run(tx, org, p, requester.display);
      await stampReturnReceipt(tx, org, requestId);
      return { ...result, ...await orderSnapshot(tx, org, result.return) };
    });

  const transition = (action: ReturnTransition): Executor => (ctx, p) =>
    write(200, async (tx, org, _params, requestId) => {
      const result = await transitionReturn(tx, org, text(p, "id"), action, version(p), ctx.requester.app);
      await stampReturnReceipt(tx, org, requestId);
      return {
        ...result, ...await orderSnapshot(tx, org, result.return),
        dispositions: await dispositionsOf(tx, org, result.return.id),
        deliveries: await deliveriesOf(tx, org, result.return.id),
      };
    })(ctx, p);

  const delivery = (operation: "create" | "update"): Executor => async (ctx, p) => {
    const result = await write(200, async (tx, org, params, requestId) => {
      const plan = params as DeliveryPlan;
      if ((operation === "create") !== (plan.deliveryId === null)) throw new WriteError(400, "Invalid reverse delivery operation.");
      const saved = await writeDelivery(tx, org, plan, requestId, ctx.requester.app);
      await stampReturnReceipt(tx, org, requestId);
      return { ...saved, ...await orderSnapshot(tx, org, saved.return) };
    })(ctx, p);
    if (email && p.notifyCustomer === true) void deliverEmailsInBackground(ctx.db, email);
    return result;
  };

  const executors: Executors = {
    "cm.return.remove": (ctx, p) => write(200, async (tx, org, params, requestId) => {
      const saved = await removeFromReturn(tx, org, params as RemovePlan, requestId, ctx.requester.app);
      return { ...saved, ...await orderSnapshot(tx, org, saved.return) };
    })(ctx, p),
    "cm.return.delivery_create": delivery("create"),
    "cm.return.delivery_update": delivery("update"),
    "cm.return.request": initial(201, (tx, org, p, by) => requestReturn(tx, org, checkedRequestPlan(p.plan), by)),
    "cm.return.create": initial(201, (tx, org, p, by) => createOpenReturn(tx, org, checkedRequestPlan(p.plan), by)),
    "cm.return.approve": initial(200, (tx, org, p) => approveReturn(tx, org, text(p, "id"))),
    "cm.return.decline": initial(200, (tx, org, p) => declineReturn(tx, org, text(p, "id"), parseDeclineBody({ declineReason: p.declineReason, declineNote: p.declineNote }))),
    "cm.return.receive": async (ctx, p) => {
      const result = await write(200, (tx, org) => receiveReturn(tx, org, text(p, "id"), version(p), parseItems(p.returnLineItems)))(ctx, p);
      if (email) void deliverEmailsInBackground(ctx.db, email);
      return result;
    },
    "cm.return.restock": write(200, (tx, org, p, requestId) => restockReturn(tx, org, text(p, "id"), version(p), parseItems(p.returnLineItems), (p.locationId ?? null) as string | null, requestId)),
    "cm.return.dispose": (ctx, p) => write(200, async (tx, org, _params, requestId) => {
      const saved = await disposeReturn(tx, org, text(p, "id"), version(p), p.dispositions as DispositionInput[], requestId, ctx.requester.app);
      return { ...saved, ...await orderSnapshot(tx, org, saved.return) };
    })(ctx, p),
    "cm.return.process": (ctx, p) => write(200, async (tx, org, _params, requestId) => ({
      processedReturn: await processReturn(tx, org, p as ProcessPlan, requestId, ctx.requester.app),
    }))(ctx, p),
    "cm.return.close": transition("cm.return.close"),
    "cm.return.cancel": transition("cm.return.cancel"),
    "cm.return.reopen": transition("cm.return.reopen"),
    "cm.return_policy.set": write(200, (tx, org, p) => saveReturnPolicy(tx, org, parseReturnPolicyInput(p.patch), p.expectedVersion === undefined ? undefined : version(p))),
  };

  if (deps.stripe) {
    const stripe = deps.stripe;
    const pay = deps.checkout ?? defaultPay;
    executors["cm.return.settle_exchange"] = async ({ db, orgId, requestId }, p) => {
      requirePaymentsShop(deps.paymentsShop, orgId, () => new WriteError(409, paymentsShopMessage, [{ field: [], message: paymentsShopMessage, code: PAYMENTS_SHOP_CODE }]));
      const result = await settleExchangeCharge(db, stripe, pay, orgId, requestId, {
        returnId: text(p, "returnId"),
        amountMinor: p.amountMinor as number,
        mode: parseSettleMode(p.mode),
      });
      deps.afterWrite?.(db);
      return result;
    };
  }

  return executors;
}
