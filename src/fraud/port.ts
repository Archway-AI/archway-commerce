// FraudProviderPort (payments Wave 2 ADR §3.2): fraud decisions and chargeback guarantees from Signifyd or NoFraud. The subject carries PII
// to the provider under contract; nothing on FraudResult or FraudWebhookFact holds PII, so what Commerce persists (case id, decision,
// guarantee, score, closed-vocabulary reason codes, revision) never does either (§3.6).
import type { CallOptions } from "../checkout/stripe.ts";
import type { MailingAddress } from "../orders/address.ts";
import type { Amount, PaymentProviderId, Result, Write } from "../payments/port.ts";

export type FraudProviderId = "none" | "signifyd" | "nofraud";
export type ActiveFraudProviderId = Exclude<FraudProviderId, "none">;
export type FraudDecision = "approve" | "review" | "decline";
export type FraudEvaluationState = "queued" | "submitted" | "decided" | "failed" | "cancelled" | "overridden";
export type FraudEvaluationMode = "pre_auth" | "post_auth";
export type GuaranteeDisposition = "pending" | "approved" | "declined" | "submitted" | "won" | "lost";
export type RiskLevel = "LOW" | "MEDIUM" | "HIGH";

export type FraudSubject = Write & {
  orderId: string | null; checkoutId: string; amount: Amount; createdAt: string;
  paymentSignals: { avs: string | null; cvv: string | null; bin: string | null; last4: string | null;
    gateway: PaymentProviderId; providerPaymentId: string | null };
  deviceSessionId: string | null; buyerIp: string | null;
  // PII is sent to the provider under contract and is NOT persisted by Commerce (see §3.6).
  buyer: { email: string | null; phone: string | null };
  billing: MailingAddress | null; shipping: MailingAddress | null;
  lines: { sku: string | null; title: string; quantity: number; unitMinor: bigint }[];
};
/** Before `confirm`, on routes where Commerce calls PaymentGatewayPort.confirm itself. */
export type FraudPreAuthRequest = FraudSubject;
/** After payment, for the order `ensureOrder` created. */
export type FraudOrderRequest = FraudSubject & { orderId: string };
export type FraudResult = {
  caseId: string; decision: FraudDecision; score: number | null;
  guarantee: GuaranteeDisposition | null; reasonCodes: string[];
};

/** A verified, normalized provider webhook. The raw body is used for the signature only and never kept (§3.6). */
export type FraudWebhookFact = {
  provider: ActiveFraudProviderId;
  /** Provider event id, or a digest of (case, action, updated timestamp) when the provider sends none: the dedupe key. */
  eventId: string;
  caseId: string;
  decision: FraudDecision | null;
  guarantee: GuaranteeDisposition | null;
  claimId: string | null;
  /** Monotonic provider revision (an ISO timestamp or an integer as text). Older revisions are stored and ignored. */
  providerRevision: string;
  score: number | null;
  reasonCodes: string[];
};

export interface FraudProviderPort {
  readonly id: FraudProviderId;
  readonly accountRef?: string;
  readonly live?: boolean;
  /** Only where Commerce calls confirm(). */
  evaluatePreAuth?(p: FraudPreAuthRequest, o: CallOptions): Result<FraudResult>;
  submitSale(p: FraudSubject, o: CallOptions): Result<FraudResult>;
  recordFulfillment(p: Write & { caseId: string; fulfillmentId: string; carrier: string | null; tracking: string | null }, o: CallOptions): Result<void>;
  recordReturn(p: Write & { caseId: string; refundId: string; amount: Amount }, o: CallOptions): Result<void>;
  recordCancellation(p: Write & { caseId: string }, o: CallOptions): Result<void>;
  submitClaim?(p: Write & { caseId: string; disputeId: string; reason: string; amount?: Amount }, o: CallOptions): Result<{ claimId: string }>;
  retrieve(p: { caseId: string }, o: CallOptions): Result<FraudResult>;
}

/** §3.1 level mapping for the appended `cm__order_risk_assessments` row. */
export const decisionRiskLevel = (decision: FraudDecision): RiskLevel => (decision === "approve" ? "LOW" : decision === "review" ? "MEDIUM" : "HIGH");

/** The `cm_fraud_eval_reason_format` and `cm_fraud_eval_reasons` CHECKs: at most 32 codes over [A-Za-z0-9_.:-]. Anything else is dropped. */
export function closedReasonCodes(values: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string" || !/^[A-Za-z0-9_.:-]{1,64}$/.test(value) || out.includes(value)) continue;
    out.push(value);
    if (out.length === 32) break;
  }
  return out;
}
