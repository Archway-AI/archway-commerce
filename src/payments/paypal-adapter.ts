import { sumMinor } from "../money/money.ts";
import { createHash } from "node:crypto";
import type { CallOptions } from "../checkout/stripe.ts";
import { evidenceFields, type EvidenceWrite } from "./evidence.ts";
import { fromMoney, toMoney, type Authorization, type Capture, type Order, type PayPalClient, type Transaction } from "./paypal-client.ts";
import type { Amount, Capability, Cursor, Movement, Page, Payment, PaymentGatewayPort, PaymentState,
  Payout, ProviderFinancePort, Refund, Result, Route } from "./port.ts";

export type PayPalRoute = Omit<Route, "paymentProvider"> & { readonly paymentProvider: "paypal" };
type Gateway = Omit<PaymentGatewayPort, "route" | "finance"> & { readonly route: PayPalRoute; readonly finance: ProviderFinancePort };
export const paypalCapabilities: Capability = {
  supportsHostedCheckout: true, supportsEmbeddedElements: true, supportsVaultMit: false, supportsAsyncMethods: false,
  supportsManualCapture: true, supportsFinalPartialCapture: true, supportsDisputeEvidence: true,
  supportsPayoutSync: true, supportsPartialRefunds: true,
  supportedCurrencies: "AUD BRL CAD CNY CZK DKK EUR HKD ILS JPY MXN MYR NOK NZD PHP PLN GBP SGD SEK CHF THB USD".split(" "),
};

const ok = <T>(value: T) => ({ ok: true, value } as const);
const fail = (code: "invalid" | "malformed" | "unsupported" | "conflict", unknown = false) =>
  ({ ok: false, error: { kind: "provider", code, unknown } } as const);
const valid = (amount: Amount) => typeof amount.minor === "bigint" && amount.minor > 0n && paypalCapabilities.supportedCurrencies.includes(amount.currency);
const same = (a: Amount, b: Amount) => a.currency === b.currency && a.minor === b.minor;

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

export function createPayPalGateway(route: PayPalRoute, client: PayPalClient, now = Date.now, pageSize = 100): Gateway {
  if (route.paymentProvider !== "paypal" || route.live !== client.live) throw new TypeError("PayPal route mismatch");
  const operations = new Map<string, Payment | Refund>();
  async function record<T extends Payment | Refund>(key: string, result: Result<T>): Result<T> {
    const response = await result;
    if (response.ok) operations.set(key, structuredClone(response.value));
    return response;
  }
  return {
    route, capabilities: paypalCapabilities, finance: finance(client, now, pageSize),
    minimum(currency) { return paypalCapabilities.supportedCurrencies.includes(currency) ? 1n : null; },
    async createSession(p, o) {
      if (!valid(p.amount) || !p.checkoutId || !["manual", "auto"].includes(p.capture)) return fail("invalid");
      return project(client.createOrder({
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
        operations.set(p.key, created);
        return { id: order.id, clientRef: order.id, redirectUrl };
      }, true);
    },
    retrieveSessionStatus(id, o) { return project(client.getOrder(id, o), session); },
    async confirm(p, o) {
      const order = await client.getOrder(p.sessionId, o);
      if (!order.ok) return order;
      const result = order.value.intent === "AUTHORIZE" ? client.authorizeOrder(p.sessionId, p.key, o)
        : client.captureOrder(p.sessionId, p.key, o);
      return record(p.key, project(result, value => {
        if (value.intent !== order.value.intent || value.purchase_units[0].custom_id !== order.value.purchase_units[0].custom_id)
          throw new TypeError();
        const paid = session(value);
        if (!paid.paymentId || (value.intent === "CAPTURE") !== !!paid.chargeId || !same(paid.amount, fromMoney(order.value.purchase_units[0].amount))) throw new TypeError();
        return paid;
      }, true));
    },
    async capture(p, o) {
      if (!valid(p.amount)) return fail("invalid");
      return record(p.key, project(client.captureAuthorization(p.paymentId, {
        amount: toMoney(p.amount), final_capture: true,
      }, p.key, o), resource => {
        const result = payment(resource, "capture");
        if (!same(p.amount, result.amount)) throw new TypeError();
        return result;
      }, true));
    },
    async void(p, o) {
      const auth = await client.getAuthorization(p.paymentId, o);
      if (!auth.ok) return auth;
      return record(p.key, project(client.voidAuthorization(p.paymentId, p.key, o),
        () => payment({ ...auth.value, status: "VOIDED" }, "authorization"), true));
    },
    async refund(p, o) {
      if (!valid(p.amount)) return fail("invalid");
      return record<Refund>(p.key, project(client.refundCapture(p.paymentId, { amount: toMoney(p.amount) }, p.key, o),
        resource => {
          const amount = fromMoney(resource.amount);
          if (!same(p.amount, amount) || !["COMPLETED", "PENDING", "FAILED", "CANCELLED"].includes(resource.status)) throw new TypeError();
          return { id: resource.id, paymentId: p.paymentId, amount, status: resource.status === "COMPLETED" ?
            "succeeded" : resource.status === "PENDING" ? "pending" : "failed" };
        }, true));
    },
    async retrievePayment(id, o) {
      const capture = await client.getCapture(id, o);
      if (!capture.ok && capture.error.kind === "provider" && capture.error.code === "invalid") {
        const auth = await client.getAuthorization(id, o);
        if (!auth.ok) return auth;
        const orderId = auth.value.supplementary_data?.related_ids?.order_id;
        if (orderId && auth.value.status === "CAPTURED") return project(client.getOrder(orderId, o), session);
        return project(Promise.resolve(auth), value => payment(value, "authorization"));
      }
      return project(Promise.resolve(capture), value => payment(value, "capture"));
    },
    async findOperation(key) { return ok(structuredClone(operations.get(key) ?? null)); },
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
