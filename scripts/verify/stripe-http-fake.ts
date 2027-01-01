// An offline stand-in for api.stripe.com, for the stripe-sandbox harness's tests. It is a `fetch` the Stripe SDK can be given as its HTTP client: it records
// every request, answers the calls the harness scenarios make with the fields they read, and refuses every host but api.stripe.com and every key that
// is not sk_test_. It makes no network call and reads no credential.
import { randomBytes } from "node:crypto";
import { CREATE_PATHS } from "./stripe-tag.ts";

export type CapturedRequest = { method: string; path: string; params: Record<string, string>; metadata: Record<string, string>; idempotencyKey: string | null };

type Obj = Record<string, unknown> & { id: string; object: string };

const PREFIX: Record<string, string> = {
  customers: "cus", products: "prod", prices: "price", coupons: "Hc", refunds: "re", subscriptions: "sub", payment_intents: "pi", "checkout/sessions": "cs_test",
  "tax/calculations": "taxcalc", "tax/transactions": "tax", "test_helpers/test_clocks": "clock", webhook_endpoints: "we", disputes: "dp", charges: "ch",
};
const OBJECT: Record<string, string> = {
  customers: "customer", products: "product", prices: "price", coupons: "coupon", refunds: "refund", subscriptions: "subscription", payment_intents: "payment_intent",
  "checkout/sessions": "checkout.session", "tax/calculations": "tax.calculation", "tax/transactions": "tax.transaction", "test_helpers/test_clocks": "test_helpers.test_clock",
  webhook_endpoints: "webhook_endpoint", disputes: "dispute", charges: "charge",
};
const DECLINES: Record<string, { code: string; decline_code: string; message: string }> = {
  pm_card_chargeDeclined: { code: "card_declined", decline_code: "generic_decline", message: "Your card was declined." },
  pm_card_chargeDeclinedInsufficientFunds: { code: "card_declined", decline_code: "insufficient_funds", message: "Your card has insufficient funds." },
  pm_card_chargeCustomerFail: { code: "card_declined", decline_code: "generic_decline", message: "Your card was declined." },
};
const DISPUTES: Record<string, string> = {
  pm_card_createDispute: "fraudulent", pm_card_createDisputeProductNotReceived: "product_not_received", pm_card_createDisputeInquiry: "inquiry",
};

export class FakeStripeHttp {
  readonly requests: CapturedRequest[] = [];
  private readonly store = new Map<string, Obj>();
  private readonly byKey = new Map<string, { status: number; body: unknown }>();

  /** The stored object with this id, as the API would return it. */
  find(id: string): Obj | undefined {
    return this.store.get(id);
  }

  private id(collection: string) {
    return `${PREFIX[collection]}_${randomBytes(6).toString("hex")}`;
  }

  private make(collection: string, fields: Record<string, unknown>): Obj {
    const obj = { id: this.id(collection), object: OBJECT[collection], livemode: false, created: Math.floor(Date.now() / 1000), ...fields } as Obj;
    this.store.set(obj.id, obj);
    return obj;
  }

  private list(collection: string, filter: (o: Obj) => boolean) {
    const data = [...this.store.values()].filter((o) => o.object === OBJECT[collection] && filter(o));
    return { object: "list", data, has_more: false, url: `/v1/${collection}` };
  }

