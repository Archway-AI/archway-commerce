// An offline stand-in for api.stripe.com, for the stripe-sandbox harness's tests. It is a `fetch` the Stripe SDK can be given as its HTTP client: it records
// every request, answers the calls the harness scenarios make with the fields they read, and refuses every host but api.stripe.com and every key that
// is not sk_test_. It makes no network call and reads no credential.
import { randomBytes } from "node:crypto";
import { CREATE_PATHS } from "./stripe-tag.ts";

export type CapturedRequest = { method: string; path: string; params: Record<string, string>; metadata: Record<string, string>; idempotencyKey: string | null };

type Obj = Record<string, unknown> & { id: string; object: string };
type TaxLine = {
  id: string;
  object: "tax.calculation_line_item" | "tax.transaction_line_item";
  amount: number;
  amount_tax: number;
  reference: string;
  tax_code: string;
  tax_behavior: "exclusive" | "inclusive";
  quantity: number;
};

const NON_TAXABLE_CODE = "txcd_00000000";
const DEFAULT_TAX_CODE = "txcd_99999999";
const SIMULATED_TAX_RATE = 0.0825;

const PREFIX: Record<string, string> = {
  customers: "cus", products: "prod", prices: "price", coupons: "Hc", refunds: "re", subscriptions: "sub", payment_intents: "pi", "checkout/sessions": "cs_test",
  "tax/calculations": "taxcalc", "tax/transactions": "tax", "test_helpers/test_clocks": "clock", webhook_endpoints: "we", disputes: "dp", charges: "ch",
  invoices: "in", payment_methods: "pm",
};
const OBJECT: Record<string, string> = {
  customers: "customer", products: "product", prices: "price", coupons: "coupon", refunds: "refund", subscriptions: "subscription", payment_intents: "payment_intent",
  "checkout/sessions": "checkout.session", "tax/calculations": "tax.calculation", "tax/transactions": "tax.transaction", "test_helpers/test_clocks": "test_helpers.test_clock",
  webhook_endpoints: "webhook_endpoint", disputes: "dispute", charges: "charge", invoices: "invoice", payment_methods: "payment_method",
};
const DECLINES: Record<string, { code: string; decline_code: string; message: string }> = {
  pm_card_chargeDeclined: { code: "card_declined", decline_code: "generic_decline", message: "Your card was declined." },
  pm_card_chargeDeclinedInsufficientFunds: { code: "card_declined", decline_code: "insufficient_funds", message: "Your card has insufficient funds." },
  pm_card_chargeCustomerFail: { code: "card_declined", decline_code: "generic_decline", message: "Your card was declined." },
};
const DISPUTES: Record<string, string> = {
  pm_card_createDispute: "fraudulent", pm_card_createDisputeProductNotReceived: "product_not_received", pm_card_createDisputeInquiry: "inquiry",
};

function computeTaxAmount(amount: number, taxCode: string, taxBehavior: "exclusive" | "inclusive"): number {
  if (taxCode === NON_TAXABLE_CODE || amount === 0) return 0;
  if (taxBehavior === "inclusive") return Math.round((amount * SIMULATED_TAX_RATE) / (1 + SIMULATED_TAX_RATE));
  return Math.round(amount * SIMULATED_TAX_RATE);
}

