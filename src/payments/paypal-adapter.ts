import { and, eq, isNotNull, ne } from "drizzle-orm";
import { sumMinor } from "../money/money.ts";
import { createHash } from "node:crypto";
import type { CallOptions } from "../checkout/stripe.ts";
import type { Db } from "../db/client.ts";
import { orgInScope, withOrg } from "../db/org-scope.ts";
import { paymentSnapshots as snapshots, providerOperations as ops } from "../db/schema.ts";
import { digest } from "./braintree-operations.ts";
import { evidenceFields, type EvidenceWrite } from "./evidence.ts";
import { fromMoney, toMoney, type Authorization, type Capture, type Order, type PayPalClient, type Transaction } from "./paypal-client.ts";
import type { Amount, Capability, Cursor, Movement, Page, Payment, PaymentGatewayPort, PaymentState,
  Payout, ProviderFinancePort, Refund, Result, Route, Session } from "./port.ts";

export type PayPalRoute = Omit<Route, "paymentProvider"> & { readonly paymentProvider: "paypal" };
export type PayPalGatewayOptions = {
  db?: Db;
  now?: () => number;
  pageSize?: number;
};
type Gateway = Omit<PaymentGatewayPort, "route" | "finance"> & { readonly route: PayPalRoute; readonly finance: ProviderFinancePort };
export const paypalCapabilities: Capability = {
  supportsHostedCheckout: true, supportsEmbeddedElements: true, supportsVaultMit: false, supportsAsyncMethods: false,
  supportsManualCapture: true, supportsFinalPartialCapture: true, supportsDisputeEvidence: true,
  supportsPayoutSync: true, supportsPartialRefunds: true,
  supportedCurrencies: "AUD BRL CAD CNY CZK DKK EUR HKD ILS JPY MXN MYR NOK NZD PHP PLN GBP SGD SEK CHF THB USD".split(" "),
};

const ok = <T>(value: T) => ({ ok: true, value } as const);
const fail = (code: "configuration" | "invalid" | "malformed" | "unsupported" | "conflict", unknown = false) =>
  ({ ok: false, error: { kind: "provider", code, unknown } } as const);
const valid = (amount: Amount) => typeof amount.minor === "bigint" && amount.minor > 0n && paypalCapabilities.supportedCurrencies.includes(amount.currency);
const same = (a: Amount, b: Amount) => a.currency === b.currency && a.minor === b.minor;
const validKey = (key: string) => typeof key === "string" && /^[!-~]{1,108}$/.test(key);
export const paypalRequestSnapshotId = (requestDigest: string) => requestDigest.slice(0, 32);
export const paypalResponseSnapshotId = (requestDigest: string) => digest(["paypal:response", requestDigest]).slice(0, 32);
export function paypalOperationDigest(
  route: Route,
  operation: string,
  key: string,
  requestFacts: Record<string, unknown>,
): string {
  const canonicalRoute = {
    orgId: route.orgId,
    paymentProvider: route.paymentProvider,
    accountId: route.accountId,
    merchantAccountId: route.merchantAccountId,
    live: route.live,
  };
  return digest([canonicalRoute, operation, key, requestFacts]);
}
const requestSnapshotId = paypalRequestSnapshotId;
const responseSnapshotId = paypalResponseSnapshotId;

type SerializedOperation =
  | {
    kind: "payment";
    state: PaymentState;
    amount: { currency: string; minor: string };
    sessionId: string | null;
    paymentId: string | null;
    chargeId: string | null;
    checkoutId: string;
    authorizationExpiresAt?: string;
  }
  | {
    kind: "refund";
    id: string;
    paymentId: string;
    amount: { currency: string; minor: string };
    status: Refund["status"];
  };

export function serializePayPalOperation(value: Payment | Refund): SerializedOperation {
  if ("state" in value) {
    return {
      kind: "payment",
      state: value.state,
      amount: { currency: value.amount.currency, minor: String(value.amount.minor) },
      sessionId: value.sessionId,
      paymentId: value.paymentId,
      chargeId: value.chargeId,
      checkoutId: value.checkoutId,
      ...(value.authorizationExpiresAt ? { authorizationExpiresAt: value.authorizationExpiresAt.toISOString() } : {}),
    };
  }
  return {
    kind: "refund",
    id: value.id,
    paymentId: value.paymentId,
    amount: { currency: value.amount.currency, minor: String(value.amount.minor) },
    status: value.status,
  };
}
const serializeOperation = serializePayPalOperation;

