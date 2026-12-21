import type { Db } from "../db/client.ts";
import { base32, cardGateway, type CardConfig, type CardOptions } from "./card-gateway.ts";
import { amountOf, conflict, success, unsupported } from "./card-operations.ts";
import { nmiFinance } from "./nmi-finance.ts";
import { nmiClient } from "./nmi-client.ts";
import type { PaymentState, Route, Vault } from "./port.ts";

function state(condition: string, kind: string): PaymentState {
  switch (condition) {
    case "complete": return "paid";
    case "pendingsettlement": return kind === "refund" ? "processing" : "paid";
    case "pendingcapture": case "pending": return kind === "auth" ? "authorized" : "processing";
    case "canceled": return "voided";
    case "failed": case "abandoned": return "declined";
    default: return "processing";
  }
}

export function nmiGateway(db: Db, route: Route, credentials: CardConfig & { securityKey: string }, opts: CardOptions = {}) {
  if (!credentials.securityKey?.trim()) throw new TypeError("Missing NMI key");
  const client = nmiClient({ securityKey: credentials.securityKey, environment: credentials.environment, fetch: opts.fetch, env: opts.env });
  return cardGateway(db, route, credentials, {
    provider: "nmi", finance: nmiFinance(client, opts.now),
    reference(handle, attempt) {
      const prefix = /^[a-zA-Z0-9_-]{1,20}$/.test(handle) ? handle : base32(handle, 20);
      return "ck_" + prefix + "_" + base32(attempt, 16);
    },
    async confirm(f, paymentToken, _key, o) {
      let vault: Vault | undefined;
      const send = f.capture === "manual" ? client.auth : client.sale;
      const result = await send({ orderId: f.reference, amount: amountOf(f), paymentToken,
        vault: f.consentId ? { indicator: "recurring", receive({ customerVaultId, initialTransactionId }) {
          vault = { customerId: customerVaultId, methodId: customerVaultId, mandateRef: null, networkTxId: initialTransactionId,
            schemeRef: null, consentId: f.consentId! };
        } } : undefined }, o);
      return result.ok ? success({ id: result.value.transactionId, state: f.capture === "manual" ? "authorized" : "paid", vault }) : result;
    },
    async mit(f, vault, _original, _key, o) {
      const result = await client.sale({ orderId: f.reference, amount: amountOf(f), indicator: "recurring",
        customerVaultId: vault.methodId, initialTransactionId: vault.networkTxId! }, o);
      return result.ok ? success({ id: result.value.transactionId, state: "paid" }) : result;
    },
    async adjust(kind, transactionId, amount, _key, o) {
      const result = await client[kind]({ transactionId, amount }, o);
      return result.ok ? success({ id: result.value.transactionId,
        state: kind === "capture" ? "paid" : kind === "void" ? "voided" : "processing" }) : result;
    },
    async inspect(f, id, _since, operation, o) {
      const type = operation === "refund" ? "refund" : f.capture === "manual" ? "auth" : "sale";
      const amount = amountOf(f);
      if (!id) {
        // Two equal partial credits can share the original order id.
        if (type === "refund") return unsupported();
        const found = await client.reconcileByOrderId({ orderId: f.reference, amount, type }, o);
        return found.ok ? success({ id: found.value.transactionId, state: state(found.value.condition, type), settlementPending: found.value.condition === "pendingsettlement" }) : found;
      }
      const result = await client.transaction(id, o);
      if (!result.ok) return result;
      const [tx] = result.value;
      if (result.value.length !== 1 || tx.id !== id || tx.orderId !== f.reference || !tx.actions.some(a => a.success &&
          a.amount.currency === amount.currency && (a.type === type && a.amount.minor === amount.minor ||
          type === "auth" && a.type === "capture" && a.amount.minor <= amount.minor))) return conflict();
      const status = state(tx.condition, type);
      const settlementPending = tx.condition === "pendingsettlement";
      if (type === "auth" && status === "paid") {
        const captures = tx.actions.filter(a => a.success && a.type === "capture");
        const captured = captures[0]?.amount;
        if (captures.length !== 1 || captured.currency !== amount.currency || captured.minor <= 0n ||
            captured.minor > amount.minor) return conflict();
        return success({ id, state: status, settlementPending, captured });
      }
      return success({ id, state: status, settlementPending });
    },
  }, opts);
}