function indexedKeys(params: Record<string, string>, pattern: RegExp): string[] {
  return [...new Set(Object.keys(params).map((k) => pattern.exec(k)?.[1]).filter((v): v is string => v !== undefined))]
    .sort((a, b) => Number(a) - Number(b));
}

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

  private declineFor(pmId: unknown) {
    if (typeof pmId !== "string") return undefined;
    const stored = this.store.get(pmId);
    const fixture = typeof stored?.card_fixture === "string" ? stored.card_fixture : pmId;
    return DECLINES[fixture];
  }

  private expandResponse(obj: Obj, params: Record<string, string>): Obj {
    const expands = Object.entries(params).filter(([k]) => /^expand\[\d+\]$/.test(k) || k === "expand").map(([, v]) => v);
    if (obj.object === "subscription" && expands.includes("latest_invoice") && typeof obj.latest_invoice === "string") {
      const invoice = this.store.get(obj.latest_invoice);
      if (invoice) return { ...obj, latest_invoice: invoice };
    }
    return obj;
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
    const lineItemsMatch = /^(tax\/(?:calculations|transactions))\/([^/]+)\/line_items$/.exec(path);
    if (method === "GET" && lineItemsMatch) {
      const parent = this.store.get(lineItemsMatch[2]);
      if (!parent) return this.error(404, "invalid_request_error", { code: "resource_missing", message: `No such object: ${lineItemsMatch[2]}` });
      const items = (parent.line_items as { data: TaxLine[] } | undefined)?.data ?? [];
      return { status: 200, body: { object: "list", data: items, has_more: false, url: `/v1/${path}` } };
    }
    const attachMatch = /^payment_methods\/([^/]+)\/attach$/.exec(path);
    if (method === "POST" && attachMatch) {
      const customer = this.store.get(params.customer);
      if (!customer) return this.error(404, "invalid_request_error", { code: "resource_missing", message: `No such customer: ${params.customer}` });
      const attached = this.make("payment_methods", { customer: customer.id, type: "card", card_fixture: attachMatch[1] });
      return { status: 200, body: attached };
    }
    const segments = path.split("/");
    const action = ["confirm", "capture", "cancel", "expire", "advance", "pay"].includes(segments.at(-1)!) ? segments.pop()! : null;
    if (method === "POST" && CREATE_PATHS.includes(path)) return { status: 200, body: this.create(path, params, metadata) };
    const collection = CREATE_PATHS.includes(segments.slice(0, 2).join("/")) ? segments.slice(0, 2).join("/") : segments[0];
    const id = segments.at(-1)!;
    if (method === "GET" && OBJECT[path]) {
      const filters = ["payment_intent", "charge", "customer", "status", "subscription"].filter((k) => params[k]);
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
      if (obj.object === "customer" && params["invoice_settings[default_payment_method]"]) {
        obj.default_payment_method = params["invoice_settings[default_payment_method]"];
      }
      return { status: 200, body: this.expandResponse(obj, params) };
    }
    return { status: 200, body: this.expandResponse(obj, params) };
  }

  private create(path: string, params: Record<string, string>, metadata: Record<string, string>): Obj {
    if (path === "payment_intents") return this.paymentIntent(params, metadata) as Obj;
    if (path === "refunds") return this.refund(params, metadata) as Obj;
    if (path === "checkout/sessions") {
      const uiMode = params.ui_mode ?? "hosted";
      if ((uiMode === "elements" || uiMode === "custom") && (!params.return_url || params.success_url)) {
        throw Object.assign(new Error("invalid ui_mode urls"), {
          __stripe: this.error(400, "invalid_request_error", { code: "parameter_invalid_empty", message: `ui_mode=${uiMode} requires return_url and forbids success_url.` }),
        });
      }
      const lines = Object.keys(params).filter((k) => /^line_items\[\d+\]\[quantity\]$/.test(k)).map((k) => k.match(/\d+/)![0]);
      const subtotal = lines.reduce((n, i) => n + Number(params[`line_items[${i}][price_data][unit_amount]`] ?? 0) * Number(params[`line_items[${i}][quantity]`]), 0);
      const off = params["discounts[0][coupon]"] ? (this.store.get(params["discounts[0][coupon]"])?.amount_off as number | undefined) ?? 0 : 0;
      const total = Math.max(subtotal - off, 0);
      if (total > 0 && total < 50) throw Object.assign(new Error("minimum"), { __stripe: this.error(400, "invalid_request_error", { code: "amount_too_small", message: "The Checkout Session's total amount due must add up to at least 50 cents." }) });
      const embedded = uiMode === "elements" || uiMode === "custom";
      return this.make(path, {
        metadata, mode: params.mode, ui_mode: uiMode, status: "open", payment_status: "unpaid", amount_subtotal: subtotal, amount_total: total,
        currency: params["line_items[0][price_data][currency]"] ?? "cad",
        url: embedded ? null : "https://checkout.stripe.com/c/pay/fake",
        client_secret: embedded ? `cs_test_secret_${randomBytes(6).toString("hex")}` : null,
        payment_intent: null,
      });
    }
    if (path === "subscriptions") {
      const customer = this.store.get(params.customer);
      const decline = this.declineFor(customer?.default_payment_method);
      const priceId = params["items[0][price]"];
      const price = priceId ? this.store.get(priceId) : undefined;
      const amount = typeof price?.unit_amount === "number" ? price.unit_amount : 1200;
      const currency = typeof price?.currency === "string" ? price.currency : "usd";
      if (decline && params.payment_behavior === "error_if_incomplete") throw Object.assign(new Error("declined"), { __stripe: this.error(402, "card_error", decline) });
      const invoice = this.make("invoices", {
        customer: params.customer, status: decline ? "open" : "paid", billing_reason: "subscription_create",
        amount_due: amount, amount_paid: decline ? 0 : amount, currency, attempted: true, attempt_count: 1,
      });
      const sub = this.make(path, {
        metadata, customer: params.customer, price: priceId ?? null, amount, currency,
        status: decline ? "incomplete" : "active", cancel_at_period_end: false, latest_invoice: invoice.id,
      });
      invoice.subscription = sub.id;
      return sub;
    }
    if (path === "tax/calculations") return this.taxCalculation(params);
    if (path.startsWith("tax/transactions/")) return this.taxTransaction(path, params, metadata);
    const extra: Record<string, unknown> = { metadata };
    if (path === "coupons") Object.assign(extra, { amount_off: params.amount_off ? Number(params.amount_off) : null, valid: true });
    if (path === "prices") Object.assign(extra, { unit_amount: params.unit_amount ? Number(params.unit_amount) : 0, currency: params.currency ?? "usd", product: params.product ?? null });
    if (path === "customers") {
      Object.assign(extra, {
        default_payment_method: params["invoice_settings[default_payment_method]"] ?? params.payment_method ?? null,
        test_clock: params.test_clock ?? null,
      });
    }
    if (path === "test_helpers/test_clocks") {
      Object.assign(extra, {
        status: "ready",
        frozen_time: params.frozen_time ? Number(params.frozen_time) : Math.floor(Date.now() / 1000),
        name: params.name ?? null,
      });
    }
    return this.make(path, extra);
  }

  private taxCalculation(params: Record<string, string>): Obj {
    const indexes = indexedKeys(params, /^line_items\[(\d+)\]\[amount\]$/);
    const lines: TaxLine[] = indexes.map((i) => {
      const amount = Number(params[`line_items[${i}][amount]`]);
      const reference = params[`line_items[${i}][reference]`] ?? `line_${i}`;
      const taxCode = params[`line_items[${i}][tax_code]`] ?? DEFAULT_TAX_CODE;
      const taxBehavior = params[`line_items[${i}][tax_behavior]`] === "inclusive" ? "inclusive" : "exclusive";
      const quantity = params[`line_items[${i}][quantity]`] ? Number(params[`line_items[${i}][quantity]`]) : 1;
      const amountTax = computeTaxAmount(amount, taxCode, taxBehavior);
      return {
        id: `tax_li_${randomBytes(4).toString("hex")}`,
        object: "tax.calculation_line_item",
        amount,
        amount_tax: amountTax,
        reference,
        tax_code: taxCode,
        tax_behavior: taxBehavior,
        quantity,
      };
    });
    let shippingCost: { amount: number; amount_tax: number; tax_behavior: "exclusive" | "inclusive"; tax_code: string } | null = null;
    if (params["shipping_cost[amount]"] !== undefined) {
      const amount = Number(params["shipping_cost[amount]"]);
      const taxBehavior = params["shipping_cost[tax_behavior]"] === "inclusive" ? "inclusive" : "exclusive";
      const taxCode = params["shipping_cost[tax_code]"] ?? "txcd_92010001";
      shippingCost = { amount, amount_tax: computeTaxAmount(amount, taxCode, taxBehavior), tax_behavior: taxBehavior, tax_code: taxCode };
    }
    const taxExclusive = lines.filter((l) => l.tax_behavior === "exclusive").reduce((n, l) => n + l.amount_tax, 0)
      + (shippingCost?.tax_behavior === "exclusive" ? shippingCost.amount_tax : 0);
    const taxInclusive = lines.filter((l) => l.tax_behavior === "inclusive").reduce((n, l) => n + l.amount_tax, 0)
      + (shippingCost?.tax_behavior === "inclusive" ? shippingCost.amount_tax : 0);
    const amountTotal = lines.reduce((n, l) => n + l.amount, 0) + (shippingCost?.amount ?? 0) + taxExclusive;
    return this.make("tax/calculations", {
      currency: params.currency,
      line_items: { object: "list", data: lines, has_more: false },
      shipping_cost: shippingCost,
      tax_amount_exclusive: taxExclusive,
      tax_amount_inclusive: taxInclusive,
      amount_total: amountTotal,
    });
  }

  private taxTransaction(path: string, params: Record<string, string>, metadata: Record<string, string>): Obj {
    const reversal = path.endsWith("create_reversal");
    if ([...this.store.values()].some((o) => o.object === "tax.transaction" && o.reference === params.reference)) {
      throw Object.assign(new Error("reference"), { __stripe: this.error(400, "invalid_request_error", { code: "parameter_invalid_empty", message: "The reference must be unique across tax transactions." }) });
    }
    const base = this.store.get(reversal ? params.original_transaction : params.calculation);
    if (!base) throw Object.assign(new Error("missing"), { __stripe: this.error(404, "invalid_request_error", { code: "resource_missing", message: "No such tax object." }) });
    const baseLines = ((base.line_items as { data: TaxLine[] } | undefined)?.data ?? []);
    const baseShipping = (base.shipping_cost as { amount: number; amount_tax: number; tax_behavior: "exclusive" | "inclusive"; tax_code: string } | null | undefined) ?? null;

    let lines: TaxLine[];
    let shippingCost: typeof baseShipping = null;
    if (!reversal) {
      lines = baseLines.map((l) => ({
        ...l,
        id: `tax_li_${randomBytes(4).toString("hex")}`,
        object: "tax.transaction_line_item",
      }));
      shippingCost = baseShipping ? { ...baseShipping } : null;
    } else {
      const lineIndexes = indexedKeys(params, /^line_items\[(\d+)\]\[(?:original_line_item|reference|amount)\]$/);
      if (lineIndexes.length > 0) {
        lines = lineIndexes.map((i) => {
          const origId = params[`line_items[${i}][original_line_item]`];
          const ref = params[`line_items[${i}][reference]`];
          const orig = (origId ? baseLines.find((l) => l.id === origId) : undefined)
            ?? (ref ? baseLines.find((l) => l.reference === ref) : undefined);
          if (!orig) {
            throw Object.assign(new Error("missing line"), {
              __stripe: this.error(400, "invalid_request_error", { code: "resource_missing", message: `No such original tax line item: ${origId ?? ref}` }),
            });
          }
          const reqAmount = Number(params[`line_items[${i}][amount]`]);
          const hasExplicitTax = params[`line_items[${i}][amount_tax]`] !== undefined;
          const reqTax = hasExplicitTax ? Number(params[`line_items[${i}][amount_tax]`]) : undefined;
          let amountTax: number;
          if (orig.tax_code === NON_TAXABLE_CODE || orig.amount_tax === 0) {
            if (reqTax !== undefined && reqTax !== 0) {
              throw Object.assign(new Error("exempt tax"), {
                __stripe: this.error(400, "invalid_request_error", { code: "parameter_invalid_integer", message: "Cannot reverse non-zero tax on a non-taxable line item." }),
              });
            }
            amountTax = 0;
          } else if (reqTax !== undefined) {
            if (reqTax > 0 || Math.abs(reqTax) > orig.amount_tax) {
              throw Object.assign(new Error("invalid tax"), {
                __stripe: this.error(400, "invalid_request_error", { code: "parameter_invalid_integer", message: "Reversal amount_tax exceeds original line tax." }),
              });
            }
            amountTax = reqTax;
          } else {
            amountTax = orig.amount > 0 ? -Math.round((Math.abs(reqAmount) * orig.amount_tax) / orig.amount) : 0;
          }
          return {
            id: `tax_li_${randomBytes(4).toString("hex")}`,
            object: "tax.transaction_line_item",
            amount: reqAmount,
            amount_tax: amountTax,
            reference: ref ?? orig.reference,
            tax_code: orig.tax_code,
            tax_behavior: orig.tax_behavior,
            quantity: orig.quantity,
          };
        });
      } else if (params.mode === "full") {
        lines = baseLines.map((l) => ({
          ...l,
          id: `tax_li_${randomBytes(4).toString("hex")}`,
          object: "tax.transaction_line_item",
          amount: -l.amount,
          amount_tax: -l.amount_tax,
        }));
        shippingCost = baseShipping ? { ...baseShipping, amount: -baseShipping.amount, amount_tax: -baseShipping.amount_tax } : null;
      } else {
        const flat = Number(params.flat_amount ?? 0);
        const origGross = baseLines.reduce((n, l) => n + (l.tax_behavior === "inclusive" ? l.amount : l.amount + l.amount_tax), 0)
          + (baseShipping ? (baseShipping.tax_behavior === "inclusive" ? baseShipping.amount : baseShipping.amount + baseShipping.amount_tax) : 0);
        const origTax = baseLines.reduce((n, l) => n + l.amount_tax, 0) + (baseShipping?.amount_tax ?? 0);
        const tax = origGross > 0 && origTax > 0 ? -Math.round((Math.abs(flat) * origTax) / origGross) : 0;
        lines = [{
          id: `tax_li_${randomBytes(4).toString("hex")}`,
          object: "tax.transaction_line_item",
          amount: flat - tax,
          amount_tax: tax,
          reference: "reversal",
          tax_code: origTax > 0 ? DEFAULT_TAX_CODE : NON_TAXABLE_CODE,
          tax_behavior: "exclusive",
          quantity: 1,
        }];
      }
    }

    const taxExclusive = lines.filter((l) => l.tax_behavior === "exclusive").reduce((n, l) => n + l.amount_tax, 0)
      + (shippingCost?.tax_behavior === "exclusive" ? shippingCost.amount_tax : 0);
    const taxInclusive = lines.filter((l) => l.tax_behavior === "inclusive").reduce((n, l) => n + l.amount_tax, 0)
      + (shippingCost?.tax_behavior === "inclusive" ? shippingCost.amount_tax : 0);
    return this.make("tax/transactions", {
      metadata,
      reference: params.reference,
      type: reversal ? "reversal" : "transaction",
      currency: base.currency,
      shipping_cost: shippingCost,
      tax_amount_exclusive: taxExclusive,
      tax_amount_inclusive: taxInclusive,
      line_items: { object: "list", data: lines, has_more: false },
      reversal: reversal ? { original_transaction: params.original_transaction } : null,
    });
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
    const decline = this.declineFor(pm);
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
    if (obj.object === "test_helpers.test_clock" && action === "advance") {
      const nextTime = Number(params.frozen_time);
      obj.frozen_time = nextTime;
      obj.status = "ready";
      for (const sub of this.store.values()) {
        if (sub.object !== "subscription" || sub.status !== "active") continue;
        const customer = this.store.get(String(sub.customer));
        if (customer?.test_clock !== obj.id) continue;
        const decline = this.declineFor(customer.default_payment_method);
        const amount = typeof sub.amount === "number" ? sub.amount : 1200;
        const currency = typeof sub.currency === "string" ? sub.currency : "usd";
        const invoice = this.make("invoices", {
          customer: customer.id,
          subscription: sub.id,
          billing_reason: "subscription_cycle",
          status: decline ? "open" : "paid",
          amount_due: amount,
          amount_paid: decline ? 0 : amount,
          currency,
          attempted: true,
          attempt_count: 1,
          last_finalization_error: decline ? { type: "card_error", ...decline } : null,
        });
        sub.latest_invoice = invoice.id;
        if (decline) sub.status = "past_due";
      }
      return { status: 200, body: obj };
    }
    if (obj.object === "invoice" && action === "pay") {
      if (obj.status === "paid") return this.error(400, "invalid_request_error", { code: "invoice_already_paid", message: "Invoice is already paid." });
      const customer = this.store.get(String(obj.customer));
      const decline = this.declineFor(customer?.default_payment_method);
      if (decline) {
        obj.attempt_count = Number(obj.attempt_count ?? 0) + 1;
        return { status: 402, body: { error: { type: "card_error", ...decline } } };
      }
      obj.status = "paid";
      obj.amount_paid = obj.amount_due;
      obj.attempt_count = Number(obj.attempt_count ?? 0) + 1;
      const sub = typeof obj.subscription === "string" ? this.store.get(obj.subscription) : undefined;
      if (sub && sub.status === "past_due") sub.status = "active";
      return { status: 200, body: obj };
    }
    return this.error(400, "invalid_request_error", { code: "payment_intent_unexpected_state", message: `Cannot ${action} a ${collection} in its current state` });
  }
}
