import { evidenceFields } from "./evidence.ts";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import type { CallOptions } from "../checkout/stripe.ts";
import type { Db, Tx } from "../db/client.ts";
import { orgInScope, withOrg } from "../db/org-scope.ts";
import { checkouts, paymentAccounts as accounts, paymentMerchantAccounts as merchants, paymentConsents } from "../db/schema.ts";
import { CHECKOUT_CURRENCIES } from "../money/currencies.ts";
import { fromMinor, money, subtractMinor, toMinor } from "../money/money.ts";
import { logger } from "../ops/log.ts";
import {
  BRAINTREE_AMBIGUOUS_REFUND_ERROR,
  braintreeRefundOrderId,
  digest,
  operationStore,
  scoped,
  type Facts,
} from "./braintree-operations.ts";
import {
  acceptedThreeDSecure,
  authenticationFields,
  braintreeCall,
  BraintreeFailure,
  evidenceFilename,
  isVenmoProfileId,
  rejectProvider,
  transport,
  validDeviceData,
  validDomains,
  type BraintreeCredentials,
  type BraintreeEvidence,
  type BraintreeGateway,
  type ChallengeProof,
  type PaymentMethodNonce,
  type Transaction,
  type TransactionResult,
} from "./braintree-sdk.ts";
import {
  authorizationDeadline,
  isLivePaymentsAllowed,
  type Amount,
  type Payment,
  type PaymentGatewayPort,
  type PaymentState,
  type Purchase,
  type Refund,
  type RefundCandidate,
  type Result,
  type Route,
  type Session,
  type Write,
} from "./port.ts";

const REFUND_CANDIDATE_CLOCK_SKEW_MS = 5 * 60_000;

// Uncategorized evidence omits the optional category. A shipping date is not proof of receipt.
const textCategories: Record<string, string> = { shipping_carrier: "CARRIER_NAME", shipping_tracking_number: "TRACKING_NUMBER" };

function attachmentName(row: BraintreeEvidence) {
  if (row.filename || row.fileName) return row.filename || row.fileName;
  if (!row.url) return;
  try { return decodeURIComponent(new URL(row.url).pathname.split("/").at(-1) ?? ""); }
  catch { return; }
}

async function checked<T extends { success: boolean }>(request: Promise<T>) {
  try {
    const result = await request;
    if (result?.success === false) rejectProvider("invalid");
    if (result?.success !== true) rejectProvider("malformed", true);
    return result;
  } catch (error) {
    if (error instanceof BraintreeFailure) throw error;
    const type = error instanceof Error ? error.name : "";
    const status = Number(error && typeof error === "object" && "statusCode" in error ? error.statusCode : undefined);
    if (type === "tooManyRequestsError" || status === 429)
      throw new BraintreeFailure({ kind: "retryable", code: "rate", outcome: "unknown" });
    if (["authenticationError", "authorizationError", "notFoundError", "invalidKeysError", "upgradeRequired"].includes(type) ||
      (status >= 400 && status < 500 && status !== 408) ||
      (type === "unexpectedError" && error instanceof Error && /^Unexpected HTTP response: 4(?!08)\d{2}$/.test(error.message)))
      rejectProvider("invalid");
    rejectProvider("malformed", true);
  }
}

const states: Record<string, PaymentState> = {
  authorized: "authorized",
  submitted_for_settlement: "paid",
  settling: "paid",
  settled: "paid",
  processor_declined: "declined",
  gateway_rejected: "declined",
  failed: "declined",
  settlement_declined: "declined",
  voided: "voided",
  settlement_pending: "processing",
  authorizing: "processing",
  authorization_expired: "expired",
};

function decimal(amount: Amount) {
  if (amount.minor <= 0n || !CHECKOUT_CURRENCIES.includes(amount.currency)) rejectProvider("invalid");
  return fromMinor(amount.minor, amount.currency);
}

function accepted(result: TransactionResult, sale?: "confirm" | "chargeMit") {
  if (result.success && result.transaction) return result.transaction;
  if (result.transaction?.status === "gateway_rejected" && result.transaction.gatewayRejectionReason === "token_issuance") {
    if (sale === "confirm") throw new BraintreeFailure({ kind: "retryable", code: "unavailable", outcome: "unsent" });
    if (sale === "chargeMit") throw new BraintreeFailure({ kind: "decline", code: "other", final: false });
  }
  if (result.transaction && states[result.transaction.status] === "declined")
    throw new BraintreeFailure({ kind: "decline", code: "other", final: true });
  return rejectProvider(result.success ? "malformed" : "invalid", result.success);
}

type Options = { gateway?: BraintreeGateway; env?: NodeJS.ProcessEnv; now?: () => Date };
type TokenOptions = CallOptions & { domains?: readonly string[] };
export type ResolveAmbiguousBraintreeRefundInput = {
  operationKey: string;
  refundTransactionId: string;
  actor: string;
  reason?: string;
};
export type RetrievedBraintreeRefund = Refund & {
  readonly correlationTag: string | null;
};
function braintreeRefundCorrelationTag(child: Pick<Transaction, "orderId">, parent: Pick<Transaction, "orderId">): string | null {
  const rawChildOrderId = typeof child.orderId === "string" && child.orderId.trim() ? child.orderId.trim() : null;
  const rawParentOrderId = typeof parent.orderId === "string" && parent.orderId.trim() ? parent.orderId.trim() : null;
  return rawChildOrderId && rawChildOrderId !== rawParentOrderId ? rawChildOrderId : null;
}