function parseReqAmount(raw: unknown): Amount | null {
  if (!raw || typeof raw !== "object") return null;
  const amt = raw as { currency?: unknown; minor?: unknown };
  if (typeof amt.currency !== "string" || typeof amt.minor !== "string" || !/^\d+$/.test(amt.minor)) return null;
  return { currency: amt.currency, minor: BigInt(amt.minor) };
}

function deserializeOperation(raw: unknown): Payment | Refund | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const amt = r.amount as { currency?: unknown; minor?: unknown } | undefined;
  if (!amt || typeof amt.currency !== "string" || typeof amt.minor !== "string" || !/^\d+$/.test(amt.minor)) return null;
  const amount: Amount = { currency: amt.currency, minor: BigInt(amt.minor) };
  if (r.kind === "payment" && typeof r.state === "string" && typeof r.checkoutId === "string") {
    const expiry = typeof r.authorizationExpiresAt === "string" ? new Date(r.authorizationExpiresAt) : undefined;
    if (expiry && !Number.isFinite(expiry.getTime())) return null;
    return {
      state: r.state as PaymentState,
      amount,
      sessionId: typeof r.sessionId === "string" ? r.sessionId : null,
      paymentId: typeof r.paymentId === "string" ? r.paymentId : null,
      chargeId: typeof r.chargeId === "string" ? r.chargeId : null,
      checkoutId: r.checkoutId,
      ...(expiry ? { authorizationExpiresAt: expiry } : {}),
    };
  }
  if (r.kind === "refund" && typeof r.id === "string" && typeof r.paymentId === "string" &&
      (r.status === "pending" || r.status === "succeeded" || r.status === "failed")) {
    return { id: r.id, paymentId: r.paymentId, amount, status: r.status };
  }
  return null;
}

function deserializeSession(raw: unknown): Session | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Record<string, unknown>;
  if (typeof s.id !== "string" || typeof s.clientRef !== "string") return null;
  return { id: s.id, clientRef: s.clientRef, ...(typeof s.redirectUrl === "string" ? { redirectUrl: s.redirectUrl } : {}) };
}

async function project<T, U>(result: Result<T>, map: (value: T) => U, write = false): Result<U> {
  const response = await result;
  if (!response.ok) return response;
  try { return ok(map(response.value)); }
  catch { return fail("malformed", write); }
}

const states: Record<string, PaymentState> = {
  COMPLETED: "paid", REFUNDED: "paid", PARTIALLY_REFUNDED: "paid", DENIED: "declined", DECLINED: "declined",
  FAILED: "declined", VOIDED: "voided", EXPIRED: "expired", PENDING: "processing", CREATED: "authorized",
  CAPTURED: "paid", PARTIALLY_CAPTURED: "paid",
};

function payment(resource: Authorization | Capture, kind: "authorization" | "capture", order?: Order): Payment {
  const state = states[resource.status];
  if (kind === "capture" && state === "authorized") throw new TypeError();
  if (!resource.id || !Object.hasOwn(states, resource.status)) throw new TypeError();
  const expiry = "expiration_time" in resource && resource.expiration_time ? new Date(resource.expiration_time) : undefined;
  if (expiry && !Number.isFinite(expiry.getTime())) throw new TypeError();
  return { state, paymentId: resource.id, chargeId: kind === "capture" ? resource.id : null,
    amount: fromMoney(resource.amount), checkoutId: resource.custom_id ?? order?.purchase_units[0].custom_id ?? "",
    sessionId: order?.id ?? resource.supplementary_data?.related_ids?.order_id ?? null,
    ...(expiry && state === "authorized" ? { authorizationExpiresAt: expiry } : {}) };
}

function session(order: Order): Payment {
  const unit = order.purchase_units[0];
  const capture = unit.payments?.captures?.[0];
  const auth = unit.payments?.authorizations?.[0];
  if (capture) return payment(capture, "capture", order);
  if (auth) return payment(auth, "authorization", order);
  const state = { CREATED: "open", SAVED: "open", PAYER_ACTION_REQUIRED: "action", APPROVED: "processing",
    VOIDED: "voided", EXPIRED: "expired" } as const;
  if (!Object.hasOwn(state, order.status)) throw new TypeError();
  return { state: state[order.status as keyof typeof state], sessionId: order.id, checkoutId: unit.custom_id ?? "",
    amount: fromMoney(unit.amount), paymentId: null, chargeId: null };
}

