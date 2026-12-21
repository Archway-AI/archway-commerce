import type { CallOptions } from "../checkout/stripe.ts";
import type { Amount, Result } from "./port.ts";
import { isLivePaymentsAllowed } from "./port.ts";
import { configuration, decimal, invalid, malformed, parseAmount, post } from "./gateway-wire.ts";
import { nmiTransactions } from "./nmi-query.ts";

type Config = { environment: "sandbox" | "production"; securityKey: string; baseUrl?: string;
  fetch?: typeof fetch; env?: NodeJS.ProcessEnv };
type Billing = "recurring" | "unscheduled" | "installment";
type VaultReference = { customerVaultId: string; initialTransactionId: string };
type Purchase = { orderId: string; amount: Amount } & (
  | { paymentToken: string; vault?: { indicator: Billing; receive: (v: VaultReference) => void | Promise<void> } }
  | (VaultReference & { indicator: Billing; initiatedBy?: "customer" | "merchant" })
);
type Receipt = { transactionId: string };
type Adjustment = Receipt & { amount: Amount };
type Search = { orderId: string; amount: Amount; type: "sale" | "auth" | "capture" | "refund" };
type Match = { state: "matched"; condition: string } & Receipt;
const validOrder = (value: string) => typeof value === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(value);
const id = /^\d{1,32}$/;
const billings = ["recurring", "unscheduled", "installment"];
const origin = "https://secure.nmi.com";
const local = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/;