export function isBraintreeRefundCorrelationTagForKey(tag: string, operationKey: string): boolean {
  const normalized = tag.trim();
  if (!normalized || !operationKey.trim()) return false;
  return normalized === braintreeRefundOrderId(operationKey);
}
export interface CommerceBraintree extends PaymentGatewayPort {
  readonly threeDSecureLinkageProven?: boolean;
  readonly merchantAccountId: string;
  readonly venmoProfileId?: string;
  findNonce(nonce: string): Promise<PaymentMethodNonce | undefined>;
  verifyChallenge?(proof: ChallengeProof): Promise<boolean>;
  confirm(p: Parameters<PaymentGatewayPort["confirm"]>[0] & {
    threeDSecureRequired?: boolean;
    threeDSecureAuthenticationId?: ChallengeProof["authenticationId"];
  }, o: CallOptions): Result<Payment>;
  clientToken(o: TokenOptions & { sessionId: string }): Result<{ clientToken: string; storeInVaultOnSuccess: boolean }>;
  createSession(p: Purchase, o: TokenOptions): Result<Session>;
  inspect(id: string, o: CallOptions): Result<{ payment: Payment; status: string }>;
  retrieveRefund(refundTransactionId: string, parentPaymentId: string, expectedAmount: Amount, o: CallOptions): Result<RetrievedBraintreeRefund | null>;
  resolveAmbiguousRefund(input: ResolveAmbiguousBraintreeRefundInput, o: CallOptions): Result<Refund>;
}

export function resolveAmbiguousBraintreeRefund(
  gateway: CommerceBraintree,
  input: ResolveAmbiguousBraintreeRefundInput,
  o: CallOptions = { timeoutMs: 10_000, retries: 0 },
): Result<Refund> {
  return gateway.resolveAmbiguousRefund(input, o);
}

