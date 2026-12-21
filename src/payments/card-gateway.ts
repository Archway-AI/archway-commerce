import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import type { CallOptions } from "../checkout/stripe.ts";
import type { Db, Tx } from "../db/client.ts";
import { orgInScope, withOrg } from "../db/org-scope.ts";
import { checkouts, paymentAccounts, paymentConsents, paymentMerchantAccounts as merchants,
  paymentSnapshots, providerOperations as ops, subscriptionCycleCharges as claims, subscriptionContracts } from "../db/schema.ts";
import { CURRENCIES } from "../money/currencies.ts";
import { subtractMinor } from "../money/money.ts";
import { logger } from "../ops/log.ts";
import { requireMitMethod } from "../subscriptions/mit-consent.ts";
import { cardOperations, amountOf, conflict, onRoute, success, unsupported, type Facts, type Receipt } from "./card-operations.ts";
import { configuration, invalid } from "./gateway-wire.ts";
import { authorizationDeadline, isLivePaymentsAllowed, type Amount, type Payment, type PaymentGatewayPort, type ProviderFinancePort, type Refund, type Result, type Route, type Vault } from "./port.ts";

export type CardOptions = { env?: NodeJS.ProcessEnv; now?: () => Date; fetch?: typeof fetch };
export type CardConfig = { currency?: string; environment: "sandbox" | "production" };
export type Adjustment = "capture" | "refund" | "void";
export type CardProcessor = {
  provider: "nmi" | "authorizenet";
  readonly finance?: ProviderFinancePort;
  reference(handle: string, attempt: string): string;
  confirm(f: Facts, token: string, key: string, o: CallOptions): Result<Receipt>;
  mit(f: Facts, vault: Vault, original: Amount, key: string, o: CallOptions): Result<Receipt>;
  adjust(kind: Adjustment, id: string, amount: Amount, key: string, o: CallOptions): Result<Receipt>;
  inspect(f: Facts, id: string | null, since: Date, operation: string, o: CallOptions): Result<Receipt>;
  profile?(id: string, consentId: string, key: string, o: CallOptions): Result<Receipt>;
};

export function base32(key: string, length: number) {
  let encoded = "", bits = 0, value = 0;
  for (const byte of createHash("sha256").update(key).digest()) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      encoded += "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[(value >>> bits) & 31];
      if (encoded.length === length) return encoded;
    }
  }
  return encoded;
}

type Operation = NonNullable<Awaited<ReturnType<ReturnType<typeof cardOperations>["read"]>>>;
const payment = (f: Facts, r: Receipt, created: Date): Payment => ({
  ...(r.state === "authorized" && { authorizationExpiresAt: authorizationDeadline(created) }), state: r.state, paymentId: r.id, chargeId: r.id,
  ...(r.settlementPending && { settlementPending: true }), amount: r.captured ?? amountOf(f), sessionId: f.sessionId, checkoutId: f.checkoutId });
const refund = (f: Facts, r: Receipt): Refund => ({ id: r.id, paymentId: f.parentId!, amount: amountOf(f),
  status: r.state === "paid" ? "succeeded" : r.state === "processing" ? "pending" : "failed" });

