// ACP Delegated Payment port and adapters (ACP 2026-04-17 `openapi.delegate_payment.yaml` + Stripe Shared Payment Tokens).
//
// Two settlement paths behind one port:
//   1. `spt_*` (Stripe Shared Payment Token): redeemed directly through `StripePort.confirmPaymentIntent` with
//      `payment_method_data[shared_payment_granted_token]` and `Stripe-Version: 2026-09-30.preview` (Stripe SPT public preview).
//   2. `vt_*` (contract-tested test-mode stub vault token minted by `POST /api/acp/agentic_commerce/delegate_payment`):
//      enforces single-use, expiry, currency, checkout_session_id, and max_amount allowance in Postgres (`base.cm__delegated_payment_tokens`),
//      never stores raw PAN or CVC, and settles through `StripePort.confirmPaymentIntent` in Stripe test mode (or FakeStripe).
import { createHash, randomBytes } from "node:crypto";
import { and, eq, isNull, or } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { delegatedPaymentTokens } from "../db/schema.ts";
import { agentSessionRef } from "../checkout/agent.ts";
import { STRIPE_CLIENT_CALL } from "../checkout/stripe.ts";
import type { PaymentIntentResult, StripePort } from "../checkout/stripe.ts";

type Json = Record<string, any>;
const isObject = (v: unknown): v is Json => Boolean(v && typeof v === "object" && !Array.isArray(v));

export type DelegatedError = { status: 400 | 422; type: "invalid_request"; code: string; message: string; param?: string };

export type MintedVaultToken = { id: string; created: string; metadata: Record<string, string> };

/** The vault is keyed by the token's digest: a copy of the database does not hold a token that can be redeemed. */
const vaultKey = (token: string) => createHash("sha256").update(token).digest("hex");

/** Display metadata a platform may attach. It is kept small, and a value that looks like card data, or a key that names it, is dropped. */
const SENSITIVE_METADATA_KEY = /card|number|pan|cvc|cvv|secret|token|password|credential/i;
function safeMetadata(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isObject(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (Object.keys(out).length >= 8) break;
    if (typeof v !== "string" || k.length > 40 || v.length > 128 || SENSITIVE_METADATA_KEY.test(k) || /\d(?:[ -]?\d){8,}/.test(v)) continue;
    out[k] = v;
  }
  return out;
}

