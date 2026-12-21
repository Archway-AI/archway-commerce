import { createHash } from "node:crypto";
import { evidenceFields } from "./evidence.ts";
import { stripeMinimumMinor } from "../checkout/minimum.ts";
import type { CallOptions, RetrievedSession, StripePort } from "../checkout/stripe.ts";
import { CHECKOUT_CURRENCIES, CurrencyError } from "../money/currencies.ts";
import { fromStripeAmount, money, toStripeAmount } from "../money/money.ts";
import { authorizationDeadline, isLivePaymentsAllowed } from "./port.ts";
import type { Amount, Capability, Failure, Payment, PaymentGatewayPort, Refund, Result, Route, Write } from "./port.ts";

class ForeignIntent extends Error {}
class ClosedEvidenceWindow extends Error {}
class SavedEvidenceDraft extends Error {}
export class InvalidStripeResponse extends Error {}

export function stripeFailure(error: unknown): Failure {
  if (error instanceof SavedEvidenceDraft) return { kind: "provider", code: "saved_draft", unknown: false };
  if (error instanceof InvalidStripeResponse) return { kind: "provider", code: "malformed", unknown: true };
  if (error instanceof ClosedEvidenceWindow || error instanceof ForeignIntent || error instanceof CurrencyError) return { kind: "provider", code: "invalid", unknown: false };
  const e = error as { type?: string; code?: string; decline_code?: string; statusCode?: number } | null;
  if (e?.type === "StripeCardError") {
    const reason = e.decline_code ?? e.code;
    const code = reason === "insufficient_funds" ? "funds" : reason === "authentication_required" ? "authentication"
      : reason === "expired_card" ? "expired" : "other";
    return { kind: "decline", code, final: code !== "authentication" };
  }
  if (e?.type === "StripeIdempotencyError" || e?.statusCode === 409) return { kind: "provider", code: "conflict", unknown: true };
  if (e?.type === "StripeRateLimitError" || e?.statusCode === 429) return { kind: "retryable", code: "rate", outcome: "unknown" };
  if (e?.type === "StripeAuthenticationError" || e?.type === "StripePermissionError") return { kind: "provider", code: "configuration", unknown: false };
  if (e?.type === "StripeInvalidRequestError") return { kind: "provider", code: "invalid", unknown: false };
  const timeout = e?.code === "ETIMEDOUT" || e?.type === "StripeConnectionError";
  return { kind: "retryable", code: timeout ? "timeout" : "unavailable", outcome: "unknown" };
}

export async function stripeCall<T>(
  options: CallOptions, write: boolean, run: (next: () => CallOptions) => Promise<T>, classify = stripeFailure,
): Result<T> {
  const { timeoutMs, retries } = options;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || (retries !== 0 && (write || retries !== 1))) {
    return { ok: false, error: { kind: "provider", code: "invalid", unknown: false } };
  }
  const deadline = performance.now() + timeoutMs;
  const next = (): CallOptions => {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw Object.assign(new Error(), { code: "ETIMEDOUT" });
    return { timeoutMs: remaining, retries: 0 };
  };
  // Keep the retry budget here so the SDK cannot spend a full deadline per attempt.
  for (let attempt = 0; ; attempt++) {
    try {
      return { ok: true, value: await run(next) };
    } catch (err) {
      const error = classify(err);
      if (attempt >= retries || error.kind !== "retryable" || performance.now() >= deadline) return { ok: false, error };
    }
  }
}

const unsupported = async (): Result<never> => ({ ok: false, error: { kind: "provider", code: "unsupported", unknown: false } });

export class StripeGatewayAdapter implements PaymentGatewayPort {
  readonly route: Route;
  readonly capabilities: Capability = Object.freeze({
    supportsHostedCheckout: false, supportsEmbeddedElements: false, supportsVaultMit: false,
    supportsAsyncMethods: false, supportsManualCapture: true, supportsFinalPartialCapture: true, supportsDisputeEvidence: true,
    supportsPayoutSync: false, supportsPartialRefunds: true, supportedCurrencies: Object.freeze([...CHECKOUT_CURRENCIES]),
  });
  readonly #stripe: StripePort;
  readonly #env: NodeJS.ProcessEnv;

