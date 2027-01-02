import { createHash, createHmac } from "node:crypto";
import { fromMinor, negateMinor, subtractMinor, sumMinor, toMinor } from "../money/money.ts";

type Amount = { currency_code: string; value: string };
type Payment = {
  id: string; amount: Amount; status: string; create_time: string; custom_id?: string; invoice_id?: string;
  supplementary_data: { related_ids: { order_id: string; authorization_id?: string; capture_id?: string } };
};
type Authorization = Payment & { expiration_time: string };
type Capture = Payment & { final_capture: boolean };
type Shipping = import("./paypal-client.ts").PayPalShipping;
type Unit = {
  amount: Amount; custom_id?: string; invoice_id?: string; reference_id?: string;
  shipping?: Shipping;
  payments?: { authorizations?: Authorization[]; captures?: Capture[]; refunds?: Payment[] };
};
type Order = {
  id: string; intent: "AUTHORIZE" | "CAPTURE"; status: "CREATED" | "APPROVED" | "COMPLETED";
  purchase_units: [Unit]; create_time: string; links: { href: string; rel: string; method: string }[];
  shipping_preference?: string;
};
type Transaction = {
  transaction_id: string; transaction_event_code: string; transaction_status: string; transaction_amount: Amount;
  transaction_initiation_date: string; transaction_updated_date: string; paypal_reference_id?: string;
  fee_amount?: Amount; custom_field?: string; invoice_id?: string;
};
type Evidence = { evidence_type: string; notes?: string; source?: string; evidence_info?: unknown; documents?: { name: string }[] };
type Dispute = { dispute_id: string; status: string; evidences: Evidence[] };
type MerchantStatus = Omit<import("./paypal-client.ts").Integration, "merchant_id">;
type Body = {
  intent?: Order["intent"]; purchase_units?: Unit[]; amount?: Amount; final_capture?: boolean; custom_id?: string; invoice_id?: string;
  application_context?: { shipping_preference?: string };
  payment_source?: { paypal?: { experience_context?: { shipping_preference?: string } } };
  transmission_id?: string; transmission_time?: string; transmission_sig?: string; auth_algo?: string;
  cert_url?: string; webhook_id?: string; webhook_event?: object;
  tracking_id?: string; evidences?: Evidence[];
};
type Fault = "timeout" | "429" | "503" | "malformed";
const json = (data: unknown, status = 200) => Response.json(data, { status });
const error = (issue: string, status = 422) => json({ name: issue, details: [{ issue }] }, status);
const missing = () => error("RESOURCE_NOT_FOUND", 404);
const minor = (a: Amount) => toMinor(a.value, a.currency_code);
const wire = (currency_code: string, value: bigint) => ({ currency_code, value: fromMinor(value, currency_code) });
function valid(a: Amount, currency = a?.currency_code) {
  return a && a.currency_code === currency && typeof a.value === "string" && minor(a) > 0n && a.value === fromMinor(minor(a), currency);
}

async function multipart(req: Request) {
  const form = await req.formData();
  const input = form.get("input");
  if (!input) throw new Error("Missing evidence");
  const body: Body = JSON.parse(typeof input === "string" ? input : await input.text());
  const digest = createHash("sha256").update(JSON.stringify(body));
  const files: string[] = [];
  for (const [key, file] of form) {
    if (key === "input") continue;
    if (typeof file === "string" || !file.size) throw new Error("Empty document");
    digest.update(JSON.stringify([key, file.name, file.type, file.size])).update(new Uint8Array(await file.arrayBuffer()));
    files.push(file.name);
  }
  return { body, digest: digest.digest("hex"), files };
}

export function fakePayPalSignature(id: string, time: string, webhookId: string, raw: string) {
  return createHmac("sha256", "FakePayPal fixture").update(JSON.stringify([id, time, webhookId, raw])).digest("base64");
}

export class FakePayPal {
  readonly requests: Request[] = [];
  readonly orders = new Map<string, Order>();
  readonly authorizations = new Map<string, Authorization>();
  readonly captures = new Map<string, Capture>();
  readonly refunds = new Map<string, Payment>();
  readonly disputes = new Map<string, Dispute>();
  readonly transactions: Transaction[] = [];
  readonly referrals = new Map<string, Body>();
  readonly merchants = new Map<string, MerchantStatus>();
  nextRefundStatus?: "COMPLETED" | "PENDING" | "FAILED" | "CANCELLED";
  nextCaptureStatus?: "COMPLETED" | "PENDING" | "DECLINED";
  readonly #now: () => number;
  readonly #tokens = new Map<string, { client: string; expires: number }>();
  readonly #owners = new Map<string, string>();
  readonly #replay = new Map<string, { digest: string; response: Response }>();
  readonly #faults: { kind: Fault; path: RegExp }[] = [];
  #counter = 0;