  private error(status: number, type: string, fields: Record<string, unknown>) {
    return { status, body: { error: { type, ...fields } } };
  }

  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.hostname !== "api.stripe.com") throw new Error(`FakeStripeHttp refuses a request to ${url.hostname}`);
    const headers = new Headers(init?.headers);
    if (!/^Bearer sk_test_/.test(headers.get("authorization") ?? "")) throw new Error("FakeStripeHttp refuses a request without a sk_test_ key");
    const method = (init?.method ?? "GET").toUpperCase();
    const path = url.pathname.replace(/^\/v1\//, "");
    const raw = typeof init?.body === "string" ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : "";
    const params = Object.fromEntries(new URLSearchParams(method === "GET" || method === "DELETE" ? url.search : raw));
    const metadata = Object.fromEntries(Object.entries(params).filter(([k]) => k.startsWith("metadata[")).map(([k, v]) => [k.slice(9, -1), v]));
    const idempotencyKey = headers.get("idempotency-key");
    this.requests.push({ method, path, params, metadata, idempotencyKey });
    const cacheKey = idempotencyKey && method === "POST" ? `${path}|${idempotencyKey}` : null;
    const cached = cacheKey ? this.byKey.get(cacheKey) : undefined;
    const { status, body } = cached ?? this.answer(method, path, params, metadata);
    if (cacheKey && !cached && status < 400) this.byKey.set(cacheKey, { status, body });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "request-id": `req_${randomBytes(4).toString("hex")}` } });
  };

  private answer(method: string, path: string, params: Record<string, string>, metadata: Record<string, string>): { status: number; body: unknown } {
    try {
      return this.handle(method, path, params, metadata);
    } catch (error) {
      const wire = (error as { __stripe?: { status: number; body: unknown } }).__stripe;
      if (!wire) throw error;
      return wire;
    }
  }

  private handle(method: string, path: string, params: Record<string, string>, metadata: Record<string, string>): { status: number; body: unknown } {
    const segments = path.split("/");
    const action = ["confirm", "capture", "cancel", "expire", "advance"].includes(segments.at(-1)!) ? segments.pop()! : null;
    if (method === "POST" && CREATE_PATHS.includes(path)) return { status: 200, body: this.create(path, params, metadata) };
    const collection = CREATE_PATHS.includes(segments.slice(0, 2).join("/")) ? segments.slice(0, 2).join("/") : segments[0];
    const id = segments.at(-1)!;
    if (method === "GET" && OBJECT[path]) {
      const filters = ["payment_intent", "charge", "customer", "status"].filter((k) => params[k]);
      return { status: 200, body: this.list(path, (o) => filters.every((k) => o[k] === params[k])) };
    }
    const obj = this.store.get(id);
    if (!obj) return this.error(404, "invalid_request_error", { code: "resource_missing", message: `No such object: ${id}` });
    if (method === "DELETE") {
      this.store.delete(id);
      return { status: 200, body: obj.object === "subscription" ? { ...obj, status: "canceled" } : { id, object: obj.object, deleted: true } };
    }
    if (method === "POST" && action) return this.act(obj, action, params, collection);
    if (method === "POST") {
      const evidence = params["evidence[uncategorized_text]"];
      if (obj.object === "dispute" && evidence) obj.status = evidence === "winning_evidence" ? "won" : evidence === "losing_evidence" ? "lost" : "under_review";
      Object.assign(obj, { metadata: { ...(obj.metadata as object), ...metadata } });
      if (params.cancel_at_period_end) obj.cancel_at_period_end = params.cancel_at_period_end === "true";
      return { status: 200, body: obj };
    }
    return { status: 200, body: obj };
  }

  private create(path: string, params: Record<string, string>, metadata: Record<string, string>): Obj {
    if (path === "payment_intents") return this.paymentIntent(params, metadata) as Obj;
    if (path === "refunds") return this.refund(params, metadata) as Obj;
    if (path === "checkout/sessions") {
      const lines = Object.keys(params).filter((k) => /^line_items\[\d+\]\[quantity\]$/.test(k)).map((k) => k.match(/\d+/)![0]);
      const subtotal = lines.reduce((n, i) => n + Number(params[`line_items[${i}][price_data][unit_amount]`] ?? 0) * Number(params[`line_items[${i}][quantity]`]), 0);
      const off = params["discounts[0][coupon]"] ? (this.store.get(params["discounts[0][coupon]"])?.amount_off as number | undefined) ?? 0 : 0;
      const total = Math.max(subtotal - off, 0);
      if (total > 0 && total < 50) throw Object.assign(new Error("minimum"), { __stripe: this.error(400, "invalid_request_error", { code: "amount_too_small", message: "The Checkout Session's total amount due must add up to at least 50 cents." }) });
      return this.make(path, { metadata, mode: params.mode, status: "open", payment_status: "unpaid", amount_subtotal: subtotal, amount_total: total, currency: params["line_items[0][price_data][currency]"] ?? "cad", url: "https://checkout.stripe.com/c/pay/fake", payment_intent: null });
    }
    if (path === "subscriptions") {
      const pm = this.store.get(params.customer)?.default_payment_method;
      const fail = typeof pm === "string" && pm in DECLINES;
      if (fail && params.payment_behavior === "error_if_incomplete") throw Object.assign(new Error("declined"), { __stripe: this.error(402, "card_error", DECLINES[pm as string]) });
      return this.make(path, { metadata, customer: params.customer, status: fail ? "incomplete" : "active", cancel_at_period_end: false, latest_invoice: { status: fail ? "open" : "paid" } });
    }
    if (path === "tax/calculations") {
      const lines = Object.keys(params).filter((k) => /^line_items\[\d+\]\[amount\]$/.test(k)).map((k) => ({ amount: Number(params[k]), reference: params[k.replace("[amount]", "[reference]")] ?? "line" }));
      const tax = Math.round(lines.reduce((n, l) => n + l.amount, 0) * 0.0825);
      return this.make(path, { currency: params.currency, line_items: { data: lines, has_more: false }, tax_amount_exclusive: tax, tax_amount_inclusive: 0, amount_total: lines.reduce((n, l) => n + l.amount, 0) + tax });
    }
    if (path.startsWith("tax/transactions/")) {
      const reversal = path.endsWith("create_reversal");
      if ([...this.store.values()].some((o) => o.object === "tax.transaction" && o.reference === params.reference)) {
        throw Object.assign(new Error("reference"), { __stripe: this.error(400, "invalid_request_error", { code: "parameter_invalid_empty", message: "The reference must be unique across tax transactions." }) });
      }
      const base = this.store.get(reversal ? params.original_transaction : params.calculation);
      if (!base) throw Object.assign(new Error("missing"), { __stripe: this.error(404, "invalid_request_error", { code: "resource_missing", message: "No such tax object." }) });
      const flat = Number(params.flat_amount ?? 0);
      const tax = reversal ? -Math.round((-flat * 0.0825) / 1.0825) : (base.tax_amount_exclusive as number);
      const lines = reversal ? [{ amount: flat - tax, amount_tax: tax, reference: "reversal" }]
        : (base.line_items as { data: { amount: number; reference: string }[] }).data.map((l) => ({ amount: l.amount, amount_tax: Math.round(l.amount * 0.0825), reference: l.reference }));
      return this.make("tax/transactions", {
        metadata, reference: params.reference, type: reversal ? "reversal" : "transaction", currency: base.currency, shipping_cost: null, line_items: { data: lines, has_more: false },
        reversal: reversal ? { original_transaction: params.original_transaction } : null,
      });
    }
    const extra: Record<string, unknown> = { metadata };
    if (path === "coupons") Object.assign(extra, { amount_off: params.amount_off ? Number(params.amount_off) : null, valid: true });
    if (path === "customers") Object.assign(extra, { default_payment_method: params["invoice_settings[default_payment_method]"] ?? params.payment_method ?? null });
    return this.make(path, extra);
  }

  private paymentIntent(params: Record<string, string>, metadata: Record<string, string>) {
    const intent = this.make("payment_intents", {
      metadata, amount: Number(params.amount), amount_received: 0, amount_capturable: 0, currency: params.currency, capture_method: params.capture_method ?? "automatic",
      status: "requires_payment_method", payment_method: params.payment_method ?? null, latest_charge: null, client_secret: `pi_secret_${randomBytes(4).toString("hex")}`,
    });
    if (params.confirm === "true" && params.payment_method) return this.settle(intent);
    return intent;
  }

  private settle(intent: Obj): Obj {
    const pm = String(intent.payment_method);
    if (pm === "pm_card_threeDSecure2Required") return Object.assign(intent, { status: "requires_action", next_action: { type: "use_stripe_sdk" } });
    const decline = DECLINES[pm];
    if (decline) {
      Object.assign(intent, { status: "requires_payment_method", last_payment_error: { type: "card_error", ...decline } });
      throw Object.assign(new Error("declined"), { __stripe: { status: 402, body: { error: { type: "card_error", payment_intent: intent, ...decline } } } });
    }
    const manual = intent.capture_method === "manual";
    const charge = this.make("charges", { payment_intent: intent.id, amount: intent.amount, amount_refunded: 0, captured: !manual, currency: intent.currency, metadata: intent.metadata });
    Object.assign(intent, manual
      ? { status: "requires_capture", amount_capturable: intent.amount, latest_charge: charge.id }
      : { status: "succeeded", amount_received: intent.amount, latest_charge: charge.id });
    if (pm in DISPUTES) this.make("disputes", { charge: charge.id, payment_intent: intent.id, reason: DISPUTES[pm], status: pm.endsWith("Inquiry") ? "warning_needs_response" : "needs_response", amount: intent.amount, metadata: {} });
    return intent;
  }

  private refund(params: Record<string, string>, metadata: Record<string, string>) {
    const intent = this.store.get(params.payment_intent);
    if (!intent || intent.status !== "succeeded") throw Object.assign(new Error("bad refund"), { __stripe: this.error(400, "invalid_request_error", { code: "charge_not_refundable", message: "The PaymentIntent has not been captured." }) });
    const charge = this.store.get(String(intent.latest_charge))!;
    const amount = params.amount ? Number(params.amount) : (intent.amount as number) - (charge.amount_refunded as number);
    if (amount > (intent.amount as number) - (charge.amount_refunded as number)) throw Object.assign(new Error("over refund"), { __stripe: this.error(400, "invalid_request_error", { code: "charge_already_refunded", message: "Refund amount is greater than the unrefunded amount on the charge." }) });
    charge.amount_refunded = (charge.amount_refunded as number) + amount;
    return this.make("refunds", { metadata, payment_intent: intent.id, charge: charge.id, amount, currency: intent.currency, status: "succeeded" });
  }

  private act(obj: Obj, action: string, params: Record<string, string>, collection: string): { status: number; body: unknown } {
    if (obj.object === "payment_intent") {
      if (action === "confirm") {
        if (params.payment_method) obj.payment_method = params.payment_method;
        return { status: 200, body: this.settle(obj) };
      }
      if (action === "capture" && obj.status === "requires_capture") {
        const amount = params.amount_to_capture ? Number(params.amount_to_capture) : (obj.amount as number);
        Object.assign(obj, { status: "succeeded", amount_received: amount, amount_capturable: 0 });
        return { status: 200, body: obj };
      }
      if (action === "cancel" && obj.status !== "succeeded") return { status: 200, body: Object.assign(obj, { status: "canceled", amount_capturable: 0 }) };
    }
    if (obj.object === "checkout.session" && action === "expire") return { status: 200, body: Object.assign(obj, { status: "expired" }) };
    return this.error(400, "invalid_request_error", { code: "payment_intent_unexpected_state", message: `Cannot ${action} a ${collection} in its current state` });
  }
}

export const fakeStripeFetch = (fake = new FakeStripeHttp()) => ({ fake, fetch: fake.fetch as typeof fetch });