  constructor(route: Route, stripe: StripePort, env: NodeJS.ProcessEnv = process.env) {
    if (route.paymentProvider !== "stripe") throw new TypeError("Expected a Stripe route");
    this.route = Object.freeze({ ...route });
    this.#stripe = stripe;
    this.#env = env;
    Object.freeze(this);
  }

  minimum(currency: string, settlement: string) {
    return stripeMinimumMinor(currency, settlement);
  }

  private async call<T>(options: CallOptions, write: boolean, run: (next: () => CallOptions) => Promise<T>): Result<T> {
    if (this.route.live && !isLivePaymentsAllowed("stripe", this.#env)) {
      return { ok: false, error: { kind: "provider", code: "configuration", unknown: false } };
    }
    return stripeCall(options, write, run);
  }

  private payment(id: string, session: RetrievedSession): Payment {
    const checkoutId = session.metadata?.checkout_id ?? session.client_reference_id;
    if (session.id !== id || session.livemode !== this.route.live || session.metadata?.org_id !== this.route.orgId
      || !checkoutId || !session.currency || session.amount_total == null
      || (session.status !== "open" && session.status !== "expired" && session.status !== "complete")
      || !["paid", "unpaid", "no_payment_required"].includes(session.payment_status)) throw new InvalidStripeResponse();
    const intent = session.payment_intent;
    const charge = typeof intent === "object" ? intent?.latest_charge : null;
    return {
      state: session.status === "expired" ? "expired" : session.status === "open" ? "open"
        : session.payment_status === "unpaid" ? "processing" : "paid",
      amount: money(fromStripeAmount(session.amount_total, session.currency), session.currency),
      sessionId: id, checkoutId, paymentId: typeof intent === "string" ? intent : intent?.id ?? null,
      chargeId: typeof charge === "string" ? charge : charge?.id ?? null,
    };
  }

  retrieveSessionStatus(id: string, options: CallOptions): Result<Payment> {
    return this.call(options, false, async next => this.payment(id, await this.#stripe.retrieveSession(id, next())));
  }

  expireSession({ sessionId }: Write & { sessionId: string }, options: CallOptions): Result<Payment> {
    return this.call(options, true, async next => {
      const payment = this.payment(sessionId, await this.#stripe.retrieveSession(sessionId, next()));
      if (payment.state !== "open") return payment;
      await this.#stripe.expireSession(sessionId, next());
      return { ...payment, state: "expired" };
    });
  }

  async refund({ key, paymentId, amount }: Write & { paymentId: string; amount: Amount }, options: CallOptions): Result<Refund> {
    if (!key.trim() || !paymentId.trim() || amount.minor <= 0n) return { ok: false, error: { kind: "provider", code: "invalid", unknown: false } };
    return this.call<Refund>(options, true, async next => {
      const wire = toStripeAmount(amount.minor, amount.currency);
      const refund = await this.#stripe.createRefund({ payment_intent: paymentId, amount: wire }, key, next());
      if (refund.amount !== wire || !refund.id) throw new InvalidStripeResponse();
      const status = refund.status === "canceled" ? "failed" : refund.status === "requires_action" ? "pending" : refund.status;
      if (status !== "succeeded" && status !== "pending" && status !== "failed") throw new InvalidStripeResponse();
      return { id: refund.id, paymentId, amount, status };
    });
  }

  private checkoutForIntent(intent: { id: string; livemode?: boolean; metadata?: Record<string, string> }, paymentId: string, preflight = false): string {
    const checkoutId = intent?.metadata?.checkout_id;
    if (intent?.id !== paymentId || intent.livemode !== this.route.live || intent.metadata?.org_id !== this.route.orgId
      || typeof checkoutId !== "string" || !checkoutId.trim()) throw preflight ? new ForeignIntent() : new InvalidStripeResponse();
    return checkoutId;
  }

  async capture({ key, paymentId, amount }: Write & { paymentId: string; amount: Amount }, options: CallOptions): Result<Payment> {
    if (!key.trim() || !paymentId.trim() || typeof amount.minor !== "bigint" || amount.minor <= 0n) {
      return { ok: false, error: { kind: "provider", code: "invalid", unknown: false } };
    }
    const stripe = this.#stripe;
    const capture = stripe.capturePaymentIntent;
    if (!capture) return unsupported();
    return this.call<Payment>(options, true, async next => {
      const wire = toStripeAmount(amount.minor, amount.currency);
      const original = await stripe.retrievePaymentIntent(paymentId, next());
      const checkoutId = this.checkoutForIntent(original, paymentId, true);
      if (original.status !== "requires_capture" || (original.currency && original.currency.toUpperCase() !== amount.currency.toUpperCase()) ||
          (original.amount_capturable != null && original.amount_capturable < wire)) throw new InvalidStripeResponse();
      const intent = await capture.call(stripe, paymentId, { amount_to_capture: wire }, key, next());
      if (this.checkoutForIntent(intent, paymentId) !== checkoutId) throw new InvalidStripeResponse();
      if (typeof intent.currency !== "string" || intent.currency.toUpperCase() !== amount.currency.toUpperCase()
        || !Number.isSafeInteger(intent.amountReceived) || (intent.status === "succeeded" ? intent.amountReceived !== wire : intent.amountReceived < wire)
        || !Number.isSafeInteger(intent.amount) || intent.amount < intent.amountReceived) throw new InvalidStripeResponse();
      const state = intent.status === "succeeded" ? "paid" : intent.status === "processing" ? "processing"
        : intent.status === "requires_capture" ? "authorized" : intent.status === "requires_action" ? "action"
        : intent.status === "canceled" ? "voided" : intent.status === "requires_payment_method" ? "declined" : null;
      if (!state) throw new InvalidStripeResponse();
      return { state, amount, paymentId, chargeId: intent.chargeId, sessionId: null, checkoutId };
    });
  }

  async void({ key, paymentId }: Write & { paymentId: string }, options: CallOptions): Result<Payment> {
    if (!key.trim() || !paymentId.trim()) return { ok: false, error: { kind: "provider", code: "invalid", unknown: false } };
    return this.call<Payment>(options, true, async next => {
      const original = await this.#stripe.retrievePaymentIntent(paymentId, next());
      const checkoutId = this.checkoutForIntent(original, paymentId, true);
      if (original.status !== "requires_capture") throw new InvalidStripeResponse();
      const intent = await this.#stripe.cancelPaymentIntent(paymentId, key, next());
      if (this.checkoutForIntent(intent, paymentId) !== checkoutId) throw new InvalidStripeResponse();
      if (intent.status !== "canceled" || typeof intent.currency !== "string" || !/^[A-Za-z]{3}$/.test(intent.currency)
        || intent.amount == null || !Number.isSafeInteger(intent.amount) || intent.amount < 0) throw new InvalidStripeResponse();
      try {
        const amount = money(fromStripeAmount(intent.amount, intent.currency), intent.currency);
        return { state: "voided", amount, paymentId, chargeId: intent.chargeId ?? null, sessionId: null, checkoutId };
      } catch (error) {
        if (error instanceof ClosedEvidenceWindow || error instanceof ForeignIntent || error instanceof CurrencyError) throw new InvalidStripeResponse();
        throw error;
      }
    });
  }

  retrievePayment(paymentId: string, options: CallOptions): Result<Payment> {
    return this.call<Payment>(options, false, async next => {
      const intent = await this.#stripe.retrievePaymentIntent(paymentId, next());
      const checkoutId = this.checkoutForIntent(intent, paymentId);
      const state = intent.status === "requires_capture" ? "authorized" : intent.status === "canceled" ? "voided"
        : intent.status === "succeeded" ? "paid" : "processing";
      const wire = state === "paid" ? intent.amount_received : intent.amount;
      if (!intent.currency || wire == null || !Number.isSafeInteger(wire) || wire <= 0 ||
          (state === "authorized" && intent.amount_capturable !== wire) ||
          (state === "paid" && (intent.amount_capturable !== 0 || intent.amount == null || wire > intent.amount)) ||
          (state === "voided" && intent.amount_received !== 0)) throw new InvalidStripeResponse();
      const amount = money(fromStripeAmount(wire, intent.currency), intent.currency);
      const payment: Payment = { state, amount, paymentId, checkoutId, sessionId: null, chargeId: intent.latest_charge };
      if (state === "authorized") {
        const deadline = intent.capture_before != null ? new Date(intent.capture_before * 1000)
          : authorizationDeadline(new Date((intent.created ?? NaN) * 1000));
        if (!Number.isFinite(deadline.getTime())) throw new InvalidStripeResponse();
        payment.authorizationExpiresAt = deadline;
      }
      return payment;
    });
  }

  readonly createSession: PaymentGatewayPort["createSession"] = unsupported;
  readonly confirm: PaymentGatewayPort["confirm"] = unsupported;
  readonly findOperation: PaymentGatewayPort["findOperation"] = unsupported;
  readonly vault: PaymentGatewayPort["vault"] = unsupported;
  readonly chargeMit: PaymentGatewayPort["chargeMit"] = unsupported;
  readonly submitEvidence: PaymentGatewayPort["submitEvidence"] = async (p, options) => {
    const stripe = this.#stripe;
    const { uploadEvidence, updateDispute, retrieveDispute } = stripe;
    if (!updateDispute || !retrieveDispute || (p.attachments?.length && !uploadEvidence)) return unsupported();
    let evidence: Record<string, string>;
    try {
      if (p.fileRefs?.length || !p.disputeId.trim() || !p.key.trim()) throw new TypeError();
      evidence = evidenceFields(p);
    } catch {
      return { ok: false, error: { kind: "provider", code: "invalid", unknown: false } };
    }
    let reconciling = p.reconcile;
    const outcome = await this.call<void>(options, true, async next => {
      const submitted = (result: Awaited<ReturnType<typeof retrieveDispute>>) => {
        if (result.id !== p.disputeId || result.livemode !== this.route.live || !result.evidence_details ||
          !Number.isInteger(result.evidence_details.submission_count) || result.evidence_details.submission_count < 0) throw new InvalidStripeResponse();
        return result.evidence_details.submission_count > 0;
      };
      if (p.reconcile) {
        const prior = await retrieveDispute.call(stripe, p.disputeId, next());
        if (submitted(prior)) return;
        reconciling = false;
        if (p.reconcileOnly || prior.evidence_details.past_due || !["needs_response", "warning_needs_response"].includes(prior.status)) throw new ClosedEvidenceWindow();
        if (prior.evidence_details.has_evidence === true) throw new SavedEvidenceDraft();
        if (prior.evidence_details.has_evidence !== false) throw new InvalidStripeResponse();
      }
      const ensureOpen = () => {
        if (p.reconcileOnly || (p.dueBy && p.dueBy.getTime() <= Date.now())) throw new ClosedEvidenceWindow();
      };
      ensureOpen();
      const uploaded = new Map<string, string>();
      const filePrefix = p.key.startsWith("evidence:") ? p.key.replace(/^evidence:/, "evidence_file:") : `${p.key}:file`;
      for (const [index, file] of (p.attachments ?? []).entries()) {
        const digest = createHash("sha256").update(file.bytes).digest("hex");
        const existing = uploaded.get(digest);
        if (existing) {
          evidence[file.field] = existing;
          continue;
        }
        const fileKey = `${filePrefix}:${index}`;
        const upload = async () => {
          const result = await uploadEvidence!.call(stripe, file, fileKey, next());
          if (!result.id?.startsWith("file_")) throw new InvalidStripeResponse();
          return result.id;
        };
        const id = p.persistFile ? await p.persistFile(fileKey, digest, upload) : await upload();
        uploaded.set(digest, id);
        evidence[file.field] = id;
      }
      ensureOpen();
      const result = await updateDispute.call(stripe, p.disputeId, evidence, p.key, next());
      if (!submitted(result)) throw new InvalidStripeResponse();
    });
    if (reconciling && !outcome.ok && outcome.error.kind === "provider") {
      return { ok: false, error: { ...outcome.error, unknown: true } };
    }
    return outcome;
  };
}