  constructor(now: () => number = () => Date.parse("2026-12-21T00:00:00Z")) { this.#now = now; }
  #id(prefix: string) { return prefix + String(++this.#counter).padStart(16, "0"); }
  #date() { return new Date(this.#now()).toISOString(); }
  fault(kind: Fault, path = /.*/) { this.#faults.push({ kind, path }); }
  approve(id: string, opts?: { shipping?: Shipping }) {
    const order = this.orders.get(id);
    if (order?.status !== "CREATED") throw new Error("Order is not open");
    if (opts?.shipping !== undefined) order.purchase_units[0].shipping = structuredClone(opts.shipping);
    order.status = "APPROVED";
  }
  setRefundStatus(id: string, status: "COMPLETED" | "PENDING" | "FAILED" | "CANCELLED") {
    const refund = this.refunds.get(id);
    if (!refund) throw new Error("Missing refund");
    refund.status = status;
  }
  setCaptureStatus(id: string, status: "COMPLETED" | "PENDING" | "DECLINED") {
    const capture = this.captures.get(id);
    if (!capture) throw new Error("Missing capture");
    capture.status = status;
  }
  expire(id: string) {
    const auth = this.authorizations.get(id);
    if (!auth || !this.#open(auth)) throw new Error("Authorization is not open");
    auth.status = "EXPIRED";
    auth.expiration_time = this.#date();
  }
  #open(auth: Authorization) {
    if (auth.status !== "CREATED" && auth.status !== "PARTIALLY_CAPTURED") return false;
    if (Date.parse(auth.expiration_time) > this.#now()) return true;
    auth.status = "EXPIRED";
    return false;
  }
  addDispute(id: string) { this.disputes.set(id, { dispute_id: id, status: "WAITING_FOR_SELLER_RESPONSE", evidences: [] }); }
  addPayout(id: string, amount: Amount) {
    this.transactions.push({ transaction_id: id, transaction_event_code: "T0400", transaction_amount: amount,
      transaction_status: "S", transaction_initiation_date: this.#date(), transaction_updated_date: this.#date() });
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    req.signal.throwIfAborted();
    const url = new URL(req.url);
    const path = url.pathname;
    if (url.origin !== "https://api-m.sandbox.paypal.com") throw new Error("Expected PayPal sandbox");
    const recorded = req.clone();
    recorded.headers.delete("authorization");
    this.requests.push(recorded);
    const index = this.#faults.findIndex(f => f.path.test(path));
    const fault = index < 0 ? null : this.#faults.splice(index, 1)[0].kind;
    if (fault === "429" || fault === "503") return error("TEMPORARY_FAILURE", Number(fault));
    let response: Response;
    try {
      response = await this.#handle(req, url);
    } catch {
      return error("INVALID_REQUEST", 400);
    }
    if (fault === "timeout") throw new DOMException("Response lost", "TimeoutError");
    return fault === "malformed" ? new Response("{") : response;
  };

  async #handle(req: Request, url: URL) {
    const authorization = req.headers.get("authorization") ?? "";
    const content = req.headers.get("content-type") ?? "";
    const path = url.pathname;
    if (path === "/v1/oauth2/token") {
      if (req.method !== "POST" || !content.startsWith("application/x-www-form-urlencoded") ||
        new URLSearchParams(await req.text()).get("grant_type") !== "client_credentials") return error("invalid_request", 400);
      const credentials = Buffer.from(authorization.slice(6), "base64").toString();
      if (!authorization.startsWith("Basic ") || (credentials !== "platform:test-only" && credentials !== "another:test-only"))
        return error("invalid_client", 401);
      const token = this.#id("T");
      this.#tokens.set(token, { client: credentials.split(":")[0], expires: this.#now() + 3_600_000 });
      return json({ access_token: token, token_type: "Bearer", expires_in: 3600 });
    }
    const token = this.#tokens.get(authorization.slice(7));
    if (!authorization.startsWith("Bearer ") || !token || token.expires <= this.#now()) return error("INVALID_TOKEN", 401);
    const assertion = req.headers.get("paypal-auth-assertion");
    let owner = token.client;
    if (assertion !== null) {
      const parts = assertion.split(".");
      const header = JSON.parse(Buffer.from(parts[0], "base64url").toString());
      const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString());
      if (header.alg !== "none" || parts.length !== 3 || parts[2] !== "" || claims.iss !== token.client || !claims.payer_id)
        return error("INVALID_ASSERTION", 403);
      owner = JSON.stringify([owner, claims.payer_id]);
    }
    if (req.method === "GET") return this.#read(url, owner);
    if (req.method !== "POST") return error("INVALID_METHOD", 405);
    const key = req.headers.get("paypal-request-id");
    if (!key || !/^[!-~]{1,108}$/.test(key)) return error("INVALID_REQUEST_ID", 400);
    const isForm = content.startsWith("multipart/form-data");
    if (path.endsWith("/provide-evidence") !== isForm) return error("INVALID_CONTENT_TYPE", 415);
    const raw = isForm ? "" : await req.text();
    if (raw && !content.startsWith("application/json")) return error("INVALID_CONTENT_TYPE", 415);
    const data = isForm ? await multipart(req) : { body: JSON.parse(raw || "{}") as Body, digest: raw, files: [] };
    if (path === "/v1/notifications/verify-webhook-signature") {
      const marker = ',"webhook_event":';
      const start = raw.indexOf(marker);
      const body = data.body;
      if (start < 0 || !body.transmission_id || !body.transmission_time || !body.transmission_sig || !body.auth_algo ||
        !body.cert_url || !body.webhook_id || !body.webhook_event) return error("MISSING_REQUIRED_PARAMETER", 400);
      const signature = fakePayPalSignature(body.transmission_id, body.transmission_time, body.webhook_id, raw.slice(start + marker.length, -1));
      return json({ verification_status: body.transmission_sig === signature ? "SUCCESS" : "FAILURE" });
    }
    const scope = JSON.stringify([owner, key]);
    const digest = JSON.stringify([path, data.digest]);
    const prior = this.#replay.get(scope);
    if (prior) return prior.digest === digest ? prior.response.clone() : error("DUPLICATE_REQUEST_ID");
    const response = this.#write(path, owner, data.body, data.files);
    if (response.ok) this.#replay.set(scope, { digest, response: response.clone() });
    return response;
  }

  #read(url: URL, owner: string) {
    const { pathname: path, searchParams: q } = url;
    const id = decodeURIComponent(path.split("/").at(-1)!);
    if (/^\/v1\/customer\/partners\/[^/]+\/merchant-integrations$/.test(path)) {
      const tracking_id = q.get("tracking_id");
      if (!tracking_id || ![...this.referrals.values()].some(referral => referral.tracking_id === tracking_id)) return missing();
      const sellers = [...this.merchants].filter(([, merchant]) => merchant.tracking_id === tracking_id);
      return sellers.length === 1 ? json({ tracking_id, merchant_id: sellers[0][0] }) : missing();
    }
    if (/^\/v1\/customer\/partners\/[^/]+\/merchant-integrations\/[^/]+$/.test(path)) {
      const merchant = this.merchants.get(id) ?? { payments_receivable: true, primary_email_confirmed: true };
      return json({ merchant_id: id, ...merchant,
        products: [{ name: "PPCP", vetting_status: merchant.payments_receivable ? "SUBSCRIBED" : "IN_REVIEW" }],
        capabilities: [{ name: "PAYPAL_CHECKOUT", status: merchant.payments_receivable ? "ACTIVE" : "PENDING" }] });
    }
    if (path === "/v1/customer/disputes") return json({ items: [...this.disputes.values()], links: [] });
    if (path.startsWith("/v1/customer/disputes/")) return this.disputes.has(id) ? json(this.disputes.get(id)) : missing();
    if (path.startsWith("/v1/reporting/")) {
      const transactions = this.transactions.filter(t => (this.#owners.get(t.transaction_id) ?? owner) === owner);
      if (path === "/v1/reporting/balances") {
        const balances = new Map<string, bigint>();
        for (const t of transactions) {
          const currency = t.transaction_amount.currency_code;
          balances.set(currency, sumMinor([balances.get(currency) ?? 0n, minor(t.transaction_amount), t.fee_amount ? minor(t.fee_amount) : 0n]));
        }
        return json({ balances: [...balances].map(([currency, value]) => ({
          currency, total_balance: wire(currency, value), available_balance: wire(currency, value),
        })) });
      }
      if (path === "/v1/reporting/transactions") {
        const page = Number(q.get("page") ?? 1);
        const size = Number(q.get("page_size") ?? 100);
        if (!Number.isInteger(page) || !Number.isInteger(size) || page < 1 || size < 1 || size > 500) return error("INVALID_PARAMETER_VALUE", 400);
        const rows = transactions.filter(t => (!q.has("transaction_id") || q.get("transaction_id") === t.transaction_id) &&
          (!q.has("start_date") || Date.parse(q.get("start_date")!) <= Date.parse(t.transaction_initiation_date)) &&
          (!q.has("end_date") || Date.parse(q.get("end_date")!) >= Date.parse(t.transaction_initiation_date)));
        return json({ page, total_items: rows.length, total_pages: Math.ceil(rows.length / size),
          transaction_details: rows.slice((page - 1) * size, page * size).map(transaction_info => ({ transaction_info })) });
      }
      return missing();
    }
    if (this.#owners.get(id) !== owner) return missing();
    if (path === "/v2/checkout/orders/" + id) {
      const order = this.orders.get(id);
      order?.purchase_units[0].payments?.authorizations?.forEach(auth => this.#open(auth));
      return order ? json(order) : missing();
    }
    if (path === "/v2/payments/authorizations/" + id) {
      const auth = this.authorizations.get(id);
      if (auth) this.#open(auth);
      return auth ? json(auth) : missing();
    }
    if (path === "/v2/payments/captures/" + id && this.captures.has(id)) return json(this.captures.get(id));
    if (path === "/v2/payments/refunds/" + id && this.refunds.has(id)) return json(this.refunds.get(id));
    return missing();
  }

  #write(path: string, owner: string, body: Body, files: string[]) {
    if (path === "/v2/customer/partner-referrals") {
      const id = this.#id("P");
      this.referrals.set(id, body);
      return json({ links: [
        { rel: "self", href: "https://api-m.sandbox.paypal.com/v2/customer/partner-referrals/" + id, method: "GET" },
        { rel: "action_url", href: "https://www.sandbox.paypal.com/bizsignup/partner/entry?token=" + id, method: "GET" },
      ] }, 201);
    }
    const id = decodeURIComponent(path.split("/").at(-2)!);
    if (/^\/v1\/customer\/disputes\/[^/]+\/provide-evidence$/.test(path)) {
      const dispute = this.disputes.get(id);
      if (!dispute) return missing();
      if (dispute.status !== "WAITING_FOR_SELLER_RESPONSE") return error("EVIDENCE_ALREADY_PROVIDED", 409);
      const evidence = body.evidences;
      if (!evidence?.length || evidence.some(e => !e.evidence_type || !(e.notes || e.documents?.length || e.evidence_info)))
        return error("INVALID_EVIDENCE");
      const names = evidence.flatMap(e => e.documents?.map(d => d.name) ?? []);
      if (files.length !== names.length || new Set(names).size !== names.length || names.some(name => !files.includes(name)))
        return error("INVALID_DOCUMENT");
      dispute.status = "UNDER_REVIEW";
      dispute.evidences = evidence.map(e => ({ ...e, source: "SELLER" }));
      return json({ links: [] });
    }
    if (path === "/v2/checkout/orders") {
      const unit = body.purchase_units?.[0];
      if (!unit || body.purchase_units?.length !== 1 || unit.payments || !valid(unit.amount) ||
        (body.intent !== "AUTHORIZE" && body.intent !== "CAPTURE")) return error("INVALID_ORDER");
      const shippingPreference = body.payment_source?.paypal?.experience_context?.shipping_preference ?? body.application_context?.shipping_preference;
      if (shippingPreference === "SET_PROVIDED_ADDRESS" && !unit.shipping?.address?.country_code) return error("SHIPPING_ADDRESS_INVALID");
      if (shippingPreference === "NO_SHIPPING" && unit.shipping) return error("SHIPPING_NOT_ALLOWED");
      const id = this.#id("O");
      const order: Order = { id, intent: body.intent, status: "CREATED", create_time: this.#date(), purchase_units: [unit],
        ...(shippingPreference ? { shipping_preference: shippingPreference } : {}),
        links: [{ rel: "approve", href: "https://www.sandbox.paypal.com/checkoutnow?token=" + id, method: "GET" }] };
      this.orders.set(id, order);
      this.#owners.set(id, owner);
      return json(order, 201);
    }
    if (this.#owners.get(id) !== owner) return missing();
    if (/^\/v2\/checkout\/orders\/[^/]+\/(authorize|capture)$/.test(path)) {
      const order = this.orders.get(id);
      if (!order) return missing();
      if (!path.endsWith(order.intent.toLowerCase())) return error("ACTION_DOES_NOT_MATCH_INTENT");
      if (order.status !== "APPROVED") return error(order.status === "CREATED" ? "ORDER_NOT_APPROVED" : "ORDER_ALREADY_COMPLETED");
      const unit = order.purchase_units[0];
      order.status = "COMPLETED";
      order.links = [];
      if (order.intent === "CAPTURE") this.#capture(order, owner, unit.amount, true);
      else {
        const auth: Authorization = { id: this.#id("A"), amount: unit.amount, status: "CREATED", custom_id: unit.custom_id,
          invoice_id: unit.invoice_id, create_time: this.#date(), expiration_time: new Date(this.#now() + 29 * 86_400_000).toISOString(),
          supplementary_data: { related_ids: { order_id: id } } };
        this.#owners.set(auth.id, owner);
        this.authorizations.set(auth.id, auth);
        unit.payments = { authorizations: [auth] };
      }
      return json(order, 201);
    }
    if (/^\/v2\/payments\/authorizations\/[^/]+\/(void|capture)$/.test(path)) {
      const auth = this.authorizations.get(id);
      if (!auth) return missing();
      if (!this.#open(auth)) return error("AUTHORIZATION_" + auth.status);
      if (path.endsWith("/void")) {
        auth.status = "VOIDED";
        return new Response(null, { status: 204 });
      }
      const order = this.orders.get(auth.supplementary_data.related_ids.order_id)!;
      const captured = order.purchase_units[0].payments?.captures ?? [];
      const balance = subtractMinor(minor(auth.amount), ...captured.map(c => minor(c.amount)));
      const currency = auth.amount.currency_code;
      const amount = body.amount ?? wire(currency, balance);
      if (!valid(amount, currency) || minor(amount) > balance) return error("AMOUNT_EXCEEDED");
      const final = body.final_capture === true || minor(amount) === balance;
      auth.status = final ? "CAPTURED" : "PARTIALLY_CAPTURED";
      return json(this.#capture(order, owner, amount, final, id, body.invoice_id), 201);
    }
    if (/^\/v2\/payments\/captures\/[^/]+\/refund$/.test(path)) {
      const capture = this.captures.get(id);
      if (!capture) return missing();
      const order_id = capture.supplementary_data.related_ids.order_id;
      const payments = this.orders.get(order_id)!.purchase_units[0].payments!;
      const prior = payments.refunds?.filter(r =>
        r.supplementary_data.related_ids.capture_id === id && r.status !== "FAILED" && r.status !== "CANCELLED",
      ) ?? [];
      const balance = subtractMinor(minor(capture.amount), ...prior.map(r => minor(r.amount)));
      const currency = capture.amount.currency_code;
      const amount = body.amount ?? wire(currency, balance);
      if (!valid(amount, currency) || minor(amount) > balance) return error("REFUND_AMOUNT_EXCEEDED");
      if (body.custom_id !== undefined && (typeof body.custom_id !== "string" || body.custom_id.length > 127)) {
        return error("INVALID_PARAMETER_VALUE", 400);
      }
      const status = this.nextRefundStatus ?? "COMPLETED";
      this.nextRefundStatus = undefined;
      const refund: Payment = { id: this.#id("R"), amount, status, create_time: this.#date(),
        ...(body.custom_id !== undefined ? { custom_id: body.custom_id } : {}),
        invoice_id: body.invoice_id, supplementary_data: { related_ids: { order_id, capture_id: id } } };
      this.refunds.set(refund.id, refund);
      (payments.refunds ??= []).push(refund);
      if (status === "COMPLETED") {
        capture.status = minor(amount) === balance ? "REFUNDED" : "PARTIALLY_REFUNDED";
      }
      this.#record(refund, owner, id);
      return json(refund, 201);
    }
    return missing();
  }

  #capture(order: Order, owner: string, amount: Amount, final_capture: boolean, authorization_id?: string, invoice?: string) {
    const unit = order.purchase_units[0];
    const status = this.nextCaptureStatus ?? "COMPLETED";
    this.nextCaptureStatus = undefined;
    const capture: Capture = { id: this.#id("C"), amount, final_capture, status, create_time: this.#date(),
      custom_id: unit.custom_id, invoice_id: invoice ?? unit.invoice_id, supplementary_data: { related_ids: { order_id: order.id, authorization_id } } };
    this.captures.set(capture.id, capture);
    const payments = unit.payments ??= {};
    (payments.captures ??= []).push(capture);
    this.#record(capture, owner);
    return capture;
  }

  #record(payment: Payment, owner: string, refundOf?: string) {
    this.#owners.set(payment.id, owner);
    this.transactions.push({ transaction_id: payment.id, transaction_status: "S", transaction_event_code: refundOf ? "T1107" : "T0006",
      transaction_amount: refundOf ? wire(payment.amount.currency_code, negateMinor(minor(payment.amount))) : payment.amount,
      transaction_initiation_date: payment.create_time, transaction_updated_date: payment.create_time,
      invoice_id: payment.invoice_id, custom_field: payment.custom_id, paypal_reference_id: refundOf });
  }
}
