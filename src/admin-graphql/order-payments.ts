import { fractionDigits } from "../format.ts";
import { paramsDigest } from "../governance/canonical.ts";
import { minorAsNumber } from "../money/money.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { adminGid, parseMoneyToMinor } from "./gids.ts";
import { findPriorGovRequest, runGoverned } from "./mutations.ts";
import { authorizationView, findOrderByGid, findOrderTransactionByGid, loadSettlementTransaction, matchesAuthorization } from "./queries.ts";

type CaptureInput = {
  id: string;
  parentTransactionId: string;
  amount: string;
  currency?: string | null;
  finalCapture?: boolean | null;
};

const voidErrors = new Set(["TRANSACTION_NOT_FOUND", "AUTH_NOT_SUCCESSFUL", "AUTH_NOT_VOIDABLE", "GENERIC_ERROR"]);

async function settle(ctx: AdminGraphqlCtx, args: CaptureInput | { parentTransactionId: string }) {
  const capture = "id" in args;
  const action = capture ? "cm.orders.capture" : "cm.orders.void";
  const field = capture ? ["input", "parentTransactionId"] : ["parentTransactionId"];
  const invalid = (message: string, code: string, path = field) => ({
    transaction: null, userErrors: [{ field: path, message, code: capture || voidErrors.has(code) ? code : "GENERIC_ERROR" }],
  });
  const { credential } = ctx;
  if (credential.sharedToken || credential.app || credential.actor.kind !== "person") {
    return invalid("Only a person can capture or void an authorization.", "ACCESS_DENIED");
  }
  if (!ctx.directiveKey && !ctx.hono.req.header("idempotency-key")) return invalid("Idempotency-Key is required.", "INVALID");
  const parent = await findOrderTransactionByGid(ctx, args.parentTransactionId);
  if (!parent) return invalid("Transaction not found.", "TRANSACTION_NOT_FOUND");
  const orderId = capture ? args.id : adminGid("Order", parent.orderId);
  const order = await findOrderByGid(ctx, orderId);
  if (!order || order.id !== parent.orderId) return invalid("Transaction not found on this order.", "TRANSACTION_NOT_FOUND");
  if (parent.kind !== "authorization" || parent.status !== "succeeded") {
    return invalid("A successful authorization is required.", "AUTH_NOT_SUCCESSFUL");
  }
  if (!matchesAuthorization(parent, order)) {
    return invalid("The transaction is not the order's authorization.", "AUTH_NOT_VOIDABLE");
  }
  let amount = parent.amountMinor;
  if (capture) {
    const currency = order.currency.trim();
    if ((args.currency ?? order.shopCurrency?.trim() ?? currency) !== currency) {
      return invalid("Use the order's presentment currency.", "INVALID", ["input", "currency"]);
    }
    const value = String(args.amount).trim();
    const minor = parseMoneyToMinor(value, currency);
    if (minor === null || minor <= 0n || minor > parent.amountMinor || minor > BigInt(Number.MAX_SAFE_INTEGER)
        || /[1-9]/.test(value.split(".")[1]?.slice(fractionDigits(currency)) ?? "")) {
      return invalid("Enter an exact positive amount within the authorization.", "INVALID", ["input", "amount"]);
    }
    amount = minor;
  }
  // The gateway supports a single capture. Shopify ignores finalCapture for such authorizations.
  const graphqlDigest = paramsDigest({ action, args });
  const prior = await findPriorGovRequest(ctx, action);
  if (prior && prior.graphqlDigest !== graphqlDigest) {
    return invalid("The idempotency key was used with different parameters.", "IDEMPOTENCY_KEY_PARAMETER_MISMATCH");
  }
  if (!prior) {
    const open = await authorizationView(ctx, order);
    if (!open?.resolvable || open.id !== parent.id || (capture && !open.capturable)) {
      return invalid("This authorization is unavailable for settlement.", capture ? "INVALID" : "AUTH_NOT_VOIDABLE");
    }
    if (capture && amount !== open.capturableMinor) {
      return invalid("Capture the remaining order balance after held tenders.", "INVALID", ["input", "amount"]);
    }
  }
  const params = prior ?? { orderId: order.id, graphqlDigest, ...(capture && { amountMinor: minorAsNumber(amount) }) };
  const result = await runGoverned(ctx, action, params, capture ? { field } : { field, allowedCodes: voidErrors, fallbackCode: "GENERIC_ERROR" });
  if (!result.ok) return { transaction: null, userErrors: result.userErrors };
  ctx.memo.clear();
  const updated = await findOrderByGid(ctx, orderId);
  const eventId = `manual_${capture ? "capture" : "void"}:order:${order.id}:${result.request.id}:${amount}`;
  const transaction = updated && await loadSettlementTransaction(ctx, updated, eventId);
  if (!transaction) return invalid("The settlement transaction is unavailable.", "GENERIC_ERROR");
  return { transaction, userErrors: [] };
}

export const orderPaymentMutationResolvers = {
  orderCapture: (_: unknown, { input }: { input: CaptureInput }, ctx: AdminGraphqlCtx) => settle(ctx, input),
  transactionVoid: (_: unknown, args: { parentTransactionId: string }, ctx: AdminGraphqlCtx) => settle(ctx, args),
};