export function nmiClient({ securityKey, environment, baseUrl = origin, fetch: transport = fetch, env = process.env }: Config) {
  async function send(fields: Record<string, string>, o: CallOptions, write: boolean) {
    // NMI uses one host for both key types. Sandbox endpoint overrides are loopback only.
    if (!securityKey?.trim() || (environment === "production"
      ? baseUrl !== origin || !isLivePaymentsAllowed("nmi", env)
      : environment !== "sandbox" || (baseUrl !== origin && !local.test(baseUrl)))) return configuration();
    const body = new URLSearchParams({ ...fields, security_key: securityKey });
    if (environment === "sandbox") body.set("test_mode", "enabled");
    return post(baseUrl + (write ? "/api/transact.php" : "/api/query.php"), body.toString(),
      "application/x-www-form-urlencoded", o, transport, write);
  }

  async function write(fields: Record<string, string>, o: CallOptions, receive?: (v: VaultReference) => void | Promise<void>): Result<Receipt> {
    const result = await send(fields, o, true);
    if (!result.ok) return result;
    try {
      if (result.value.length > 65536) return malformed(true);
      const form = new URLSearchParams(result.value);
      if (new Set(form.keys()).size !== form.size) return malformed(true);
      const code = form.get("response_code");
      switch (form.get("response")) {
        case "2": return { ok: false, error: { kind: "decline", final: true,
          code: code === "210" ? "funds" : code === "223" ? "expired" : "other" } };
        case "3": return invalid();
        case "1": break;
        default: return malformed(true);
      }
      const transactionId = form.get("transactionid");
      if (!transactionId || !id.test(transactionId) || [securityKey, fields.payment_token, fields.customer_vault_id].includes(transactionId)) return malformed(true);
      if (fields.currency && form.has("currency") && form.get("currency") !== fields.currency) return malformed(true);
      if (fields.amount && form.has("amount") && parseAmount(form.get("amount"), fields.currency).minor !== parseAmount(fields.amount, fields.currency).minor) return malformed(true);
      if (receive) {
        const customerVaultId = form.get("customer_vault_id");
        if (!customerVaultId || [securityKey, fields.payment_token].includes(customerVaultId)) return malformed(true);
        await receive({ customerVaultId, initialTransactionId: transactionId });
      }
      return { ok: true, value: { transactionId } };
    } catch { return malformed(true); }
  }

  async function purchase(type: "sale" | "auth", p: Purchase, o: CallOptions): Result<Receipt> {
    if (!validOrder(p.orderId)) return invalid();
    try {
      const fields: Record<string, string> = { type, orderid: p.orderId, amount: decimal(p.amount), currency: p.amount.currency, dup_seconds: "120" };
      if ("paymentToken" in p) {
        if (!p.paymentToken?.trim() || "customerVaultId" in p) return invalid();
        fields.payment_token = p.paymentToken;
        fields.initiated_by = "customer";
        if (p.vault) {
          if (!billings.includes(p.vault.indicator) || typeof p.vault.receive !== "function") return invalid();
          fields.customer_vault = "add_customer";
          fields.stored_credential_indicator = "stored";
          if (p.vault.indicator !== "unscheduled") fields.billing_method = p.vault.indicator;
        }
        return write(fields, o, p.vault?.receive);
      }
      const { initiatedBy = "merchant" } = p;
      if (!p.customerVaultId?.trim() || !id.test(p.initialTransactionId) || !billings.includes(p.indicator) ||
          (initiatedBy !== "merchant" && initiatedBy !== "customer")) return invalid();
      if (p.indicator !== "unscheduled") fields.billing_method = p.indicator;
      return write({ ...fields, customer_vault_id: p.customerVaultId, initiated_by: initiatedBy,
        stored_credential_indicator: "used", initial_transaction_id: p.initialTransactionId }, o);
    } catch { return invalid(); }
  }

  async function adjust(type: "capture" | "refund", p: Adjustment, o: CallOptions): Result<Receipt> {
    if (!id.test(p.transactionId)) return invalid();
    try {
      return write({ type, transactionid: p.transactionId, amount: decimal(p.amount), currency: p.amount.currency }, o);
    } catch { return invalid(); }
  }

  async function query(fields: Record<string, string>, o: CallOptions): Result<ReturnType<typeof nmiTransactions>> {
    const result = await send(fields, o, false);
    if (!result.ok) return result;
    try {
      const value = nmiTransactions(result.value);
      if (value.some(t => t.id === securityKey || t.orderId === securityKey || t.actions.some(a => a.batch === securityKey)))
        return malformed();
      return { ok: true, value };
    } catch { return malformed(); }
  }

  return {
    sale: (p: Purchase, o: CallOptions) => purchase("sale", p, o),
    auth: (p: Purchase, o: CallOptions) => purchase("auth", p, o),
    capture: (p: Adjustment, o: CallOptions) => adjust("capture", p, o),
    refund: (p: Adjustment, o: CallOptions) => adjust("refund", p, o),
    async void(p: Receipt, o: CallOptions): Result<Receipt> {
      return id.test(p.transactionId) ? write({ type: "void", transactionid: p.transactionId }, o) : invalid();
    },
    transaction: (transaction_id: string, o: CallOptions) =>
      id.test(transaction_id) ? query({ transaction_id }, o) : Promise.resolve(invalid()),
    settlements: (start_date: string, end_date: string, o: CallOptions) =>
      query({ action_type: "sale,capture,refund", condition: "complete", start_date, end_date }, o),
    settlementBatch: (batch_id: string, o: CallOptions) =>
      query({ action_type: "sale,capture,refund", condition: "complete", batch_id }, o),
    async reconcileByOrderId(p: Search, o: CallOptions): Result<Match> {
      if (!validOrder(p.orderId)) return invalid();
      try { decimal(p.amount); } catch { return invalid(); }
      const response = await query({ order_id: p.orderId }, o);
      if (!response.ok) return response;
      const matches = response.value.flatMap(t => t.actions.filter(a => t.orderId === p.orderId && a.success &&
        a.type === p.type && a.amount.currency === p.amount.currency && a.amount.minor === p.amount.minor)
        .map(() => ({ transactionId: t.id, condition: t.condition })));
      if (matches.length === 1) return { ok: true, value: { state: "matched", ...matches[0] } };
      if (matches.length > 1) return { ok: false, error: { kind: "provider", code: "conflict", unknown: true } };
      return { ok: false, error: { kind: "retryable", code: "unavailable", outcome: "unknown" } };
    },
  };
}
