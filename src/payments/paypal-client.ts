import { createHash } from "node:crypto";
import type { CallOptions } from "../checkout/stripe.ts";
import { InvalidResponseBody, readBoundedUtf8 } from "../http/bounded-utf8.ts";
import { fixedDecimal } from "../format.ts";
import { configuration, invalid, malformed, parseAmount } from "./gateway-wire.ts";
import { CURRENCIES } from "../money/currencies.ts";
import { isLivePaymentsAllowed, type Amount, type Failure, type Result } from "./port.ts";

export type Money = { currency_code: string; value: string };
export type Link = { rel: string; href: string; method?: string };
export type PayPalAddress = {
  address_line_1?: string;
  address_line_2?: string;
  admin_area_2?: string;
  admin_area_1?: string;
  postal_code?: string;
  country_code: string;
};
export type PayPalShipping = {
  name?: { full_name: string };
  address?: PayPalAddress;
};
export type PaymentResource = {
  id: string; status: string; amount: Money; custom_id?: string; invoice_id?: string;
  create_time?: string; links?: Link[];
  supplementary_data?: { related_ids?: { order_id?: string; authorization_id?: string; capture_id?: string } };
};
export type Authorization = PaymentResource & { expiration_time?: string };
export type Capture = PaymentResource & { final_capture?: boolean };
export type PurchaseUnit = {
  amount: Money; reference_id?: string; custom_id?: string; invoice_id?: string; description?: string;
  shipping?: PayPalShipping;
  payments?: { authorizations?: Authorization[]; captures?: Capture[]; refunds?: PaymentResource[] };
};
export type Order = {
  id: string; intent: "AUTHORIZE" | "CAPTURE"; status: string; purchase_units: PurchaseUnit[]; links?: Link[];
};
type Experience = { return_url: string; cancel_url?: string; user_action?: string; shipping_preference?: string };
export type CreateOrder = Pick<Order, "intent" | "purchase_units"> & {
  application_context?: Experience;
  payment_source?: { paypal: { experience_context: Experience } };
};
export type Dispute = {
  dispute_id: string; status: string; reason?: string; links?: Link[];
  evidences?: { source?: string; evidence_type: string; notes?: string; documents?: { name?: string }[] }[];
};
export type Transaction = {
  transaction_info: {
    transaction_id: string; transaction_amount: Money; transaction_event_code: string; transaction_status: string;
    transaction_initiation_date: string; transaction_updated_date?: string; paypal_reference_id?: string;
    paypal_reference_id_type?: string; fee_amount?: Money; custom_field?: string; invoice_id?: string;
  };
};
export type PayPalOptions = {
  clientId: string; clientSecret: string; live?: boolean; merchantId?: string; bnCode?: string;
  fetch?: typeof fetch; now?: () => number; env?: NodeJS.ProcessEnv;
};

export function toMoney({ minor, currency }: Amount): Money {
  if (typeof minor !== "bigint" || !CURRENCIES.has(currency)) throw new RangeError("Invalid currency");
  return { currency_code: currency, value: fixedDecimal(minor, currency) };
}

export function fromMoney({ currency_code: currency, value }: Money): Amount {
  try { return parseAmount(value, currency); }
  catch { throw new RangeError("Invalid PayPal money"); }
}

const tokenPath = "/v1/oauth2/token";
const validOptions = (o: CallOptions) => (o.retries === 0 || o.retries === 1) &&
  Number.isSafeInteger(o.timeoutMs) && o.timeoutMs > 0 && o.timeoutMs <= 2147483647;

type Token = { expires: number; authorize: (headers: Headers) => void };
type Scope = { token?: Token; pending?: Result<Token> };
let scopes = new WeakMap<typeof fetch, Map<string, Scope>>();

export function clearTokenCache() {
  scopes = new WeakMap();
}

function failure(error: Failure) {
  return { ok: false as const, error };
}