export function cardGateway(db: Db, input: Route, config: CardConfig, processor: CardProcessor, opts: CardOptions): PaymentGatewayPort {
  const route = Object.freeze({ ...input });
  const { paymentProvider, orgId, accountId, merchantAccountId, live } = route;
  const now = opts.now ?? (() => new Date());
  const allowed = () => !live || isLivePaymentsAllowed(paymentProvider, opts.env ?? process.env);
  const currency = config.currency ?? "USD";
  const exponent = CURRENCIES.get(currency)?.exponent;
  if (typeof live !== "boolean" || !allowed() || paymentProvider !== processor.provider ||
    config.environment !== (live ? "production" : "sandbox") ||
    (exponent !== 2 && !(exponent === 0 && processor.provider === "nmi"))) throw new TypeError("Invalid card gateway route");
  const store = cardOperations(db, route, now);
  const byId = (id: string, operations = ["confirm", "chargeMit"]) => store.read(and(eq(ops.remoteId, id),
    eq(ops.state, "confirmed"), inArray(ops.operation, operations)));
  const checkout = async (sessionId: string) => {
    const [row] = await db.select().from(checkouts).where(and(onRoute(route, checkouts), eq(checkouts.providerSessionId, sessionId)));
    return row;
  };

  async function run<T>(o: CallOptions, mode: "new" | "write" | "read", fn: () => Result<T>): Result<T> {
    if (!Number.isSafeInteger(o.timeoutMs) || o.timeoutMs <= 0 || o.timeoutMs > 2147483647 ||
        (o.retries !== 0 && (mode !== "read" || o.retries !== 1))) return invalid();
    if (orgInScope() && orgInScope() !== orgId) return configuration();
    return withOrg(orgId, async () => {
      const [account] = await db.select({ currency: merchants.currency }).from(paymentAccounts)
        .innerJoin(merchants, and(eq(merchants.orgId, orgId), eq(merchants.providerAccountId, accountId), eq(merchants.id, merchantAccountId)))
        .where(and(eq(paymentAccounts.orgId, orgId), eq(paymentAccounts.id, accountId),
          eq(paymentAccounts.paymentProvider, paymentProvider), eq(paymentAccounts.live, live),
          mode === "new" ? and(eq(merchants.active, true), isNull(paymentAccounts.retiredAt), eq(paymentAccounts.accepting, true)) : undefined));
      if (!account || (account.currency && account.currency !== currency) || !allowed()) return configuration();
      return fn();
    });
  }

  async function validConsent(tx: Tx, id: string) {
    const [row] = await tx.select({ id: paymentConsents.id }).from(paymentConsents).where(and(eq(paymentConsents.orgId, orgId),
      eq(paymentConsents.id, id), eq(paymentConsents.scope, "mit"), isNull(paymentConsents.revokedAt),
      lte(paymentConsents.acceptedAt, now()))).for("share");
    return !!row;
  }

  async function lock(tx: Tx, f: Facts, creating = false) {
    const where = and(onRoute(route, checkouts), eq(checkouts.id, f.checkoutId));
    const [row] = await tx.select().from(checkouts).where(where).for("update");
    if (!row || row.status !== "open" || row.expiresAt <= now() || row.closeRequestedAt || row.providerPaymentId ||
        (row.captureMethod === "automatic" && row.giftCardMinor !== 0n) ||
        row.currency !== currency || row.totalMinor == null || subtractMinor(row.totalMinor, row.giftCardMinor) !== BigInt(f.minor) ||
        row.providerSessionId !== (creating ? null : f.sessionId) || (f.consentId && !await validConsent(tx, f.consentId))) return false;
    if (creating) await tx.update(checkouts).set({ providerSessionId: f.sessionId }).where(where);
    return true;
  }

  async function inspect({ op, facts }: Operation, o: CallOptions): Result<Receipt> {
    const result = await processor.inspect(facts, op.remoteId, op.createdAt, op.operation, o);
    if (!result.ok) return result;
    const receipt = result.value;
    if (op.remoteId && receipt.id !== op.remoteId) return conflict();
    if (!op.remoteId) await store.finish(op.operationKey, result);
    if (op.lastErrorCode === "held_for_review" || receipt.held) {
      const at = now();
      const timedOut = receipt.held && at.getTime() - op.createdAt.getTime() >= 72 * 3600000;
      if (receipt.held && !timedOut) return result;
      const row = facts.sessionId ? await checkout(facts.sessionId) : undefined;
      const expired = row && (row.expiresAt <= at || row.status === "expired" || row.closeRequestedAt) &&
        (receipt.state === "paid" || receipt.state === "authorized");
      if (timedOut || expired) {
        const voided = await gateway.void({ key: "review-expired-" + op.operationKey, paymentId: receipt.id }, { ...o, retries: 0 });
        if (!voided.ok) return voided;
        if (voided.value.state !== "voided") return conflict();
        receipt.state = "voided";
        receipt.held = false;
      }
      const lastErrorCode = timedOut ? "review_timeout" : expired ? "review_expired" : null;
      const [resolved] = await db.update(ops).set({ updatedAt: at, nextDueAt: at, lastErrorCode })
        .where(and(onRoute(route), eq(ops.operationKey, op.operationKey), eq(ops.remoteId, receipt.id), eq(ops.lastErrorCode, "held_for_review")))
        .returning({ key: ops.operationKey });
      if (resolved && lastErrorCode) logger.warn("payments." + lastErrorCode, {
        orgId, provider: paymentProvider, operationKey: op.operationKey, paymentId: receipt.id, checkoutId: facts.checkoutId,
      });
    }
    return result;
  }

  async function retrieve(id: string, o: CallOptions): Result<Payment> {
    const parent = await byId(id);
    if (!parent) return invalid();
    const result = await inspect(parent, o);
    return result.ok ? success(payment(parent.facts, result.value, parent.op.createdAt)) : result;
  }

  async function adjust(kind: Adjustment, p: { key: string; paymentId: string; amount?: Amount }, o: CallOptions & { attemptFence?: number }): Result<{ facts: Facts; receipt: Receipt }> {
    const source = await byId(p.paymentId);
    if (!source) return invalid();
    const amount = p.amount ?? amountOf(source.facts);
    if (amount.currency !== currency || amount.minor <= 0n || amount.minor > BigInt(source.facts.minor)) return invalid();
    if (kind === "capture" && amount.minor !== BigInt(source.facts.minor)) return invalid();
    const facts = { ...source.facts, minor: String(amount.minor), parentId: p.paymentId };
    const result = await store.write(kind, p, facts, "payment:" + p.paymentId, async () => {
      const adjusted = await processor.adjust(kind, p.paymentId, amount, p.key, o);
      if (adjusted.ok && kind !== "refund" && adjusted.value.id !== p.paymentId) return conflict();
      return adjusted;
    }, undefined, o.attemptFence);
    return result.ok ? success({ facts, receipt: result.value }) : result;
  }

  const gateway: PaymentGatewayPort = {
    route,
    finance: processor.finance,
    capabilities: Object.freeze({
      supportsHostedCheckout: false, supportsEmbeddedElements: true, supportsVaultMit: true, supportsAsyncMethods: false,
      supportsManualCapture: true, supportsFinalPartialCapture: false, supportsDisputeEvidence: false, supportsPayoutSync: false, supportsPartialRefunds: true,
      supportedCurrencies: Object.freeze([currency]),
    }),
    minimum: () => null,
    createSession: (p, o) => run(o, "new", async () => {
      if (!["embedded","card"].includes(p.method) || !["auto","manual"].includes(p.capture) ||
          p.amount.currency !== currency || p.amount.minor <= 0n) return unsupported();
      const sessionId = paymentProvider + "_sess_" + randomUUID();
      const facts: Facts = { checkoutId: p.checkoutId, sessionId, capture: p.capture, currency,
        minor: String(p.amount.minor), consentId: p.consentId, reference: p.checkoutId };
      const result = await store.write("createSession", p, facts, "session:" + p.checkoutId,
        async () => success({ id: sessionId, state: "open" }), tx => lock(tx, facts, true));
      return result.ok ? success({ id: result.value.id, clientRef: result.value.id }) : result;
    }),
    confirm: (p, o) => run(o, "new", async () => {
      if (!p.token?.trim() || p.token.length > 20000 || p.deviceData !== undefined) return invalid();
      const session = await byId(p.sessionId, ["createSession"]);
      const row = await checkout(p.sessionId);
      if (!session || !row || row.id !== session.facts.checkoutId) return invalid();
      const facts = { ...session.facts, reference: processor.reference(row.checkoutHandle ?? row.id, p.key) };
      const result = await store.write("confirm", p, facts, "sale:" + p.sessionId,
        () => processor.confirm(facts, p.token, p.key, o), tx => lock(tx, facts));
      if (result.ok && result.value.state === "authorized") {
        const original = await store.read(eq(ops.operationKey, p.key));
        return original ? success(payment(facts, result.value, original.op.createdAt)) : conflict();
      }
      if (result.ok && result.value.held && row.providerPaymentId) return retrieve(row.providerPaymentId, o);
      return result.ok ? success(payment(facts, result.value, now())) : result;
    }),
    retrievePayment: (id, o) => run(o, "read", () => retrieve(id, o)),
    retrieveSessionStatus: (id, o) => run<Payment>(o, "read", async () => {
      const session = await byId(id, ["createSession"]);
      const row = await checkout(id);
      if (!row || !session || session.facts.checkoutId !== row.id) return invalid();
      if (row.providerPaymentId) return retrieve(row.providerPaymentId, o);
      const pending = await store.read(and(eq(ops.operation, "confirm"), inArray(ops.state, ["sent","unknown","confirmed"]),
        sql`${paymentSnapshots.money}->>'sessionId' = ${id}`));
      return success({ checkoutId: row.id, sessionId: id, paymentId: null, chargeId: null, amount: amountOf(session.facts),
        state: row.status === "expired" ? "expired" : pending ? "processing" : "open" });
    }),
    expireSession: (p, o) => run<Payment>(o, "write", async () => {
      const row = await checkout(p.sessionId);
      const session = await byId(p.sessionId, ["createSession"]);
      if (!row || !session || session.facts.checkoutId !== row.id) return invalid();
      const { releaseCheckout } = await import("../checkout/release.ts");
      if (row.status !== "expired" && !await db.transaction(tx => releaseCheckout(tx, orgId, row.id,
        { stripeSessionId: p.sessionId, route: row }))) return conflict();
      return success({ checkoutId: row.id, sessionId: p.sessionId, paymentId: null, chargeId: null, amount: amountOf(session.facts), state: "expired" });
    }),
    findOperation: (key, o) => run<Payment | Refund | null>(o, "read", async () => {
      const found = await store.read(eq(ops.operationKey, key));
      if (!found || !["confirm","chargeMit","refund"].includes(found.op.operation) || found.op.state === "refused") return success(null);
      const result = await inspect(found, o);
      if (!result.ok) return result;
      return success(found.op.operation === "refund" ? refund(found.facts, result.value) : payment(found.facts, result.value, found.op.createdAt));
    }),
    capture: (p, o) => run(o, "write", async () => {
      const r = await adjust("capture", p, o);
      return r.ok ? success(payment(r.value.facts, r.value.receipt, now())) : r;
    }),
    void: (p, o) => run(o, "write", async () => {
      const r = await adjust("void", p, o);
      return r.ok ? success(payment(r.value.facts, r.value.receipt, now())) : r;
    }),
    refund: (p, o) => run(o, "write", async () => {
      const r = await adjust("refund", p, o);
      return r.ok ? success(refund(r.value.facts, r.value.receipt)) : r;
    }),
    vault: (p, o) => run(o, "write", async () => {
      const row = await checkout(p.sessionId);
      const original = row?.providerPaymentId && await byId(row.providerPaymentId);
      if (!original || !p.consentId || original.facts.consentId !== p.consentId ||
        !await db.transaction(tx => validConsent(tx, p.consentId))) return invalid();
      const name = "vault:" + p.sessionId;
      const result = await store.write("vault", p, original.facts, name, async () => {
        const receipt = await store.response(original.op.requestDigest);
        if (receipt?.vault) return success(receipt);
        return processor.profile ? processor.profile(row.providerPaymentId!, p.consentId, p.key, o) : unsupported();
      });
      if (!result.ok) return result;
      return result.value.vault ? success(result.value.vault) : invalid();
    }),
    chargeMit: (p, o) => run(o, "write", async () => {
      const { mitTotal } = await import("../subscriptions/mit-order.ts");
      const { mitAttemptKey } = await import("../subscriptions/mit-scheduler.ts");
      if (!p.vault.networkTxId || !p.vault.consentId || p.amount.currency !== currency || p.amount.minor <= 0n) return invalid();
      const candidates = await db.select({ minor: sql<string>`${paymentSnapshots.money}->>'minor'`, requestDigest: ops.requestDigest }).from(ops)
        .innerJoin(paymentSnapshots, and(eq(paymentSnapshots.orgId, orgId), sql`${paymentSnapshots.id} = left(${ops.requestDigest},32)::uuid`))
        .where(and(onRoute(route), eq(ops.operation, "vault"), eq(ops.state, "confirmed"),
          sql`${paymentSnapshots.money}->>'consentId' = ${p.vault.consentId}`,
          sql`${paymentSnapshots.money}->>'sessionId' is not null`));
      const matches = [];
      for (const cit of candidates) {
        const verified = (await store.response(cit.requestDigest))?.vault;
        if (verified && verified.methodId === p.vault.methodId && verified.customerId === p.vault.customerId &&
            verified.networkTxId === p.vault.networkTxId) matches.push(cit);
      }
      if (matches.length !== 1) return configuration();
      const [cit] = matches;
      const facts: Facts = { checkoutId: p.checkoutId, sessionId: null, minor: String(p.amount.minor), currency, cycleId: p.cycleId,
        reference: processor.reference(p.checkoutId, p.key), capture: "auto" };
      const { claimFence, ...stableMitRequest } = p;
      const result = await store.write("chargeMit", stableMitRequest, facts, "mit:" + p.cycleId + ":" + p.attemptNumber,
        () => processor.mit(facts, p.vault, { minor: BigInt(cit.minor), currency }, p.key, o), async tx => {
          const [binding] = await tx.select({ claim: claims, contract: subscriptionContracts, snapshot: paymentSnapshots })
            .from(claims).innerJoin(subscriptionContracts, and(eq(subscriptionContracts.orgId, orgId), eq(subscriptionContracts.id, claims.contractId)))
            .innerJoin(paymentSnapshots, and(eq(paymentSnapshots.orgId, orgId), eq(paymentSnapshots.id, claims.snapshotId)))
            .where(and(onRoute(route, claims), eq(claims.id, p.cycleId), eq(claims.billingEngine, "archway_mit"),
              eq(claims.claimState, "sent"), eq(claims.claimFence, p.claimFence), eq(claims.attemptNumber, p.attemptNumber),
              eq(claims.snapshotId, p.snapshotId))).for("share");
          if (!binding || mitAttemptKey(binding.claim) !== p.key || p.checkoutId !== p.snapshotId ||
              mitTotal(binding.snapshot) !== p.amount.minor || binding.snapshot.currency !== currency) return false;
          const method = await requireMitMethod(tx, orgId, binding.contract, now());
          return method.providerCustomerId === p.vault.customerId && method.providerPaymentMethodId === p.vault.methodId &&
            method.consentId === p.vault.consentId && method.networkTxId === p.vault.networkTxId;
        }, claimFence);
      return result.ok ? success(payment(facts, result.value, now())) : result;
    }),
    submitEvidence: async () => unsupported(),
  };
  return Object.freeze(gateway);
}