/** Validates and mints a single-use scoped vault token (`vt_...`) without storing or logging raw card data. */
export async function mintDelegatedPaymentToken(
  db: Db,
  orgId: string,
  body: unknown,
  now = () => new Date(),
): Promise<{ ok: true; token: MintedVaultToken } | { ok: false; error: DelegatedError }> {
  if (!isObject(body)) {
    return { ok: false, error: { status: 400, type: "invalid_request", code: "invalid_request", message: "Request body must be a JSON object." } };
  }
  const pm = body.payment_method;
  if (!isObject(pm) || pm.type !== "card") {
    return { ok: false, error: { status: 400, type: "invalid_request", code: "invalid_card", message: "payment_method.type must be 'card'.", param: "$.payment_method.type" } };
  }
  if (pm.card_number_type !== "fpan" && pm.card_number_type !== "network_token") {
    return { ok: false, error: { status: 400, type: "invalid_request", code: "invalid_card", message: "payment_method.card_number_type must be 'fpan' or 'network_token'.", param: "$.payment_method.card_number_type" } };
  }
  const digits = typeof pm.number === "string" ? pm.number.replace(/[\s-]/g, "") : "";
  if (!/^\d{12,19}$/.test(digits)) {
    return { ok: false, error: { status: 400, type: "invalid_request", code: "invalid_card", message: "payment_method.number must be a 12-19 digit test card number.", param: "$.payment_method.number" } };
  }
  if (!["credit", "debit", "prepaid"].includes(pm.display_card_funding_type)) {
    return { ok: false, error: { status: 400, type: "invalid_request", code: "invalid_card", message: "payment_method.display_card_funding_type must be credit, debit, or prepaid.", param: "$.payment_method.display_card_funding_type" } };
  }

  const allowance = body.allowance;
  if (!isObject(allowance)) {
    return { ok: false, error: { status: 400, type: "invalid_request", code: "invalid_request", message: "allowance is required.", param: "$.allowance" } };
  }
  if (allowance.reason !== "one_time") {
    return { ok: false, error: { status: 400, type: "invalid_request", code: "invalid_request", message: "allowance.reason must be 'one_time'.", param: "$.allowance.reason" } };
  }
  if (typeof allowance.max_amount !== "number" || !Number.isSafeInteger(allowance.max_amount) || allowance.max_amount < 0) {
    return { ok: false, error: { status: 400, type: "invalid_request", code: "invalid_request", message: "allowance.max_amount must be a non-negative integer in minor units.", param: "$.allowance.max_amount" } };
  }
  if (typeof allowance.currency !== "string" || !/^[a-z]{3}$/.test(allowance.currency)) {
    return { ok: false, error: { status: 400, type: "invalid_request", code: "invalid_request", message: "allowance.currency must be a lowercase 3-letter ISO-4217 code.", param: "$.allowance.currency" } };
  }
  if (typeof allowance.checkout_session_id !== "string" || !allowance.checkout_session_id.trim()) {
    return { ok: false, error: { status: 400, type: "invalid_request", code: "invalid_request", message: "allowance.checkout_session_id is required.", param: "$.allowance.checkout_session_id" } };
  }
  // The merchant id the checkout advertises (payment handler config) is the shop's own id. An allowance for any other merchant is not one this shop can honor.
  if (typeof allowance.merchant_id !== "string" || !allowance.merchant_id.trim() || allowance.merchant_id.trim().toLowerCase() !== orgId.toLowerCase()) {
    return { ok: false, error: { status: 400, type: "invalid_request", code: "invalid_request", message: "allowance.merchant_id must be this merchant's id, as advertised in the checkout's payment handler.", param: "$.allowance.merchant_id" } };
  }
  const expiresAt = typeof allowance.expires_at === "string" ? new Date(allowance.expires_at) : null;
  const current = now();
  if (!expiresAt || Number.isNaN(expiresAt.getTime()) || expiresAt <= current) {
    return { ok: false, error: { status: 400, type: "invalid_request", code: "invalid_request", message: "allowance.expires_at must be a future RFC 3339 timestamp.", param: "$.allowance.expires_at" } };
  }
  if (!Array.isArray(body.risk_signals)) {
    return { ok: false, error: { status: 400, type: "invalid_request", code: "invalid_request", message: "risk_signals must be an array.", param: "$.risk_signals" } };
  }
  const blocked = body.risk_signals.some((r: unknown) => isObject(r) && r.action === "blocked");
  if (blocked) {
    return { ok: false, error: { status: 422, type: "invalid_request", code: "invalid_card", message: "Card blocked by risk signals.", param: "$.risk_signals" } };
  }
  const metadata = safeMetadata(body.metadata);

  // Raw PAN and CVC are discarded here; only the last 4 digits and Stripe-style test outcome are kept.
  const last4 = digits.slice(-4);
  const outcome: "succeed" | "decline" = last4 === "0002" || last4 === "0341" ? "decline" : "succeed";
  const brand = typeof pm.display_brand === "string" && pm.display_brand ? pm.display_brand : digits.startsWith("4") ? "visa" : digits.startsWith("5") ? "mastercard" : "card";
  const id = `vt_test_${randomBytes(12).toString("hex")}`;

  await db.insert(delegatedPaymentTokens).values({
    orgId,
    id: vaultKey(id),
    checkoutSessionId: agentSessionRef(allowance.checkout_session_id),
    merchantId: allowance.merchant_id.trim(),
    maxAmountMinor: BigInt(allowance.max_amount),
    currency: allowance.currency.toUpperCase(),
    outcome,
    cardBrand: brand,
    cardLast4: last4,
    expiresAt,
    metadata,
    createdAt: current,
  });

  return { ok: true, token: { id, created: current.toISOString(), metadata } };
}

export type SettleDelegatedInput = {
  token: string;
  checkoutSessionId: string;
  /** The payment attempt this redemption belongs to. A vault token is reserved for it and spent only when the provider has answered. */
  attemptId: string;
  amountMinor: bigint;
  currency: string;
  /** The attempt's fixed provider key (src/checkout/core.ts). Never built from a checkout id, a token or any capability. */
  idempotencyKey: string;
  receiptEmail: string;
  metadata: Record<string, string>;
  shipping?: { name: string; address: { line1: string; line2?: string; city?: string; state?: string; postal_code?: string; country?: string } };
  stripe: StripePort;
  /** The test vault is configured (`CheckoutDeps.acpTestVault`) and the shop is in Stripe test mode. Without it a `vt_*` token is not redeemed. */
  testVault: boolean;
  /** The shop takes live payments. A `pm_*` or `tok_*` token is a Stripe test fixture and is not redeemed then. */
  livemode: boolean;
  now?: () => Date;
};

/**
 * Redeems a delegated payment token:
 *   - `spt_*`: calls Stripe Shared Payment Token preview API (`payment_method_data[shared_payment_granted_token]`).
 *   - `vt_*`: validates and consumes the scoped single-use vault allowance row, then charges via Stripe test PaymentMethod (`pm_card_visa`).
 *   - `pm_*` / `tok_*`: charges directly via Stripe test PaymentMethod or card token, in Stripe test mode only.
 */