function evidence(p: EvidenceWrite) {
  // Shared validation already limits documents to 4.5 MiB total.
  const fields = evidenceFields(p);
  const notes = Object.entries(fields).map(([name, value]) => name + " = " + value).join("\n");
  const chunks = notes.match(/[\s\S]{1,2000}/gu) ?? [""];
  if (chunks.length > 10) throw new RangeError("Too many PayPal evidence entries");
  const files = new Map<string, NonNullable<EvidenceWrite["attachments"]>[number]>();
  for (const file of p.attachments ?? []) files.set(createHash("sha256").update(file.bytes).digest("hex"), file);
  const tracking = fields.shipping_tracking_number;
  const form = new FormData();
  const documents = [...files].map(([digest, file], i) => {
    const name = digest + "." + file.mimeType.split("/")[1];
    form.append("file" + (i + 1), new Blob([Uint8Array.from(file.bytes)], { type: file.mimeType }), name);
    return { name };
  });
  const evidences = chunks.map((part, i) => ({
    evidence_type: tracking && !i ? "PROOF_OF_FULFILLMENT" : "OTHER",
    notes: part || undefined,
    evidence_info: tracking && !i ? { tracking_info: [{ carrier_name: fields.shipping_carrier?.toUpperCase() ?? "OTHER",
      tracking_number: tracking }] } : undefined,
    documents: !i && documents.length ? documents : undefined,
  }));
  form.set("input", new Blob([JSON.stringify({ evidences })], { type: "application/json" }), "input.json");
  return { form, evidences };
}