function classify(status: number, text: string, write: boolean) {
  const outcome = write ? "unknown" : "unsent";
  if (status === 429) return failure({ kind: "retryable", code: "rate", outcome: "unsent" });
  if (status === 408) return failure({ kind: "retryable", code: "timeout", outcome });
  if (status >= 500) return failure({ kind: "retryable", code: "unavailable", outcome });
  if (status === 401 || status === 403) return configuration();
  if (status === 409) return failure({ kind: "provider", code: "conflict", unknown: false });
  let issue: unknown;
  try {
    const body = JSON.parse(text);
    issue = body.details?.[0]?.issue ?? body.name;
  } catch { return invalid(); }
  switch (issue) {
    case "INSUFFICIENT_FUNDS": return failure({ kind: "decline", code: "funds", final: true });
    case "CARD_EXPIRED": case "AUTHORIZATION_EXPIRED": return failure({ kind: "decline", code: "expired", final: true });
    case "PAYER_ACTION_REQUIRED": return failure({ kind: "decline", code: "authentication", final: false });
    case "INSTRUMENT_DECLINED": return failure({ kind: "decline", code: "other", final: false });
    case "PAYMENT_DENIED": case "TRANSACTION_REFUSED":
      return failure({ kind: "decline", code: "other", final: true });
  }
  if (typeof issue === "string" && /ALREADY|DUPLICATE|IDEMPOTENCY|CONFLICT|AUTHORIZATION_(CAPTURED|VOIDED)/.test(issue)) {
    return failure({ kind: "provider", code: "conflict", unknown: false });
  }
  return invalid();
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
// The wrapper treats only this local rejection as false. PayPal errors still propagate.
export const invalidWebhook = Object.freeze(invalid());
const validId = (id: string) => typeof id === "string" && /^[A-Za-z0-9_-]+$/.test(id);
const segment = (id: string) => validId(id) ? id : "";
const jwtPart = (data: object) => Buffer.from(JSON.stringify(data)).toString("base64url");
const orders = "/v2/checkout/orders";
const authorizations = "/v2/payments/authorizations";
const captures = "/v2/payments/captures";
const refundsPath = "/v2/payments/refunds";
const disputes = "/v1/customer/disputes";

type Write = { key: string; body: object | string };
type Referral = { tracking_id?: string; operations?: object[]; products?: string[]; legal_consents?: object[]; partner_config_override?: object };
export type Integration = {
  tracking_id?: string;
  oauth_integrations?: { oauth_third_party?: { partner_client_id: string; scopes: string[] }[] }[];
  merchant_id: string; payments_receivable: boolean; primary_email_confirmed: boolean;
  products?: { name: string; vetting_status?: string }[]; capabilities?: { name: string; status: string }[];
};
type Balances = { balances: { currency: string; available_balance: Money; total_balance: Money }[] };
type Transactions = { transaction_details: Transaction[]; page: number; total_pages: number; total_items: number };

function normalizeArray<K extends string>(data: Record<K, unknown[]>, key: K, optional = true) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  if (optional && data[key] === undefined) data[key] = [];
  return Array.isArray(data[key]);
}

function payment(p: PaymentResource) {
  return validId(p.id) && !!p.status && !!fromMoney(p.amount);
}

function order(o: Order) {
  return validId(o.id) && !!o.status && ["AUTHORIZE", "CAPTURE"].includes(o.intent) && o.purchase_units.length === 1 &&
    o.purchase_units.every(unit => fromMoney(unit.amount) && (unit.payments?.captures ?? []).every(payment) &&
      (unit.payments?.authorizations ?? []).every(payment));
}

export class PayPalClient {
  readonly #options: PayPalOptions;
  readonly #transport: typeof fetch;
  readonly #now: () => number;
  readonly #origin: string;

  constructor(options: PayPalOptions) {
    this.#options = { ...options };
    this.#transport = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
    this.#origin = this.live ? "https://api-m.paypal.com" : "https://api-m.sandbox.paypal.com";
  }

