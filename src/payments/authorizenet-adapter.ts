import type { Db } from "../db/client.ts";
import { authorizeNetFinance } from "./authorizenet-finance.ts";
import { authorizeNetClient } from "./authorizenet-client.ts";
import { base32, cardGateway, type CardConfig, type CardOptions } from "./card-gateway.ts";
import { amountOf, conflict, success, unsupported, type Receipt } from "./card-operations.ts";
import { invalid, parseWireJson } from "./gateway-wire.ts";
import type { PaymentState, Result, Route } from "./port.ts";

function refId(key: string) { return base32(key, 20); }
async function receipt(request: Result<{ transId: string; state: PaymentState; heldForReview: boolean }>): Result<Receipt> {
  const result = await request;
  return result.ok ? success({ id: result.value.transId, state: result.value.state, held: result.value.heldForReview }) : result;
}

function decode(token: string) {
  try {
    const data = parseWireJson(token);
    if (data && typeof data === "object" && Object.keys(data).length === 2 &&
        "dataDescriptor" in data && data.dataDescriptor === "COMMON.ACCEPT.INAPP.PAYMENT" &&
        "dataValue" in data && typeof data.dataValue === "string" && data.dataValue.trim())
      return { dataDescriptor: data.dataDescriptor, dataValue: data.dataValue };
  } catch { /* Invalid opaque data. */ }
  return null;
}

export function authorizeNetGateway(db: Db, route: Route, credentials: CardConfig & { apiLoginId: string; transactionKey: string },
  opts: CardOptions = {}) {
  if (!credentials.apiLoginId?.trim() || !credentials.transactionKey?.trim()) throw new TypeError("Missing Authorize.Net credentials");
  const client = authorizeNetClient({ ...credentials, currency: credentials.currency ?? "USD", fetch: opts.fetch, env: opts.env });
  return cardGateway(db, route, credentials, {
    provider: "authorizenet", finance: authorizeNetFinance(client, opts.now),
    reference: (handle, attempt) => "ck" + base32(JSON.stringify([handle, attempt]), 18),
    async confirm(f, token, key, o) {
      const opaqueData = decode(token);
      if (!opaqueData) return invalid();
      const send = f.capture === "manual" ? client.auth : client.sale;
      return receipt(send({ refId: refId(key), invoiceNumber: f.reference, amount: amountOf(f),
        opaqueData, store: f.consentId ? "recurring" : undefined }, o));
    },
    async profile(transId, consentId, key, o) {
      const detail = await client.getTransactionDetails(transId, o);
      if (!detail.ok) return detail;
      const { state, networkTransId } = detail.value;
      if (!networkTransId || !["paid", "authorized"].includes(state)) return unsupported();
      const profile = await client.createCustomerProfileFromTransaction({ refId: refId(key), transId }, o);
      if (!profile.ok) return profile;
      return success({ id: transId, state, vault: { customerId: profile.value.customerProfileId,
        methodId: profile.value.customerPaymentProfileId, networkTxId: networkTransId, mandateRef: null, schemeRef: null, consentId } });
    },
    mit(f, vault, originalAuthAmount, key, o) {
      return receipt(client.sale({ refId: refId(key), invoiceNumber: f.reference, amount: amountOf(f),
        customerProfileId: vault.customerId, customerPaymentProfileId: vault.methodId,
        subsequentAuthInformation: { originalNetworkTransId: vault.networkTxId!, originalAuthAmount, reason: "recurring" } }, o));
    },
    async adjust(kind, refTransId, amount, key, o) {
      const ref = { refId: refId(key), refTransId };
      if (kind === "void") return receipt(client.void(ref, o));
      if (kind === "capture") return receipt(client.capture({ ...ref, amount }, o));
      const detail = await client.getTransactionDetails(refTransId, o);
      if (!detail.ok) return detail;
      if (detail.value.status !== "settledSuccessfully" || !detail.value.last4) return unsupported();
      return receipt(client.refund({ ...ref, amount, last4: detail.value.last4 }, o));
    },
    async inspect(f, id, since, operation, o) {
      const transactionType = operation === "refund" ? "refundTransaction" :
        f.capture === "manual" ? "authOnlyTransaction" : "authCaptureTransaction";
      const amount = amountOf(f);
      if (!id && operation === "refund") return unsupported();
      const detail = id ? await client.getTransactionDetails(id, o) : await client.reconcileByInvoiceNumber({
        invoiceNumber: f.reference, transactionType, amount, since: new Date(since.getTime() - 300000).toISOString(),
      }, o);
      if (!detail.ok) return detail;
      const tx = detail.value;
      if ((operation !== "refund" && tx.invoiceNumber !== f.reference) || tx.transactionType !== transactionType ||
          tx.amount.minor !== amount.minor || tx.amount.currency !== amount.currency) return conflict();
      const settlementPending = tx.status === "capturedPendingSettlement";
      if (tx.state === "paid" && transactionType === "authOnlyTransaction") {
        if (!tx.settledAmount || tx.settledAmount.minor <= 0n || tx.settledAmount.minor > tx.amount.minor) return conflict();
        return success({ id: tx.transId, state: tx.state, settlementPending, captured: tx.settledAmount });
      }
      return success({ id: tx.transId, state: tx.state, settlementPending, held: tx.heldForReview });
    },
  }, opts);
}