export function createPayPalGateway(
  route: PayPalRoute,
  client: PayPalClient,
  nowOrOpts: (() => number) | PayPalGatewayOptions = Date.now,
  pageSizeArg = 100,
  dbArg?: Db,
): Gateway {
  if (route.paymentProvider !== "paypal" || route.live !== client.live) throw new TypeError("PayPal route mismatch");
  const opts: PayPalGatewayOptions = typeof nowOrOpts === "function"
    ? { now: nowOrOpts, pageSize: pageSizeArg, db: dbArg }
    : nowOrOpts;
  const now = opts.now ?? Date.now;
  const pageSize = opts.pageSize ?? 100;
  const db = opts.db;
  const operations = new Map<string, Payment | Refund>();

  const opKey = (key: string) => and(
    eq(ops.orgId, route.orgId),
    eq(ops.paymentProvider, "paypal"),
    eq(ops.providerAccountId, route.accountId),
    eq(ops.merchantAccountId, route.merchantAccountId),
    eq(ops.operationKey, key),
  );

  async function saveConfirmed(
    key: string,
    requestDigest: string,
    fence: number,
    remoteId: string | null,
    operationResult: Payment | Refund,
    sessionResult?: Session,
  ) {
    if (!db) return;
    const finishAt = new Date(now());
    const payload = {
      value: serializeOperation(operationResult),
      ...(sessionResult ? { session: sessionResult } : {}),
    };
    await withOrg(route.orgId, () => db.transaction(async tx => {
      await tx.insert(snapshots).values({
        orgId: route.orgId,
        id: responseSnapshotId(requestDigest),
        money: payload,
        currency: operationResult.amount.currency,
        lines: [],
        tax: {},
        createdAt: finishAt,
      }).onConflictDoUpdate({
        target: [snapshots.orgId, snapshots.id],
        set: { money: payload },
      });
      await tx.update(ops).set({
        state: "confirmed",
        remoteId,
        lastErrorCode: null,
        leaseUntil: null,
        nextDueAt: null,
        updatedAt: finishAt,
      }).where(and(opKey(key), eq(ops.attemptFence, fence)));
    }));
  }

  async function persistWrite<T, R extends Payment | Refund>(
    operation: "createSession" | "confirm" | "capture" | "void" | "refund",
    key: string,
    requestFacts: Record<string, unknown>,
    currency: string,
    o: CallOptions,
    execute: () => Result<{ value: T; operationResult: R; remoteId: string | null; sessionResult?: Session }>,
    replayFromSnapshot: (snap: Record<string, unknown>) => T | null,
  ): Result<T> {
    if (!db) {
      const response = await execute();
      if (!response.ok) return response;
      operations.set(key, structuredClone(response.value.operationResult));
      return ok(response.value.value);
    }
    if (!validKey(key)) return fail("invalid");
    if (orgInScope() && orgInScope() !== route.orgId) return fail("configuration");
    const requestDigest = paypalOperationDigest(route, operation, key, requestFacts);
    const leaseMs = Number.isSafeInteger(o?.timeoutMs) && o.timeoutMs > 0 ? o.timeoutMs : 10_000;
    const at = new Date(now());
    const leaseUntil = new Date(at.getTime() + leaseMs);

    type BeginDecision =
      | { kind: "send"; fence: number }
      | { kind: "replay"; value: T }
      | { kind: "conflict" }
      | { kind: "busy" };

    const decision: BeginDecision = await withOrg(route.orgId, () => db.transaction(async tx => {
      let existing: typeof ops.$inferSelect | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        [existing] = await tx.select().from(ops).where(opKey(key)).for("update");
        if (existing) break;
        const [inserted] = await tx.insert(ops).values({
          orgId: route.orgId,
          paymentProvider: "paypal",
          providerAccountId: route.accountId,
          merchantAccountId: route.merchantAccountId,
          operationKey: key,
          operation,
          requestDigest,
          state: "prepared",
          attemptFence: 1,
          createdAt: at,
          updatedAt: at,
        }).onConflictDoNothing().returning();
        if (inserted) {
          await tx.insert(snapshots).values({
            orgId: route.orgId,
            id: requestSnapshotId(requestDigest),
            money: { operation, ...requestFacts },
            currency,
            lines: [],
            tax: {},
            createdAt: at,
          }).onConflictDoNothing();
          await tx.update(ops).set({ state: "sent", leaseUntil, updatedAt: at }).where(and(opKey(key), eq(ops.attemptFence, 1)));
          return { kind: "send" as const, fence: 1 };
        }
      }
      if (!existing) return { kind: "busy" as const };
      if (existing.requestDigest !== requestDigest || existing.operation !== operation) {
        return { kind: "conflict" as const };
      }
      if (existing.state === "confirmed") {
        const [snap] = await tx.select({ money: snapshots.money }).from(snapshots)
          .where(and(eq(snapshots.orgId, route.orgId), eq(snapshots.id, responseSnapshotId(requestDigest))));
        const replayed = snap?.money && typeof snap.money === "object"
          ? replayFromSnapshot(snap.money as Record<string, unknown>)
          : null;
        if (replayed !== null) return { kind: "replay" as const, value: replayed };
        return { kind: "conflict" as const };
      }
      if ((existing.state === "sent" || existing.state === "prepared") && existing.leaseUntil && existing.leaseUntil > at) {
        return { kind: "busy" as const };
      }
      if (existing.state === "refused" && !existing.lastErrorCode?.startsWith("retryable:")) {
        return { kind: "conflict" as const };
      }
      const next = existing.attemptFence + 1;
      await tx.update(ops).set({
        state: "sent",
        attemptFence: next,
        leaseUntil,
        lastErrorCode: null,
        nextDueAt: null,
        updatedAt: at,
      }).where(and(opKey(key), eq(ops.attemptFence, existing.attemptFence)));
      return { kind: "send" as const, fence: next };
    }));

    if (decision.kind === "conflict") return fail("conflict", false);
    if (decision.kind === "busy") return { ok: false, error: { kind: "retryable", code: "unavailable", outcome: "unknown" } };
    if (decision.kind === "replay") return ok(decision.value);

    const response = await execute();
    if (response.ok) {
      await saveConfirmed(
        key,
        requestDigest,
        decision.fence,
        response.value.remoteId,
        response.value.operationResult,
        response.value.sessionResult,
      );
      return ok(response.value.value);
    }
    const { error } = response;
    const unknown = error.kind === "provider" ? error.unknown : error.kind === "retryable" ? error.outcome === "unknown" : false;
    const state = unknown ? "unknown" : "refused";
    const code = `${error.kind}:${error.code}`;
    const finishedAt = new Date(now());
    await withOrg(route.orgId, () => db.update(ops).set({
      state,
      lastErrorCode: code,
      leaseUntil: null,
      nextDueAt: unknown ? finishedAt : null,
      updatedAt: finishedAt,
    }).where(and(opKey(key), eq(ops.attemptFence, decision.fence), eq(ops.state, "sent"))));
    return response;
  }

  const gateway: Gateway = {
    route, capabilities: paypalCapabilities, finance: finance(client, now, pageSize),
    minimum(currency) { return paypalCapabilities.supportedCurrencies.includes(currency) ? 1n : null; },
    async createSession(p, o) {
      if (!valid(p.amount) || !p.checkoutId || !["manual", "auto"].includes(p.capture)) return fail("invalid");
      return persistWrite(
        "createSession",
        p.key,
        { checkoutId: p.checkoutId, capture: p.capture, amount: { currency: p.amount.currency, minor: String(p.amount.minor) }, returnUrl: p.returnUrl },
        p.amount.currency,
        o,
        () => project(client.createOrder({
          intent: p.capture === "manual" ? "AUTHORIZE" : "CAPTURE",
          purchase_units: [{ custom_id: p.checkoutId, amount: toMoney(p.amount) }],
          payment_source: { paypal: { experience_context: { return_url: p.returnUrl, user_action: "PAY_NOW" } } },
        }, p.key, o), order => {
          const redirectUrl = order.links?.find(l => l.rel === "approve" || l.rel === "payer-action")?.href;
          const expected = client.live ? "https://www.paypal.com/" : "https://www.sandbox.paypal.com/";
          if (redirectUrl && !redirectUrl.startsWith(expected)) throw new TypeError();
          const created = session(order);
          if (!same(created.amount, p.amount) || created.checkoutId !== p.checkoutId ||
            order.intent !== (p.capture === "manual" ? "AUTHORIZE" : "CAPTURE")) throw new TypeError();
          const sessionResult: Session = { id: order.id, clientRef: order.id, redirectUrl };
          return { value: sessionResult, operationResult: created, remoteId: order.id, sessionResult };
        }, true),
        snap => deserializeSession(snap.session),
      );
    },
    retrieveSessionStatus(id, o) { return project(client.getOrder(id, o), session); },
    async confirm(p, o) {
      return persistWrite(
        "confirm",
        p.key,
        { sessionId: p.sessionId },
        "",
        o,
        async () => {
          const order = await client.getOrder(p.sessionId, o);
          if (!order.ok) return order;
          const result = order.value.intent === "AUTHORIZE" ? client.authorizeOrder(p.sessionId, p.key, o)
            : client.captureOrder(p.sessionId, p.key, o);
          return project(result, value => {
            if (value.intent !== order.value.intent || value.purchase_units[0].custom_id !== order.value.purchase_units[0].custom_id)
              throw new TypeError();
            const paid = session(value);
            if (!paid.paymentId || (value.intent === "CAPTURE") !== !!paid.chargeId || !same(paid.amount, fromMoney(order.value.purchase_units[0].amount))) throw new TypeError();
            return { value: paid, operationResult: paid, remoteId: paid.paymentId };
          }, true);
        },
        snap => {
          const parsed = deserializeOperation(snap.value);
          return parsed && "state" in parsed ? parsed : null;
        },
      );
    },
    async capture(p, o) {
      if (!valid(p.amount)) return fail("invalid");
      return persistWrite(
        "capture",
        p.key,
        { paymentId: p.paymentId, amount: { currency: p.amount.currency, minor: String(p.amount.minor) } },
        p.amount.currency,
        o,
        () => project(client.captureAuthorization(p.paymentId, {
          amount: toMoney(p.amount), final_capture: true,
        }, p.key, o), resource => {
          const result = payment(resource, "capture");
          if (!same(p.amount, result.amount)) throw new TypeError();
          return { value: result, operationResult: result, remoteId: result.chargeId ?? result.paymentId };
        }, true),
        snap => {
          const parsed = deserializeOperation(snap.value);
          return parsed && "state" in parsed ? parsed : null;
        },
      );
    },
    async void(p, o) {
      return persistWrite(
        "void",
        p.key,
        { paymentId: p.paymentId },
        "",
        o,
        async () => {
          const auth = await client.getAuthorization(p.paymentId, o);
          if (!auth.ok) return auth;
          return project(client.voidAuthorization(p.paymentId, p.key, o), () => {
            const voided = payment({ ...auth.value, status: "VOIDED" }, "authorization");
            return { value: voided, operationResult: voided, remoteId: voided.paymentId };
          }, true);
        },
        snap => {
          const parsed = deserializeOperation(snap.value);
          return parsed && "state" in parsed ? parsed : null;
        },
      );
    },
    async refund(p, o) {
      if (!valid(p.amount)) return fail("invalid");
      return persistWrite(
        "refund",
        p.key,
        { paymentId: p.paymentId, amount: { currency: p.amount.currency, minor: String(p.amount.minor) } },
        p.amount.currency,
        o,
        () => project(client.refundCapture(p.paymentId, { amount: toMoney(p.amount) }, p.key, o), resource => {
          const amount = fromMoney(resource.amount);
          if (!same(p.amount, amount) || !["COMPLETED", "PENDING", "FAILED", "CANCELLED"].includes(resource.status)) throw new TypeError();
          const refund: Refund = {
            id: resource.id,
            paymentId: p.paymentId,
            amount,
            status: resource.status === "COMPLETED" ? "succeeded" : resource.status === "PENDING" ? "pending" : "failed",
          };
          return { value: refund, operationResult: refund, remoteId: refund.id };
        }, true),
        snap => {
          const parsed = deserializeOperation(snap.value);
          return parsed && !("state" in parsed) ? parsed : null;
        },
      );
    },
    async retrievePayment(id, o) {
      const capture = await client.getCapture(id, o);
      if (!capture.ok && capture.error.kind === "provider" && capture.error.code === "invalid") {
        const auth = await client.getAuthorization(id, o);
        if (!auth.ok) return auth;
        const orderId = auth.value.supplementary_data?.related_ids?.order_id;
        if (orderId && (auth.value.status === "CAPTURED" || auth.value.status === "PARTIALLY_CAPTURED")) {
          return project(client.getOrder(orderId, o), order => {
            const captures = order.purchase_units[0]?.payments?.captures ?? [];
            const matched = captures.find(c => c.supplementary_data?.related_ids?.authorization_id === id) ?? captures.at(-1);
            return matched ? payment(matched, "capture", order) : session(order);
          });
        }
        return project(Promise.resolve(auth), value => payment(value, "authorization"));
      }
      return project(Promise.resolve(capture), value => payment(value, "capture"));
    },
    async findOperation(key, o) {
      if (!db) return ok(structuredClone(operations.get(key) ?? null));
      if (!validKey(key)) return ok(null);
      if (orgInScope() && orgInScope() !== route.orgId) return fail("configuration");
      const loaded = await withOrg(route.orgId, async () => {
        const [op] = await db.select().from(ops).where(opKey(key));
        if (!op) return null;
        const [reqSnap] = await db.select({ money: snapshots.money }).from(snapshots)
          .where(and(eq(snapshots.orgId, route.orgId), eq(snapshots.id, requestSnapshotId(op.requestDigest))));
        const [resSnap] = op.state === "confirmed"
          ? await db.select({ money: snapshots.money }).from(snapshots)
            .where(and(eq(snapshots.orgId, route.orgId), eq(snapshots.id, responseSnapshotId(op.requestDigest))))
          : [];
        return { op, req: reqSnap?.money as Record<string, unknown> | undefined, res: resSnap?.money as Record<string, unknown> | undefined };
      });
      if (!loaded || loaded.op.state === "refused") return ok(null);
      const { op, req, res } = loaded;

      const recoverRefund = async (): Result<Refund | null> => {
        const captureId = typeof req?.paymentId === "string" ? req.paymentId : null;
        const expectedAmount = parseReqAmount(req?.amount);
        if (!captureId || !expectedAmount) return ok(null);
        const cap = await client.getCapture(captureId, o);
        if (!cap.ok) return cap;
        const orderId = cap.value.supplementary_data?.related_ids?.order_id;
        if (!orderId) return ok(null);
        const order = await client.getOrder(orderId, o);
        if (!order.ok) return order;
        const candidates = (order.value.purchase_units[0]?.payments?.refunds ?? []).filter(r =>
          (!r.supplementary_data?.related_ids?.capture_id || r.supplementary_data.related_ids.capture_id === captureId) &&
          ["COMPLETED", "PENDING", "FAILED", "CANCELLED"].includes(r.status),
        );
        let matched = op.remoteId ? candidates.find(r => r.id === op.remoteId) : undefined;
        if (!op.remoteId) {
          const claimed = await withOrg(route.orgId, () => db.select({ remoteId: ops.remoteId }).from(ops).where(and(
            eq(ops.orgId, route.orgId),
            eq(ops.paymentProvider, "paypal"),
            eq(ops.providerAccountId, route.accountId),
            eq(ops.merchantAccountId, route.merchantAccountId),
            eq(ops.operation, "refund"),
            ne(ops.operationKey, key),
            isNotNull(ops.remoteId),
          )));
          const claimedIds = new Set(claimed.map(row => row.remoteId!));
          const matching = candidates.filter(r => {
            if (claimedIds.has(r.id)) return false;
            try {
              if (!same(fromMoney(r.amount), expectedAmount)) return false;
            } catch {
              return false;
            }
            const createdMs = r.create_time ? Date.parse(r.create_time) : Number.NaN;
            if (Number.isFinite(createdMs) && createdMs < op.createdAt.getTime() - 300_000) return false;
            return true;
          });
          if (matching.length > 1) return fail("conflict", true);
          matched = matching[0];
        }
        if (!matched) return ok(null);
        let amount: Amount;
        try {
          amount = fromMoney(matched.amount);
        } catch {
          return fail("malformed", true);
        }
        if (!same(amount, expectedAmount)) return fail("conflict", true);
        const refund: Refund = {
          id: matched.id,
          paymentId: captureId,
          amount,
          status: matched.status === "COMPLETED" ? "succeeded" : matched.status === "PENDING" ? "pending" : "failed",
        };
        await saveConfirmed(key, op.requestDigest, op.attemptFence, refund.id, refund);
        return ok(refund);
      };

      const recoverCreateSession = async (): Result<Payment | null> => {
        if (op.remoteId) {
          const current = await gateway.retrieveSessionStatus(op.remoteId, o);
          if (!current.ok) return current;
          await saveConfirmed(key, op.requestDigest, op.attemptFence, op.remoteId, current.value);
          return ok(current.value);
        }
        const checkoutId = typeof req?.checkoutId === "string" ? req.checkoutId : null;
        const capture = req?.capture === "auto" || req?.capture === "manual" ? req.capture : null;
        const returnUrl = typeof req?.returnUrl === "string" ? req.returnUrl : null;
        const expectedAmount = parseReqAmount(req?.amount);
        if (!checkoutId || !capture || !returnUrl || !expectedAmount || !valid(expectedAmount)) return ok(null);
        const orderRes = await client.createOrder({
          intent: capture === "manual" ? "AUTHORIZE" : "CAPTURE",
          purchase_units: [{ custom_id: checkoutId, amount: toMoney(expectedAmount) }],
          payment_source: { paypal: { experience_context: { return_url: returnUrl, user_action: "PAY_NOW" } } },
        }, key, o);
        if (!orderRes.ok) return orderRes;
        const order = orderRes.value;
        const redirectUrl = order.links?.find(l => l.rel === "approve" || l.rel === "payer-action")?.href;
        const expectedOrigin = client.live ? "https://www.paypal.com/" : "https://www.sandbox.paypal.com/";
        if (redirectUrl && !redirectUrl.startsWith(expectedOrigin)) return fail("malformed", true);
        let created: Payment;
        try {
          created = session(order);
        } catch {
          return fail("malformed", true);
        }
        if (!same(created.amount, expectedAmount) || created.checkoutId !== checkoutId ||
            order.intent !== (capture === "manual" ? "AUTHORIZE" : "CAPTURE")) {
          return fail("conflict", true);
        }
        const sessionResult: Session = { id: order.id, clientRef: order.id, redirectUrl };
        await saveConfirmed(key, op.requestDigest, op.attemptFence, order.id, created, sessionResult);
        return ok(created);
      };

      if (op.state === "confirmed") {
        const parsed = res ? deserializeOperation(res.value) : null;
        if (parsed) {
          if (op.operation === "refund" && "status" in parsed && parsed.status === "pending" && op.remoteId) {
            const refreshed = await recoverRefund();
            return refreshed.ok && refreshed.value ? refreshed : ok(parsed);
          }
          return ok(parsed);
        }
        if (op.operation === "refund") return recoverRefund();
        if (op.remoteId) {
          if (op.operation === "createSession") return gateway.retrieveSessionStatus(op.remoteId, o);
          if (op.operation === "confirm" || op.operation === "capture" || op.operation === "void") {
            return gateway.retrievePayment(op.remoteId, o);
          }
        }
        return ok(null);
      }
      if (op.operation === "confirm" && typeof req?.sessionId === "string") {
        const current = await gateway.retrieveSessionStatus(req.sessionId, o);
        if (!current.ok) return current;
        if (current.value.paymentId && ["paid", "authorized", "declined", "voided"].includes(current.value.state)) {
          await saveConfirmed(key, op.requestDigest, op.attemptFence, current.value.paymentId, current.value);
          return ok(current.value);
        }
      }
      if (op.operation === "void" && typeof req?.paymentId === "string") {
        const current = await gateway.retrievePayment(req.paymentId, o);
        if (!current.ok) return current;
        if (current.value.state === "voided") {
          await saveConfirmed(key, op.requestDigest, op.attemptFence, current.value.paymentId, current.value);
          return ok(current.value);
        }
      }
      if (op.operation === "capture" && typeof req?.paymentId === "string") {
        const expectedAmount = parseReqAmount(req?.amount);
        const auth = await client.getAuthorization(req.paymentId, o);
        if (!auth.ok) return auth;
        const orderId = auth.value.supplementary_data?.related_ids?.order_id;
        if (orderId && (auth.value.status === "CAPTURED" || auth.value.status === "PARTIALLY_CAPTURED")) {
          const orderRes = await client.getOrder(orderId, o);
          if (!orderRes.ok) return orderRes;
          const captures = (orderRes.value.purchase_units[0]?.payments?.captures ?? []).filter(c =>
            !c.supplementary_data?.related_ids?.authorization_id ||
            c.supplementary_data.related_ids.authorization_id === req.paymentId,
          );
          const matched = expectedAmount
            ? captures.find(c => {
              try { return same(fromMoney(c.amount), expectedAmount); } catch { return false; }
            })
            : captures.at(-1);
          if (matched) {
            let captured: Payment;
            try { captured = payment(matched, "capture", orderRes.value); }
            catch { return fail("malformed", true); }
            if (captured.state === "paid" && captured.chargeId) {
              await saveConfirmed(key, op.requestDigest, op.attemptFence, captured.chargeId, captured);
              return ok(captured);
            }
          }
        }
      }
      if (op.operation === "refund") return recoverRefund();
      if (op.operation === "createSession") return recoverCreateSession();
      return ok(null);
    },
    async submitEvidence(p, o) {
      if (p.fileRefs?.length) return fail("unsupported");
      let payload;
      try { payload = evidence(p); } catch { return fail("invalid"); }
      if (p.reconcile || p.reconcileOnly) {
        const dispute = await client.getDispute(p.disputeId, o);
        if (!dispute.ok) return dispute;
        const submitted = dispute.value.evidences ?? [];
        if (payload.evidences.every(item => submitted.some(e => e.source === "SELLER" && e.evidence_type === item.evidence_type &&
          e.notes === item.notes && item.documents?.every(d => e.documents?.some(doc => doc.name === d.name)) !== false)))
          return ok(undefined);
        if (p.reconcileOnly || dispute.value.status !== "WAITING_FOR_SELLER_RESPONSE") return fail("conflict", true);
      }
      if (p.dueBy && p.dueBy.getTime() <= now()) return fail("invalid");
      return client.provideDisputeEvidence(p.disputeId, payload.form, p.key, o);
    },
    async expireSession() { return fail("unsupported"); },
    async vault() { return fail("unsupported"); },
    async chargeMit() { return fail("unsupported"); },
  };
  return gateway;
}

