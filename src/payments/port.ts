import type { CallOptions } from "../checkout/stripe.ts";
import type { paymentAccounts, paymentMerchantAccounts } from "../db/schema.ts";

export type PaymentAccount = typeof paymentAccounts.$inferSelect;
export type MerchantAccount = typeof paymentMerchantAccounts.$inferSelect;

export type PaymentProviderId = "stripe" | "braintree" | "adyen" | "nmi" | "authorizenet" | "paypal";
export type Route = Readonly<{
  orgId: string;
  paymentProvider: PaymentProviderId;
  accountId: string;
  merchantAccountId: string;
  live: boolean;
}>;
export type Amount = { minor: bigint; currency: string };
export type Write = { key: string };
export type Capability = Readonly<{
  supportsHostedCheckout: boolean;
  supportsEmbeddedElements: boolean;
  supportsVaultMit: boolean;
  supportsAsyncMethods: boolean;
  supportsManualCapture: boolean;
  supportsFinalPartialCapture?: boolean;
  supportsDisputeEvidence: boolean;
  supportsPayoutSync: boolean;
  supportsPartialRefunds: boolean;
  supportedCurrencies: readonly string[];
}>;
export type Failure =
  | { kind: "decline"; code: "funds" | "authentication" | "expired" | "other"; final: boolean }
  | { kind: "retryable"; code: "timeout" | "rate" | "unavailable"; outcome: "unsent" | "unknown" }
  | {
    kind: "provider";
    code: "configuration" | "unsupported" | "invalid" | "conflict" | "saved_draft" | "malformed";
    unknown: boolean;
    reason?: "shipping_address_mismatch" | "shipping_address_mismatch_after_capture" | "ambiguous_refund";
  };
export type Result<T> = Promise<{ ok: true; value: T } | { ok: false; error: Failure }>;
export type PaymentState = "open" | "action" | "processing" | "authorized" | "paid" | "declined" | "expired" | "voided";
export type Payment = {
  authorizationExpiresAt?: Date; state: PaymentState; amount: Amount; sessionId: string | null; paymentId: string | null;
  chargeId: string | null; settlementPending?: boolean; actionRef?: string; checkoutId: string;
};
export function authorizationDeadline(created: Date): Date {
  return new Date(created.getTime() + 5 * 86_400_000);
}

export type Vault = {
  customerId: string; methodId: string; mandateRef: string | null; networkTxId: string | null;
  schemeRef: string | null; consentId: string;
};
export type Session = { id: string; clientRef: string; redirectUrl?: string };
export type ShippingAddressInput = {
  name?: string;
  address1: string;
  address2?: string;
  city: string;
  provinceCode?: string;
  zip?: string;
  countryCode: string;
};
export type Purchase = Write & {
  checkoutId: string; amount: Amount; method: string; capture: "auto" | "manual";
  returnUrl: string; consentId?: string; snapshotId: string;
  /** Provider method types excluded from this session at checkout. */
  blockedPaymentMethods?: readonly string[];
  shippingRequired?: boolean;
  shippingAddress?: ShippingAddressInput;
};
export type Refund = { id: string; paymentId: string; amount: Amount; status: "pending" | "succeeded" | "failed" };
export type RefundCandidate = {
  id: string;
  status: string;
  amountMinor: string;
  currency: string;
  createdAt: string | null;
  correlationTag: string | null;
};

export interface PaymentGatewayPort {
  readonly route: Route;
  readonly capabilities: Capability;
  readonly finance?: ProviderFinancePort;
  minimum(currency: string, settlement: string): bigint | null;
  createSession(p: Purchase, o: CallOptions): Result<Session>;
  retrieveSessionStatus(id: string, o: CallOptions): Result<Payment>;
  expireSession(p: Write & { sessionId: string }, o: CallOptions): Result<Payment>;
  /** `method` names a Venmo wallet nonce, for the provider fields only a Venmo sale may carry. */
  confirm(p: Write & { sessionId: string; token: string; deviceData?: string; method?: "venmo" }, o: CallOptions): Result<Payment>;
  retrievePayment(id: string, o: CallOptions): Result<Payment>;
  findOperation(key: string, o: CallOptions): Result<Payment | Refund | null>;
  capture(p: Write & { paymentId: string; amount: Amount }, o: CallOptions & { attemptFence?: number }): Result<Payment>;
  void(p: Write & { paymentId: string }, o: CallOptions & { attemptFence?: number }): Result<Payment>;
  refund(p: Write & { paymentId: string; amount: Amount }, o: CallOptions): Result<Refund>;
  vault(p: Write & { sessionId: string; consentId: string }, o: CallOptions): Result<Vault>;
  chargeMit(p: Write & { checkoutId: string; amount: Amount; vault: Vault; cycleId: string; snapshotId: string; attemptNumber: number; claimFence: number }, o: CallOptions): Result<Payment>;
  submitEvidence(p: Write & import("./evidence.ts").EvidenceWrite, o: CallOptions): Result<void>;
}

export type Page<T> = { rows: T[]; next: string | null };
export type Cursor = { since: string; cursor: string | null };
export type Payout = { id: string; created: string; amount: Amount; state: string; kind: "payout" | "batch" };
export type Movement = {
  state?: string;
  id: string; payoutId: string | null; paymentId: string | null; type: string; created: string;
  // Settlement summaries can report gross alone. Missing fees and net are unavailable.
  presentment: Amount | null; gross: Amount; fee: Amount | null; net: Amount | null; fx: string | null;
};

export interface ProviderFinancePort {
  getBalance(o: CallOptions): Result<Amount[] | null>;
  listPayouts(p: Cursor, o: CallOptions): Result<Page<Payout>>;
  listBalanceTransactions(p: Cursor & { payoutId?: string }, o: CallOptions): Result<Page<Movement>>;
}

export function isLivePaymentsAllowed(provider: PaymentProviderId | "zonos" | "signifyd" | "nofraud", env: NodeJS.ProcessEnv): boolean {
  const setting = env.ARCHWAY_ALLOW_LIVE_PAYMENTS;
  return setting === undefined ? provider === "stripe" && env.ARCHWAY_ALLOW_LIVE_STRIPE === "1" : setting === "1";
}