export async function settleDelegatedPayment(db: Db, orgId: string, input: SettleDelegatedInput): Promise<PaymentIntentResult> {
  const token = input.token.trim();
  const currency = input.currency.toLowerCase();
  const amount = Number(input.amountMinor);
  /** A refusal made here: the provider was not asked. `simulated` is the vault's stand-in for the provider's own card decline. */
  const decline = (code: string, message: string, simulated = false): PaymentIntentResult => ({
    id: "", status: "failed", amount, amountReceived: 0, currency, chargeId: null, clientSecret: null, declineCode: code, errorMessage: message,
    ...(simulated ? {} : { local: true as const }),
  });

  if (token.startsWith("spt_")) {
    return input.stripe.confirmPaymentIntent({
      amount,
      currency,
      sharedPaymentGrantedToken: token,
      receiptEmail: input.receiptEmail,
      metadata: input.metadata,
      shipping: input.shipping,
    }, input.idempotencyKey, STRIPE_CLIENT_CALL);
  }

  if (token.startsWith("vt_")) {
    if (!input.testVault) return decline("payment_declined", "Unsupported payment token format.");
    const now = (input.now ?? (() => new Date()))();
    const [row] = await db.select().from(delegatedPaymentTokens)
      .where(and(eq(delegatedPaymentTokens.orgId, orgId), eq(delegatedPaymentTokens.id, vaultKey(token))));
    if (!row) return decline("payment_declined", "Delegated payment token was not found.");
    // A token reserved for this attempt passed every check below when it was reserved. The same attempt coming back (a lost answer, a crash after the
    // token was spent) must reach the provider with the fixed key and get the first try's answer, not be refused here for a clock that moved on.
    const mine = row.reservedAttemptId === input.attemptId;
    if (!mine) {
      if (row.usedAt) return decline("payment_declined", "Delegated payment token has already been used.");
      if (row.expiresAt <= now) return decline("payment_declined", "Delegated payment token has expired.");
    }
    if (row.checkoutSessionId !== agentSessionRef(input.checkoutSessionId)) {
      return decline("payment_declined", "Delegated payment token is scoped to a different checkout session.");
    }
    if (row.merchantId.toLowerCase() !== orgId.toLowerCase()) {
      return decline("payment_declined", "Delegated payment token is scoped to a different merchant.");
    }
    if (row.currency.toLowerCase() !== currency) {
      return decline("payment_declined", `Delegated payment token currency ${row.currency.toLowerCase()} does not match checkout currency ${currency}.`);
    }
    if (input.amountMinor > row.maxAmountMinor) {
      return decline("payment_declined", "Checkout total exceeds the delegated payment token's max_amount allowance.");
    }
    // Reserve the single-use token for this attempt. The same attempt may come back to it after a transient failure; no other may take it.
    if (!mine) {
      const claimed = await db.update(delegatedPaymentTokens)
        .set({ reservedAttemptId: input.attemptId })
        .where(and(
          eq(delegatedPaymentTokens.orgId, orgId), eq(delegatedPaymentTokens.id, row.id), isNull(delegatedPaymentTokens.usedAt),
          or(isNull(delegatedPaymentTokens.reservedAttemptId), eq(delegatedPaymentTokens.reservedAttemptId, input.attemptId)),
        ))
        .returning({ id: delegatedPaymentTokens.id });
      if (!claimed.length) return decline("payment_declined", "Delegated payment token has already been used.");
    }
    const spend = () => db.update(delegatedPaymentTokens).set({ usedAt: now })
      .where(and(eq(delegatedPaymentTokens.orgId, orgId), eq(delegatedPaymentTokens.id, row.id), isNull(delegatedPaymentTokens.usedAt)));
    if (row.outcome === "decline") {
      await spend();
      return decline("card_declined", "Your card was declined.", true);
    }

    // A throw here leaves the token reserved, not spent: the provider may not have heard of it, and the same attempt may try again.
    const answer = await input.stripe.confirmPaymentIntent({
      amount,
      currency,
      paymentMethod: "pm_card_visa",
      receiptEmail: input.receiptEmail,
      metadata: input.metadata,
      shipping: input.shipping,
    }, input.idempotencyKey, STRIPE_CLIENT_CALL);
    await spend();
    return answer;
  }

  if (token.startsWith("pm_") || token.startsWith("tok_")) {
    if (input.livemode) return decline("payment_declined", "Test payment tokens (pm_*, tok_*) are accepted only in Stripe test mode.");
    return input.stripe.confirmPaymentIntent({
      amount,
      currency,
      ...(token.startsWith("pm_") ? { paymentMethod: token } : { cardToken: token }),
      receiptEmail: input.receiptEmail,
      metadata: input.metadata,
      shipping: input.shipping,
    }, input.idempotencyKey, STRIPE_CLIENT_CALL);
  }

  return decline("payment_declined", "Unsupported payment token format (expected spt_*, vt_*, pm_*, or tok_*).");
}