type Info = Transaction["transaction_info"];
const withdrawal = (t: Info) => t.transaction_event_code.startsWith("T04");

function movement(t: Info): Movement {
  const gross = fromMoney(t.transaction_amount);
  const fee = t.fee_amount ? fromMoney(t.fee_amount) : null;
  const net = fee?.currency === gross.currency ? { currency: gross.currency, minor: sumMinor([gross.minor, fee.minor]) } : null;
  return { id: t.transaction_id, state: t.transaction_status, created: t.transaction_initiation_date, gross, net, fee, fx: null, presentment: null,
    payoutId: withdrawal(t) ? t.transaction_id : null,
    paymentId: withdrawal(t) ? null : t.paypal_reference_id ?? t.transaction_id, type: t.transaction_event_code };
}

function finance(client: PayPalClient, now: () => number, size: number): ProviderFinancePort {
  async function search<T>(p: Cursor, o: CallOptions, map: (t: Info) => T[]): Result<Page<T>> {
    const since = Date.parse(p.since);
    const [start, until, page] = p.cursor ? p.cursor.split("/").map(Number) : [since, now(), 1];
    if (![start, since, until, page].every(Number.isSafeInteger) || start < since || until < start ||
      page < 1 || (p.cursor !== null && !/^\d+\/\d+\/\d+$/.test(p.cursor))) return fail("invalid");
    const end = Math.min(start + 30 * 86_400_000, until);
    if (!Number.isFinite(new Date(until).getTime())) return fail("invalid");
    return project(client.listTransactions({ start_date: new Date(start).toISOString(), end_date: new Date(end).toISOString(),
      page: String(page), page_size: String(size), fields: "all" }, o), result => ({
      rows: result.transaction_details.flatMap(t => map(t.transaction_info)),
      next: page < result.total_pages ? [start, until, page + 1].join("/") :
        end < until ? [end + 1, until, 1].join("/") : null,
    }));
  }
  return {
    getBalance(o) { return project(client.getBalances(o), result => result.balances.map(b => fromMoney(b.available_balance))); },
    listPayouts(p, o) {
      return search<Payout>(p, o, t => withdrawal(t) ? [{ id: t.transaction_id, kind: "payout",
        created: t.transaction_initiation_date, state: t.transaction_status, amount: fromMoney(t.transaction_amount) }] : []);
    },
    listBalanceTransactions(p, o) {
      return search(p, o, t => {
        const row = movement(t);
        return !p.payoutId || p.payoutId === row.payoutId ? [row] : [];
      });
    },
  };
}