export function braintreeGateway(db: Db, input: Route, credentials: BraintreeCredentials, opts: Options = {}): CommerceBraintree {
  const route = Object.freeze({ ...input });
  const { orgId, accountId } = route;
  const c = Object.freeze({ ...credentials });
  const { merchantAccountId } = c;
  const allowed = () => !route.live || isLivePaymentsAllowed("braintree", opts.env ?? process.env);
  if (
    typeof route.live !== "boolean" ||
    route.paymentProvider !== "braintree" ||
    !allowed() ||
    c.environment !== (route.live ? "production" : "sandbox") ||
    (opts.gateway?.environment && opts.gateway.environment !== c.environment) ||
    !merchantAccountId ||
    !c.merchantId ||
    !c.privateKey ||
    !c.publicKey ||
    (c.venmoProfileId !== undefined && !isVenmoProfileId(c.venmoProfileId))
  )
    throw new TypeError("Invalid Braintree route");
  const now = opts.now ?? (() => new Date());
  const store = operationStore(db, route);
  const token = async (g: BraintreeGateway, domains?: readonly string[]) => {
    if (domains !== undefined && !validDomains(domains)) rejectProvider("configuration");
    const { clientToken } = await g.clientToken.generate({ merchantAccountId, ...(domains && { domains: [...domains] }) });
    if (!clientToken) rejectProvider("malformed");
    return clientToken;
  };

  type Run<T> = (g: BraintreeGateway, signal: AbortSignal, currency: string | null) => Promise<T>;
  async function call<T>(operation: string, o: CallOptions, write: boolean, run: Run<T>): Result<T> {
    const start = performance.now(),
      correlationId = randomUUID();
    if (orgInScope() && orgInScope() !== orgId) return { ok: false, error: { kind: "provider", code: "configuration", unknown: false } };
    const result = await withOrg(orgId, () =>
      braintreeCall(o, write, async (ms, signal) => {
        const [row] = await db
          .select({ currency: merchants.currency })
          .from(accounts)
          .innerJoin(merchants, and(eq(merchants.orgId, accounts.orgId), eq(merchants.providerAccountId, accounts.id)))
          .where(
            and(
              eq(accounts.orgId, orgId),
              eq(accounts.id, accountId),
              eq(accounts.paymentProvider, "braintree"),
              eq(accounts.live, route.live),
              eq(accounts.merchantRef, c.merchantId),
              eq(merchants.id, route.merchantAccountId),
              eq(merchants.externalRef, merchantAccountId),
              ["createSession", "clientToken", "findNonce", "verifyChallenge", "confirm"].includes(operation)
                ? and(eq(merchants.active, true), eq(accounts.accepting, true), isNull(accounts.retiredAt))
                : undefined,
            ),
          );
        if (!row || !allowed()) rejectProvider("configuration");
        signal.throwIfAborted();
        return run(opts.gateway ?? transport(c, ms, signal), signal, row.currency);
      }),
    );
    logger.info("braintree.call", {
      correlationId,
      provider: "braintree",
      operation,
      latencyMs: Math.ceil(performance.now() - start),
      code: result.ok ? undefined : result.error.code,
    });
    return result;
  }

  function verify(t: Transaction, id?: string) {
    if (!t?.id || (id && t.id !== id) || t.merchantAccountId !== merchantAccountId || !Object.hasOwn(states, t.status))
      rejectProvider("conflict", true);
    return t;
  }

  function mapRefund(t: Transaction, paymentId: string, expectedAmount: Amount): Refund {
    verify(t);
    if (
      t.currencyIsoCode !== expectedAmount.currency ||
      toMinor(t.amount, expectedAmount.currency) !== expectedAmount.minor ||
      (t.status === "voided" ? t.id !== paymentId : t.refundedTransactionId !== paymentId)
    )
      rejectProvider("conflict", true);
    return {
      id: t.id,
      paymentId,
      amount: expectedAmount,
      status:
        t.status === "settled" || t.status === "voided"
          ? "succeeded"
          : states[t.status] === "declined" || states[t.status] === "expired"
            ? "failed"
            : "pending",
    };
  }

  function payment(t: Transaction, facts: Facts): Payment {
    verify(t);
    const amount = money(toMinor(t.amount, t.currencyIsoCode), t.currencyIsoCode);
    return { state: states[t.status], ...(t.status === "authorized" && { authorizationExpiresAt: authorizationDeadline(new Date(t.createdAt)) }),
      amount, sessionId: facts.sessionId, paymentId: t.id, chargeId: t.id, checkoutId: facts.checkoutId };
  }

  function matched(t: Transaction, key: string, facts: Facts, sent: Date) {
    const p = payment(t, facts);
    const time = new Date(t.createdAt).getTime();
    if (
      t.orderId !== key ||
      t.refundedTransactionId ||
      p.amount.currency !== facts.currency ||
      p.amount.minor !== BigInt(facts.minor) ||
      !Number.isFinite(time) ||
      Math.abs(time - sent.getTime()) > 300_000 ||
      (facts.customerDigest && (!t.customer?.id || digest(t.customer.id) !== facts.customerDigest))
    )
      rejectProvider("conflict", true);
    return p;
  }

  async function enforceAuthentication(g: BraintreeGateway, t: Transaction, facts: Facts) {
    if (!facts.threeDSecureRequired || ["declined", "voided", "expired"].includes(states[t.status])) return;
    const info = t.threeDSecureInfo;
    if (acceptedThreeDSecure(info) && authenticationFields.some(field => {
      const value = info?.[field];
      return typeof value === "string" && value.trim() && digest({ field, value }) === facts.authenticationDigest;
    })) return;
    if (t.status !== "authorized" && t.status !== "submitted_for_settlement") rejectProvider("conflict", true);
    const result = await g.transaction.void(t.id);
    if (!result.success || !result.transaction || verify(result.transaction, t.id).status !== "voided") rejectProvider("conflict", true);
    throw new BraintreeFailure({ kind: "decline", code: "other", final: true });
  }

  async function completeSale(g: BraintreeGateway, t: Transaction, key: string, facts: Facts, sent: Date) {
    const result = matched(t, key, facts, sent);
    await enforceAuthentication(g, t, facts);
    if (!facts.threeDSecureRequired || facts.capture !== "auto" || t.status !== "authorized") return result;
    const submitted = await g.transaction.submitForSettlement(t.id, fromMinor(BigInt(facts.minor), facts.currency));
    const settled = verify(submitted.success && submitted.transaction ? submitted.transaction : await g.transaction.find(t.id), t.id);
    if (states[settled.status] !== "paid") rejectProvider("conflict", true);
    const payment = matched(settled, key, facts, sent);
    await enforceAuthentication(g, settled, facts);
    return payment;
  }

  async function inspect(g: BraintreeGateway, id: string, confirmReplay = false) {
    const op = await store.byRemote(id, ["confirm", "chargeMit"]);
    const t = verify(await g.transaction.find(id), id);
    if (t.orderId !== op.operationKey || t.currencyIsoCode !== op.facts.currency || t.refundedTransactionId) rejectProvider("conflict", true);
    const exact = op.operation === "chargeMit" || (op.facts.threeDSecureRequired && (confirmReplay || op.facts.capture === "auto"));
    const result = exact ? matched(t, op.operationKey, op.facts, op.createdAt) : payment(t, op.facts);
    await enforceAuthentication(g, t, op.facts);
    return { payment: result, status: t.status, transaction: t };
  }

  async function session(id: string) {
    const op = await store.byRemote(id, ["createSession"]);
    const [checkout] = await db
      .select()
      .from(checkouts)
      .where(and(scoped(route, checkouts), eq(checkouts.providerSessionId, id)));
    if (!checkout || op.state !== "confirmed" || checkout.id !== op.facts.checkoutId) rejectProvider("invalid");
    return { checkout, facts: op.facts, storeInVaultOnSuccess: Boolean(op.facts.consentId) };
  }

  async function lock(tx: Tx, facts: Facts, creating = false) {
    const [row] = await tx
      .select()
      .from(checkouts)
      .where(and(scoped(route, checkouts), eq(checkouts.id, facts.checkoutId)))
      .for("update");
    if (
      !row ||
      row.status !== "open" ||
      row.expiresAt <= now() ||
      row.closeRequestedAt ||
      row.providerPaymentId ||
      row.providerSessionId !== (creating ? null : facts.sessionId) ||
      (row.captureMethod === "automatic" && row.giftCardMinor !== 0n) ||
      row.totalMinor === null || subtractMinor(row.totalMinor, row.giftCardMinor) !== BigInt(facts.minor) ||
      row.currency !== facts.currency
    )
      rejectProvider("conflict");
    if (facts.consentId) {
      const [consent] = await tx
        .select()
        .from(paymentConsents)
        .where(
          and(
            eq(paymentConsents.orgId, orgId),
            eq(paymentConsents.id, facts.consentId),
            eq(paymentConsents.scope, "mit"),
            isNull(paymentConsents.revokedAt),
          ),
        );
      if (!consent) rejectProvider("configuration");
    }
    if (creating)
      await tx
        .update(checkouts)
        .set({ providerSessionId: facts.sessionId })
        .where(and(scoped(route, checkouts), eq(checkouts.id, row.id)));
  }

  type Plan<T> = {
    facts: Facts;
    scope: string;
    before?: (tx: Tx) => Promise<void>;
    fence?: number;
    send: (sent: Date, signal: AbortSignal, declined: (id: string) => void) => Promise<{ value: T; id: string }>;
    replay: (id: string) => Promise<T>;
  };
  async function write<T>(
    operation: string,
    request: Write,
    o: CallOptions,
    prepare: (g: BraintreeGateway, currency: string | null) => Promise<Plan<T>>,
  ): Result<T> {
    let started = false;
    let fence: number | undefined;
    let declinedPaymentId: string | undefined;
    const result = await call(operation, o, true, async (g, signal, currency) => {
      const plan = await prepare(g, currency);
      signal.throwIfAborted();
      const sent = now();
      const previous = await store.begin(operation, request, plan.facts, plan.scope, sent, plan.before, plan.fence);
      if (previous) return plan.replay(previous);
      started = true;
      fence = plan.fence;
      if (signal.aborted || !allowed()) {
        await store.finish(request.key, "unknown", undefined, now(), undefined, undefined, fence);
        rejectProvider("configuration", true);
      }
      const { value, id } = await plan.send(sent, signal, paymentId => { declinedPaymentId = paymentId; });
      await store.finish(request.key, "confirmed", id, now(), undefined, undefined, fence);
      return value;
    });
    if (!result.ok && started) {
      const { error } = result;
      const refused =
        error.kind === "decline" || (error.kind === "retryable" && error.outcome === "unsent") || (error.kind === "provider" && !error.unknown);
      await withOrg(orgId, () => store.finish(request.key, refused ? "refused" : "unknown", undefined, now(), error.code, error.kind === "decline" ? declinedPaymentId : undefined, fence));
    }
    return result;
  }

  const gateway: CommerceBraintree = {
    route,
    merchantAccountId,
    threeDSecureLinkageProven: opts.gateway?.threeDSecureLinkageProven === true,
    ...(c.venmoProfileId ? { venmoProfileId: c.venmoProfileId } : {}),
    capabilities: Object.freeze({
      supportsHostedCheckout: false,
      supportsEmbeddedElements: true,
      supportsVaultMit: true,
      supportsAsyncMethods: true,
      supportsManualCapture: true, supportsFinalPartialCapture: true,
      supportsDisputeEvidence: true,
      supportsPayoutSync: false,
      supportsPartialRefunds: true,
      supportedCurrencies: Object.freeze([...CHECKOUT_CURRENCIES]),
    }),
    minimum: () => null,
    async findNonce(nonce) {
      if (!nonce.trim()) return;
      const result = await call("findNonce", { timeoutMs: 10_000, retries: 0 }, false, (g) => g.findNonce(nonce));
      return result.ok ? result.value : undefined;
    },
    ...(opts.gateway?.verifyChallenge && {
      async verifyChallenge(proof: ChallengeProof) {
        const result = await call("verifyChallenge", { timeoutMs: 10_000, retries: 0 }, false,
          async (g) => (await g.verifyChallenge?.(proof)) === true);
        return result.ok && result.value;
      },
    }),
    clientToken: (o) =>
      call("clientToken", o, true, async (g) => {
        const { storeInVaultOnSuccess } = await session(o.sessionId);
        return { clientToken: await token(g, o.domains), storeInVaultOnSuccess };
      }),
    createSession: (p, o) =>
      write("createSession", p, o, async (g, currency) => {
        decimal(p.amount);
        if (currency && currency !== p.amount.currency) rejectProvider("configuration");
        if (!["auto", "manual"].includes(p.capture) || !["card", "paypal", "venmo", "embedded"].includes(p.method))
          rejectProvider("unsupported");
        const id = "bt_sess_" + randomUUID();
        const facts: Facts = {
          checkoutId: p.checkoutId,
          sessionId: id,
          minor: String(p.amount.minor),
          currency: p.amount.currency,
          capture: p.capture,
          consentId: p.consentId,
        };
        return {
          facts,
          scope: "session:" + p.checkoutId,
          before: (tx) => lock(tx, facts, true),
          send: async () => ({ id, value: { id, clientRef: await token(g, o.domains) } }),
          replay: async (previous) => ({ id: previous, clientRef: await token(g, o.domains) }),
        };
      }),
    confirm: (p, o) =>
      write("confirm", p, o, async (g) => {
        const { facts, storeInVaultOnSuccess } = await session(p.sessionId);
        if (p.threeDSecureRequired) {
          if (p.method || !p.threeDSecureAuthenticationId) rejectProvider("invalid");
          if (!g.threeDSecureLinkageProven) rejectProvider("configuration");
          facts.threeDSecureRequired = true;
          facts.authenticationDigest = digest(p.threeDSecureAuthenticationId);
        }
        if (!p.token?.trim() || (p.deviceData !== undefined && !validDeviceData(p.deviceData)) || (p.method !== undefined && p.method !== "venmo"))
          rejectProvider("invalid");
        // Braintree validates options.venmo against the payment method, so only a Venmo sale may name the profile.
        const venmo = p.method === "venmo" && c.venmoProfileId ? { venmo: { profileId: c.venmoProfileId } } : {};
        if (storeInVaultOnSuccess && (c.citProfileVerified !== true || c.transactionSource !== "recurring_first")) rejectProvider("configuration");
        return {
          facts,
          scope: "sale:" + p.sessionId,
          before: (tx) => lock(tx, facts),
          replay: async (id) => (await inspect(g, id, true)).payment,
          send: async (sent, _signal, declined) => {
            const result = await g.transaction.sale({
              merchantAccountId,
              orderId: p.key,
              paymentMethodNonce: p.token,
              ...(p.deviceData && { deviceData: p.deviceData }),
              amount: fromMinor(BigInt(facts.minor), facts.currency),
              ...(storeInVaultOnSuccess ? { transactionSource: c.transactionSource } : {}),
              options: {
                submitForSettlement: !facts.threeDSecureRequired && facts.capture === "auto",
                ...(facts.threeDSecureRequired && { threeDSecure: { required: true } }),
                storeInVaultOnSuccess, ...venmo,
              },
            });
            if (result.transaction && states[result.transaction.status] === "declined") declined(result.transaction.id);
            const t = accepted(result, "confirm");
            try {
              const value = await completeSale(g, t, p.key, facts, sent);
              if (facts.capture === "manual" && value.state !== "authorized") rejectProvider("conflict", true);
              return { id: t.id, value };
            } catch (error) {
              if (error instanceof BraintreeFailure && error.failure.kind === "decline") declined(t.id);
              throw error;
            }
          },
        };
      }),
    chargeMit: (p, o) =>
      write("chargeMit", p, o, async (g, currency) => {
        if (
          !p.cycleId ||
          !Number.isSafeInteger(p.attemptNumber) ||
          p.attemptNumber < 0 ||
          !Number.isSafeInteger(p.claimFence) ||
          p.claimFence < 1 ||
          !p.vault.methodId ||
          !p.vault.customerId ||
          !p.vault.consentId ||
          (currency && currency !== p.amount.currency)
        )
          rejectProvider("configuration");
        const amount = decimal(p.amount);
        const facts: Facts = {
          checkoutId: p.checkoutId,
          sessionId: null,
          cycleId: p.cycleId,
          customerDigest: digest(p.vault.customerId),
          minor: String(p.amount.minor),
          currency: p.amount.currency,
        };
        return {
          facts,
          scope: "mit:" + p.cycleId + ":" + p.attemptNumber,
          fence: p.claimFence,
          replay: async (id) => (await inspect(g, id)).payment,
          send: async (sent) => {
            const t = accepted(
              await g.transaction.sale({
                merchantAccountId,
                orderId: p.key,
                amount,
                paymentMethodToken: p.vault.methodId,
                transactionSource: "recurring",
                ...(p.vault.networkTxId ? { networkTransactionId: p.vault.networkTxId } : {}),
                options: { submitForSettlement: true },
              }),
              "chargeMit",
            );
            return { id: t.id, value: matched(t, p.key, facts, sent) };
          },
        };
      }),
    vault: (p, o) =>
      call("vault", o, false, async (g) => {
        const { checkout, facts } = await session(p.sessionId);
        if (!p.consentId || p.consentId !== facts.consentId || !checkout.providerPaymentId) rejectProvider("invalid");
        const { transaction: t, payment: paid } = await inspect(g, checkout.providerPaymentId);
        const methodId = t.creditCard?.token || t.paypalAccount?.token || t.venmoAccount?.token;
        if (!["authorized", "paid"].includes(paid.state) || !methodId || !t.customer?.id) rejectProvider("malformed");
        return {
          customerId: t.customer.id,
          methodId,
          mandateRef: null,
          networkTxId: t.networkTransactionId ?? null,
          schemeRef: null,
          consentId: p.consentId,
        };
      }),
    inspect: (id, o) =>
      call("inspect", o, false, async (g) => {
        const { payment, status } = await inspect(g, id);
        return { payment, status };
      }),
    retrieveRefund: (refundTransactionId, parentPaymentId, expectedAmount, o) =>
      call("retrieveRefund", o, false, async (g) => {
        const refId = refundTransactionId?.trim();
        const parentId = parentPaymentId?.trim();
        if (!refId || !parentId) rejectProvider("invalid");
        decimal(expectedAmount);
        let parent: Transaction;
        try {
          parent = verify(await g.transaction.find(parentId), parentId);
        } catch (error) {
          if (error instanceof BraintreeFailure) throw error;
          const type = error instanceof Error ? error.name : "";
          const status = Number(error && typeof error === "object" && "statusCode" in error ? error.statusCode : undefined);
          if (type === "notFoundError" || status === 404) return null;
          throw error;
        }
        if (refId === parentId) {
          if (parent.status === "voided") return { ...mapRefund(parent, parentId, expectedAmount), correlationTag: null };
          if (parent.currencyIsoCode !== expectedAmount.currency || toMinor(parent.amount, expectedAmount.currency) !== expectedAmount.minor) {
            rejectProvider("conflict", true);
          }
          if (states[parent.status] === "declined" || states[parent.status] === "expired") {
            return { id: parent.id, paymentId: parentId, amount: expectedAmount, status: "failed", correlationTag: null };
          }
          return { id: parent.id, paymentId: parentId, amount: expectedAmount, status: "pending", correlationTag: null };
        }
        if (parent.status !== "settled" && parent.status !== "settling") rejectProvider("conflict", true);
        if (!(parent.refundIds ?? []).includes(refId)) rejectProvider("conflict", true);
        let child: Transaction;
        try {
          child = verify(await g.transaction.find(refId), refId);
        } catch (error) {
          if (error instanceof BraintreeFailure) throw error;
          const type = error instanceof Error ? error.name : "";
          const status = Number(error && typeof error === "object" && "statusCode" in error ? error.statusCode : undefined);
          if (type === "notFoundError" || status === 404) return null;
          throw error;
        }
        if (child.refundedTransactionId !== parentId) rejectProvider("conflict", true);
        if (child.currencyIsoCode !== expectedAmount.currency || toMinor(child.amount, expectedAmount.currency) !== expectedAmount.minor) {
          rejectProvider("conflict", true);
        }
        const correlationTag = braintreeRefundCorrelationTag(child, parent);
        if (child.status === "voided") {
          return { id: child.id, paymentId: parentId, amount: expectedAmount, status: "failed", correlationTag };
        }
        return { ...mapRefund(child, parentId, expectedAmount), correlationTag };
      }),
    retrievePayment: (id, o) => call("retrievePayment", o, false, async (g) => (await inspect(g, id)).payment),
    retrieveSessionStatus: (id, o) =>
      call("retrieveSessionStatus", o, false, async (g) => {
        const { checkout, facts } = await session(id);
        if (checkout.providerPaymentId) return (await inspect(g, checkout.providerPaymentId)).payment;
        return {
          checkoutId: checkout.id,
          sessionId: id,
          paymentId: null,
          chargeId: null,
          amount: money(BigInt(facts.minor), facts.currency),
          state: checkout.status === "expired" ? "expired" : (await store.pending(id)) ? "processing" : "open",
        };
      }),
    findOperation: (key, o) =>
      call("findOperation", o, false, async (g) => {
        const op = await store.read(key);
        if (!op) return null;
        if (op.operation === "refund") {
          const parentId = op.facts.parentId;
          if (!parentId) rejectProvider("conflict", true);
          const expectedAmount = money(BigInt(op.facts.minor), op.facts.currency);
          if (op.remoteId) {
            const t = verify(await g.transaction.find(op.remoteId), op.remoteId);
            const result = mapRefund(t, parentId, expectedAmount);
            if (op.state !== "confirmed") await store.finish(key, "confirmed", t.id, now());
            return result;
          }
          const parent = verify(await g.transaction.find(parentId), parentId);
          if (
            parent.status === "voided" &&
            parent.currencyIsoCode === expectedAmount.currency &&
            toMinor(parent.amount, expectedAmount.currency) === expectedAmount.minor
          ) {
            const result = mapRefund(parent, parentId, expectedAmount);
            if (op.state !== "confirmed") await store.finish(key, "confirmed", parent.id, now());
            return result;
          }
          if (parent.status !== "settled" && parent.status !== "settling") return null;
          const refundIds = [...new Set((parent.refundIds ?? []).filter(id => typeof id === "string" && id.trim().length > 0))];
          if (!refundIds.length) return null;
          const claimedIds = await store.claimedRefundIds(key, parentId);
          const unclaimedIds = refundIds.filter(id => !claimedIds.has(id));
          if (!unclaimedIds.length) return null;
          const candidates: Transaction[] = [];
          for (const candidateId of unclaimedIds) {
            const child = verify(await g.transaction.find(candidateId), candidateId);
            if (
              child.status === "voided" ||
              child.refundedTransactionId !== parentId ||
              child.currencyIsoCode !== expectedAmount.currency ||
              toMinor(child.amount, expectedAmount.currency) !== expectedAmount.minor
            ) continue;
            const createdMs = new Date(child.createdAt).getTime();
            if (!Number.isFinite(createdMs) || createdMs < op.createdAt.getTime() - REFUND_CANDIDATE_CLOCK_SKEW_MS) continue;
            candidates.push(child);
          }
          if (!candidates.length) return null;
          const toCandidate = (c: Transaction): RefundCandidate => ({
            id: c.id,
            status: c.status,
            amountMinor: String(toMinor(c.amount, c.currencyIsoCode)),
            currency: c.currencyIsoCode,
            createdAt: c.createdAt instanceof Date ? c.createdAt.toISOString() : typeof c.createdAt === "string" ? c.createdAt : null,
            correlationTag: c.orderId ?? null,
          });
          const explicitOrderId = typeof op.facts.refundOrderId === "string" && op.facts.refundOrderId.length > 0
            ? op.facts.refundOrderId
            : null;
          const expectedOrderId = explicitOrderId ?? braintreeRefundOrderId(key);
          const correlated = candidates.filter(c => c.orderId === expectedOrderId);
          let chosen: Transaction | undefined;
          let ambiguousCandidates: Transaction[] = [];
          if (correlated.length === 1) {
            chosen = correlated[0];
          } else if (correlated.length > 1) {
            ambiguousCandidates = correlated;
          } else {
            const untagged = candidates.filter(c => !c.orderId?.startsWith("rf_"));
            if (!untagged.length) return null;
            ambiguousCandidates = untagged;
          }
          if (chosen) {
            const outcome = await store.claimRefundRemoteId(key, parentId, chosen.id, now());
            if (outcome === "claimed") return mapRefund(chosen, parentId, expectedAmount);
            ambiguousCandidates = [chosen];
          }
          const preserved = (ambiguousCandidates.length ? ambiguousCandidates : candidates).map(toCandidate);
          await store.markAmbiguousRefund(key, now(), preserved);
          logger.warn("braintree.refund_ambiguous", {
            orgId,
            provider: "braintree",
            operation: "refund",
            operationKey: key,
            parentId,
            candidateCount: preserved.length,
            code: BRAINTREE_AMBIGUOUS_REFUND_ERROR,
          });
          rejectProvider("conflict", true, "ambiguous_refund");
        }
        if (!["confirm", "chargeMit"].includes(op.operation)) return null;
        const matches = await g.transaction.search(key, merchantAccountId);
        if (!matches.length) return null;
        if (matches.length !== 1 || (op.remoteId && matches[0].id !== op.remoteId)) rejectProvider("conflict", true);
        const transaction = op.facts.threeDSecureRequired
          ? verify(await g.transaction.find(matches[0].id), matches[0].id)
          : matches[0];
        const result = await completeSale(g, transaction, key, op.facts, op.createdAt);
        if (!op.facts.cycleId || result.state !== "declined") await store.finish(key, "confirmed", matches[0].id, now());
        return result;
      }),
    resolveAmbiguousRefund: (input, o) =>
      call("resolveAmbiguousRefund", o, false, async (g) => {
        const operationKey = input.operationKey?.trim();
        const refundTransactionId = input.refundTransactionId?.trim();
        const actor = input.actor?.trim();
        const reason = input.reason?.trim() || undefined;
        if (!operationKey || !refundTransactionId || !actor) rejectProvider("invalid");
        const op = await store.read(operationKey);
        if (!op || op.operation !== "refund" || op.state === "refused") rejectProvider("invalid");
        if (op.remoteId && op.remoteId !== refundTransactionId) rejectProvider("conflict");
        const parentId = op.facts.parentId;
        if (!parentId) rejectProvider("conflict");
        const expectedAmount = money(BigInt(op.facts.minor), op.facts.currency);
        const parent = verify(await g.transaction.find(parentId), parentId);
        if ((parent.status !== "settled" && parent.status !== "settling") ||
            !(parent.refundIds ?? []).includes(refundTransactionId)) {
          rejectProvider("conflict");
        }
        const child = verify(await g.transaction.find(refundTransactionId), refundTransactionId);
        if (child.status === "voided" || child.refundedTransactionId !== parentId) rejectProvider("conflict");
        const correlationTag = braintreeRefundCorrelationTag(child, parent);
        const explicitOrderId = typeof op.facts.refundOrderId === "string" && op.facts.refundOrderId.trim()
          ? op.facts.refundOrderId.trim()
          : null;
        if (
          correlationTag !== null
          && correlationTag !== explicitOrderId
          && !isBraintreeRefundCorrelationTagForKey(correlationTag, operationKey)
        ) {
          rejectProvider("conflict");
        }
        const refund = mapRefund(child, parentId, expectedAmount);
        const resolvedAt = now();
        const { settleDirectRefund } = await import("./braintree-settlement.ts");
        await store.recordManualRefundResolution({
          operationKey,
          parentId,
          refund,
          actor,
          reason,
          at: resolvedAt,
          settle: (tx) => settleDirectRefund(tx, {
            kind: "refund",
            route,
            version: 1,
            eventId: operationKey,
            occurredAt: resolvedAt.toISOString(),
            providerPaymentId: parentId,
            providerRefundId: refund.id,
            refund,
          }, resolvedAt),
        });
        logger.info("braintree.refund_manual_resolved", {
          orgId,
          provider: "braintree",
          operation: "refund",
          operationKey,
          parentId,
          refundTransactionId,
          actor,
          status: refund.status,
        });
        return refund;
      }),
    capture: (p, o) =>
      write("capture", p, o, async (g) => {
        const { facts } = await store.byRemote(p.paymentId, ["confirm", "chargeMit"]);
        const amount = decimal(p.amount);
        if (p.amount.currency !== facts.currency || p.amount.minor > BigInt(facts.minor)) rejectProvider("invalid");
        return {
          facts,
          fence: o.attemptFence,
          scope: "payment:" + p.paymentId,
          replay: async (id) => (await inspect(g, id)).payment,
          send: async () => {
            if (facts.threeDSecureRequired) await inspect(g, p.paymentId);
            const t = verify(accepted(await g.transaction.submitForSettlement(p.paymentId, amount)), p.paymentId);
            await enforceAuthentication(g, t, facts);
            if (t.currencyIsoCode !== facts.currency || toMinor(t.amount, facts.currency) !== p.amount.minor) rejectProvider("conflict", true);
            return { id: t.id, value: payment(t, facts) };
          },
        };
      }),
    void: (p, o) =>
      write("void", p, o, async (g) => {
        const { facts } = await store.byRemote(p.paymentId, ["confirm", "chargeMit"]);
        return {
          facts,
          fence: o.attemptFence,
          scope: "payment:" + p.paymentId,
          replay: async (id) => (await inspect(g, id)).payment,
          send: async () => {
            const t = verify(accepted(await g.transaction.void(p.paymentId)), p.paymentId);
            if (t.status !== "voided") rejectProvider("conflict", true);
            return { id: t.id, value: payment(t, facts) };
          },
        };
      }),
    refund: (p, o) =>
      write("refund", p, o, async (g) => {
        const { facts } = await store.byRemote(p.paymentId, ["confirm", "chargeMit"]);
        const amount = decimal(p.amount);
        const refundOrderId = braintreeRefundOrderId(p.key);
        return {
          facts: { ...facts, parentId: p.paymentId, refundOrderId, minor: String(p.amount.minor), currency: p.amount.currency },
          scope: "payment:" + p.paymentId,
          replay: async (id) => mapRefund(await g.transaction.find(id), p.paymentId, p.amount),
          send: async (_sent, signal) => {
            const t = verify(await g.transaction.find(p.paymentId), p.paymentId);
            signal.throwIfAborted();
            if (!allowed()) rejectProvider("configuration");
            if (t.currencyIsoCode !== p.amount.currency) rejectProvider("invalid");
            const available = toMinor(t.amount, t.currencyIsoCode);
            if (p.amount.minor > available) rejectProvider("invalid");
            const voidable = ["authorized", "submitted_for_settlement"].includes(t.status);
            if (voidable ? p.amount.minor !== available : !["settling", "settled"].includes(t.status)) rejectProvider("unsupported");
            const result = accepted(await (voidable
              ? g.transaction.void(t.id)
              : g.transaction.refund(t.id, { amount, orderId: refundOrderId })));
            return { id: result.id, value: mapRefund(result, p.paymentId, p.amount) };
          },
        };
      }),
    expireSession: (p, o) =>
      call("expireSession", o, true, async () => {
        const { checkout, facts } = await session(p.sessionId);
        if (checkout.status !== "expired") {
          const { releaseCheckout } = await import("../checkout/release.ts");
          if (!(await db.transaction((tx) => releaseCheckout(tx, orgId, checkout.id, { stripeSessionId: p.sessionId, route: checkout }))))
            rejectProvider("conflict", true);
        }
        return {
          checkoutId: checkout.id,
          sessionId: p.sessionId,
          paymentId: null,
          chargeId: null,
          amount: money(BigInt(facts.minor), facts.currency),
          state: "expired",
        };
      }),
    async submitEvidence(p, options) {
      const result = await call("submitEvidence", options, true, async (g, signal) => {
        const id = p.disputeId;
        if (!id?.trim() || !p.key?.trim() || p.fileRefs?.length) rejectProvider("invalid");
        let fields: Record<string, string>;
        try { fields = evidenceFields(p); } catch { rejectProvider("invalid"); }
        const { dispute } = await checked(g.dispute.find(id));
        if (!dispute || dispute.id !== id || !dispute.status) rejectProvider("malformed", true);
        if (dispute.merchantAccountId !== merchantAccountId) rejectProvider("invalid");
        if (p.reconcile === true && ["disputed", "won", "lost"].includes(dispute.status)) return;
        const ensureOpen = () => {
          signal.throwIfAborted();
          if (!allowed()) rejectProvider("configuration");
          if (dispute.status !== "open" || p.reconcileOnly || (p.dueBy && p.dueBy <= now())) rejectProvider("invalid");
        };
        ensureOpen();
        if (p.reconcile !== true && dispute.evidence?.length) rejectProvider("saved_draft");
        const files = (p.attachments ?? []).map((file, index) => {
          const hash = createHash("sha256").update(file.bytes).digest("hex");
          return { file, index, hash, filename: evidenceFilename(file, hash) };
        });
        const documents = new Map<string, BraintreeEvidence>();
        let opaqueDocument = false;
        for (const row of dispute.evidence ?? []) {
          if (!row.documentId && !row.url && !row.filename && !row.fileName) continue;
          const name = attachmentName(row);
          const matches = files.filter(f => f.filename === name || f.file.filename === name);
          if (matches.length && matches.every(f => f.hash === matches[0].hash)) documents.set(matches[0].hash, row);
          else opaqueDocument = true;
        }
        const uploaded = new Set<string>();
        for (const { file, index, hash } of files) {
          if (uploaded.has(hash)) continue;
          uploaded.add(hash);
          const existing = documents.get(hash);
          const existingId = existing?.documentId ?? existing?.id;
          if (existing && !existingId) continue;
          const attach = async () => {
            if (existingId) return existingId;
            // An opaque evidence URL cannot rule out an attachment made before the response was lost.
            if (opaqueDocument) rejectProvider("saved_draft");
            ensureOpen();
            const { documentUpload } = await checked(g.documentUpload.create({ kind: "evidence_document", file }));
            const documentId = documentUpload?.id;
            if (!documentId?.trim()) rejectProvider("malformed", true);
            ensureOpen();
            // Braintree requires an AVS match for proof of delivery (95717).
            await checked(g.dispute.addFileEvidence(id, { documentId }));
            return documentId;
          };
          // Persist only after attachment so a retry can skip both operations.
          if (p.persistFile) await p.persistFile(p.key.replace(/^evidence:/, "evidence_file:") + ":" + index, hash, attach);
          else await attach();
        }
        for (const [field, content] of Object.entries(fields)) {
          ensureOpen();
          const category = textCategories[field];
          const text = field === "shipping_date" ? "Shipping date: " + content : content;
          if (dispute.evidence?.some(row => row.comment === text)) continue;
          await checked(g.dispute.addTextEvidence(id, { content: text, ...(category && { category }) }));
        }
        ensureOpen();
        await checked(g.dispute.finalize(id));
      });
      if (!result.ok && result.error.kind === "retryable" && result.error.code !== "rate")
        return { ok: false, error: { kind: "provider", code: "malformed", unknown: true } };
      return result;
    },
  };
  return Object.freeze(gateway);
}