  get live() { return this.#options.live === true; }

  #allowed() {
    return !this.live || isLivePaymentsAllowed("paypal", this.#options.env ?? process.env);
  }

  async #send(path: string, init: RequestInit, o: CallOptions, write: boolean): Result<unknown> {
    if (!this.#allowed()) return configuration();
    try {
      const response = await this.#transport(this.#origin + path, {
        ...init, signal: AbortSignal.timeout(o.timeoutMs), redirect: "error",
      });
      const text = path === tokenPath ? await readBoundedUtf8(response) : await response.text();
      if (!response.ok) return classify(response.status, text, write);
      if (response.status === 204) return { ok: true, value: null };
      try { return { ok: true, value: JSON.parse(text) }; }
      catch { return malformed(write); }
    } catch (error) {
      if (error instanceof InvalidResponseBody) return malformed();
      return failure({ kind: "retryable", code: "timeout", outcome: write ? "unknown" : "unsent" });
    }
  }

  async #requestToken(o: CallOptions) {
    const { clientId, clientSecret } = this.#options;
    if (!clientId?.trim() || !clientSecret?.trim()) return configuration();
    if (!validOptions(o)) return invalid();
    const result = await this.#send(tokenPath, {
      method: "POST",
      headers: {
        Authorization: "Basic " + Buffer.from(clientId + ":" + clientSecret).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
    }, o, false);
    if (!result.ok) return result;
    const token = result.value as { access_token: string; expires_in: number; token_type: string };
    if (typeof token?.access_token !== "string" || !/^[!-~]+$/.test(token.access_token)) return malformed();
    if (typeof token.token_type !== "string" || token.token_type.toLowerCase() !== "bearer" || !Number.isSafeInteger(token.expires_in) || token.expires_in <= 0) {
      return malformed();
    }
    return { ok: true as const, value: token };
  }

  async verifyCredentials(o: CallOptions): Result<void> {
    const result = await this.#requestToken(o);
    return result.ok ? { ok: true, value: undefined } : result;
  }

  async #exchange(o: CallOptions): Result<Token> {
    const started = this.#now();
    const result = await this.#requestToken(o);
    if (!result.ok) return result;
    const token = result.value;
    const expires = started + (token.expires_in - 60) * 1000;
    const access = token.access_token;
    return { ok: true, value: { expires, authorize: headers => headers.set("Authorization", "Bearer " + access) } };
  }

  #scope() {
    const key = JSON.stringify([this.live, this.#options.clientId, sha256(this.#options.clientSecret)]);
    const byId = scopes.get(this.#transport) ?? new Map<string, Scope>();
    scopes.set(this.#transport, byId);
    const scope = byId.get(key) ?? {};
    byId.set(key, scope);
    return scope;
  }

  async #token(scope: Scope, o: CallOptions): Result<Token> {
    if (scope.token && this.#now() < scope.token.expires) return { ok: true, value: scope.token };
    if (scope.pending) return scope.pending;
    scope.token = undefined;
    scope.pending = this.#exchange(o);
    try {
      const result = await scope.pending;
      if (result.ok) scope.token = result.value;
      return result;
    } finally { scope.pending = undefined; }
  }

  async #request<T>(path: string, o: CallOptions, check: (data: T) => boolean, write?: Write, merchant = true): Result<T> {
    const { clientId, clientSecret, merchantId, bnCode } = this.#options;
    if (!this.#allowed() || !clientId?.trim() || !clientSecret?.trim() ||
        (merchantId !== undefined && !validId(merchantId)) || (bnCode !== undefined && !/^[!-~]+$/.test(bnCode))) return configuration();
    if (!validOptions(o) || path.includes("//") || path.endsWith("/") ||
        (write && (typeof write.key !== "string" || !/^[!-~]{1,108}$/.test(write.key)))) return invalid();
    const headers = new Headers({ Accept: "application/json" });
    const init: RequestInit = { method: write ? "POST" : "GET", headers };
    if (merchant && merchantId) {
      headers.set("PayPal-Auth-Assertion", jwtPart({ alg: "none" }) + "." + jwtPart({ iss: clientId, payer_id: merchantId }) + ".");
    }
    if (bnCode) headers.set("PayPal-Partner-Attribution-Id", bnCode);
    if (write) {
      headers.set("PayPal-Request-Id", write.key);
      headers.set("Prefer", "return=representation");
      if (write.body instanceof FormData) init.body = write.body;
      else {
        headers.set("Content-Type", "application/json");
        try { init.body = typeof write.body === "string" ? write.body : JSON.stringify(write.body); }
        catch { return invalid(); }
      }
    }
    const scope = this.#scope();
    const auth = await this.#token(scope, o);
    if (!auth.ok) return auth;
    auth.value.authorize(headers);
    let result = await this.#send(path, init, o, !!write);
    if (!write && o.retries && !result.ok && result.error.kind === "retryable")
      result = await this.#send(path, init, o, false);
    if (!result.ok) {
      if (result.error.code === "configuration" && scope.token === auth.value) scope.token = undefined;
      return result;
    }
    try {
      const data = result.value as T;
      return check(data) ? { ok: true, value: data } : malformed(!!write);
    } catch { return malformed(!!write); }
  }

  createOrder(body: CreateOrder, key: string, o: CallOptions) {
    return this.#request<Order>(orders, o, order, { body, key });
  }

  getOrder(id: string, o: CallOptions) {
    return this.#request<Order>(orders + "/" + segment(id), o, data => order(data) && data.id === id);
  }

  authorizeOrder(id: string, key: string, o: CallOptions) {
    return this.#request<Order>(orders + "/" + segment(id) + "/authorize", o, data => order(data) && data.id === id, { key, body: {} });
  }

  captureOrder(id: string, key: string, o: CallOptions) {
    return this.#request<Order>(orders + "/" + segment(id) + "/capture", o, data => order(data) && data.id === id, { key, body: {} });
  }

  getAuthorization(id: string, o: CallOptions) {
    return this.#request<Authorization>(authorizations + "/" + segment(id), o, data => payment(data) && data.id === id);
  }

  captureAuthorization(id: string, body: { amount?: Money; final_capture: boolean; invoice_id?: string }, key: string, o: CallOptions) {
    return this.#request<Capture>(authorizations + "/" + segment(id) + "/capture", o, payment, { body, key });
  }

  async voidAuthorization(id: string, key: string, o: CallOptions): Result<void> {
    const response = await this.#request<Authorization | null>(authorizations + "/" + segment(id) + "/void", o,
      data => data === null || (data.status === "VOIDED" && data.id === id), { key, body: {} });
    return response.ok ? { ok: true, value: undefined } : response;
  }

  getCapture(id: string, o: CallOptions) {
    return this.#request<Capture>(captures + "/" + segment(id), o, data => payment(data) && data.id === id);
  }

  getRefund(id: string, o: CallOptions) {
    return this.#request<PaymentResource>(refundsPath + "/" + segment(id), o, data => payment(data) && data.id === id);
  }

  refundCapture(id: string, body: { amount?: Money; custom_id?: string; invoice_id?: string; note_to_payer?: string }, key: string, o: CallOptions) {
    return this.#request<PaymentResource>(captures + "/" + segment(id) + "/refund", o, payment, { body, key });
  }

  createPartnerReferral(body: Referral, key: string, o: CallOptions) {
    return this.#request<{ links: Link[] }>("/v2/customer/partner-referrals", o, data => Array.isArray(data.links), { body, key }, false);
  }

  sellerByTrackingId(partnerId: string, trackingId: string, o: CallOptions) {
    const path = "/v1/customer/partners/" + segment(partnerId) + "/merchant-integrations?tracking_id=" + encodeURIComponent(trackingId);
    return this.#request<{ merchant_id: string; tracking_id: string }>(path, o,
      data => data.tracking_id === trackingId && validId(data.merchant_id), undefined, false);
  }

  getMerchantIntegrationStatus(partnerId: string, merchantId: string, o: CallOptions) {
    const path = "/v1/customer/partners/" + segment(partnerId) + "/merchant-integrations/" + segment(merchantId);
    return this.#request<Integration>(path, o, data => data.merchant_id === merchantId &&
      typeof data.payments_receivable === "boolean" && typeof data.primary_email_confirmed === "boolean", undefined, false);
  }

  async verifyWebhookSignature(headers: Headers, webhookId: string, rawBody: string, key: string | undefined, o: CallOptions):
    Result<{ verification_status: "SUCCESS" | "FAILURE" }> {
    const fields = {
      transmission_id: headers.get("paypal-transmission-id"),
      transmission_time: headers.get("paypal-transmission-time"),
      transmission_sig: headers.get("paypal-transmission-sig"),
      cert_url: headers.get("paypal-cert-url"),
      auth_algo: headers.get("paypal-auth-algo"),
    };
    const host = this.live ? "https://api.paypal.com/" : "https://api.sandbox.paypal.com/";
    const time = fields.transmission_time ?? "";
    if (!webhookId.trim() || Object.values(fields).some(field => !field || /[\\\s,]/.test(field)) ||
      fields.auth_algo !== "SHA256withRSA" || !/^[A-Za-z0-9_-]+$/.test(fields.transmission_id ?? "") ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(fields.transmission_sig ?? "") ||
      !fields.cert_url?.startsWith(host) ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(time) ||
      !(Math.abs(this.#now() - Date.parse(time)) <= 300_000) || typeof rawBody !== "string") return invalidWebhook;
    try {
      const event: unknown = JSON.parse(rawBody);
      if (!event || typeof event !== "object" || Array.isArray(event)) return invalidWebhook;
    } catch { return invalidWebhook; }
    // PayPal verifies the original event bytes, including whitespace and numeric spelling.
    const metadata = JSON.stringify({ ...fields, webhook_id: webhookId });
    const body = metadata.slice(0, -1) + ',"webhook_event":' + rawBody + "}";
    return this.#request<{ verification_status: "SUCCESS" | "FAILURE" }>("/v1/notifications/verify-webhook-signature", o,
      data => ["SUCCESS", "FAILURE"].includes(data.verification_status), { body, key: key ?? sha256(body).slice(0, 36) }, false);
  }

  listDisputes(query: Record<string, string>, o: CallOptions) {
    return this.#request<{ items: Dispute[]; links?: Link[] }>(disputes + "?" + new URLSearchParams(query), o,
      data => normalizeArray(data, "items") && data.items.every(item => validId(item.dispute_id) && !!item.status));
  }

  getDispute(id: string, o: CallOptions) {
    return this.#request<Dispute>(disputes + "/" + segment(id), o, data => data.dispute_id === id && !!data.status);
  }

  async provideDisputeEvidence(id: string, body: FormData, key: string, o: CallOptions): Result<void> {
    const response = await this.#request<{ links: Link[] } | null>(disputes + "/" + segment(id) + "/provide-evidence", o,
      data => data === null || Array.isArray(data.links), { body, key });
    return response.ok ? { ok: true, value: undefined } : response;
  }

  listTransactions(query: Record<string, string>, o: CallOptions) {
    return this.#request<Transactions>("/v1/reporting/transactions?" + new URLSearchParams(query), o,
      data => Number.isSafeInteger(data.page) && data.page === Number(query.page ?? 1) &&
        Number.isSafeInteger(data.total_pages) && data.total_pages >= 0 &&
        Number.isSafeInteger(data.total_items) && data.total_items >= 0 &&
        normalizeArray(data, "transaction_details", data.total_items === 0 && data.total_pages === 0) &&
        data.transaction_details.every(({ transaction_info: info }) => validId(info.transaction_id) &&
          typeof info.transaction_event_code === "string" && typeof info.transaction_status === "string" &&
          Number.isFinite(Date.parse(info.transaction_initiation_date)) && fromMoney(info.transaction_amount) &&
          (!info.fee_amount || fromMoney(info.fee_amount))));
  }

  getBalances(o: CallOptions) {
    return this.#request<Balances>("/v1/reporting/balances", o,
      data => normalizeArray(data, "balances") && data.balances.every(b => fromMoney(b.available_balance) && fromMoney(b.total_balance)));
  }
}
